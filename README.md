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

## 云端 API 模式（OpenAI 兼容）

设置 → “本地模型”标签页底部新增 **云端 API** 配置卡片：

- **启用开关**：开启后所有对话（含侧边栏快速问答、子代理、上下文压缩）直连云端模型服务，无需启动本地引擎；关闭则恢复本地模型。
- **服务商配置**：可保存多个云端服务商，每个服务商独立保存名称、地址、密钥、上下文长度与模型列表，通过下拉框随时切换；支持新增与删除。
- **API 地址**：如 `https://api.deepseek.com/v1`（DeepSeek）、`https://dashscope.aliyuncs.com/compatible-mode/v1`（千问）。
- **API 密钥**：仅保存在本机 `%APPDATA%\StrataDesktopLite\settings.json`，请求自动携带 `Authorization: Bearer` 头。
- **可用模型**：每个服务商可保存多个模型 ID（多选标签），可手动添加，也可由“测试连接”自动拉取 `/models` 列表并合并。
- **当前使用模型**：从已勾选的模型中选择一个用于对话，切换即时生效。
- **上下文长度**：每个服务商单独设置，可选 32K / 128K / 256K / **1M**，用于上下文预算与自动压缩计算。
- **测试连接**：请求 `/models` 接口验证地址与密钥，并列出可用模型。

云端模式下会自动省略 Strata 私有请求字段（`reasoning_effort`、`chat_template_kwargs`、`top_k` 等），保证与云端 OpenAI 兼容接口互操作；本地“API 服务”网关也会把请求代理到云端并注入密钥。云端模式启用期间切换本地模型会被拒绝，需先关闭云端模式。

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
