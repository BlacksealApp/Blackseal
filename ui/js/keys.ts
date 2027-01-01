import { WINDOWS, primary } from "./system.js";
import { layersOpen, sheetOpen } from "./overlay.js";
import { run } from "./app.js";
import { desk } from "./store.js";

const SYMBOLS: Record<string, string> = WINDOWS
  ? { Cmd: "Ctrl", Ctrl: "Win", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" }
  : { Cmd: "⌘", Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Enter: "↩", Tab: "⇥", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
const ORDER = WINDOWS ? ["Cmd", "Ctrl", "Alt", "Shift"] : ["Ctrl", "Alt", "Shift", "Cmd"];
export function symbols(combo: string | null | undefined) {
  if (!combo) return "";
  const parts = combo.split("+"),
    key = parts.pop()!;
  return [...ORDER.filter((m) => parts.includes(m)), key].map((p) => SYMBOLS[p] || p).join(WINDOWS ? "+" : "");
}
export const kbd = (id: string) => symbols(desk.settings.keybinds?.[id]);
export const hint = (id: string) => (kbd(id) ? ` data-kbd="${kbd(id)}"` : "");

const CODES: Record<string, string> = { Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Minus: "-", Equal: "=", Backquote: "`" };
export function comboOf(e: KeyboardEvent) {
  const key = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : /^Digit\d$/.test(e.code) ? e.code.slice(5) : CODES[e.code] || e.code;
  const mods = [primary(e) && "Cmd", (WINDOWS ? e.metaKey : e.ctrlKey) && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"].filter(Boolean);
  return [...mods, key].join("+");
}
const inTerminal = (e: KeyboardEvent) => (e.target as Element).closest?.(".xterm");
const typedInTerminal = (e: KeyboardEvent) => inTerminal(e) && (WINDOWS ? !(e.ctrlKey && e.shiftKey) : !e.metaKey);
addEventListener(
  "keydown",
  (e) => {
    if (e.isComposing || (!e.metaKey && !e.ctrlKey && !e.altKey && !/^F\d+$/.test(e.key))) return;
    if (document.querySelector("[data-recording]")) return;
    if (typedInTerminal(e) || (WINDOWS && e.getModifierState("AltGraph"))) return;
    const combo = comboOf(e);
    const id = /^Cmd\+[1-9]$/.test(combo) ? "agentNumber" : Object.keys(desk.settings.keybinds || {}).find((k) => desk.settings.keybinds![k] === combo);
    const close = combo === "Cmd+W";
    const find = !id && combo === "Cmd+F" && document.querySelector(".convo-wrap .convo");
    if (!id && !close && !find) return;
    if (sheetOpen() || (layersOpen() && close)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    run("key:" + (close ? "closePanel" : find ? "findThread" : id), e.target, e);
  },
  true,
);
