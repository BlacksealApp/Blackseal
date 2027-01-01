import type { Mail } from "../model.js";
import type { Sheet } from "../overlay.js";
import { $, $$, esc, icon } from "../dom.js";
import { PREVIEW } from "../system.js";
import { act } from "../app.js";
import { ago, baseName, extension } from "../format.js";
import { attempt, sheet } from "../overlay.js";
import { agent, call, desk, on } from "../store.js";

type Thumb = { url?: string } | null;

const COLORS: Record<string, string> = { md: "var(--blue)", pdf: "var(--red)", csv: "var(--green)", zip: "var(--gray)", html: "var(--orange)", txt: "var(--teal)" };
const PICTURES = /\.(png|jpe?g|gif|webp|heic|svg|pdf|mp4|mov|m4v)$/i;
export const fileColor = (kind: string) => COLORS[kind] || "var(--indigo)";
export const isPicture = (file?: string | null) => PICTURES.test(file || "");

const cache = new Map<string, Promise<Thumb>>();
export function thumbFor(source: Record<string, unknown>, size: number) {
  const key = JSON.stringify([source, size]);
  if (!cache.has(key)) cache.set(key, call<Thumb>("thumb", { ...source, size }).catch(() => null));
  return cache.get(key)!;
}
const seen = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    seen.unobserve(target);
    const { mail, n, agent: id, path, size } = (target as HTMLElement).dataset;
    thumbFor(mail ? { mail, n: Number(n) } : { agent: id, path }, Number(size) || 320).then((t) => {
      if (!t?.url || !target.isConnected) return;
      const img = new Image();
      img.alt = "";
      img.src = t.url;
      img.decode().then(() => target.replaceChildren(img), () => {});
    });
  }
});
export function watchThumbs(root: ParentNode) {
  for (const el of $$("[data-thumb]:not([data-seen])", root)) {
    el.dataset.seen = "1";
    seen.observe(el);
  }
}
const changed = new Set<Node>();
new MutationObserver((list) => {
  for (const m of list) if (m.addedNodes.length) changed.add(m.target);
  if (!changed.size) return;
  for (const el of changed) if (el.isConnected) watchThumbs(el as Element);
  changed.clear();
}).observe(document.body, { childList: true, subtree: true });

export function badge(file: string) {
  const kind = extension(file);
  return `<span class="file-ic" style="--c:${fileColor(kind)}">${esc(kind)}</span>`;
}
export function tile(mail: Mail, n: number, size = 96) {
  const file = mail.files?.[n];
  if (!file || !isPicture(file)) return badge(file || mail.title);
  return `<span class="file-ic file-ic--thumb" data-live data-thumb data-mail="${esc(mail.id)}" data-n="${n}" data-size="${size}">${esc(extension(file))}</span>`;
}
export const fileCard = (m: Mail) =>
  `<button class="file-card card hoverable" data-key="${esc(m.id)}" data-act="openMail" data-id="${esc(m.id)}">${m.files?.length ? badge(m.files[0]!) : `<span class="file-ic" style="--c:var(--indigo)">${icon("file-text")}</span>`}<span class="fc-meta"><b>${esc(m.title)}</b><small>${esc(agent(m.fromId)?.name || m.from)} · ${ago(m.at)}</small></span></button>`;
function showRemoteMedia(file: { url: string; mime?: string; name?: string }) {
  const mime = file.mime || "";
  const title = esc(file.name || "Preview");
  const body = mime.startsWith("image/")
    ? `<div class="rm-frame"><img src="${file.url}" alt="${title}"></div>`
    : mime.startsWith("video/")
      ? `<div class="rm-frame"><video src="${file.url}" controls autoplay playsinline></video></div>`
      : mime.startsWith("audio/")
        ? `<div class="rm-frame rm-frame--pad"><audio src="${file.url}" controls autoplay></audio></div>`
        : `<iframe class="rm-pdf" src="${file.url}" title="${title}"></iframe>`;
  sheet(
    `<div class="sheet-body rm-sheet"><h3>${title}</h3>${body}</div><div class="sheet-foot"><a class="btn btn--pill" href="${file.url}" download="${title}">Save copy</a><button class="btn btn--pill btn--primary" data-close>Done</button></div>`,
    { cls: "glass rm-dialog", label: file.name || "Preview" },
  );
}
async function openFileAct(op: string, args: Record<string, unknown>) {
  const res = await call<{ url?: string; mime?: string; name?: string } | null>(op, args);
  if (res?.url) showRemoteMedia(res as { url: string; mime?: string; name?: string });
}
act({
  openFile: (t) => openFileAct("openMailFile", { id: t.dataset.id, n: Number(t.dataset.n) }),
  lookFile: (t) => openFileAct("openMailFile", { id: t.dataset.id, n: Number(t.dataset.n), look: true }),
  shareMail: (t) => call("shareMailFiles", { id: t.dataset.id, count: Number(t.dataset.n) }),
  revealFile: (t) => call("openMailFile", { id: t.dataset.id, n: Number(t.dataset.n), reveal: true }),
});
let gallery: { id: string; panel: Sheet } | null | undefined;
act({
  async recentFiles(t) {
    if (gallery) return;
    const id = t.dataset.id!;
    const panel = sheet(`<div class="sheet-body scroll"><h2>Recent files</h2><div class="preview-gallery">Looking for files…</div></div><div class="sheet-foot"><button class="btn btn--pill" data-close>Done</button></div>`, {
      onClose() {
        gallery = null;
        if (desk.connected) attempt(() => call("preview", { id, on: false }));
      },
    });
    gallery = { id, panel };
    try {
      await call("preview", { id, on: true });
    } catch (error) {
      panel.close();
      throw error;
    }
  },
  lookPreview: (t) => call("openPreviewFile", { id: t.dataset.id, path: t.dataset.path, look: true }),
});
on("change", () => {
  if (gallery && (!desk.connected || !agent(gallery.id))) gallery.panel.close();
});
on("preview", ({ agent: id, items }: { agent: string; items: { path: string; name: string; at: number }[] }) => {
  cache.clear();
  if (!gallery || gallery.id !== id) return;
  const grid = $(".preview-gallery", gallery.panel);
  grid!.innerHTML = items.map(({ path, name, at }) =>
    `<button class="pg-item" data-act="lookPreview" data-id="${esc(id)}" data-path="${esc(path)}" title="${PREVIEW}"><span class="pg-thumb" data-thumb data-agent="${esc(id)}" data-path="${esc(path)}">${esc(extension(name))}</span><b>${esc(name)}</b><small>${ago(at)}</small></button>`
  ).join("") || "No recent previews in this folder.";
});
export const nameOf = (file: string) => baseName(file);
