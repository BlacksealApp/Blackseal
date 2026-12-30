import { call, on } from "./store.js";
import { WINDOWS } from "./system.js";

const BUTTONS: [string, string, string][] = [
  ["minimize", "Minimize", `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10"/></svg>`],
  [
    "maximize",
    "Maximize",
    `<svg class="cap-max" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9"/></svg><svg class="cap-restore" viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 2.5V0.5h7v7H7.5"/><rect x="0.5" y="2.5" width="7" height="7"/></svg>`,
  ],
  ["close", "Close", `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9"/></svg>`],
];

if (WINDOWS) {
  const bar = document.createElement("div");
  bar.className = "caption";
  bar.innerHTML = BUTTONS.map(
    ([act, label, svg]) => `<button type="button" tabindex="-1" data-window="${act}" aria-label="${label}">${svg}</button>`,
  ).join("");
  const maxBtn = bar.querySelector<HTMLButtonElement>('[data-window="maximize"]');
  bar.addEventListener("click", (e) => {
    const act = (e.target as Element).closest<HTMLElement>("[data-window]")?.dataset.window;
    if (act) call("window", { act }).catch(() => {});
  });
  on("fullscreen", (full: boolean) => {
    bar.hidden = full;
  });
  on("maximized", (max: boolean) => {
    if (!maxBtn) return;
    maxBtn.dataset.maximized = String(!!max);
    maxBtn.setAttribute("aria-label", max ? "Restore" : "Maximize");
  });
  addEventListener("blur", () => document.documentElement.classList.add("away"));
  addEventListener("focus", () => document.documentElement.classList.remove("away"));
  document.body.append(bar);
}
