# Strata Desktop Lite (Tauri v2)

基于 **Tauri v2** 构建的独立桌面客户端：保留 Strata Desktop 风格（本地模型管理、参数面板、多会话对话、内置 Coding Harness、状态监控与日志），**完全移除模型下载功能**，并加入**按需启用、省 Token 的插件系统**以及**配置只读保护**。

## 目录结构

- `frontend/`：Strata 风格桌面界面（`index.html`、`style.css`、`js/` 模块化脚本）
- `src-tauri/`：Tauri v2 Rust 后端
  - `src/config_store.rs`：扫描本地 `Strata\install\*.json`（只读启动；仅在手动点“显式保存参数”时才写入）
  - `src/runtime.rs`：直接拉起/停止 `serve/server.py`，绝不调用 `setup.py` 或 `profile use-config`
  - `src/tools.rs`：精简 Coding Harness 工具（`list_dir`、`read_file`、`write_file`、`edit_file`、`search_text`、`run_command`、`fetch_url`）
  - `src/plugins.rs`：插件系统（扫描 `%APPDATA%\StrataDesktopLite\plugins\`，支持 `.zip` 导入、模板生成、开关按需启用，**未启用的插件工具不进请求，0 Token 开销**）
  - `src/chat.rs`：流式 `/v1/chat/completions` 与多步工具调用循环
- `src-tauri/tauri.conf.json`：配置输出 Windows `nsis`（`Setup.exe`）与 `msi` 安装包

## 打包生成可分享安装包（Windows）

由于本机目前尚未安装 Rust 与 Visual Studio C++ 构建工具链，打包前只需一次准备：

1. 安装 **Visual Studio Build Tools**（勾选“使用 C++ 的桌面开发” / MSVC + Windows SDK）。
2. 安装 **Rust（rustup）**：从 https://rustup.rs/ 下载运行 `rustup-init.exe`。
3. 在本目录打开终端执行：
   ```powershell
   npm install
   npm run build
   ```
4. 打包完成后，可直接分享的安装包会生成在：
   - `src-tauri\target\release\bundle\nsis\Strata Desktop Lite_0.1.0_x64-setup.exe`
   - `src-tauri\target\release\bundle\msi\Strata Desktop Lite_0.1.0_x64_en-US.msi`
