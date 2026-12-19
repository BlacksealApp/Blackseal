import { ICONS } from "./icons.js";

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]);

export const icon = (name, cls = "") =>
  `<svg class="lucide${cls ? " " + cls : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

export const spinner = (label = "Working") =>
  `<span class="spin" role="img" aria-label="${esc(label)}"><svg class="bs-orbit" viewBox="0 0 16 16" aria-hidden="true"><circle class="bs-orbit-track" cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path class="bs-orbit-arc" d="M 8 2.4 A 5.6 5.6 0 0 1 13.6 8" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg></span>`;

export function parse(html) {
  const holder = document.createElement("template");
  holder.innerHTML = html;
  return holder.content;
}
export const element = (html) => parse(html).firstElementChild;

const KEPT_ATTRIBUTES = { DETAILS: ["open"], TEXTAREA: ["style"] };
const keyOf = (node) => (node.nodeType === 1 ? node.getAttribute("data-key") : null);

function syncAttributes(from, to) {
  const kept = KEPT_ATTRIBUTES[from.tagName] || [];
  const own = (from.getAttribute("data-own") || "").split(" ");
  const skip = (name) => kept.includes(name) || own.includes(name);
  for (const { name, value } of [...to.attributes])
    if (!skip(name) && from.getAttribute(name) !== value) from.setAttribute(name, value);
  for (const { name } of [...from.attributes])
    if (!skip(name) && !to.hasAttribute(name)) from.removeAttribute(name);
}
function syncField(from, to) {
  if (from === document.activeElement) return;
  const next = from.tagName === "TEXTAREA" ? to.textContent : (to.getAttribute("value") ?? "");
  if (from.value !== next) from.value = next;
}
const matches = (a, b) =>
  a.nodeType === b.nodeType && a.nodeName === b.nodeName && keyOf(a) === keyOf(b) &&
  (a.nodeType !== 1 || a.getAttribute("data-own") === b.getAttribute("data-own"));

function patch(from, to) {
  if (from.nodeType !== 1) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  if (from.hasAttribute("data-live")) return;
  if (from.isEqualNode(to)) {
    if (from.matches("input, textarea")) syncField(from, to);
    return;
  }
  syncAttributes(from, to);
  if (from.matches("input, textarea")) return syncField(from, to);
  if (from.namespaceURI !== "http://www.w3.org/1999/xhtml") {
    if (from.innerHTML !== to.innerHTML) from.innerHTML = to.innerHTML;
    return;
  }
  patchChildren(from, to);
}
export function patchChildren(parent, next) {
  const keyed = new Map();
  for (const child of parent.childNodes) {
    const key = keyOf(child);
    if (key) keyed.set(key, child);
  }
  let current = parent.firstChild;
  for (const wanted of [...next.childNodes]) {
    const key = keyOf(wanted);
    const reuse = key ? keyed.get(key) : current && !keyOf(current) && matches(current, wanted) ? current : null;
    if (reuse && matches(reuse, wanted)) {
      if (reuse === current) current = current.nextSibling;
      else parent.insertBefore(reuse, current);
      patch(reuse, wanted);
    } else parent.insertBefore(wanted, current);
  }
  while (current) {
    const after = current.nextSibling;
    current.remove();
    current = after;
  }
}

const painted = new WeakMap();
export function paint(host, html) {
  if (!host || painted.get(host) === html) return false;
  painted.set(host, html);
  patchChildren(host, parse(html));
  return true;
}
export const forget = (host) => painted.delete(host);
