const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const EXTENSIONS = new Set([".cjs", ".mjs", ".js", ".ts", ".css", ".html", ".swift", ".rs"]);
const SKIPPED_FOLDERS = new Set(["node_modules", "build", "target"]);
const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
]);
const isWord = (c) => /[\w$]/.test(c);

function jsComments(source, from = 0, to = source.length) {
  const found = [];
  let i = from,
    last = "",
    word = "";
  const lineOf = (n) => source.slice(0, n).split("\n").length;
  const skipString = (quote) => {
    for (i++; i < to && source[i] !== quote; i++) if (source[i] === "\\") i++;
    i++;
  };
  const skipTemplate = () => {
    i++;
    while (i < to && source[i] !== "`") {
      if (source[i] === "\\") i += 2;
      else if (source[i] === "$" && source[i + 1] === "{") {
        i += 2;
        code(true);
      } else i++;
    }
    i++;
  };
  const skipRegex = () => {
    let inClass = false;
    for (i++; i < to; i++) {
      const c = source[i];
      if (c === "\\") i++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if ((c === "/" && !inClass) || c === "\n") break;
    }
    i++;
    while (i < to && isWord(source[i])) i++;
  };
  function code(inTemplate) {
    let depth = 0;
    while (i < to) {
      const c = source[i],
        next = source[i + 1];
      if (c === "/" && next === "/") {
        found.push(lineOf(i));
        while (i < to && source[i] !== "\n") i++;
      } else if (c === "/" && next === "*") {
        found.push(lineOf(i));
        const end = source.indexOf("*/", i + 2);
        i = end < 0 ? to : end + 2;
      } else if (c === '"' || c === "'") {
        skipString(c);
        last = '"';
        word = "";
      } else if (c === "`") {
        skipTemplate();
        last = '"';
        word = "";
      } else if (c === "/") {
        const division = last && (isWord(last) ? !REGEX_AFTER_WORD.has(word) : /[)\]"]/.test(last));
        if (division) {
          i++;
          last = "/";
          word = "";
        } else {
          skipRegex();
          last = '"';
          word = "";
        }
      } else if (c === "#" && source[i + 1] === "!" && i === 0) {
        while (i < to && source[i] !== "\n") i++;
      } else {
        if (inTemplate && c === "{") depth++;
        if (inTemplate && c === "}" && depth-- === 0) {
          i++;
          return;
        }
        if (isWord(c)) word = isWord(last) ? word + c : c;
        else if (!/\s/.test(c)) word = "";
        if (!/\s/.test(c)) last = c;
        i++;
      }
    }
  }
  code(false);
  return found;
}

function cssComments(source, from = 0, to = source.length) {
  const found = [];
  const lineOf = (n) => source.slice(0, n).split("\n").length;
  for (let i = from; i < to; ) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "*") {
      found.push(lineOf(i));
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? to : end + 2;
    } else if (c === '"' || c === "'") {
      for (i++; i < to && source[i] !== c && source[i] !== "\n"; i++) if (source[i] === "\\") i++;
      i++;
    } else if (/^url\(\s*[^"')\s]/i.test(source.slice(i, i + 40))) {
      const end = source.indexOf(")", i);
      i = end < 0 ? to : end + 1;
    } else i++;
  }
  return found;
}

function htmlComments(source) {
  const found = [];
  const lineOf = (n) => source.slice(0, n).split("\n").length;
  const tag = /<!--|<(script|style)\b[^>]*>/gi;
  for (let m; (m = tag.exec(source)); ) {
    if (m[0] === "<!--") {
      found.push(lineOf(m.index));
      const end = source.indexOf("-->", m.index + 4);
      tag.lastIndex = end < 0 ? source.length : end + 3;
      continue;
    }
    const start = m.index + m[0].length,
      rest = source.slice(start).search(new RegExp("</" + m[1] + "\\s*>", "i")),
      end = rest < 0 ? source.length : start + rest;
    const inner = m[1].toLowerCase() === "script" ? jsComments(source, start, end) : cssComments(source, start, end);
    found.push(...inner);
    tag.lastIndex = end;
  }
  return found;
}

