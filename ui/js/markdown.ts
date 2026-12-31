interface Options {
  wiki?: boolean;
  shift?: number;
}
import { esc } from "./dom.js";

const BLOCK_START = /^(\s*([-*+]|\d{1,9}[.)])\s+|#{1,6}\s|>|```|~~~|\s*([-*_])(\s*\3){2,}\s*$)/;
const ALIGN = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function link(url: string, label: string) {
  if (/^(https?:|mailto:)/i.test(url)) {
    return `<a href="${esc(url)}" data-link="${esc(url)}">${label}</a>`;
  }
  if (/^(file:\/\/|\/|[A-Za-z]:[\\/])/i.test(url)) {
    return `<button type="button" class="md-path md-path--open" data-act="openLocalFile" data-path="${esc(url)}" title="${esc(url)}">${label}</button>`;
  }
  return `<span class="md-path" title="${esc(url)}">${label}</span>`;
}
function inline(source: unknown, wiki: boolean | undefined): string {
  const held: string[] = [];
  const hold = (html: string) => "\u0000" + (held.push(html) - 1) + "\u0000";
  let s = String(source).replace(/\u0000/g, "");
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, __, code) => hold("<code>" + esc(code.replace(/^ (.*) $/, "$1")) + "</code>"));
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, (_, c) => hold(esc(c)));
  if (wiki)
    s = s.replace(/\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g, (_, name, shown) => {
      const target = name.trim();
      const label = shown ? shown.trim() : target.split("/").pop() || target;
      return hold(`<button type="button" class="wikilink" data-act="openNoteNamed" data-name="${esc(target)}">${esc(label)}</button>`);
    });
  s = s.replace(/!?\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s>]+))(?:\s+"[^"]*")?\)/g, (_, label, angled, plain) => {
    const url = angled || plain || "";
    return hold(link(url, esc(label || url)));
  });
  s = s.replace(/\bhttps?:\/\/[^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*[^\s<>().,;:!?'"]/g, (url) => hold(link(url, esc(url))));
  s = esc(s)
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*]*[^\s*])\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=[^\s_])([^_]*[^\s_])_(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => held[n]!);
  return s;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));
