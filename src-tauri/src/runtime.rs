use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

static SHARED_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

/// Shared pooled HTTP client with TCP keep-alive for engine polling, chat, and summaries.
/// Callers pass per-request `.timeout(...)` on the returned client's request builder.
pub fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    let res = SHARED_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))
    });
    match res {
        Ok(c) => Ok(c),
        Err(e) => Err(e.clone()),
    }
}

fn is_local_port_open(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub const DEFAULT_PYTHON: &str = r"E:\personal-engine\control\python\python.exe";
pub const DEFAULT_SERVER_PY: &str = r"E:\personal-engine\control\serve\server.py";
pub const DEFAULT_CONTROL_DIR: &str = r"E:\personal-engine\control";

pub const DEFAULT_POLY_PYTHON: &str = r"E:\polystrata\kvmem-v0.20.poly2-windows-x64-nvidia-gtx10-16-rtx20-30-40-p100-v100-polystrata\kvmem-v0.20.poly2\runtime\python\python.exe";
pub const DEFAULT_POLY_SERVER_PY: &str = r"E:\polystrata\kvmem-v0.20.poly2-windows-x64-nvidia-gtx10-16-rtx20-30-40-p100-v100-polystrata\kvmem-v0.20.poly2\backends\polystrata\serve\server.py";
pub const DEFAULT_POLY_CONTROL_DIR: &str = r"E:\polystrata\kvmem-v0.20.poly2-windows-x64-nvidia-gtx10-16-rtx20-30-40-p100-v100-polystrata\kvmem-v0.20.poly2\backends\polystrata";

fn resolve_engine_launch(config_path: &Path) -> Result<(PathBuf, PathBuf, PathBuf, String), String> {
    let raw = std::fs::read_to_string(config_path)
        .map_err(|e| format!("Failed to read config JSON {}: {e}", config_path.display()))?;
    let root: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid JSON in {}: {e}", config_path.display()))?;
    let kind = crate::config_store::detect_engine_kind(&root).to_string();

    let cfg_str = |key: &str| -> Option<PathBuf> {
        root.get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };

    if kind == "polystrata" {
        let cwd = cfg_str("engine_cwd")
            .or_else(|| cfg_str("cwd"))
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| PathBuf::from(DEFAULT_POLY_CONTROL_DIR));
        let server_py = cfg_str("engine_server_py")
            .or_else(|| {
                let cand = cwd.join("serve").join("server.py");
                cand.is_file().then_some(cand)
            })
            .unwrap_or_else(|| PathBuf::from(DEFAULT_POLY_SERVER_PY));
        let python = cfg_str("engine_python")
            .or_else(|| {
                // <kvmem_root>/backends/polystrata -> <kvmem_root>/runtime/python/python.exe
                let cand = cwd
                    .parent()
                    .and_then(|p| p.parent())
                    .map(|p| p.join("runtime").join("python").join("python.exe"));
                cand.filter(|p| p.is_file())
            })
            .unwrap_or_else(|| PathBuf::from(DEFAULT_POLY_PYTHON));
        Ok((python, server_py, cwd, kind))
    } else {
        let python = cfg_str("engine_python").unwrap_or_else(|| PathBuf::from(DEFAULT_PYTHON));
        let server_py = cfg_str("engine_server_py").unwrap_or_else(|| PathBuf::from(DEFAULT_SERVER_PY));
        let cwd = cfg_str("engine_cwd").unwrap_or_else(|| PathBuf::from(DEFAULT_CONTROL_DIR));
        Ok((python, server_py, cwd, kind))
    }
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct CloudConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub max_context: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeSnapshot {
    pub managed_pid: Option<u32>,
    pub strata_url: String,
    pub health: Option<Value>,
    pub status: Option<Value>,
    pub metrics: Option<Value>,
    pub cloud_mode: bool,
    pub cloud_model: String,
}

pub struct EngineManager {
    pub child: Option<Child>,
    pub active_config: Option<PathBuf>,
    pub active_port: u16,
    pub cloud: Option<CloudConfig>,
}

impl Default for EngineManager {
    fn default() -> Self {
        Self {
            child: None,
            active_config: None,
            active_port: 8080,
            cloud: None,
        }
    }
}

/// Join a base URL with an API path, avoiding a duplicated `/v1`
/// prefix when the user already included it in the cloud API address.
pub fn api_url(base: &str, path: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with("/v1") && path.starts_with("/v1/") {
        format!("{}{}", b, &path[3..])
    } else {
        format!("{}{}", b, path)
    }
}

impl EngineManager {
    pub fn base_url(&self) -> String {
        if let Some(c) = self.cloud.as_ref() {
            let u = c.base_url.trim_end_matches('/');
            if !u.is_empty() {
                return u.to_string();
            }
        }
        format!("http://127.0.0.1:{}", self.active_port)
    }

    /// Returns the Authorization header value when cloud API mode is active.
    pub fn cloud_auth_header(&self) -> Option<String> {
        let c = self.cloud.as_ref()?;
        let key = c.api_key.trim();
        if key.is_empty() {
            return None;
        }
        Some(format!("Bearer {key}"))
    }

    /// True when cloud API mode is active and usable.
    pub fn cloud_active(&self) -> bool {
        self.cloud.as_ref().is_some_and(|c| !c.base_url.trim().is_empty())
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
            return Err("已有受管的模型引擎正在运行，请先停止后再启动。".into());
        }
        if is_local_port_open(port) {
            return Err(format!(
                "端口 {port} 已被占用（可能已有模型服务或其他程序在运行），请先停止旧服务或更换端口。"
            ));
        }
        if !config_path.exists() {
            return Err(format!("Config JSON not found: {}", config_path.display()));
        }

        let (python, server_py, cwd, kind) = resolve_engine_launch(config_path)?;
        if !python.exists() {
            return Err(format!("{kind} Python not found: {}", python.display()));
        }
        if !server_py.exists() {
            return Err(format!("{kind} server.py not found: {}", server_py.display()));
        }

        let log_file = config_path.with_file_name("personal-engine-server.log");
        if let Ok(meta) = std::fs::metadata(&log_file) {
            if meta.len() > 0 {
                let prev_log = config_path.with_file_name("personal-engine-server.prev.log");
                let _ = std::fs::rename(&log_file, &prev_log);
            }
        }
        let stdout_file = File::create(&log_file)
            .map_err(|e| format!("Failed to create server log {}: {e}", log_file.display()))?;
        let stderr_file = stdout_file
            .try_clone()
            .map_err(|e| format!("Failed to clone log handle: {e}"))?;

        let mut cmd = Command::new(&python);
        cmd.arg(&server_py)
            .arg("--engine")
            .arg("strata")
            .arg("--config")
            .arg(config_path)
            .arg("--port")
            .arg(port.to_string())
            .current_dir(&cwd)
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file));

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start {kind} server.py: {e}"))?;
        let pid = child.id();
        self.child = Some(child);
        self.active_config = Some(config_path.to_path_buf());
        self.active_port = port;
        Ok(pid)
    }

    pub fn stop_server(&mut self) -> bool {
        if let Some(mut child) = self.child.take() {
            let pid = child.id();
            // Try gentle termination first before forcing the entire process tree down.
            #[cfg(windows)]
            {
                let mut soft = Command::new("taskkill");
                soft.args(["/PID", &pid.to_string()]);
                soft.creation_flags(CREATE_NO_WINDOW);
                let _ = soft.stdout(Stdio::null()).stderr(Stdio::null()).status();
            }
            let deadline = Instant::now() + Duration::from_millis(1500);
            let mut exited = false;
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    exited = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if !exited {
                crate::tools::kill_pid_tree(pid);
                let _ = child.kill();
                let _ = child.wait();
            }
            return true;
        }
        false
    }
}

