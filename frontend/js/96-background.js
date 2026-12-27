// Strata Desktop Lite — background image theme
import { $, appState, invoke, patchState, tauriDialog, toast } from "./00-core.js";

const BG_LAYER = () => $("bg-layer");
const BG_PREVIEW = () => $("bg-preview");
const BG_PREVIEW_IMG = () => $("bg-preview-img");
const BG_ADJUST_ROW = () => $("bg-adjust-row");

let _bgState = { dataUrl: "", opacity: 100, blur: 0, fit: "cover" };

export function getBgState() { return { ..._bgState }; }

export function applyBackground() {
  const layer = BG_LAYER();
  if (!layer) return;
  const s = appState.settings || {};
  const dataUrl = s.background_data_url || "";
  const opacity = Number(s.background_opacity ?? 100);
  const blur = Number(s.background_blur ?? 0);
  const fit = s.background_fit || "cover";

  _bgState = { dataUrl, opacity, blur, fit };

  if (!dataUrl) {
    layer.hidden = true;
    layer.style.backgroundImage = "";
    layer.style.filter = "";
    layer.style.opacity = "";
    document.body.classList.remove("has-bg");
    if (BG_PREVIEW()) BG_PREVIEW().hidden = true;
    if (BG_ADJUST_ROW()) BG_ADJUST_ROW().hidden = true;
    return;
  }

  layer.hidden = false;
  layer.style.backgroundImage = `url("${dataUrl}")`;
  layer.style.opacity = String(opacity / 100);
  layer.style.filter = blur > 0 ? `blur(${blur}px)` : "";
  document.body.classList.add("has-bg");

  const sizeMap = { cover: "cover", contain: "contain", stretch: "100% 100%", tile: "auto" };
  const repeatMap = { cover: "no-repeat", contain: "no-repeat", stretch: "no-repeat", tile: "repeat" };
  layer.style.backgroundSize = sizeMap[fit] || "cover";
  layer.style.backgroundRepeat = repeatMap[fit] || "no-repeat";

  // Update settings UI
  if (BG_PREVIEW()) {
    BG_PREVIEW().hidden = false;
    const img = BG_PREVIEW_IMG();
    if (img) img.src = dataUrl;
  }
  if (BG_ADJUST_ROW()) BG_ADJUST_ROW().hidden = false;

  const opSlider = $("bg-opacity");
  const opVal = $("bg-opacity-val");
  const blurSlider = $("bg-blur");
  const blurVal = $("bg-blur-val");
  const fitSel = $("bg-fit");
  if (opSlider) opSlider.value = String(opacity);
  if (opVal) opVal.textContent = `${opacity}%`;
  if (blurSlider) blurSlider.value = String(blur);
  if (blurVal) blurVal.textContent = `${blur} px`;
  if (fitSel) fitSel.value = fit;
}

export async function pickBackgroundImage() {
  if (!tauriDialog?.open) {
    // Fallback to file input if dialog unavailable
    const input = $("bg-file-input");
    if (input) input.click();
    return;
  }
  try {
    const picked = await tauriDialog.open({
      directory: false,
      multiple: false,
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"] }],
    });
    if (!picked) return;
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    await onBgFileSelected(path);
  } catch (err) {
    toast("选择图片失败: " + err);
  }
}

export async function onBgFileSelected(pathOrFile) {
  let filePath = typeof pathOrFile === "string" ? pathOrFile : pathOrFile?.path;
  if (!filePath) {
    toast("无法获取文件路径");
    return;
  }
  try {
    const result = await invoke("read_background_image", { path: filePath });
    if (!result || !result.data_url) {
      toast("无法读取图片");
      return;
    }
    patchState({
      settings: {
        ...appState.settings,
        background_path: result.path || filePath,
        background_data_url: result.data_url,
        background_name: result.name,
      },
    });
    applyBackground();
    await saveBgSettings();
    toast("背景已更新");
  } catch (err) {
    toast("导入背景失败: " + err);
  }
}

export async function clearBackground() {
  patchState({
    settings: {
      ...appState.settings,
      background_data_url: "",
      background_name: "",
      background_path: "",
    },
  });
  applyBackground();
  await saveBgSettings();
  toast("背景已清除");
}

async function saveBgSettings() {
  try {
    const s = appState.settings;
    await invoke("save_app_settings", {
      settings: {
        ...s,
        background_data_url: s.background_data_url || "",
        background_opacity: s.background_opacity ?? 100,
        background_blur: s.background_blur ?? 0,
        background_fit: s.background_fit || "cover",
      },
    });
  } catch (err) {
    // settings save is best-effort for bg
  }
}

export async function restoreBackground() {
  try {
    const res = await invoke("load_background_persisted");
    if (!res || !res.ok || !res.data_url) return;
    patchState({
      settings: {
        ...appState.settings,
        background_data_url: res.data_url,
        background_name: res.name || "",
        background_opacity: res.opacity ?? appState.settings?.background_opacity ?? 100,
        background_blur: res.blur ?? appState.settings?.background_blur ?? 0,
        background_fit: res.fit || appState.settings?.background_fit || "cover",
      },
    });
    applyBackground();
  } catch (e) {
    // restore is best-effort
  }
}

export function bindBackgroundControls() {
  const pickBtn = $("bg-pick-btn");
  const fileInput = $("bg-file-input");
  const clearBtn = $("bg-clear-btn");
  const opSlider = $("bg-opacity");
  const blurSlider = $("bg-blur");
  const fitSel = $("bg-fit");

  if (pickBtn) pickBtn.addEventListener("click", pickBackgroundImage);
  if (fileInput) {
    fileInput.addEventListener("change", (e) => {
      const f = e.target.files?.[0];
      if (f) onBgFileSelected(f);
    });
  }
  // Note: file input fallback uses file.path which may not work in all browsers;
  // primary path is tauriDialog.open() which returns absolute path string.
  if (clearBtn) clearBtn.addEventListener("click", clearBackground);

  if (opSlider) {
    opSlider.addEventListener("input", () => {
      const v = Number(opSlider.value);
      $("bg-opacity-val").textContent = `${v}%`;
      patchState({ settings: { ...appState.settings, background_opacity: v } });
      applyBackground();
    });
    opSlider.addEventListener("change", saveBgSettings);
  }
  if (blurSlider) {
    blurSlider.addEventListener("input", () => {
      const v = Number(blurSlider.value);
      $("bg-blur-val").textContent = `${v} px`;
      patchState({ settings: { ...appState.settings, background_blur: v } });
      applyBackground();
    });
    blurSlider.addEventListener("change", saveBgSettings);
  }
  if (fitSel) {
    fitSel.addEventListener("change", () => {
      patchState({ settings: { ...appState.settings, background_fit: fitSel.value } });
      applyBackground();
      saveBgSettings();
    });
  }
}