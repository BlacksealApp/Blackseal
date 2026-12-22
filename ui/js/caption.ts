import { call, on } from "./store.js";
import { WINDOWS } from "./system.js";

const BUTTONS = [
  ["close", "Close", "M4.2 4.2 9.8 9.8M9.8 4.2 4.2 9.8"],
  ["minimize", "Minimize", "M3.4 7H10.6"],
  ["maximize", "Maximize or Restore", "M7 3.4V10.6M3.4 7H10.6"],
];
if (WINDOWS) {
  const bar = document.createElement("div");
  bar.className = "caption";
  bar.innerHTML = BUTTONS.map(
    ([act, label, path]) => `<button type="button" tabindex="-1" data-window="${act}" aria-label="${label}"><svg viewBox="0 0 14 14" aria-hidden="true"><path d="${path}"/></svg></button>`,
  ).join("");
  bar.addEventListener("click", (e) => {
    const act = (e.target as Element).closest<HTMLElement>("[data-window]")?.dataset.window;
    if (act) call("window", { act }).catch(() => {});
  });
  on("fullscreen", (full: boolean) => (bar.hidden = full));
  document.body.append(bar);
}
