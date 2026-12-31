import { ICONS } from "./icons.js";

export const $ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => root.querySelector<T>(selector);
export const $$ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => [...root.querySelectorAll<T>(selector)];

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]!);

export const icon = (name: string, cls = "") =>
  `<svg class="lucide${cls ? " " + cls : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${(ICONS as Record<string, string>)[name] || ""}</svg>`;

export const spinner = (label = "Working") =>
  `<span class="spin" role="img" aria-label="${esc(label)}"><svg class="bs-orbit" viewBox="0 0 16 16" aria-hidden="true"><circle class="bs-orbit-track" cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path class="bs-orbit-arc" d="M 8 2.4 A 5.6 5.6 0 0 1 13.6 8" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg></span>`;

export const settingRow = (label: string, control: string, note = "", cls = "", key = "") =>
  `<div class="li${cls}"${key ? ` data-key="${esc(key)}"` : ""}><span class="label"><b>${label}</b>${note ? `<small>${note}</small>` : ""}</span>${control}</div>`;

export const shimmer = (text: string) => `<span class="shimmer">${esc(text)}<i aria-hidden="true"><b>${esc(text)}</b></i></span>`;

export function parse(html: string) {
  const holder = document.createElement("template");
  holder.innerHTML = html;
  return holder.content;
}
export const element = (html: string) => parse(html).firstElementChild as HTMLElement;

const KEPT_ATTRIBUTES: Record<string, string[]> = { DETAILS: ["open"], TEXTAREA: ["style"] };
const keyOf = (node: Node) => (node.nodeType === 1 ? (node as Element).getAttribute("data-key") : null);

function syncAttributes(from: Element, to: Element) {
  const kept = KEPT_ATTRIBUTES[from.tagName] || [];
  const own = (from.getAttribute("data-own") || "").split(" ");
  const skip = (name: string) => kept.includes(name) || own.includes(name);
  for (const { name, value } of [...to.attributes])
    if (!skip(name) && from.getAttribute(name) !== value) from.setAttribute(name, value);
  for (const { name } of [...from.attributes])
    if (!skip(name) && !to.hasAttribute(name)) from.removeAttribute(name);
}
function syncField(from: HTMLInputElement | HTMLTextAreaElement, to: Element) {
  if (from === document.activeElement) return;
  const next = from.tagName === "TEXTAREA" ? to.textContent : (to.getAttribute("value") ?? "");
  if (from.value !== next) from.value = next!;
}
const matches = (a: Node, b: Node) =>
  a.nodeType === b.nodeType && a.nodeName === b.nodeName && keyOf(a) === keyOf(b) &&
  (a.nodeType !== 1 || (a as Element).getAttribute("data-own") === (b as Element).getAttribute("data-own"));

function patch(from: Element, to: Element) {
  if (from.nodeType !== 1) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  if (from.hasAttribute("data-live")) return;
  if (from.isEqualNode(to)) {
    if (from.matches("input, textarea")) syncField(from as HTMLInputElement, to);
    return;
  }
  syncAttributes(from, to);
  if (from.matches("input, textarea")) return syncField(from as HTMLInputElement, to);
  if (from.namespaceURI !== "http://www.w3.org/1999/xhtml") {
    if (from.innerHTML !== to.innerHTML) from.innerHTML = to.innerHTML;
    return;
  }
  patchChildren(from, to);
}
export function patchChildren(parent: Node, next: Node, from: ChildNode | null = parent.firstChild) {
  const keyed = new Map<string, ChildNode>();
  for (const child of parent.childNodes) {
    const key = keyOf(child);
    if (key) keyed.set(key, child);
  }
  let current = from;
  for (const wanted of [...next.childNodes]) {
    const key = keyOf(wanted);
    const reuse = key ? keyed.get(key) : current && !keyOf(current) && matches(current, wanted) ? current : null;
    if (reuse && matches(reuse, wanted)) {
      if (reuse === current) current = current.nextSibling;
      else parent.insertBefore(reuse, current);
      patch(reuse as Element, wanted as Element);
    } else parent.insertBefore(wanted, current);
  }
  while (current) {
    const after = current.nextSibling;
    current.remove();
    current = after;
  }
}

const painted = new WeakMap<Element, string>();
export function paint(host: Element | null | undefined, html: string) {
  if (!host || painted.get(host) === html) return false;
  painted.set(host, html);
  patchChildren(host, parse(html));
  return true;
}
export const forget = (host: Element) => painted.delete(host);
