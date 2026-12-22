const { key: rowKey } = require("./search-budget.cjs");
const { index, stamp: versionOf } = require("./search-index.cjs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const git = require("node:util").promisify(require("node:child_process").execFile);
const { isSecret } = require("./files.cjs");
const { charge } = require("./scope.cjs");

const roots = new Map();
const eligible = file => /\.(?:[cm]?[jt]sx?|css|html|swift|m|mm|py|rs|go|java|rb|cpp|hpp|c|h)$/i.test(file)
  && !/(^|\/)(?:\.|node_modules\/|vendor\/|build\/|out\/|dist\/|coverage\/|generated\/|target\/)|(?:^|[./_-])(?:min|generated|bundle)\.|(?:^|\/)(?:credentials|private[-_]key|tokens?)[.]/i.test(file);
const hash = text => createHash("sha256").update(text).digest("hex").slice(0, 20);
const limit = (n, fallback, max) => Number.isSafeInteger(n) ? Math.min(max, Math.max(1, n)) : fallback;

function excerpt(source, start, count) {
  const lines = source.split(/\r?\n/);
  const first = limit(start, 1, lines.length);
  const selected = lines.slice(first - 1, first - 1 + limit(count, 40, 100));
  const text = selected.join("\n");
  const clipped = text.slice(0, 10000);
  return { start: first, lines: clipped.split("\n").length, text: clipped, truncated: clipped.length < text.length };
}

async function files(root) {
  const list = async flags => (await git("git", ["ls-files", "--cached", ...flags, "-z", "--", "."],
    { cwd: root, maxBuffer: 4000000, timeout: 5000 })).stdout.split("\0");
  const [tracked, excluded] = await Promise.all([list([]), list(["--ignored", "--exclude-standard"])]);
  const ignored = new Set(excluded);
  return new Set(tracked.filter(file => file.length <= 320 && eligible(file) && !ignored.has(file)));
}

async function source(root, file, cache, fresh, filter, words) {
  const full = path.resolve(root, file);
  if (isSecret(full) || !full.startsWith(root + path.sep) || await fs.realpath(full) !== full) return;
  const stat = await fs.stat(full, { bigint: true });
  if (!stat.isFile() || stat.size > 256000) return;
  const stamp = versionOf(stat);
  if (filter?.accepts(file, stamp, words) === false) return;
  if (!fresh && cache.get(file)?.stamp === stamp) return cache.get(file);
  const text = await fs.readFile(full, "utf8");
  if (/\x00|\uFFFD|-----BEGIN .*PRIVATE KEY-----|@generated|automatically generated/i.test(text)) return;
  if (filter && !filter.accepts(file, stamp, words, () => [text])) return;
  if (fresh) return text;
  const symbols = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && symbols.length < 300; i++) {
    const m = /^\s*(?:(?:export|default|async|public|private|static|final|pub)\s+)*(?:function|class|const|let|var|def|func|fn|struct|enum|interface|type)\s+([\w$]+)/.exec(lines[i]);
    if (m) symbols.push({ name: m[1].slice(0, 100), line: i + 1 });
  }
  const entry = { stamp, symbols };
  cache.set(file, entry);
  return entry;
}

async function worktree(cwd, folder) {
  const wanted = typeof folder === "string" && path.isAbsolute(folder) && await fs.realpath(folder).catch(() => null);
  if (wanted) {
    const { stdout } = await git("git", ["worktree", "list", "--porcelain", "-z"], { cwd, maxBuffer: 4000000, timeout: 5000 });
    for (const line of stdout.split("\0"))
      if (line.startsWith("worktree ") && await fs.realpath(line.slice(9)).catch(() => null) === wanted) return wanted;
  }
  throw Error("Choose the full path of a worktree of this project.");
}

