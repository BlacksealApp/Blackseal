import { call } from "./store.js";
import { WINDOWS } from "./system.js";

const root = document.documentElement;
const reduced = matchMedia("(prefers-reduced-transparency: reduce)");
let wanted: boolean | undefined;
async function sync() {
  if (WINDOWS) {
    delete root.dataset.glass;
    call("glass", { on: false }).catch(() => {});
    return;
  }
  const on = !reduced.matches && root.dataset.transparency !== "reduce";
  if (on === wanted) return;
  wanted = on;
  if (!on) delete root.dataset.glass;
  const shown = await call("glass", { on }).catch(() => false);
  if (shown && wanted) root.dataset.glass = "native";
}
new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ["data-transparency"] });
reduced.addEventListener("change", sync);
call("theme", { mode: localStorage.getItem("theme") || "auto" }).catch(() => {});
sync();