function rustComments(source) {
  const found = [];
  const token = /\/\/|\/\*|\b(?:br|cr|r)(#*)"[^]*?"\1|"(?:\\[^]|[^"\\])*"|'(?:\\(?:u\{[^}]*\}|x..|.)|[^\\'])'/gu;
  for (let m; (m = token.exec(source)); ) {
    if (m[0] !== "//" && m[0] !== "/*") continue;
    found.push(source.slice(0, m.index).split("\n").length);
    if (m[0] === "//") token.lastIndex = (source.indexOf("\n", m.index) + 1 || source.length + 1) - 1;
    else {
      const edge = /\/\*|\*\//g;
      edge.lastIndex = m.index;
      let depth = 0,
        e;
      do {
        e = edge.exec(source);
        if (e) depth += e[0] === "/*" ? 1 : -1;
      } while (e && depth);
      token.lastIndex = e ? edge.lastIndex : source.length;
    }
  }
  return found;
}

function swiftComments(source) {
  const found = [];
  const lineOf = (n) => source.slice(0, n).split("\n").length;
  let i = 0;
  function string() {
    let hashes = 0;
    while (source[i] === "#") (hashes++, i++);
    const triple = source.startsWith('"""', i);
    i += triple ? 3 : 1;
    const close = '"'.repeat(triple ? 3 : 1) + "#".repeat(hashes);
    const escape = "\\" + "#".repeat(hashes);
    while (i < source.length && !source.startsWith(close, i)) {
      if (source.startsWith(escape + "(", i)) {
        i += escape.length + 1;
        code(true);
      } else if (source.startsWith(escape, i)) i += escape.length + 1;
      else i++;
    }
    i += close.length;
  }
  function block() {
    found.push(lineOf(i));
    let depth = 0;
    do {
      if (source.startsWith("/*", i)) (depth++, (i += 2));
      else if (source.startsWith("*/", i)) (depth--, (i += 2));
      else i++;
    } while (depth > 0 && i < source.length);
  }
  function code(inInterpolation) {
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (source.startsWith("//", i)) {
        found.push(lineOf(i));
        while (i < source.length && source[i] !== "\n") i++;
      } else if (source.startsWith("/*", i)) block();
      else if (c === '"' || (c === "#" && /^#+"/.test(source.slice(i, i + 12)))) string();
      else {
        if (inInterpolation && c === "(") depth++;
        if (inInterpolation && c === ")" && depth-- === 0) {
          i++;
          return;
        }
        i++;
      }
    }
  }
  code(false);
  return found;
}

const SCANNERS = {
  ".cjs": jsComments,
  ".mjs": jsComments,
  ".js": jsComments,
  ".ts": jsComments,
  ".css": cssComments,
  ".html": htmlComments,
  ".swift": swiftComments,
  ".rs": rustComments,
};
const commentLines = (file, source) => SCANNERS[path.extname(file)](source);

function sourceFiles(root = ROOT) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }).split("\0").filter(Boolean);
  function walk(dir = "") {
    return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const name = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === ".git" || SKIPPED_FOLDERS.has(entry.name) ? [] : walk(name);
      return entry.isFile() ? [name] : [];
    });
  }
  const names = new Set(fs.existsSync(path.join(root, ".git"))
    ? [...git("ls-files", "-z"), ...git("ls-files", "--others", "--exclude-standard", "-z")]
    : walk());
  return [...names]
    .filter((f) => EXTENSIONS.has(path.extname(f)) && !f.endsWith(".min.js"))
    .filter((f) => !f.split("/").some((part) => SKIPPED_FOLDERS.has(part)))
    .filter((f) => fs.existsSync(path.join(root, f)))
    .sort();
}
function offenders(filter) {
  const out = [];
  for (const file of sourceFiles().filter(filter)) {
    const lines = commentLines(file, fs.readFileSync(path.join(ROOT, file), "utf8"));
    if (lines.length) out.push(file + ": line " + [...new Set(lines)].slice(0, 8).join(", ") + (lines.length > 8 ? ", …" : ""));
  }
  return out;
}
const area = (f) => (f.startsWith("ui/") ? "ui" : f.startsWith("design/") ? "design" : "other");