async function lookup(cwd, turn, args, dir, page = { start: 0 }, left = Infinity) {
  const root = args.folder == null ? await fs.realpath(cwd) : await worktree(cwd, args.folder);
  const task = turn.task;
  const tracked = await files(root);
  if (args.action === "literal") {
    const query = args.query;
    if (typeof query !== "string" || !query.trim() || query.length > 160 || /[\r\n]/.test(query)) throw Error("Enter a single literal up to 160 characters.");
    const hits = [];
    const filter = index(dir, root, tracked);
    const words = /^[ -~]+$/.test(query) ? [query.toLowerCase()] : [];
    let scanned = 0, partial = false;
    scan: for (const file of [...tracked].slice(page.start)) {
      if (++scanned > 2500) {
        partial = true;
        page.advance = page.start + 2500;
        break;
      }
      const text = await source(root, file, null, true, filter, words).catch(() => null);
      if (!text?.includes(query)) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const at = lines[i].indexOf(query);
        if (at < 0 || page.seen?.has(rowKey({ file, line: i + 1 }))) continue;
        if (hits.length === 16) {
          partial = true;
          break scan;
        }
        const start = Math.max(0, at - 60);
        hits.push({ file, line: i + 1, column: at + 1, text: lines[i].slice(start, start + 240) });
      }
    }
    filter?.flush();
    return { hits, partial };
  }
  if (args.action === "search") {
    const query = String(args.query || "").trim().toLowerCase();
    if (!query || query.length > 120) throw Error("Enter a short symbol or file name.");
    const cache = roots.get(root) || new Map();
    roots.set(root, cache);
    if (roots.size > 6) roots.delete(roots.keys().next().value);
    for (const file of cache.keys()) if (!tracked.has(file)) cache.delete(file);
    const hits = [];
    const filter = index(dir, root, tracked);
    const candidates = [...tracked].sort((a, b) => Number(b.toLowerCase().includes(query)) - Number(a.toLowerCase().includes(query)));
    for (const file of candidates.slice(page.start, page.start + 2500)) {
      const entry = await source(root, file, cache, false, filter, file.toLowerCase().includes(query) ? [] : [query]).catch(() => null);
      if (!entry) continue;
      for (const symbol of entry.symbols) {
        if (symbol.name.toLowerCase().includes(query) && !page.seen?.has(rowKey({ file, ...symbol }))) hits.push({ file, ...symbol });
        if (hits.length >= 60) break;
      }
      if (file.toLowerCase().includes(query) && !page.seen?.has(rowKey({ file }))) hits.push({ file });
      if (hits.length >= 60) break;
    }
    filter?.flush();
    hits.sort((a,b) => Number(b.name?.toLowerCase() === query) - Number(a.name?.toLowerCase() === query));
    if (hits.length <= 16 && candidates.length > page.start + 2500) page.advance = page.start + 2500;
    return { hits: hits.slice(0, 16), partial: !!page.advance || hits.length > 16 };
  }
  const file = args.file;
  if (!tracked.has(file)) throw Error("Choose a tracked project source file.");
  const text = await source(root, file, null, true).catch(() => null);
  if (text == null) throw Error("Source unavailable or excluded.");
  const inspect = args.action === "inspect";
  let related, start = args.start;
  if (inspect && args.query != null) {
    const query = args.query;
    if (typeof query !== "string" || !query.trim() || query.length > 160 || /[\r\n]/.test(query))
      throw Error("Enter a single literal up to 160 characters.");
    const line = text.split(/\r?\n/).findIndex(s => s.includes(query));
    if (line < 0) throw Error("Literal not found in this file.");
    start = Math.max(1, line + 1 - Math.min(3, limit(args.count, 40, 100) - 1));
  }
  if (args.action === "tests" || inspect) {
    const base = path.basename(file).split(".")[0];
    const tests = [];
    for (const f of tracked) {
      if (!/(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\./.test(f) || !path.basename(f).includes(base)) continue;
      if (await source(root, f, null, true).catch(() => null) != null) tests.push(f);
      if (tests.length === 12) break;
    }
    if (!inspect) return { tests };
    related = tests;
  }
  if (args.action !== "read" && !inspect) throw Error("Choose search, literal, read, inspect or tests.");
  if (turn.task !== task) throw Error("Request changed. Retry this read.");
  const part = excerpt(text, start, args.count);
  const version = hash(text);
  const key = JSON.stringify([root, turn.task.id, file, part.start, limit(args.count, 40, 100)]);
  const cache = turn.excerpts ??= new Map();
  const old = cache.get(key);
  if (!args.reread && old?.version === version) return { file, version, ...(inspect && { related }), unchanged: true, hint: "Set reread to true for the full excerpt." };
  const hashes = part.text.split("\n").map(hash);
  let result = { file, version, ...part };
  if (old && !args.reread && !part.truncated && !old.truncated && old.hashes.length === hashes.length) {
    const changed = part.text.split("\n").flatMap((line, i) => hashes[i] === old.hashes[i] ? [] : [{ line: part.start + i, text: line }]);
    if (changed.length < hashes.length) result = { file, version, changed, start: part.start, lines: changed.length };
  }
  if (inspect) result.related = related;
  if (JSON.stringify(result).length > left) return result;
  charge(turn, file, result.lines, args.reason);
  cache.set(key, { version, hashes, truncated: part.truncated });
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  return result;
}

module.exports = { lookup, excerpt };
