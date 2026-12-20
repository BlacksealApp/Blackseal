const fs = require("node:fs"),
  path = require("node:path"),
  { createHash, randomUUID } = require("node:crypto");

const COMPONENTS = Object.freeze({
  usage: { selector: ".usage", file: "ui/js/views/usage.js", anchor: 'page("usage",', styles: "ui/css/screens.css" },
  sidebar: { selector: ".sidebar", file: "ui/js/views/sidebar.js", anchor: "export function showSidebar(", styles: "ui/css/sidebar.css" },
  toolbar: { selector: ".toolbar", file: "ui/js/views/toolbar.js", anchor: 'region(".toolbar",', styles: "ui/css/base.css" },
  inspector: { selector: ".inspector", file: "ui/js/views/inspector.js", anchor: 'region(".inspector",', styles: "ui/css/base.css" },
});
const STYLES = Object.freeze(["display", "position", "width", "height", "padding-top", "padding-right", "padding-bottom", "padding-left", "margin-top", "margin-right", "margin-bottom", "margin-left", "gap", "font-size", "line-height", "border-radius", "box-sizing", "overflow-x", "overflow-y", "align-items", "justify-content"]);
const TTL = 60000;
const KEYWORDS = new Set("auto none normal block inline inline-block flex inline-flex grid inline-grid contents flow-root static relative absolute fixed sticky border-box content-box visible hidden clip scroll start end center stretch baseline flex-start flex-end space-between space-around space-evenly safe unsafe left right max-content min-content fit-content".split(" "));

function sources(base) {
  let styles = [];
  try {
    const html = fs.readFileSync(path.join(base, "ui/index.html"), "utf8");
    styles = [...html.matchAll(/href="(css\/[a-z-]+\.css)"/g)].map((match) => "ui/" + match[1]);
  } catch {}
  const files = [...new Set(Object.values(COMPONENTS).flatMap((x) => [x.file, x.styles]).concat(styles, "ui/css/tokens.css", "ui/index.html", "ui/js/start.js", "ui/js/app.js"))].sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    try { hash.update(fs.readFileSync(path.join(base, file))); } catch { hash.update("missing"); }
  }
  return hash.digest("hex");
}
function sanitize(value) {
  if (!value || !Object.hasOwn(COMPONENTS, value.component)) throw Error("Choose a supported layout component.");
  const bounds = {};
  for (const key of ["x", "y", "width", "height"]) {
    const n = value.bounds?.[key];
    if (!Number.isFinite(n) || n < 0 || n > 30000) throw Error("Invalid component bounds.");
    bounds[key] = Math.round(n * 100) / 100;
  }
  if (!bounds.width || !bounds.height) throw Error("Component is hidden.");
  const styles = {};
  for (const key of STYLES) {
    const v = value.styles?.[key];
    if (typeof v === "string" && /^(?:-?\d+(?:\.\d+)?(?:px|%|em|rem)?|[a-z-]+)(?:\s+(?:-?\d+(?:\.\d+)?(?:px|%|em|rem)?|[a-z-]+)){0,3}$/.test(v) && v.length < 80 && v.split(/\s+/).every((part) => KEYWORDS.has(part) || /^-?\d+(?:\.\d+)?(?:px|%|em|rem)?$/.test(part))) styles[key] = v;
  }
  return { component: value.component, bounds, styles };
}
function resolve(base, packet, now = Date.now()) {
  if (typeof packet?.revision !== "string" || !/^[a-f0-9]{64}$/.test(packet.revision)) throw Error("Invalid build revision.");
  if (!packet || typeof packet.id !== "string" || !/^[\da-f-]{36}$/.test(packet.id) || !Number.isFinite(packet.expires) || packet.expires <= now || packet.expires > now + TTL) throw Error("Selection expired. Select the component again.");
  const clean = sanitize(packet.value), def = COMPONENTS[clean.component];
  const revision = sources(base), mismatch = packet.revision !== revision;
  let source = null;
  if (!mismatch) {
    try {
      const text = fs.readFileSync(path.join(base, def.file), "utf8"), offset = def.anchor ? text.indexOf(def.anchor) : -1;
      source = { file: def.file, line: offset < 0 ? null : text.slice(0, offset).split("\n").length, styles: def.styles, mapping: offset < 0 ? "module" : "component registration" };
    } catch {}
  }
  return { selection: packet.id, expires: packet.expires, ...clean, buildRevision: packet.revision, sourceRevision: revision, revisionScope: "component modules, navigation and application styles", mismatch, source, state: {}, errors: [], redacted: ["text", "attributes", "form values", "chat content", "credentials", "unrelated state", "errors"], capture: { enabled: false, reason: "Requires authorized test-build verification and a separate preview and explicit share." } };
}
function selections({ base, enabled = false, allowChartPreview = false, now = Date.now }) {
  let selected = null;
  const revision = enabled ? sources(base) : null;
  function allowed() { if (!enabled) throw Error("Component inspection is disabled."); }
  return {
    config() { return { enabled, capture: enabled && allowChartPreview, revision, components: COMPONENTS, styles: STYLES }; },
    clear() { selected = null; },
    select(value) {
      allowed();
      selected = { id: randomUUID(), expires: now() + TTL, revision, value: sanitize(value) };
      return { id: selected.id, expires: selected.expires };
    },
    get(id) {
      allowed();
      if (!selected || selected.id !== id || selected.expires <= now()) {
        selected = null;
        throw Error("Selection expired. Select the component again.");
      }
      return structuredClone(selected);
    },
    capture(request, contents) {
      if (!enabled || !allowChartPreview) throw Error("Region capture is disabled pending authorized test-build verification.");
      const { value, revision } = this.get(request?.id);
      if (value.component !== "usage" || sources(base) !== revision) throw Error("Only the matching Usage chart can be previewed.");
      const rect = sanitize({ component: "usage", bounds: request.bounds }).bounds;
      const { x, y, width, height } = value.bounds;
      if (rect.x < x || rect.y < y || rect.x + rect.width > x + width || rect.y + rect.height > y + height ||
        rect.width > 1600 || rect.height > 500 || Object.values(rect).some(n => !Number.isInteger(n)) ||
        contents.getZoomFactor() !== 1) throw Error("Invalid chart region.");
      return contents.capturePage(rect).then(image => {
        this.get(request.id);
        if (image.isEmpty()) throw Error("Empty preview.");
        const data = image.toPNG();
        if (data.length > 3000000) throw Error("Preview too large.");
        return "data:image/png;base64," + data.toString("base64");
      });
    },
  };
}
function endpoint({ window, client, store }) {
  return async (event, action, value) => {
    const win = window();
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw Error("Unknown window.");
    if (action === "config") return store.config();
    if (action === "clear") return store.clear();
    if (action === "select") return store.select(value);
    if (action === "capture") {
      if (!store.config().capture) throw Error("Region capture is disabled.");
      if (!client()) throw Error("Inspection unavailable.");
      const report = await client().call("inspectComponent", { packet: store.get(value?.id) });
      if (report.mismatch) throw Error("Source changed.");
      return store.capture(value, win.webContents);
    }
    if (action !== "resolve" || !client()) throw Error("Inspection unavailable.");
    return client().call("inspectComponent", { packet: store.get(value) });
  };
}
module.exports = { COMPONENTS, STYLES, TTL, sources, sanitize, resolve, selections, endpoint };
