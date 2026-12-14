# 会话工作总结与新对话交接文档

**生成时间**：2026-12-09  
**硬件与系统环境**：Windows 11｜RTX 3070 Ti（8 GB VRAM，架构 `sm_86`）｜31.8 GiB 系统内存  
**主力模型与部署目录**：`Qwen4-35B-A3B-UD-Q4_K_XL`（`E:\Strata\Models\qwen4-35b-a3b`）  
**Strata 运行时版本**：Strata v0.2.29 / Control `0.1.77`（`E:\strata-1\control`，引擎组件 `C:\Users\k3310\AppData\Local\Strata\components\shapes\q4_lite\engine\0.1.77-windows-x86_64-cuda-cuda13`）

---

## 一、本轮完成的核心工作

### 1. 评估 Strata PR #7983（`--kv nvfp4`）对本机模型的影响
* **结论：不建议为 `--kv nvfp4` 单独手动编译 PR #7983**。
* **原因**：
  * `strata-qwen4-35b-a3b-ud-q4_k_xl.json` 本身已经在使用 `--kv q4_0`，且该 GGUF 配置调用的是 `strata.exe`（非 `strata-q4-lite.exe`）。
  * `--kv q4_0`（Block-32 + Hadamard 旋转）与 `--kv nvfp4`（Block-16 E2M1 + UE4M3 缩放）的 KV 占用**完全相同，均为 576 B/行（5760 B/token）**，不会比 `q4_0` 多省显存。
  * RTX 3070 Ti（`sm_86`）没有 Blackwell 原生 FP4 Tensor Core，在 8 GB 显存下推理性能瓶颈主要在 MoE 专家从系统内存/SSD 流式读取，而非 KV 核运算。
  * 本机 Control `0.1.77` 的 `KV_CHOICES` 目前仅暴露 `int8`、`fp16`、`k8v4`、`fp8`、`q4_0`。

### 2. 确认 Strata v0.2.29 新版 MTP 与 DFlash2 资产已就绪
* **新版 MTP 草稿层（`mtp-rt`）**：
  * `E:\Strata\Models\qwen4-35b-a3b\mtp-rt\.strata-drafter-source.json` 已更新为 `"source": "qwen4-bf16:e45bb9529f2e6c3f4c2c91984926a3e1619f296d"`（`at: 2026-12-09T00:18:41`，对应 v0.2.29 / 1207 BF16 权重转换版，`dense.bin` 约 69 MB + `experts.bin` 约 855 MB，加载占约 913 MiB 显存）。
  * 旧版草稿层已备份在 `E:\Strata\Models\qwen4-35b-a3b\mtp-rt-q8_0.bak`（**用户备份，勿随意删除**）。
* **DFlash2 草稿模型**：
  * `E:\Strata\dflash2\qwen4-35b-a3b-dflash2.q4_0-selq4.pack`（约 222.7 MB）与 `draft_vocab.bin`（约 425 KB）已下载就绪，运行时显存约 405 MiB（比新版 `mtp-rt` 省约 508 MiB），并在 Qwen4 GGUF + `sm_86` 上具备更高加速比。
* **各模式逻辑梳理**：
  * `drafting` 支持 4 种模式：`mtp` / `dflash2` / `off`（保留 `--spec` 文本查找与后缀匹配）/ `auto`。
  * **关键约束**：`"mtp": true` 和 `"qwen4_mtp_mode": "on"` 在 `serve/qwen4_kind.py` 中是整个草稿系统的总闸；使用 `dflash2` 时**必须保持开启**，否则 `dflash2` 参数也会被一并剥离。

### 3. 更新 `strata-qwen4-custom.json` 为 DFlash2 模式
* 配置文件路径：`C:\Users\k3310\AppData\Local\Strata\install\strata-qwen4-custom.json`
* 已完成调整：
  * 将 `"drafting"` 切换为 **`"dflash2"`**。
  * 在 `args`、`args_written`、`user_args` 中移除了 MTP 专用的 `--spec-min-p 0.5`，改为 DFlash2 参数：**`--spec 6`**、**`--draft-conf 0.35`**、**`--draft-tap block-input`**（`--draft-model` 留空，由 Control 自动匹配本机 `.pack`）。
  * 将原指向不存在目录 `mtp-rt-iq4nl` 的 `"qwen4_mtp"` 修正为 **`E:\Strata\Models\qwen4-35b-a3b\mtp-rt`**，方便日后随时切回 `mtp`。
  * 保留了 `"mtp": true`、`"qwen4_mtp_mode": "on"`、`"qwen4_mtp_spec": 3` 作为后台/回退配置。
  * 新增 `"_drafting_notes"` 字段，在 JSON 中直接解释「当前生效的 DFlash2 参数」与「后台保留的 MTP 参数」。
