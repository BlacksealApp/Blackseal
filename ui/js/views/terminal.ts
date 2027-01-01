import type { Terminal } from "@xterm/xterm";
import { WINDOWS } from "../system.js";
import { $, element, esc } from "../dom.js";
import { act } from "../app.js";
import { baseName } from "../format.js";
import { attempt } from "../overlay.js";
import { PROVIDERS, agent, call, on, resize, write } from "../store.js";
import { stateWord } from "../avatar.js";

interface View {
  term: Terminal;
  root: HTMLElement;
  id: string;
  size: () => void;
  ticket?: symbol;
  running?: boolean;
}
const REPAINT_MS = 60;
const open = new Map<string, Set<View>>();
const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const palette = { background: "#0b0e14", foreground: "#e4eaf5", cursor: "#95b6ea", selectionBackground: "#ffffff30", black: "#37373d", brightBlack: "#929297", red: "#ff8a75", green: "#7fd49a", yellow: "#e6bd83", blue: "#95b6ea", magenta: "#c9afe8", cyan: "#8cc7c5", white: "#e8e6e1" };
const PARTS = ["xterm/lib/xterm.js", "addon-fit/lib/addon-fit.js", "addon-web-links/lib/addon-web-links.js"];
let loading: Promise<unknown> | undefined;
const part = (file: string) =>
  new Promise((done, failed) => {
    const script = document.createElement("script");
    script.src = "../node_modules/@xterm/" + file;
    script.async = false;
    script.onload = done;
    script.onerror = () => {
      script.remove();
      loading = undefined;
      failed(Error("The terminal did not load. Open it again."));
    };
    document.head.append(script);
  });
export function mountTerminal(host: Element, id: string) {
  if (window.WebLinksAddon) return openTerminal(host, id);
  let close: (() => void) | undefined,
    closed = false;
  loading ??= Promise.all(PARTS.map(part));
  attempt(async () => {
    await loading;
    if (!closed && agent(id)) close = openTerminal(host, id);
  });
  return () => {
    closed = true;
    close?.();
  };
}
function openTerminal(host: Element, id: string) {
  const a = agent(id)!;
  const root = element(`<div class="term-wrap term-native"><div class="term-head term-native-bar"><span class="tn-left"><span class="tn-dot" style="background:${PROVIDERS[a.kind]?.color || "var(--prov-shell)"}"></span><b>${esc(a.command || PROVIDERS[a.kind]?.via || "Terminal")}</b><span class="tn-cwd">${esc(baseName(a.folder.path))}</span><span class="tn-osc"></span></span><span class="tn-right"></span></div><div class="term term-pty"></div></div>`);
  host.replaceChildren(root);
  const term = new window.Terminal({ fontFamily: css("--font-mono") || "ui-monospace, Menlo, monospace", fontSize: 12.5, lineHeight: 1.3, scrollback: 8000, cursorBlink: true, cursorStyle: "bar", allowTransparency: true, theme: palette });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new window.WebLinksAddon!.WebLinksAddon((_, url) => attempt(() => call("openLink", { url }))));
  term.open($(".term", root)!);
  if (WINDOWS)
    term.attachCustomKeyEventHandler((e) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey) return true;
      return !(e.code === "KeyV" || (e.code === "KeyC" && term.hasSelection()));
    });
  term.onData((text) => write(id, text));
  const size = () => {
    if (!root.isConnected || !root.offsetWidth) return;
    fit.fit();
    resize(id, term.cols, term.rows);
  };
  const sized = new ResizeObserver(() => requestAnimationFrame(size));
  sized.observe($(".term", root)!);
  const view: View = { term, root, id, size };
  if (!open.has(id)) open.set(id, new Set());
  open.get(id)!.add(view);
  size();
  attach(view);
  return () => {
    sized.disconnect();
    const views = open.get(id)!;
    views.delete(view);
    resize(id, term.cols, term.rows);
    if (!views.size) open.delete(id);
    term.dispose();
    host.replaceChildren();
  };
}
function attach(view: View) {
  const { id, term } = view;
  const ticket = Symbol();
  view.ticket = ticket;
  attempt(async () => {
    const { text, running } = await call<{ text?: string; running: boolean }>("terminal", { id });
    if (view.ticket !== ticket || !open.get(id)?.has(view)) return;
    term.reset();
    if (text) term.write(text);
    view.running = running;
    head(view);
    if (running) repaint(view, ticket);
    if (running && open.size === 1) term.focus();
  });
}
function repaint(view: View, ticket: symbol) {
  const { id, term } = view;
  resize(id, term.cols, term.rows - 1);
  setTimeout(() => {
    if (view.ticket === ticket) resize(id, term.cols, term.rows);
  }, REPAINT_MS);
}
on("ready", () => open.forEach((views) => views.forEach(attach)));
function head(view: View) {
  const a = agent(view.id);
  if (!a || view.running === undefined) return;
  const chatting = a.running && !view.running;
  $(".tn-osc", view.root)!.textContent = view.running ? stateWord({ status: "working" }) : chatting ? "Working in the conversation" : "Not running";
  $(".tn-right", view.root)!.innerHTML = view.running
    ? `<button class="btn btn--pill" data-act="endTerminal" data-id="${view.id}">End session</button>`
    : `<button class="btn btn--pill btn--primary" data-act="startTerminal" data-id="${view.id}"${chatting ? " disabled" : ""}>Start</button>`;
}
const each = (id: string, fn: (view: View) => unknown) => open.get(id)?.forEach(fn);
on("output", ({ agent: id, chunk }: { agent: string; chunk: string }) => each(id, (v) => v.term.write(chunk)));
on("exit", ({ agent: id, exitCode }: { agent: string; exitCode?: number }) =>
  each(id, (v) => {
    v.running = false;
    v.term.write("\r\n\x1b[2mSession ended" + (exitCode ? " with code " + exitCode : "") + ".\x1b[0m\r\n");
    head(v);
  }),
);
on("change", () => open.forEach((set) => set.forEach(head)));
act({
  startTerminal: async (t) => {
    const { id } = t.dataset as { id: string },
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