test("the scanner finds comments in every language", () => {
  assert.deepEqual(commentLines("a.js", "a();\n// one\nb(); /* two */\n"), [2, 3]);
  assert.deepEqual(commentLines("a.css", "a{}\n/* c */\nb{}"), [2]);
  assert.deepEqual(commentLines("a.html", "<p></p>\n<!-- c -->\n<script>\nlet a; // c\n</script>\n<style>\n/* c */\n</style>"), [2, 4, 7]);
  assert.deepEqual(commentLines("a.swift", "let a = 1\n// c\n/* a /* nested */ still */\nlet b = 2"), [2, 3]);
  assert.deepEqual(commentLines("a.rs", "let a = 1;\n/// c\n/* a /* nested */ still */\nlet b = '\"'; // c\n"), [2, 3, 4]);
  assert.deepEqual(commentLines("a.rs", "fn f<'a>(x: &'a str) { let u = \"http://x\"; let r = r#\"// \" /* \"#; let c = '\\''; }"), []);
});

test("the scanner ignores strings, regexes, templates and URLs that only look like comments", () => {
  const clean = [
    'const a = "// not"; const b = \'/* not */\';',
    "const c = `x // ${ \"/* y */\" + `// z` } // not`;",
    "const d = /\\/\\/ not/g.test(x); const e = a / b / c;",
    "const f = /[/]/.test(x) ? 1 : 2;",
    'const g = "http://example.com/a//b";',
    "return /x\\/*y/.test(a);",
    "const h = a ? /a/ : /b/;",
    "if (a) { x = (1 + 2) / 3 / 4; }",
    "#!/usr/bin/env node\nlet i;",
  ];
  for (const text of clean) assert.deepEqual(commentLines("a.js", text), [], text);
  assert.deepEqual(commentLines("a.css", 'a{background:url(http://x.com/a.png);content:"/* not */"}\nb{background:url("//cdn/x.png")}'), []);
  assert.deepEqual(commentLines("a.html", '<a href="http://x.com//y">x</a>\n<script>const u = "//not";</script>\n<style>a{content:"/*"}</style>'), []);
  assert.deepEqual(commentLines("a.swift", 'let a = "// not"\nlet b = """\n// not\n"""\nlet c = #"/* not"#\nlet d = "\\(x + 1) // not"\nlet e = "\\("// not")"'), []);
});

test("the scanner still sees a comment that follows code or a string", () => {
  assert.deepEqual(commentLines("a.js", 'const a = "x"; // c'), [1]);
  assert.deepEqual(commentLines("a.js", "const a = `${b}`; /* c */"), [1]);
  assert.deepEqual(commentLines("a.js", "const a = b / c; // c"), [1]);
  assert.deepEqual(commentLines("a.swift", 'let a = "\\(x)" // c'), [1]);
});

test("the source list covers the code and skips vendored and built files", () => {
  const files = sourceFiles();
  assert.ok(files.includes("scripts/updater.cjs"));
  assert.ok(files.includes("test/no-comments.test.cjs"));
  assert.ok(files.every((f) => !f.startsWith("node_modules/") && !f.startsWith("build/") && !f.endsWith(".min.js")));
});

test("the source list scans update archives without Git metadata", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bs-source-list-"));
  try {
    for (const file of ["scripts/main.cjs", "ui/app.js", "node_modules/vendor.js", "build/app.js", "ui/vendor.min.js", "README.md"]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "");
    }
    assert.deepEqual(sourceFiles(root), ["scripts/main.cjs", "ui/app.js"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const name of ["other", "ui", "design"])
  test("no comments in " + (name === "other" ? "core, tests, scripts and native code" : name + "/"), () => {
    const bad = offenders((f) => area(f) === name);
    assert.deepEqual(bad, [], "Remove the comments in:\n" + bad.join("\n"));
  });