function table(lines: string[], from: number, options: Options) {
  const head = cells(lines[from]!),
    sides = cells(lines[from + 1]!).map((c) => (/^:.*:$/.test(c) ? "center" : /:$/.test(c) ? "right" : ""));
  let n = from + 2;
  const rows: string[][] = [];
  while (n < lines.length && lines[n]!.includes("|") && lines[n]!.trim()) rows.push(cells(lines[n++]!));
  const cell = (tag: string, text: string | undefined, i: number) => `<${tag}${sides[i] ? ` style="text-align:${sides[i]}"` : ""}>${inline(text || "", options.wiki)}</${tag}>`;
  return {
    next: n,
    html: `<div class="md-table"><table><thead><tr>${head.map((c, i) => cell("th", c, i)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, i) => cell("td", r[i], i)).join("")}</tr>`).join("")}</tbody></table></div>`,
  };
}
function fence(lines: string[], from: number) {
  const open = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(lines[from]!)!;
  const close = new RegExp("^\\s*" + open[2]![0] + "{" + open[2]!.length + ",}\\s*$");
  let n = from + 1;
  const body: string[] = [];
  while (n < lines.length && !close.test(lines[n]!)) body.push(lines[n++]!.replace(new RegExp("^\\s{0," + open[1]!.length + "}"), ""));
  return {
    next: n + 1,
    html: `<figure class="md-code"><figcaption><span>${esc(open[3] || "Text")}</span><button type="button" class="btn btn--plain" data-act="copyCode">Copy</button></figcaption><pre><code>${esc(body.join("\n"))}</code></pre></figure>`,
  };
}
const MARKER = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
function list(lines: string[], from: number, options: Options) {
  const first = MARKER.exec(lines[from]!)!,
    depth = first[1]!.length,
    ordered = /\d/.test(first[2]!);
  const items: string[][] = [];
  let n = from;
  while (n < lines.length) {
    const m = MARKER.exec(lines[n]!);
    if (m && m[1]!.length <= depth + 1) {
      if (m[1]!.length < depth || /\d/.test(m[2]!) !== ordered) break;
      items.push([m[3]!]);
      n++;
      continue;
    }
    if (!lines[n]!.trim()) {
      const after = lines[n + 1];
      if (after === undefined || !(MARKER.test(after) || /^\s{2,}\S/.test(after))) break;
      items.at(-1)!.push("");
      n++;
      continue;
    }
    if (!/^\s/.test(lines[n]!) && BLOCK_START.test(lines[n]!)) break;
    items.at(-1)!.push(lines[n]!.slice(Math.min(lines[n]!.search(/\S/), depth + 2)));
    n++;
  }
  const start = ordered && parseInt(first[2]!, 10) !== 1 ? ` start="${parseInt(first[2]!, 10)}"` : "";
  const item = (body: string[]): string => {
    const box = /^\[([ xX])\]\s+(.*)$/.exec(body[0]!);
    const text = box ? [box[2]!, ...body.slice(1)] : body;
    const inner = text.length > 1 ? blocks(text, options) : inline(text[0], options.wiki);
    return box
      ? `<li class="md-task"><span class="md-box${box[1] === " " ? "" : " done"}" role="img" aria-label="${box[1] === " " ? "To do" : "Done"}"></span><div>${inner}</div></li>`
      : `<li>${inner}</li>`;
  };
  const tag = ordered ? "ol" : "ul";
  return { next: n, html: `<${tag}${start}>${items.map(item).join("")}</${tag}>` };
}
function parts(lines: string[], options: Options) {
  const out: string[] = [],
    starts: number[] = [];
  let n = 0;
  while (n < lines.length) {
    const line = lines[n]!;
    if (!line.trim()) {
      n++;
      continue;
    }
    starts.push(n);
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      const r = fence(lines, n);
      out.push(r.html);
      n = r.next;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1]!.length + (options.shift || 0), 6);
      out.push(`<h${level}>${inline(heading[2], options.wiki)}</h${level}>`);
      n++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("<hr>");
      n++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quoted: string[] = [];
      while (n < lines.length && /^\s*>/.test(lines[n]!)) quoted.push(lines[n++]!.replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${blocks(quoted, options)}</blockquote>`);
      continue;
    }
    if (MARKER.test(line)) {
      const r = list(lines, n, options);
      out.push(r.html);
      n = r.next;
      continue;
    }
    if (line.includes("|") && n + 1 < lines.length && lines[n + 1]!.includes("-") && ALIGN.test(lines[n + 1]!)) {
      const r = table(lines, n, options);
      out.push(r.html);
      n = r.next;
      continue;
    }
    const text = [line];
    while (++n < lines.length && lines[n]!.trim() && !BLOCK_START.test(lines[n]!)) text.push(lines[n]!);
    out.push(`<p>${inline(text.join("\n"), options.wiki).replace(/\n/g, "<br>")}</p>`);
  }
  return { out, starts };
}
const blocks = (lines: string[], options: Options): string => parts(lines, options).out.join("");
export function growing(source: string, from: number) {
  const lines = source.slice(from).split("\n"),
    whole = source.includes("\r"),
    { out, starts } = parts(whole ? source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n") : lines.map((l) => l.replace(/\t/g, "    ")), {});
  let settled = whole ? 0 : Math.max(0, starts.length - 1);
  while (settled && starts[settled]! >= lines.length - 1) settled--;
  const next = lines.slice(0, settled ? starts[settled] : 0).reduce((sum, line) => sum + line.length + 1, from);
  return { settled: out.slice(0, settled).join(""), rest: out.slice(settled).join(""), next };
}
export const markdown = (source: unknown, options: Options = {}) =>
  blocks(String(source || "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), options);

export function frontmatter(source: string | null | undefined) {
  const m = /^---\n([\s\S]*?)\n---\n*/.exec(source || "");
  if (!m) return { body: source || "", tags: [], raw: "" };
  const line = /^tags:[ \t]*(.*(?:\n[ \t]*-[ \t]+.*)*)/m.exec(m[1]!)?.[1] || "";
  const tags = line
    .replace(/[[\]"']/g, "")
    .split(/,|\n[ \t]*-/)
    .map((t) => t.trim().replace(/^#/, ""))
    .filter(Boolean);
  return { body: source!.slice(m[0].length), tags, raw: m[0] };
}
export function withTags(source: string | null | undefined, tags: string[]) {
  const text = source || "",
    line = tags.length ? "tags: [" + tags.join(", ") + "]" : "",
    m = /^---\n([\s\S]*?)\n---\n*/.exec(text);
  if (!m) return line ? "---\n" + line + "\n---\n\n" + text : text;
  const rest = m[1]!
    .replace(/^tags:[ \t]*.*(?:\n[ \t]*-[ \t]+.*)*\n?/m, "")
    .trim();
  const inner = [rest, line].filter(Boolean).join("\n");
  return (inner ? "---\n" + inner + "\n---\n\n" : "") + text.slice(m[0].length);
}
export function plain(source: string | null | undefined, length = 160) {
  const text = frontmatter(source)
    .body.replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+.*$/m, "")
    .replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, "")
    .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/gm, "")
    .replace(/[#>*_`[\]|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= length) return text;
  const cut = text.slice(0, length).replace(/\s+\S*$/, "").trimEnd();
  return (cut || text.slice(0, length).trimEnd()) + "…";
}
