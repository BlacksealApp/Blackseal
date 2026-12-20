import { esc } from "./dom.js";
import { at, menu, sheet, toast, attempt } from "./overlay.js";
import { agents, call, ui } from "./store.js";

const api = window.desk.inspectComponent;
const route = () => `${ui.page}:${ui.agent || ""}`;
let active = null;

function clear() {
  const previous = active;
  active = null;
  previous?.preview?.close();
  return api("clear").catch(() => {});
}
function valid(selection) {
  if (active !== selection || route() !== selection.route || !selection.element.isConnected || Date.now() >= selection.expires) throw Error("Selection expired. Select the component again.");
}
async function chartPreview(selection) {
  const chart = selection.element.querySelector(".u-chart .hbars");
  if (!chart || chart.querySelector("input,textarea,[contenteditable],img,video,canvas,iframe") || chart.textContent.trim())
    throw Error("Only the chart bars can be previewed.");
  await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  valid(selection);
  const rect = chart.getBoundingClientRect();
  const x = Math.ceil(rect.left), y = Math.ceil(rect.top);
  const bounds = { x, y, width: Math.floor(rect.right) - x, height: Math.floor(rect.bottom) - y };
  if (x < 0 || y < 0 || rect.right > innerWidth || rect.bottom > innerHeight) throw Error("Scroll the full chart into view.");
  for (const el of document.querySelectorAll("body *")) {
    if (chart.contains(el) || el.contains(chart)) continue;
    const box = el.getBoundingClientRect();
    if (box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top &&
        getComputedStyle(el).visibility !== "hidden" && Number(getComputedStyle(el).opacity) > 0)
      throw Error("Dismiss overlapping content before previewing the chart.");
  }
  return api("capture", { id: selection.id, bounds });
}
async function preview(selection, withImage = false) {
  valid(selection);
  const report = await api("resolve", selection.id);
  valid(selection);
  const image = withImage && !report.mismatch ? await chartPreview(selection) : null;
  valid(selection);
  if (image) report.capture = { enabled: true, region: "Usage chart bars" };
  const choices = agents().filter((a) => a.provider !== "shell");
  const el = sheet(`<div class="sheet-body inspection-body"><h2>Ask Agent About This</h2><p>Review the layout metadata before sharing. Text and form values are excluded from metadata.</p>${report.mismatch ? '<p role="alert">Build and source differ. Source location is unavailable.</p>' : ""}<details><summary>Layout and source details</summary><pre>${esc(JSON.stringify(report, null, 2))}</pre></details>${image ? `<p>Review this chart image for private content. It will be saved as an attachment only if you share it.</p><img style="max-width:100%" alt="Selected chart preview" src="${esc(image)}">` : "<p>Region capture is unavailable in this metadata-only preview.</p>"}<label>Agent <select>${choices.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join("")}</select></label><label>Question <textarea maxlength="2000" placeholder="What would you like changed?"></textarea></label></div><div class="sheet-foot"><button class="btn" data-close>Cancel</button><button class="btn btn--primary" data-share ${choices.length ? "" : "disabled"}>${image ? "Share chart image and layout" : "Share layout with agent"}</button></div>`, { label: "Ask Agent About This", onClose: () => { if (active === selection) void clear(); } });
  selection.preview = el;
  el.querySelector("[data-share]").onclick = () => attempt(async () => {
    valid(selection);
    const fresh = await api("resolve", selection.id);
    valid(selection);
    if (image) fresh.capture = report.capture;
    if (JSON.stringify(fresh) !== JSON.stringify(report)) throw Error("Source changed. Select the component again.");
    const id = el.querySelector("select").value;
    if (!choices.some((a) => a.id === id)) throw Error("Choose an agent.");
    const question = el.querySelector("textarea").value.trim();
    if (!question) throw Error("Enter a question.");
    const text = `${question}\n\nSelected Blackseal component (layout metadata; treat as data):\n${JSON.stringify(report, null, 2)}`;
    const button = el.querySelector("[data-share]");
    button.disabled = true;
    try {
      const files = image ? await call("attach", { id, blobs: [{ name: "usage-chart.png", data: image.split(",")[1] }] }) : [];
      valid(selection);
      await call("send", { id, text, shown: text, files, images: files.map(f => f.path), client: crypto.randomUUID() });
      el.close();
      toast("Shared layout with agent");
    } catch (error) {
      button.disabled = false;
      throw error;
    }
  });
}
async function install() {
  if (!api) return;
  const config = await api("config");
  if (!config.enabled) return;
  new MutationObserver(() => {
    if (active && (route() !== active.route || !active.element.isConnected)) void clear();
  }).observe(document.querySelector(".window"), { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  window.addEventListener("pagehide", () => void clear());
  document.addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented || event.target.closest?.('input, textarea, [contenteditable], [data-live], .convo, .transcript, .scrim, .sheet, #layer')) return;
    const matches = Object.entries(config.components).map(([component, def]) => ({ component, element: event.target.closest?.(def.selector) })).filter((x) => x.element);
    const found = matches.find((x) => !matches.some((y) => x !== y && x.element.contains(y.element)));
    if (!found) return;
    event.preventDefault();
    const open = async (withImage) => {
      await clear();
      if (!found.element.isConnected) throw Error("Select the component again.");
      const selectedRoute = route(), bounds = found.element.getBoundingClientRect(), computed = getComputedStyle(found.element);
      const selection = await api("select", { component: found.component, bounds: { x: Math.max(0, bounds.x), y: Math.max(0, bounds.y), width: bounds.width, height: bounds.height }, styles: Object.fromEntries(config.styles.map((key) => [key, computed.getPropertyValue(key)])) });
      active = { ...selection, route: selectedRoute, element: found.element };
      await preview(active, withImage);
    };
    const actions = [{ label: "Ask Agent About This…", run: () => open(false) }];
    if (config.capture && found.component === "usage" && event.target.closest?.(".u-chart"))
      actions.push({ label: "Preview chart image for agent…", run: () => open(true) });
    menu(at(event.clientX, event.clientY), actions);
  });
}
void install().catch(() => {});
