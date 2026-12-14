use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub const DEFAULT_PYTHON: &str = r"E:\strata-1\control\python\python.exe";
pub const DEFAULT_SERVER_PY: &str = r"E:\strata-1\control\serve\server.py";
pub const DEFAULT_CONTROL_DIR: &str = r"E:\strata-1\control";

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeSnapshot {
    pub managed_pid: Option<u32>,
    pub strata_url: String,
    pub health: Option<Value>,
    pub status: Option<Value>,
    pub metrics: Option<Value>,
}

pub struct EngineManager {
    pub child: Option<Child>,
    pub active_config: Option<PathBuf>,
    pub active_port: u16,
}

impl Default for EngineManager {
    fn default() -> Self {
        Self {
            child: None,
            active_config: None,
            active_port: 8080,
        }
    }
}

impl EngineManager {
    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.active_port)
    }

    pub fn managed_pid(&mut self) -> Option<u32> {
        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(None) => return Some(child.id()),
                _ => self.child = None,
            }
        }
        None
    }

    /// Launch `serve/server.py` directly using the selected JSON (read-only).
    pub fn start_server(&mut self, config_path: &Path, port: u16) -> Result<u32, String> {
        if self.managed_pid().is_some() {
            return Err("Managed Strata process is already running; stop it first.".into());
        }
        if !Path::new(DEFAULT_PYTHON).exists() {
            return Err(format!("Strata Python not found: {DEFAULT_PYTHON}"));
        }
        if !Path::new(DEFAULT_SERVER_PY).exists() {
            return Err(format!("Strata server.py not found: {DEFAULT_SERVER_PY}"));
        }
        if !config_path.exists() {
            return Err(format!("Config JSON not found: {}", config_path.display()));
        }

        let log_file = config_path.with_file_name("strata-desktop-lite-server.log");
        let stdout_file = File::create(&log_file)
            .map_err(|e| format!("Failed to create server log {}: {e}", log_file.display()))?;
        let stderr_file = stdout_file
            .try_clone()
            .map_err(|e| format!("Failed to clone log handle: {e}"))?;

        let mut cmd = Command::new(DEFAULT_PYTHON);
        cmd.arg(DEFAULT_SERVER_PY)
            .arg("--engine")
            .arg("strata")
            .arg("--config")
            .arg(config_path)
            .arg("--port")
            .arg(port.to_string())
            .current_dir(DEFAULT_CONTROL_DIR)
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file));

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start Strata server.py: {e}"))?;
        let pid = child.id();
        self.child = Some(child);
        self.active_config = Some(config_path.to_path_buf());
        self.active_port = port;
        Ok(pid)
    }

    pub fn stop_server(&mut self) -> bool {
        if let Some(mut child) = self.child.take() {
            crate::tools::kill_pid_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return true;
        }
        false
    }
}

pub async fn fetch_json(url: &str) -> Option<Value> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .ok()?;
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<Value>().await.ok()
}

pub fn read_log_tail(path: &Path, max_bytes: usize) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("Cannot open {}: {e}", path.display()))?;
    let len = file.metadata().map(|m| m.len()).unwrap_or(0) as usize;
    if len > max_bytes {
        file.seek(SeekFrom::End(-(max_bytes as i64)))
            .map_err(|e| format!("Seek error: {e}"))?;
    }
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .map_err(|e| format!("Read error: {e}"))?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

// ---- Hardware & Monitor Sampler ----

#[cfg(windows)]
#[repr(C)]
struct MemoryStatusEx {
    dw_length: u32,
    dw_memory_load: u32,
    ull_total_phys: u64,
    ull_avail_phys: u64,
    ull_total_page_file: u64,
    ull_avail_page_file: u64,
    ull_total_virtual: u64,
    ull_avail_virtual: u64,
    ull_avail_extended_virtual: u64,
}

#[cfg(windows)]
#[repr(C)]
#[derive(Copy, Clone, Default)]
struct FileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[cfg(windows)]
extern "system" {
    fn GlobalMemoryStatusEx(lpBuffer: *mut MemoryStatusEx) -> i32;
    fn GetSystemTimes(lpIdleTime: *mut FileTime, lpKernelTime: *mut FileTime, lpUserTime: *mut FileTime) -> i32;
}