pub async fn fetch_json(url: &str) -> Option<Value> {
    let client = shared_http_client().ok()?;
    let resp = client
        .get(url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .ok()?;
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
    disk_write_total_mb: f64,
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
    hist_prefill_tok_s: VecDeque<f64>,
}

impl Default for MonitorCollector {
    fn default() -> Self {
        let cpu_name = std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_else(|_| "CPU".into());
        let cpu_threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        Self {
            prev_cpu: None,
            last_sample: None,
            energy_wh: 0.0,
            disk_write_total_mb: 0.0,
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
            hist_prefill_tok_s: VecDeque::with_capacity(60),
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
        let latest_req = m
            .and_then(|v| v.get("requests"))
            .and_then(|v| v.as_array())
            .and_then(|a| a.first());
        let (prefill_tok_s, prefill_is_live) = compute_prefill_tok_s(live, latest_req);
        let prefill_req_time = latest_req.and_then(|r| r.get("time")).cloned().unwrap_or(Value::Null);

        if dt_h > 0.0 && power > 0.0 {
            self.energy_wh += power * dt_h;
        }
        if dt_h > 0.0 {
            self.disk_write_total_mb += disk_write * dt_h * 3600.0;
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
        push_series(&mut self.hist_prefill_tok_s, prefill_tok_s);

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
            "prefill": {
                "tok_s": prefill_tok_s,
                "is_live": prefill_is_live,
                "req_time": prefill_req_time,
            },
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
                "disk_write_total_mb": (self.disk_write_total_mb * 10.0).round() / 10.0,
                "cost_rmb": (cost_rmb * 100.0).round() / 100.0,
            },
            "history": {
                "tok_s": arr_or("tok_s", &self.hist_tok_s),
                "prefill_tok_s": json!(self.hist_prefill_tok_s.iter().copied().collect::<Vec<f64>>()),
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

/// Compute effective prefill rate (fresh non-cached tokens / sec).
/// Prioritizes live metrics during active `reading` state so a completed
/// `requests[0]` never masks an in-progress prefill, and never mixes
/// `prompt_tokens` / `reused` across different requests.
fn compute_prefill_tok_s(live: Option<&Value>, latest_req: Option<&Value>) -> (f64, bool) {
    let live_rate = |l: &Value| -> Option<f64> {
        for key in ["prefill_tok_s", "prompt_tok_s", "prompt_per_second"] {
            if let Some(v) = l.get(key).and_then(|x| x.as_f64()).filter(|&v| v > 0.0) {
                return Some(v);
            }
        }
        None
    };
    let live_scaled_mean = |l: &Value| -> Option<f64> {
        let mean = l.get("prefill_tok_s_mean").and_then(|x| x.as_f64()).filter(|&v| v > 0.0)?;
        let total = l.get("prompt_tokens").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let reused = l.get("reused").and_then(|x| x.as_f64()).unwrap_or(0.0);
        if total > 0.0 {
            Some(mean * ((total - reused).max(0.0) / total))
        } else {
            Some(mean)
        }
    };
    let req_rate = |r: &Value| -> Option<f64> {
        let prompt_ms = r.get("prompt_ms").and_then(|x| x.as_f64()).filter(|&v| v > 0.0)?;
        let total = r.get("prompt_tokens").and_then(|x| x.as_f64()).filter(|&v| v > 0.0)?;
        let reused = r.get("reused").and_then(|x| x.as_f64()).unwrap_or(0.0);
        Some((total - reused).max(0.0) / (prompt_ms / 1000.0))
    };

    let state = live.and_then(|l| l.get("state")).and_then(|x| x.as_str()).unwrap_or("");
    if state == "reading" {
        if let Some(l) = live {
            if let Some(v) = live_rate(l).or_else(|| live_scaled_mean(l)) {
                return (v, true);
            }
        }
    }
    if let Some(r) = latest_req {
        if let Some(v) = req_rate(r) {
            return (v, false);
        }
    }
    if let Some(l) = live {
        if let Some(v) = live_rate(l).or_else(|| live_scaled_mean(l)) {
            return (v, state == "reading");
        }
    }
    (0.0, false)
}

pub async fn collect_monitor_snapshot(
    collector: &tokio::sync::Mutex<MonitorCollector>,
    url: &str,
    all_requests: bool,
    electricity_price: f64,
) -> Value {
    let metrics_url = if all_requests {
        format!("{url}/metrics?requests=all")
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

#[cfg(test)]
mod prefill_tests {
    use super::*;

    #[test]
    fn reading_state_prefers_live_over_stale_request() {
        let live = json!({ "state": "reading", "prefill_tok_s": 880.0, "prompt_tokens": 1000, "reused": 200 });
        let req = json!({ "prompt_tokens": 2000, "reused": 1000, "prompt_ms": 2364.0 });
        let (rate, is_live) = compute_prefill_tok_s(Some(&live), Some(&req));
        assert!(is_live);
        assert!((rate - 880.0).abs() < 1e-6);
    }

    #[test]
    fn completed_request_does_not_mix_live_reused() {
        let live = json!({ "state": "generating", "reused": 9999 });
        let req = json!({ "prompt_tokens": 1000, "prompt_ms": 2000.0 });
        let (rate, is_live) = compute_prefill_tok_s(Some(&live), Some(&req));
        assert!(!is_live);
        assert!((rate - 500.0).abs() < 1e-6);
    }
}
