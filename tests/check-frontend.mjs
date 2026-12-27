import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");

const frontendJs = fs.readdirSync(path.join(root, "frontend/js")).filter((f) => f.endsWith(".js")).sort();
assert.ok(frontendJs.length >= 13, `Expected 13 frontend JS modules, found ${frontendJs.length}`);

for (const rel of [
  "package.json",
  "frontend/index.html",
  "frontend/style.css",
  ...frontendJs.map((f) => `frontend/js/${f}`),
  "src-tauri/Cargo.toml",
  "src-tauri/build.rs",
  "src-tauri/tauri.conf.json",
  "src-tauri/capabilities/default.json",
  "src-tauri/icons/32x32.png",
  "src-tauri/icons/128x128.png",
  "src-tauri/icons/icon.ico",
  "src-tauri/src/main.rs",
  "src-tauri/src/lib.rs",
  "src-tauri/src/browser.rs",
  "src-tauri/src/config_store.rs",
  "src-tauri/src/runtime.rs",
  "src-tauri/src/tools.rs",
  "src-tauri/src/plugins.rs",
  "src-tauri/src/chat.rs",
  "src-tauri/src/serving.rs",
  "src-tauri/src/updater.rs",
]) {
  assert.ok(fs.existsSync(path.join(root, rel)), `Missing required file: ${rel}`);
}

const tauriConf = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"));
assert.equal(tauriConf.app.withGlobalTauri, true);
assert.deepEqual(tauriConf.bundle.targets, ["nsis", "msi"]);

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
assert.ok(pkg.devDependencies["@tauri-apps/cli"]);

for (const f of frontendJs) {
  execFileSync(process.execPath, ["--check", path.join(root, "frontend/js", f)], { stdio: "inherit" });
}
console.log("All Tauri v2 project structure, config, icons, and frontend JS checks passed.");
