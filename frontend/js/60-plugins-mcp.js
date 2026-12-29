// Personal Harness — plugins list, MCP server management
import { $, appConfirm, appState, esc, invoke, patchState, runRefresh, toast, uiIcon } from "./00-core.js";
import { autoResizePrompt } from "./40-nav-composer.js";

  // ---- Plugins 3-Tab Switcher & Creation Modals ----
  function switchPluginTab(tab) {
    document.querySelectorAll("#plugin-tabs [data-pl-tab]").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.plTab === tab);
    });
    document.querySelectorAll("#view-plugins [data-pl-panel]").forEach((p) => {
      const show = p.dataset.plPanel === tab;
      p.hidden = !show;
      p.classList.toggle("is-active", show);
    });
  }
  document.querySelectorAll("#plugin-tabs [data-pl-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchPluginTab(btn.dataset.plTab));
  });
  const wirePluginModal = (openBtnId, modalId) => {
    const modal = $(modalId);
    if (!modal) return;
    $(openBtnId)?.addEventListener("click", () => { modal.hidden = false; });
    modal.addEventListener("click", (e) => { if (e.target === modal) modal.hidden = true; });
    modal.querySelectorAll(`[data-close-modal="${modalId}"]`).forEach((b) => {
      b.addEventListener("click", () => { modal.hidden = true; });
    });
  };
  wirePluginModal("plugin-new-modal-btn", "new-plugin-modal");
  wirePluginModal("mcp-new-modal-btn", "new-mcp-modal");
  $("plugin-create-btn")?.addEventListener("click", () => {
    setTimeout(() => { if ($("new-plugin-modal")) $("new-plugin-modal").hidden = true; }, 120);
  });

  $("builtin-tools-toggle")?.addEventListener("click", () => {
    switchPluginTab("builtin");
  });

  export function renderPlugins() {
    const builtinList = $("builtin-plugin-list");
    const customList = $("custom-plugin-list");
    const enabledCount = appState.plugins.filter((p) => p.manifest.enabled).length;
    $("plugin-count-badge").textContent = String(enabledCount);

    const builtins = appState.plugins.filter((p) => p.manifest.id.startsWith("ph-"));
    const customs = appState.plugins.filter((p) => !p.manifest.id.startsWith("ph-"));
    const enabledBuiltins = builtins.filter((p) => p.manifest.enabled).length;
    $("builtin-tools-badge").textContent = `${enabledBuiltins} / ${builtins.length}`;

    const snippets = [];
    const buildItemRow = (p, showMetaIds) => {
      const m = p.manifest;
      if (m.enabled && Array.isArray(m.snippets)) snippets.push(...m.snippets);
      const row = document.createElement("div");
      row.className = `plugin-item${m.enabled ? " is-enabled" : ""}`;
      const subTitle = showMetaIds
        ? `<span class="plugin-item__ver">${esc(m.id)} · v${esc(m.version)}</span>`
        : "";
      const deleteBtn = showMetaIds
        ? `<button class="icon-btn icon-btn--xs plugin-item__del" data-plugin-del="${esc(m.id)}" data-plugin-name="${esc(m.name)}" type="button" title="删除插件">${uiIcon("x", "ui-ico--xs")}</button>`
        : "";
      row.innerHTML = `
        <div class="plugin-item__body">
          <div class="plugin-item__head">
            <span class="plugin-item__dot" aria-hidden="true"></span>
            <div class="plugin-item__title">${esc(m.name)}</div>
            ${subTitle}
          </div>
          <div class="plugin-item__meta">${esc(m.description || "无描述")}</div>
        </div>
        <div class="plugin-item__ops">
          ${deleteBtn}
          <label class="ui-switch" title="${m.enabled ? "点击停用" : "点击启用"}">
            <input type="checkbox" ${m.enabled ? "checked" : ""}>
            <span class="ui-switch__track"></span>
          </label>
        </div>`;
      row.querySelector("input").addEventListener("change", async (e) => {
        patchState({ plugins: await invoke("set_plugin_enabled", { id: m.id, enabled: e.target.checked }) });
        renderPlugins();
      });
      const delBtn = row.querySelector("[data-plugin-del]");
      if (delBtn) {
        delBtn.addEventListener("click", async () => {
          const confirmed = await appConfirm({
            title: "确认删除插件",
            msg: `确定要删除插件「${delBtn.dataset.pluginName}」吗？其插件目录将从磁盘移除，此操作不可恢复。`,
            okText: "删除",
            danger: true,
          });
          if (!confirmed) return;
          try {
            patchState({ plugins: await invoke("delete_plugin", { id: delBtn.dataset.pluginDel }) });
            renderPlugins();
          } catch (err) { toast(String(err)); }
        });
      }
      return row;
    };

    builtinList.innerHTML = "";
    builtins.forEach((p) => builtinList.append(buildItemRow(p, false)));

    customList.innerHTML = customs.length ? "" : `<div class="muted" style="padding:4px 2px;">暂无自定义扩展插件，可通过右上角“导入 .zip 插件”或在下方新建模板添加。</div>`;
    customs.forEach((p) => customList.append(buildItemRow(p, true)));

    const bar = $("snippet-bar");
    if (snippets.length) {
      bar.hidden = false;
      bar.innerHTML = snippets.map((s) => `<button class="snippet-chip" type="button" data-prompt="${esc(s.prompt)}">${esc(s.label)}</button>`).join("");
    } else {
      bar.hidden = true;
      bar.innerHTML = "";
    }
  }

  $("snippet-bar").addEventListener("click", (e) => {
    const btn = e.target.closest(".snippet-chip");
    if (!btn) return;
    $("prompt-input").value = btn.dataset.prompt || "";
    autoResizePrompt();
    $("prompt-input").focus();
  });

  // ---- MCP servers (tool extensions) ----
  $("mcp-new-kind").addEventListener("change", () => {
    const http = $("mcp-new-kind").value === "http";
    $("mcp-field-command").hidden = http;
    $("mcp-field-url").hidden = !http;
  });

  export async function refreshMcpList() {
    try {
      patchState({ mcpServers: await invoke("get_mcp_servers") });
    } catch (e) { /* keep previous list */ }
    renderMcpServers();
  }

  export function renderMcpServers() {
    const list = $("mcp-server-list");
    if (!list) return;
    const servers = appState.mcpServers || [];
    $("mcp-count-badge").textContent = String(servers.filter((s) => s.enabled).length);
    list.innerHTML = "";
    if (!servers.length) {
      list.innerHTML = `<div class="muted" style="padding:4px 2px;">还没有 MCP 服务器。示例（stdio）：命令 npx，参数 -y @modelcontextprotocol/server-filesystem E:\\AI-work。</div>`;
      return;
    }
    servers.forEach((s) => {
      const row = document.createElement("div");
      row.className = `plugin-item mcp-item${s.connected ? " is-enabled" : ""}${s.last_error ? " has-error" : ""}`;
      const status = s.connected
        ? `<span class="mcp-status is-on">已连接</span>`
        : `<span class="mcp-status">未连接</span>`;
      const endpoint = s.kind === "http" ? (s.url || "") : `${s.command || ""} ${(s.args || []).join(" ")}`.trim();
      const pills = [
        `<span class="mcp-pill">${esc((s.kind || "stdio").toUpperCase())}</span>`,
        `<span class="mcp-pill">${s.tool_count || 0} 工具</span>`,
        s.instructions ? `<span class="mcp-pill">含指令</span>` : "",
        Object.keys(s.env || {}).length ? `<span class="mcp-pill">env: ${Object.keys(s.env).length}</span>` : "",
      ].filter(Boolean).join("");
      const toolNames = (s.tool_names || []).slice(0, 10).map((t) => `<code class="mcp-tool-tag">${esc(t)}</code>`).join("");
      const toolsLine = toolNames ? `<div class="mcp-tool-tags">${toolNames}${(s.tool_names || []).length > 10 ? `<span class="muted">+${(s.tool_names || []).length - 10}</span>` : ""}</div>` : "";
      const errLine = s.last_error ? `<div class="mcp-err-bar">${esc(s.last_error)}</div>` : "";
      row.innerHTML = `
        <div class="plugin-item__body">
          <div class="plugin-item__head">
            <span class="plugin-item__dot" aria-hidden="true"></span>
            <div class="plugin-item__title">${esc(s.name || s.id)}</div>
            <span class="plugin-item__ver">${esc(s.id)}</span>
            ${status}
          </div>
          <div class="plugin-item__meta mcp-endpoint">${esc(endpoint || "-")}</div>
          <div class="mcp-pill-row">${pills}</div>
          ${toolsLine}${errLine}
        </div>
        <div class="plugin-item__ops">
          <button class="st-btn st-btn--xs" data-mcp-refresh="${esc(s.id)}" type="button">重连</button>
          <button class="icon-btn icon-btn--xs plugin-item__del" data-mcp-remove="${esc(s.id)}" type="button" title="删除服务器">${uiIcon("x", "ui-ico--xs")}</button>
          <label class="ui-switch" title="${s.enabled ? "点击停用" : "点击启用"}">
            <input type="checkbox" ${s.enabled ? "checked" : ""} data-mcp-toggle="${esc(s.id)}">
            <span class="ui-switch__track"></span>
          </label>
        </div>`;
      list.append(row);
    });
  }

  $("mcp-server-list").addEventListener("click", async (e) => {
    const r = e.target.closest("[data-mcp-refresh]");
    const d = e.target.closest("[data-mcp-remove]");
    try {
      if (r) {
        r.disabled = true;
        r.textContent = "连接中…";
        try {
          await invoke("refresh_mcp_server", { id: r.dataset.mcpRefresh });
        } catch (err) {
          toast("重连失败: " + err);
        }
      } else if (d) {
        const confirmed = await appConfirm({
          title: "确认删除",
          msg: `确定要删除 MCP 服务器「${d.dataset.mcpRemove}」吗？其工具将从助手中移除。`,
          okText: "删除",
          danger: true,
        });
        if (confirmed) {
          patchState({ mcpServers: await invoke("remove_mcp_server", { id: d.dataset.mcpRemove }) });
        }
      }
    } catch (err) {
      toast(String(err));
    }
    await refreshMcpList();
  });

  $("mcp-server-list").addEventListener("change", async (e) => {
    const chk = e.target.closest("[data-mcp-toggle]");
    if (!chk) return;
    try {
      patchState({ mcpServers: await invoke("toggle_mcp_server", { id: chk.dataset.mcpToggle, enabled: chk.checked }) });
    } catch (err) {
      toast(String(err));
      chk.checked = !chk.checked;
    }
    renderMcpServers();
  });

  $("mcp-refresh-all-btn").addEventListener("click", (e) => runRefresh(e.currentTarget, async () => {
    const enabled = (appState.mcpServers || []).filter((s) => s.enabled);
    for (const s of enabled) {
      try {
        await invoke("refresh_mcp_server", { id: s.id });
      } catch (e) { /* per-server errors shown in list */ }
    }
    await refreshMcpList();
  }));

  $("mcp-add-btn").addEventListener("click", async () => {
    const id = $("mcp-new-id").value.trim();
    if (!id) { toast("请填写服务器标识 (ID)"); return; }
    const kind = $("mcp-new-kind").value;
    const env = {};
    if (kind === "stdio") {
      $("mcp-new-env").value.split(/\r?\n/).forEach((line) => {
        const t = line.trim();
        if (!t) return;
        const i = t.indexOf("=");
        if (i <= 0) return;
        env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
      });
    }
    const server = {
      id,
      name: $("mcp-new-name").value.trim(),
      kind,
      enabled: true,
      command: kind === "stdio" ? $("mcp-new-command").value.trim() : "",
      args: kind === "stdio" ? $("mcp-new-args").value.trim().split(/\s+/).filter(Boolean) : [],
      env,
      headers: {},
      cwd: "",
      url: kind === "http" ? $("mcp-new-url").value.trim() : "",
    };
    try {
      patchState({ mcpServers: await invoke("add_mcp_server", { server }) });
      ["mcp-new-id", "mcp-new-name", "mcp-new-command", "mcp-new-url", "mcp-new-args", "mcp-new-env"].forEach((k) => { $(k).value = ""; });
      if ($("new-mcp-modal")) $("new-mcp-modal").hidden = true;
      switchPluginTab("mcp");
    } catch (err) {
      toast(String(err));
      await refreshMcpList();
    }
    renderMcpServers();
  });