* **显存余量提醒（供后续调优参考）**：
  * 该配置当前保留了 `--expert-cache 1350`、`--kv int8`、`--vram-reserve-mib 128`。若启用 `dflash2`（约 405 MiB）后在 8 GB 显存上出现显存吃紧或降速，可尝试将 `--expert-cache` 从 `1350` 降至 `960`（或 `auto`），或将 `--kv` 从 `int8` 改为 `q4_0` 并将 `--vram-reserve-mib` 调至 `512~700`。

### 4. 改造 Strata Desktop Lite 界面与保存逻辑，并重新编译部署
* 源码目录：`C:\Users\k3310\.gemini\antigravity\scratch\strata-desktop-lite`
* 已修改文件：
  1. `src-tauri/src/config_store.rs`：在 `EditableKnobs` 新增 `qwen4_mtp_path`、`dflash2_spec`、`dflash2_conf`、`dflash2_tap`、`dflash2_model`，更新 `extract_knobs` 与 `save_knobs_to_config`。保存 `dflash2` 时写入 `--spec` / `--draft-conf` / `--draft-tap` / `--draft-model` 并清理冲突的 `--spec-min-p`，同时保留根字段总闸与 MTP 备用值；切回 `mtp` 时清除 `--spec` / `--draft-*` 覆盖项。
  2. `frontend/index.html`：在第二组增加 `#draft-mode-banner`、带 `data-draft-group="mtp"` 的字段（`#k-mtp-spec`、`#k-spec-min-p`、`#k-qwen4-mtp`、`#k-batch-mtp`）以及带 `data-draft-group="dflash2"` 的字段（`#k-df2-spec`、`#k-df2-conf`、`#k-df2-tap`、`#k-df2-model`）。
  3. `frontend/style.css`：新增 `.draft-mode-banner` 与 `.mode-tag`（`--mtp` / `--df2` / `--auto` / `--off`）样式。
  4. `frontend/app.js`：新增 `updateDraftingModeUI()` 动态切换提示条与参数分组显隐，并在 `applyConfigToForm`、`filterModelParams`、`#cfg-save-btn` 保存提交中完成绑定。
* **构建与部署结果**：
  * 前端静态检查：`node tests/check-frontend.mjs` 通过。
  * Rust Release 编译（需加载 `E:\VSC++\VC\Auxiliary\Build\vcvars64.bat`）：`cargo build --release --manifest-path src-tauri/Cargo.toml` 编译成功，产物为 `src-tauri\target\release\strata-desktop-lite.exe`（`17,089,536` 字节）。
  * 桌面快捷方式实际指向路径：`E:\Local-AI\Strata Desktop Lite\strata-desktop-lite.exe`。已将旧版备份为 `E:\Local-AI\Strata Desktop Lite\strata-desktop-lite.exe.bak`，并覆盖部署新版 exe；用户已亲自启动并确认界面更新生效（`"有了有了"`）。

---

## 二、新对话可直接复用的背景事实与注意事项

1. **实际安装的软件位置**：桌面和开始菜单快捷方式指向 `E:\Local-AI\Strata Desktop Lite\strata-desktop-lite.exe`（独立可执行文件），修改源码编译 `release` 后需同步复制到该目录才能在桌面打开看到效果。
2. **Release 编译命令模板**（Windows PowerShell 下调用 MSVC）：
   ```powershell
   cmd.exe /c "call E:\VSC++\VC\Auxiliary\Build\vcvars64.bat && cargo build --release --manifest-path C:\Users\k3310\.gemini\antigravity\scratch\strata-desktop-lite\src-tauri\Cargo.toml"
   ```
3. **现存主要配置文件**：
   * `C:\Users\k3310\AppData\Local\Strata\install\strata-qwen4-custom.json`（已切为 `dflash2`）
   * `C:\Users\k3310\AppData\Local\Strata\install\strata-qwen4-35b-a3b-ud-q4_k_xl.json`
   * `C:\Users\k3310\AppData\Local\Strata\install\strata-qwen4-35b-a3b-ud-iq4_xs.json`
4. **后续可继续做的事（按需）**：
   * 在新版本中启动 `strata-qwen4-custom`，实测 `dflash2` 与 `mtp` / `off` 的 `tok/s` 及 8 GB VRAM 稳定性，微调 `--expert-cache`、`--kv`、`--draft-conf`。
   * 如需正式安装器，再执行 Tauri bundle 打包；目前单独替换 exe 已可用，旧版备份 `.bak` 建议先保留直至确认稳定。
