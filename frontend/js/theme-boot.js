try {
  const raw = localStorage.getItem("personal.harness.theme") || "light";
  const resolved = raw === "system"
    ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : raw;
  document.documentElement.dataset.theme = resolved;
} catch (e) {}
