import { $, element, esc } from "../dom.js";
import { act } from "../app.js";
import { baseName } from "../format.js";
import { attempt } from "../overlay.js";
import { PROVIDERS, agent, call, on, resize, write } from "../store.js";
import { stateWord } from "../avatar.js";

const open = new Map();
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
function palette() {
  const dark = document.documentElement.dataset.theme === "dark";
  const base = { background: "rgba(0,0,0,0)", foreground: css("--term-fg") || (dark ? "#e8e6e1" : "#1d1d1f"), cursor: css("--accent") || "#2575fc", selectionBackground: dark ? "#ffffff30" : "#00000020" };
  return dark
    ? { ...base, black: "#37373d", brightBlack: "#929297", red: "#ff8a75", green: "#7fd49a", yellow: "#e6bd83", blue: "#95b6ea", magenta: "#c9afe8", cyan: "#8cc7c5", white: "#e8e6e1" }
    : { ...base, black: "#1d1d1f", brightBlack: "#6e6e73", red: "#b3261e", green: "#1a7f37", yellow: "#8a5a00", blue: "#1f5fbf", magenta: "#7b3fb5", cyan: "#0b7285", white: "#6e6e73", brightWhite: "#3a3a3c", brightYellow: "#8a5a00", brightGreen: "#1a7f37", brightBlue: "#1f5fbf", brightCyan: "#0b7285", brightRed: "#b3261e", brightMagenta: "#7b3fb5" };
}
export function mountTerminal(host, id) {
  const a = agent(id);
  const root = element(`<div class="term-wrap term-native"><div class="term-head term-native-bar"><span class="tn-left"><span class="tn-dot" style="background:${PROVIDERS[a.kind]?.color || "var(--prov-shell)"}"></span><b>${esc(a.command || PROVIDERS[a.kind]?.via || "Terminal")}</b><span class="tn-cwd">${esc(baseName(a.folder.path))}</span><span class="tn-osc"></span></span><span class="tn-right"></span></div><div class="term term-pty"></div></div>`);
  host.replaceChildren(root);
  const term = new window.Terminal({ fontFamily: css("--mono") || "ui-monospace, Menlo, monospace", fontSize: 12.5, lineHeight: 1.3, scrollback: 8000, cursorBlink: true, cursorStyle: "bar", allowTransparency: true, theme: palette() });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new window.WebLinksAddon.WebLinksAddon((_, url) => attempt(() => call("openLink", { url }))));
  term.open($(".term", root));
  term.onData((text) => write(id, text));
  const size = () => {
    if (!root.isConnected || !root.offsetWidth) return;
    fit.fit();
    resize(id, term.cols, term.rows);
  };
  const sized = new ResizeObserver(size);
  sized.observe($(".term", root));
  const themed = new MutationObserver(() => (term.options.theme = palette()));
  themed.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const view = { term, root, id, size };
  if (!open.has(id)) open.set(id, new Set());
  open.get(id).add(view);
  attempt(async () => {
    const { text, running } = await call("terminal", { id });
    if (text) term.write(text);
    view.running = running;
    head(view);
    if (running) term.focus();
  });
  requestAnimationFrame(size);
  return () => {
    sized.disconnect();
    themed.disconnect();
    open.get(id)?.delete(view);
    term.dispose();
    host.replaceChildren();
  };
}
function head(view) {
  const a = agent(view.id);
  if (!a) return;
  const chatting = a.running && !view.running;
  $(".tn-osc", view.root).textContent = view.running ? stateWord({ status: "working" }) : chatting ? "Working in the conversation" : "Not running";
  $(".tn-right", view.root).innerHTML = view.running
    ? `<button class="btn btn--pill" data-act="endTerminal" data-id="${view.id}">End Session</button>`
    : `<button class="btn btn--pill btn--primary" data-act="startTerminal" data-id="${view.id}"${chatting ? " disabled" : ""}>Start</button>`;
}
const each = (id, fn) => open.get(id)?.forEach(fn);
on("output", ({ agent: id, chunk }) => each(id, (v) => v.term.write(chunk)));
on("exit", ({ agent: id, exitCode }) =>
  each(id, (v) => {
    v.running = false;
    v.term.write("\r\n\x1b[2mSession ended" + (exitCode ? " with code " + exitCode : "") + ".\x1b[0m\r\n");
    head(v);
  }),
);
on("change", () => open.forEach((set) => set.forEach(head)));
act({
  startTerminal: async (t) => {
    const { id } = t.dataset,
      [view] = open.get(id) || [];
    if (!view) return;
    view.size();
    view.term.reset();
    view.running = true;
    head(view);
    try {
      await call("startTerminal", { id, cols: view.term.cols, rows: view.term.rows });
      view.term.focus();
    } catch (e) {
      view.running = false;
      head(view);
      throw e;
    }
  },
  endTerminal: (t) => call("stop", { id: t.dataset.id }),
});
