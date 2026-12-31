import { SEPARATOR } from "./system.js";
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);

export function ago(at: number | null | undefined, now = Date.now()) {
  if (!at) return "";
  const passed = now - at;
  if (passed < 50000) return "Now";
  if (passed < HOUR) return Math.max(1, Math.round(passed / MINUTE)) + "m";
  const days = Math.round((midnight(now) - midnight(at)) / DAY);
  if (days < 1) return Math.round(passed / HOUR) + "h";
  if (days === 1) return "Yesterday";
  if (days < 7) return new Date(at).toLocaleDateString(undefined, { weekday: "long" });
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
export function agoPhrase(at: number | null | undefined) {
  const short = ago(at);
  if (short === "Now") return "just now";
  return /^\d+[mh]$/.test(short) ? short + " ago" : short;
}
export const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
export function compact(n: number) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
  return n >= 1e3 ? Math.round(n / 1e3) + "K" : String(Math.round(n || 0));
}
export const money = (n: number | string | null | undefined) => "$" + Number(n || 0).toFixed(2);
export const count = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s");
export const dots = (...parts: (string | number | false | null | undefined)[]) => parts.filter(Boolean).join(" · ");
export const capital = (text: string | null | undefined) => String(text || "").charAt(0).toUpperCase() + String(text || "").slice(1);
export const baseName = (file: string | null | undefined) => String(file || "").split(SEPARATOR).filter(Boolean).pop() || "";
export const extension = (file: string | null | undefined) => (/\.([a-z0-9]{1,5})$/i.exec(file || "")?.[1] || "file").toLowerCase();
export function duration(ms: number | null | undefined) {
  if (ms == null) return "";
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  return m < 60 ? m + "m " + (s % 60) + "s" : Math.floor(m / 60) + "h " + (m % 60) + "m";
}
export function size(bytes: number) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1000) return bytes + " B";
  return bytes < 1e6 ? Math.round(bytes / 1e3) + " KB" : (bytes / 1e6).toFixed(1) + " MB";
}
export const when = (at: number) =>
  (at - Date.now() < DAY ? "" : new Date(at).toLocaleDateString(undefined, { weekday: "short" }) + " ") + clock(at);
export function resets(seconds: number | null | undefined) {
  if (!seconds) return "";
  return "resets " + when(seconds * 1000);
}
export interface ResetWindow {
  resets_at: number;
  last_reset_at?: number | null;
}
export function resetLabel(w: ResetWindow, now = Date.now()) {
  if (w.resets_at * 1000 > now) return resets(w.resets_at);
  const last = (w.last_reset_at || w.resets_at) * 1000;
  if (!last) return "reset time pending";
  const day = midnight(last) === midnight(now) ? "" :
    new Date(last).toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " ";
  return "last reset " + day + clock(last);
}
export const readable = (error: unknown) =>
  String((error as Partial<Error> | null | undefined)?.message || error).replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "");
export function debounce(fn: () => void, ms: number) {
  let timer = 0;
  return {
    soon() {
      clearTimeout(timer);
      timer = setTimeout(fn, ms);
    },
    cancel: () => clearTimeout(timer),
  };
}
