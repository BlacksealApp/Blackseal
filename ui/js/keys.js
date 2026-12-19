import { layersOpen, sheetOpen } from "./overlay.js";
import { run } from "./app.js";
import { desk } from "./store.js";

const SYMBOLS = { Cmd: "⌘", Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Enter: "↩", Tab: "⇥", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
const ORDER = ["Ctrl", "Alt", "Shift", "Cmd"];
export function symbols(combo) {
  if (!combo) return "";
  const parts = combo.split("+"),
    key = parts.pop();
  return [...ORDER.filter((m) => parts.includes(m)), key].map((p) => SYMBOLS[p] || p).join("");
}
export const kbd = (id) => symbols(desk.settings.keybinds?.[id]);
export const hint = (id) => (kbd(id) ? ` data-kbd="${kbd(id)}"` : "");

const CODES = { Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Minus: "-", Equal: "=", Backquote: "`" };
export function comboOf(e) {
  const key = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : /^Digit\d$/.test(e.code) ? e.code.slice(5) : CODES[e.code] || e.code;
  const mods = [e.metaKey && "Cmd", e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"].filter(Boolean);
  return [...mods, key].join("+");
}
const inTerminal = (e) => e.target.closest?.(".xterm");
addEventListener(
  "keydown",
  (e) => {
    if (e.isComposing || (!e.metaKey && !e.ctrlKey && !e.altKey && !/^F\d+$/.test(e.key))) return;
    if (document.querySelector("[data-recording]")) return;
    if (inTerminal(e) && !e.metaKey) return;
    const combo = comboOf(e);
    const id = /^Cmd\+[1-9]$/.test(combo) ? "agentNumber" : Object.keys(desk.settings.keybinds || {}).find((k) => desk.settings.keybinds[k] === combo);
    const close = combo === "Cmd+W";
    if (!id && !close) return;
    if (sheetOpen() || (layersOpen() && close)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    run("key:" + (close ? "closePanel" : id), e.target, e);
  },
  true,
);
