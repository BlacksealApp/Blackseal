(function () {
  const root = document.documentElement;
  const read = (key: string) => localStorage.getItem(key);
  const theme = read("theme") || "auto";
  const dark = theme === "dark" || (theme === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
  for (const name of ["motion", "transparency", "textSize", "accent"]) {
    const value = read(name);
    if (value) root.dataset[name] = value;
  }
  const css = read("accentCss");
  if (root.dataset.accent !== "custom" || !css) return;
  const tag = document.createElement("style");
  tag.id = "accent-css";
  tag.textContent = css;
  document.head.append(tag);
})();