#[cfg(windows)]
fn ft_u64(ft: FileTime) -> u64 {
    ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64)
}

#[cfg(windows)]
fn read_win_ram() -> (u64, u64) {
    let mut st = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    let ok = unsafe { GlobalMemoryStatusEx(&mut st) };
    if ok != 0 {
        let used = st.ull_total_phys.saturating_sub(st.ull_avail_phys);
        (used, st.ull_total_phys)
    } else {
        (0, 0)
    }
}

#[cfg(not(windows))]
fn read_win_ram() -> (u64, u64) {
    (0, 0)
}

#[derive(Default)]
pub struct GpuProbe {
    name: Option<String>,
    util: Option<f64>,
    mem_used_bytes: Option<f64>,
    mem_total_bytes: Option<f64>,
    temp_c: Option<f64>,
    power_w: Option<f64>,
    power_limit_w: Option<f64>,
    fan_pct: Option<f64>,
    clock_mhz: Option<f64>,
    pcie_gen: Option<u64>,
    pcie_width: Option<u64>,
}

fn query_nvidia_smi() -> GpuProbe {
    let mut cmd = Command::new("nvidia-smi");
    cmd.args([
        "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed,clocks.current.graphics,pcie.link.gen.current,pcie.link.width.current",
        "--format=csv,noheader,nounits",
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let Ok(out) = cmd.output() else {
        return GpuProbe::default();
    };
    if !out.status.success() {
        return GpuProbe::default();
    }
    let line = String::from_utf8_lossy(&out.stdout);
    let Some(first) = line.lines().next() else {
        return GpuProbe::default();
    };
    let cols: Vec<&str> = first.split(',').map(|s| s.trim()).collect();
    if cols.len() < 11 {
        return GpuProbe::default();
    }
    let pf = |i: usize| -> Option<f64> { cols.get(i).and_then(|s| s.parse::<f64>().ok()) };
    let pu = |i: usize| -> Option<u64> { cols.get(i).and_then(|s| s.parse::<u64>().ok()) };
    GpuProbe {
        name: Some(cols[0].to_string()),
        util: pf(1),
        mem_used_bytes: pf(2).map(|mb| mb * 1024.0 * 1024.0),
        mem_total_bytes: pf(3).map(|mb| mb * 1024.0 * 1024.0),
        temp_c: pf(4),
        power_w: pf(5),
        power_limit_w: pf(6),
        fan_pct: pf(7),
        clock_mhz: pf(8),
        pcie_gen: pu(9),
        pcie_width: pu(10),
    }
}

pub struct MonitorCollector {
    prev_cpu: Option<(u64, u64, u64)>,
    last_sample: Option<Instant>,
    energy_wh: f64,
    cpu_name: String,
    cpu_threads: usize,
    hist_gpu_util: VecDeque<f64>,
    hist_vram_gb: VecDeque<f64>,
    hist_temp: VecDeque<f64>,
    hist_power: VecDeque<f64>,
    hist_cpu: VecDeque<f64>,
    hist_pcie: VecDeque<f64>,
    hist_disk: VecDeque<f64>,
    hist_tok_s: VecDeque<f64>,
}

impl Default for MonitorCollector {
    fn default() -> Self {
        let cpu_name = std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_else(|_| "CPU".into());
        let cpu_threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        Self {
            prev_cpu: None,
            last_sample: None,
            energy_wh: 0.0,
            cpu_name,
            cpu_threads,
            hist_gpu_util: VecDeque::with_capacity(60),
            hist_vram_gb: VecDeque::with_capacity(60),
            hist_temp: VecDeque::with_capacity(60),
            hist_power: VecDeque::with_capacity(60),
            hist_cpu: VecDeque::with_capacity(60),
            hist_pcie: VecDeque::with_capacity(60),
            hist_disk: VecDeque::with_capacity(60),
            hist_tok_s: VecDeque::with_capacity(60),
        }
    }
}

fn push_series(q: &mut VecDeque<f64>, val: f64) {
    if q.len() >= 60 {
        q.pop_front();
    }
    q.push_back((val * 100.0).round() / 100.0);
}

impl MonitorCollector {
    #[cfg(windows)]
    fn sample_cpu_pct(&mut self) -> f64 {
        let (mut idle, mut kern, mut user) = (FileTime::default(), FileTime::default(), FileTime::default());
        let ok = unsafe { GetSystemTimes(&mut idle, &mut kern, &mut user) };
        if ok == 0 {
            return 0.0;
        }
        let cur = (ft_u64(idle), ft_u64(kern), ft_u64(user));
        let pct = if let Some(prev) = self.prev_cpu {
            let di = cur.0.saturating_sub(prev.0);
            let dk = cur.1.saturating_sub(prev.1);
            let du = cur.2.saturating_sub(prev.2);
            let total = dk.saturating_add(du);
            if total > 0 {
                ((total.saturating_sub(di)) as f64 / total as f64) * 100.0
            } else {
                0.0
            }
        } else {
            0.0
        };
        self.prev_cpu = Some(cur);
        pct.clamp(0.0, 100.0)
    }

    #[cfg(not(windows))]
    fn sample_cpu_pct(&mut self) -> f64 {
        0.0
    }

    pub fn build_snapshot(&mut self, metrics_json: Option<Value>, gpu_smi: GpuProbe, electricity_price: f64) -> Value {
        let now_inst = Instant::now();
        let dt_h = self
            .last_sample
            .map(|prev| now_inst.duration_since(prev).as_secs_f64() / 3600.0)
            .unwrap_or(0.0)
            .min(0.05);
        self.last_sample = Some(now_inst);

        let local_cpu = self.sample_cpu_pct();
        let (local_ram_used, local_ram_total) = read_win_ram();

        let m = metrics_json.as_ref();
        let hw = m.and_then(|v| v.get("hardware"));
        let hws = m.and_then(|v| v.get("hardware_static"));
        let engine = m.and_then(|v| v.get("engine"));
        let live = m.and_then(|v| v.get("live"));
        let hist = m.and_then(|v| v.get("history"));

        let f_hw = |k: &str| -> Option<f64> { hw.and_then(|x| x.get(k)).and_then(|x| x.as_f64()) };

        let gpu_util = f_hw("gpu_util").or(gpu_smi.util).unwrap_or(0.0);
        let mem_used = f_hw("gpu_mem_used").or(gpu_smi.mem_used_bytes).unwrap_or(0.0);
        let mem_total = f_hw("gpu_mem_total").or(gpu_smi.mem_total_bytes).unwrap_or(1.0);
        let temp = f_hw("gpu_temp").or(gpu_smi.temp_c).unwrap_or(0.0);
        let power = f_hw("gpu_power").or(gpu_smi.power_w).unwrap_or(0.0);
        let power_limit = f_hw("gpu_power_limit").or(gpu_smi.power_limit_w).unwrap_or(0.0);
        let cpu_pct = f_hw("cpu").unwrap_or(local_cpu);
        let ram_used = f_hw("ram_used").unwrap_or(local_ram_used as f64);
        let ram_total = f_hw("ram_total").unwrap_or(local_ram_total as f64);
        let pcie_rx = f_hw("gpu_pcie_rx_mb").unwrap_or(0.0);
        let pcie_tx = f_hw("gpu_pcie_tx_mb").unwrap_or(0.0);
        let disk_read = f_hw("disk_read_mb").unwrap_or(0.0);
        let disk_write = f_hw("disk_write_mb").unwrap_or(0.0);
        let tok_s = f_hw("tok_s")
            .or_else(|| live.and_then(|l| l.get("tok_s")).and_then(|v| v.as_f64()))
            .unwrap_or(0.0);

        if dt_h > 0.0 && power > 0.0 {
            self.energy_wh += power * dt_h;
        }
        let price = if electricity_price >= 0.0 { electricity_price } else { 0.55 };
        let cost_rmb = (self.energy_wh / 1000.0) * price;

        push_series(&mut self.hist_gpu_util, gpu_util);
        push_series(&mut self.hist_vram_gb, mem_used / (1024.0 * 1024.0 * 1024.0));
        push_series(&mut self.hist_temp, temp);
        push_series(&mut self.hist_power, power);
        push_series(&mut self.hist_cpu, cpu_pct);
        push_series(&mut self.hist_pcie, pcie_rx);
        push_series(&mut self.hist_disk, disk_read);
        push_series(&mut self.hist_tok_s, tok_s);

        let arr_or = |key: &str, fallback: &VecDeque<f64>| -> Value {
            if let Some(arr) = hist.and_then(|h| h.get(key)).and_then(|v| v.as_array()) {
                if !arr.is_empty() {
                    return Value::Array(arr.clone());
                }
            }
            json!(fallback.iter().copied().collect::<Vec<f64>>())
        };

        let gpu_name = hws
            .and_then(|s| s.get("gpu_name"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or(gpu_smi.name)
            .unwrap_or_else(|| "GPU".into());
        let cpu_name = hws
            .and_then(|s| s.get("cpu_name"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| self.cpu_name.clone());

        let requests = m
            .and_then(|v| v.get("requests"))
            .cloned()
            .unwrap_or_else(|| json!([]));

        json!({
            "connected": metrics_json.is_some(),
            "engine": engine.cloned().unwrap_or_else(|| json!({})),
            "live": live.cloned().unwrap_or_else(|| json!({})),
            "requests": requests,
            "requests_kept": m.and_then(|v| v.get("requests_kept")).and_then(|v| v.as_u64()).unwrap_or(0),
            "totals": m.and_then(|v| v.get("totals")).cloned().unwrap_or_else(|| json!({})),
            "conversation_cache": m.and_then(|v| v.get("conversation_cache")).cloned().unwrap_or_else(|| json!({})),
            "hardware": {
                "gpu_name": gpu_name,
                "gpu_util": gpu_util,
                "gpu_mem_used": mem_used,
                "gpu_mem_total": mem_total,
                "gpu_temp": temp,
                "gpu_power": power,
                "gpu_power_limit": power_limit,
                "gpu_fan": gpu_smi.fan_pct,
                "gpu_clock_mhz": gpu_smi.clock_mhz,
                "gpu_pcie_gen": hw.and_then(|x| x.get("gpu_pcie_gen")).and_then(|v| v.as_u64()).or(gpu_smi.pcie_gen),
                "gpu_pcie_width": hw.and_then(|x| x.get("gpu_pcie_width")).and_then(|v| v.as_u64()).or(gpu_smi.pcie_width),
                "gpu_pcie_rx_mb": pcie_rx,
                "gpu_pcie_tx_mb": pcie_tx,
                "cpu_name": cpu_name,
                "cpu_cores": hws.and_then(|s| s.get("cores")).and_then(|v| v.as_u64()),
                "cpu_threads": hws.and_then(|s| s.get("threads")).and_then(|v| v.as_u64()).unwrap_or(self.cpu_threads as u64),
                "cpu": cpu_pct,
                "ram_used": ram_used,
                "ram_total": ram_total,
                "disk_read_mb": disk_read,
                "disk_write_mb": disk_write,
                "energy_wh": (self.energy_wh * 10.0).round() / 10.0,
                "cost_rmb": (cost_rmb * 100.0).round() / 100.0,
            },
            "history": {
                "tok_s": arr_or("tok_s", &self.hist_tok_s),
                "gpu_util": arr_or("gpu_util", &self.hist_gpu_util),
                "gpu_mem_used": arr_or("gpu_mem_used", &self.hist_vram_gb),
                "gpu_temp": arr_or("gpu_temp", &self.hist_temp),
                "gpu_power": arr_or("gpu_power", &self.hist_power),
                "gpu_pcie_rx_mb": arr_or("gpu_pcie_rx_mb", &self.hist_pcie),
                "cpu": arr_or("cpu", &self.hist_cpu),
                "disk_read_mb": arr_or("disk_read_mb", &self.hist_disk),
            }
        })
    }
}

pub async fn collect_monitor_snapshot(
    collector: &tokio::sync::Mutex<MonitorCollector>,
    url: &str,
    all_requests: bool,
    electricity_price: f64,
) -> Value {
    let metrics_url = if all_requests {
        format!("{url}/metrics?all=1")
    } else {
        format!("{url}/metrics")
    };
    let (metrics_res, smi_res) = tokio::join!(
        fetch_json(&metrics_url),
        tokio::task::spawn_blocking(query_nvidia_smi)
    );
    let gpu_smi = smi_res.unwrap_or_default();
    let mut guard = collector.lock().await;
    guard.build_snapshot(metrics_res, gpu_smi, electricity_price)
}
