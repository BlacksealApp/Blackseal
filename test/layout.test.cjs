const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const UI = path.join(ROOT, "ui");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function findBrowser() {
  const candidates = process.platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      ]
    : process.platform === "win32"
      ? [
          path.join(process.env["ProgramFiles(x86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
          path.join(process.env.ProgramFiles || "", "Microsoft/Edge/Application/msedge.exe"),
          path.join(process.env.ProgramFiles || "", "Google/Chrome/Application/chrome.exe"),
          path.join(process.env["ProgramFiles(x86)"] || "", "Google/Chrome/Application/chrome.exe"),
          path.join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/microsoft-edge",
        ];
  for (const bin of candidates) {
    if (bin && fs.existsSync(bin)) return bin;
  }
  return null;
}

function cssBlock(css, selectorPattern) {
  const m = selectorPattern.exec(css);
  assert.ok(m, `missing CSS rule: ${selectorPattern}`);
  const start = m.index + m[0].length;
  const end = css.indexOf("}", start);
  assert.ok(end > start, `unclosed CSS rule: ${selectorPattern}`);
  return css.slice(start, end);
}

test("settings tabs keep titled opening groups and wrapped form rows", () => {
  const settings = read("ui/js/views/settings.ts");
  assert.doesNotMatch(
    settings,
    /return\s+`<div class="group"><div class="list">/,
    "Settings tabs must use titled group() helper rather than an untitled raw group",
  );
  const forms = [...settings.matchAll(/<form class="bot-api-fields"[\s\S]*?<\/form>/g)];
  assert.ok(forms.length >= 2, "expected remoteApi and botApi forms in settings.ts");
  for (const m of forms) {
    const before = settings.slice(Math.max(0, m.index - 24), m.index);
    const after = settings.slice(m.index + m[0].length, m.index + m[0].length + 12);
    assert.match(before, /<div class="li">$/, "bot-api-fields form must be wrapped inside <div class=\"li\">");
    assert.match(after, /^<\/div>/, "bot-api-fields form must close its <div class=\"li\"> wrapper");
  }
  const usage = read("ui/js/views/usage.ts");
  assert.doesNotMatch(usage, /coverageNote\(/, "Usage screen must not render the misaligned Coverage footer line");
  const format = read("ui/js/format.ts");
  assert.match(format, /if \(n >= 1e9\) return \(n \/ 1e9\)\.toFixed\(2\) \+ "B";/);
});

test("compact formats billions with two decimals", async () => {
  const { compact } = await import(`file://${path.join(UI, "js/format.js")}`);
  assert.equal(compact(999_000_000), "999M");
  assert.equal(compact(1_000_000_000), "1.00B");
  assert.equal(compact(1_234_567_890), "1.23B");
  assert.equal(compact(12_340_000_000), "12.34B");
});

test("icon containers and settings controls avoid grid-centering and width regressions", () => {
  const components = read("ui/css/components.css");
  const agents = read("ui/css/agents.css");
  const pages = read("ui/css/pages.css");
  const settings = read("ui/css/settings.css");
  const sheets = read("ui/css/sheets.css");

  const flexRules = [
    ["components .ib", cssBlock(components, /^\.ib\s*\{/m)],
    ["components .avatar", cssBlock(components, /^\.avatar\s*\{/m)],
    ["pages .sw-close", cssBlock(pages, /^\.sw-close\s*\{/m)],
    ["settings .peer-more", cssBlock(settings, /^\.peer-more\s*\{/m)],
    ["agents .secret-eye", cssBlock(agents, /^\.secret-eye\s*\{/m)],
    ["sheets .ct-plus", cssBlock(sheets, /^\.ct-plus\s*\{/m)],
    ["sheets .ct-head .avatar", cssBlock(sheets, /^\.ct-head \.avatar\s*\{/m)],
    ["components .sq-icon", cssBlock(components, /^\.sq-icon\s*\{/m)],
    ["pages .send", cssBlock(pages, /^\.send\s*\{/m)],
    ["pages .composer .ib", cssBlock(pages, /^\.composer \.ib\s*\{/m)],
  ];
  for (const [label, body] of flexRules) {
    assert.match(body, /display:\s*(inline-)?flex;/, `${label} must use flex centering`);
    assert.doesNotMatch(body, /display:\s*(inline-)?grid;/, `${label} must not use grid centering`);
  }

  const sw = cssBlock(components, /^\.switch\s*\{/m);
  assert.match(sw, /flex:\s*0 0 34px;/);
  assert.match(sw, /align-self:\s*center;/);
  assert.match(sw, /width:\s*34px;/);
  assert.match(sw, /height:\s*20px;/);

  const setNum = cssBlock(settings, /^\.set-number\s*\{/m);
  assert.match(setNum, /border-radius:\s*var\(--r-control\);/);
  assert.match(setNum, /justify-content:\s*flex-end;/);
  const setNumSpan = cssBlock(settings, /^\.set-number > span\s*\{/m);
  assert.match(setNumSpan, /text-align:\s*left;/);
  assert.match(setNumSpan, /text-box:\s*trim-both cap alphabetic;/);

  const settingsTs = fs.readFileSync(path.join(ROOT, "ui/js/views/settings.ts"), "utf8");
  assert.match(settingsTs, /<span class="set-number\$\{unit === "%" \? " set-number--pct" : ""\}"><input type="number"[\s\S]*?><span>\$\{unit\}<\/span><\/span>/, "Autonomy number inputs must render before their unit label inside unified control");
  assert.match(settingsTs, /connected\("local"\) \? "No server set" : "Requires Claude Code or Codex CLI"/, "Local model must not claim Ready when no server is connected");
  assert.match(settingsTs, /group\(server,\s*"Local models"\)/, "Local model must live in its own Local models group");

  const activityTs = fs.readFileSync(path.join(ROOT, "ui/js/views/activity.ts"), "utf8");
  assert.match(activityTs, /class="act-status act-status--\$\{state\}"/, "Activity status must use quiet inline label instead of button-like chip pill");
  assert.match(activityTs, /<span>\$\{CHIPS\[state\]\}<\/span>/, "Activity status label must wrap text in span for ink centering");

  const pagesCssForRoster = fs.readFileSync(path.join(ROOT, "ui/css/pages.css"), "utf8");
  assert.match(pagesCssForRoster, /\.hm-roster\[data-fade="right"\]/, "Home agent roster must fade overflowing right edge");
  assert.match(pagesCssForRoster, /\.hm-roster\[data-fade="both"\]/, "Home agent roster must fade both edges while scrolling");

  const mobileRs = fs.readFileSync(path.join(ROOT, "crates/blackseal/src/service/mobile.rs"), "utf8");
  assert.match(mobileRs, /const CACHE="bsm-shell-v9";/, "mobile service worker cache must bump to bsm-shell-v9");
  for (const sel of [".btn", ".back", ".chip", ".msg-copy", ".md-copy", ".tool-toggle", ".closed-toggle"]) {
    const line = mobileRs.split("\n").find((l) => l.startsWith(sel + "{"));
    assert.ok(line, `missing mobile CSS rule for ${sel}`);
    assert.match(line, /line-height:1/, `mobile ${sel} must set line-height:1`);
    assert.doesNotMatch(line, /text-box:/, `mobile flex rule ${sel} must not put text-box on a flex container`);
  }
  assert.match(mobileRs, /\.btn:not\(:has\(> \*\)\)|\.btn>span,\.back>span/, "mobile CSS must apply text-box trim on block spans and text-only buttons");

  const setNumInput = cssBlock(settings, /^\.set-number input\s*\{/m);
  assert.match(setNumInput, /line-height:\s*1;/, ".set-number input must set line-height: 1");
  assert.match(setNumInput, /text-box:\s*trim-both cap alphabetic;/, ".set-number input must set text-box: trim-both cap alphabetic");

  const componentsCss = fs.readFileSync(path.join(ROOT, "ui/css/components.css"), "utf8");
  for (const [label, src, pat] of [
    [".btn:not(:has(> *))", componentsCss, /^\.btn:not\(:has\(> \*\)\)\s*\{/m],
    [".seg button:not(:has(> *))", componentsCss, /^\.seg button:not\(:has\(> \*\)\)\s*\{/m],
    [".chip:not(:has(> *))", componentsCss, /^\.chip:not\(:has\(> \*\)\)\s*\{/m],
    [".btn > span", componentsCss, /^\.btn > span\s*\{/m],
    [".seg button > span", componentsCss, /^\.seg button > span\s*\{/m],
    [".chip > span", componentsCss, /^\.chip > span\s*\{/m],
    [".popup > span", componentsCss, /^\.popup > span\s*\{/m],
  ]) {
    const b = cssBlock(src, pat);
    assert.match(b, /line-height:\s*1;/, `${label} must set line-height: 1`);
    assert.match(b, /text-box:\s*trim-both cap alphabetic;/, `${label} must set text-box: trim-both cap alphabetic`);
  }
  const popupSpan = cssBlock(componentsCss, /^\.popup > span\s*\{/m);
  assert.match(popupSpan, /display:\s*block;/, ".popup > span must use display: block so overflow ellipsis works cleanly");
  assert.match(popupSpan, /padding-block:\s*4px;/, ".popup > span must reserve symmetric vertical padding so text-box trim never clips descenders");
  const pagesCss = fs.readFileSync(path.join(ROOT, "ui/css/pages.css"), "utf8");
  const chatCss = fs.readFileSync(path.join(ROOT, "ui/css/chat.css"), "utf8");
  const screensCss = fs.readFileSync(path.join(ROOT, "ui/css/screens.css"), "utf8");
  const hmTo = cssBlock(pagesCss, /^\.hm-to\s*\{/m);
  assert.doesNotMatch(hmTo, /var\(--r-pill\)/, ".hm-to dropdown must not use button pill radius");
  assert.match(hmTo, /border-radius:\s*10px;/, ".hm-to dropdown must match concentric 10px radius inside 16px bar");
  const hmTaPh = cssBlock(pagesCss, /^\.hm-dispatch textarea:placeholder-shown\s*\{/m);
  assert.match(hmTaPh, /line-height:\s*30px;/, ".hm-dispatch placeholder must vertically center inside 30px bar row");
  const compTaPh = cssBlock(pagesCss, /^\.composer textarea:placeholder-shown\s*\{/m);
  assert.match(compTaPh, /line-height:\s*30px;/, ".composer placeholder must vertically center inside 30px bar row");
  const rvDrop = cssBlock(chatCss, /^\.rv-repo-btn, \.rv-branch-btn\s*\{/m);
  assert.doesNotMatch(rvDrop, /var\(--r-pill\)/, "Review repo/branch dropdowns must not use button pill radius");
  assert.match(rvDrop, /border-radius:\s*var\(--r-control\);/, "Review repo/branch dropdowns must use --r-control");
  for (const [size, px] of [["xs", 12], ["sm", 14], ["md", 18], ["lg", 24], ["xl", 44], ["xxl", 58]]) {
    const b = cssBlock(agents, new RegExp(`^\\.avatar\\.unit-badge\\.avatar--${size} \\.unit-svg\\s*\\{`, "m"));
    assert.match(b, new RegExp(`width:\\s*${px}px;`), `avatar--${size} icon must use integer ${px}px width`);
    assert.match(b, new RegExp(`height:\\s*${px}px;`), `avatar--${size} icon must use integer ${px}px height`);
  }
  for (const [label, src, pat] of [
    [".hm-to > span", pagesCss, /^\.hm-to > span\s*\{/m],
    [".hm-chip > span", pagesCss, /^\.hm-chip > span\s*\{/m],
    [".control-pill > span, .control-pill time", pagesCss, /^\.control-pill > span, \.control-pill time\s*\{/m],
    [".mode-chip > span", chatCss, /^\.mode-chip > span\s*\{/m],
    [".ntf-chip > span", screensCss, /^\.ntf-chip > span\s*\{/m],
    [".sa-child-branch > span", agents, /^\.sa-child-branch > span\s*\{/m],
    [".yaml-chip > span", screensCss, /^\.yaml-chip > span\s*\{/m],
  ]) {
    const b = cssBlock(src, pat);
    assert.match(b, /display:\s*block;/, `${label} must use display: block so text-box trim applies`);
    assert.match(b, /text-box:\s*trim-both cap alphabetic;/, `${label} must set text-box trim`);
  }
  const btnSpan = cssBlock(componentsCss, /^\.btn > span\s*\{/m);
  assert.match(btnSpan, /display:\s*block;/, ".btn > span must use display: block so text-box trim applies");
  assert.doesNotMatch(btnSpan, /display:\s*(inline-)?flex;/, ".btn > span must not use flex layout");
  for (const [label, src, pat] of [
    [".btn:not(:has(> *))", componentsCss, /^\.btn:not\(:has\(> \*\)\)\s*\{/m],
    [".seg button:not(:has(> *))", componentsCss, /^\.seg button:not\(:has\(> \*\)\)\s*\{/m],
    [".kbd-rec:not(:has(> *))", pagesCss, /^\.kbd-rec:not\(:has\(> \*\)\)\s*\{/m],
  ]) {
    const b = cssBlock(src, pat);
    assert.match(b, /display:\s*inline-block;/, `${label} must use inline-block so text-box trim applies`);
    assert.match(b, /align-content:\s*center;/, `${label} must center trimmed text with align-content`);
  }

  const orbit = cssBlock(agents, /^\.avatar\.unit-badge \.unit-orbit\s*\{/m);
  const orbitArc = cssBlock(agents, /^\.avatar\.unit-badge \.unit-orbit i\s*\{/m);
  assert.match(orbit, /inset:\s*-3px;/);
  assert.match(orbit, /padding:\s*1\.75px;/);
  assert.match(orbit, /border-radius:\s*28%;/);
  assert.match(orbitArc, /conic-gradient\(transparent 70%, currentColor 80% 99%, transparent\)/);
  assert.match(orbitArc, /animation:\s*turn 2\.4s linear infinite;/);

  const inboxTs = fs.readFileSync(path.join(ROOT, "ui/js/views/inbox.ts"), "utf8");
  assert.match(inboxTs, /m\.kind === "question" \|\| m\.kind === "access"/, "Inbox All tab must include access requests");
  const toolbarTs = fs.readFileSync(path.join(ROOT, "ui/js/views/toolbar.ts"), "utf8");
  assert.doesNotMatch(toolbarTs, /Stop Mac control|can use your Mac/, "Toolbar control pill must use DEVICE instead of hardcoded Mac");
  const terminalTs = fs.readFileSync(path.join(ROOT, "ui/js/views/terminal.ts"), "utf8");
  assert.doesNotMatch(terminalTs, /css\("--mono"\)/, "Terminal must use --font-mono, not undefined --mono");
  const suggestCss = cssBlock(componentsCss, /^\.mi\[aria-selected="true"\], \.suggest \.mi\[aria-selected="true"\]\s*\{/m);
  assert.match(suggestCss, /background:/, "Autocomplete suggest menu must highlight aria-selected item");
  const workspaceCss = fs.readFileSync(path.join(ROOT, "ui/css/workspace.css"), "utf8");
  const wsTabsSpan = cssBlock(workspaceCss, /^\.ws-tabs \.seg button > span\s*\{/m);
  assert.match(wsTabsSpan, /padding-block:\s*4px;/, ".ws-tabs .seg button > span must reserve vertical padding so text-box never clips descenders");
  const tbBranchSpan = cssBlock(agents, /^\.toolbar-branch span\s*\{/m);
  assert.match(tbBranchSpan, /padding-block:\s*4px;/, ".toolbar-branch span must reserve vertical padding so text-box never clips descenders");
  const setKbd = cssBlock(settings, /^\.settings-window \.shortcut-key, \.settings-window \.kbd-rec\s*\{/m);
  assert.match(setKbd, /font-family:\s*var\(--font\);/, ".settings-window .kbd-rec must use var(--font) instead of hardcoded -apple-system");
  const docketTs = fs.readFileSync(path.join(ROOT, "ui/js/views/docket.ts"), "utf8");
  assert.match(docketTs, /d\.state === "doing" \? "mixed"/, "Docket doing item checkbox must expose aria-checked=mixed");
  for (const sel of [".dk-head > b", ".dk-head > span"]) {
    const b = cssBlock(workspaceCss, new RegExp(`^${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`, "m"));
    assert.match(b, /display:\s*block;/, `${sel} must use display: block so text-box trim aligns mixed sizes`);
    assert.match(b, /text-box:\s*trim-both cap alphabetic;/, `${sel} must set text-box trim`);
  }
  const glassCss = fs.readFileSync(path.join(ROOT, "ui/css/glass.css"), "utf8");
  const dkHead = cssBlock(workspaceCss, /^\.dk-head\s*\{/m);
  assert.match(dkHead, /padding:\s*9px 10px 9px 14px;/, ".dk-head must use symmetric vertical padding");
  const tileHead = cssBlock(pagesCss, /^\.tile-head\s*\{/m);
  assert.match(tileHead, /padding:\s*9px 10px 9px 14px;/, ".tile-head must use symmetric vertical padding");
  const graphBarText = cssBlock(glassCss, /^\.graph-bar h2, \.graph-bar \.graph-count\s*\{/m);
  assert.match(graphBarText, /padding-block:\s*4px;/, ".graph-bar trimmed text must reserve vertical padding for descenders");
  const tnBtn = cssBlock(glassCss, /^\.tn-right \.btn:not\(\.btn--primary\)\s*\{/m);
  assert.match(tnBtn, /color:\s*#f2f6ff;/, "Terminal bar button must stay light-on-dark in Light theme");
  const tnCwd = cssBlock(glassCss, /^\.tn-cwd\s*\{/m);
  assert.match(tnCwd, /white-space:\s*nowrap;/, "Terminal cwd must truncate cleanly on narrow windows");
  assert.match(tnCwd, /text-overflow:\s*ellipsis;/, "Terminal cwd must show ellipsis when truncated");
  const tnOsc = cssBlock(glassCss, /^\.tn-osc\s*\{/m);
  assert.match(tnOsc, /white-space:\s*nowrap;/, "Terminal status pill must never wrap onto two lines");
  const fieldInp = cssBlock(componentsCss, /^\.field input\s*\{/m);
  assert.match(fieldInp, /height:\s*100%;/, ".field input must fill full control height for Fitts hit target");
  const inbQsRow = cssBlock(screensCss, /^\.inb-qs-row\s*\{/m);
  assert.match(inbQsRow, /align-items:\s*start;/, ".inb-qs-row must not stretch shorter sibling cards");
  const actFootBtn = cssBlock(screensCss, /^\.act-drawer-foot \.btn\s*\{/m);
  assert.doesNotMatch(actFootBtn, /margin-left:\s*auto;/, ".act-drawer-foot .btn must not scatter every action button");
  const lightErr = cssBlock(pagesCss, /^:root\[data-theme="light"\] \.step-bad, :root\[data-theme="light"\] \.m-error\s*\{/m);
  assert.match(lightErr, /color:\s*#b91c1c;/, "Light-mode error text must meet WCAG AA >= 4.5:1 contrast");
  const hmDisp = cssBlock(pagesCss, /^\.hm-dispatch\s*\{/m);
  const compRule = cssBlock(pagesCss, /^\.composer\s*\{/m);
  const chatComp = cssBlock(chatCss, /^\.composer\s*\{/m);
  const cRow = cssBlock(chatCss, /^\.c-row\s*\{/m);
  const hmTa = cssBlock(pagesCss, /^\.hm-dispatch textarea\s*\{/m);
  const compTa = cssBlock(pagesCss, /^\.composer textarea\s*\{/m);
  const compIb = cssBlock(pagesCss, /^\.composer \.ib\s*\{/m);
  assert.match(hmDisp, /border-radius:\s*16px;/, ".hm-dispatch must match unified 16px chatbox radius");
  assert.match(compRule, /border-radius:\s*16px;/, ".composer must match unified 16px chatbox radius");
  assert.match(hmDisp, /padding:\s*6px;/, ".hm-dispatch must match unified 6px chatbox padding");
  assert.match(chatComp, /padding:\s*6px;/, ".composer must match unified 6px chatbox padding");
  assert.match(hmDisp, /gap:\s*4px;/, ".hm-dispatch gap must match .c-row gap");
  assert.match(cRow, /gap:\s*4px;/, ".c-row gap must stay 4px");
  assert.match(hmDisp, /width:\s*min\(var\(--read-measure\),\s*100%\);/, ".hm-dispatch must use --read-measure width");
  assert.match(hmTa, /max-height:\s*180px;/, ".hm-dispatch textarea max-height must match .composer");
  assert.match(compTa, /max-height:\s*180px;/, ".composer textarea max-height must match .hm-dispatch");
  assert.match(compTa, /color:\s*var\(--label\);/, ".composer textarea must set explicit label color");
  assert.match(compTa, /outline:\s*none;/, ".composer textarea must drop browser outline");
  assert.match(compIb, /border-radius:\s*var\(--r-pill\);/, ".composer .ib must reuse --r-pill instead of 50%");
  const homeTs = read("ui/js/views/home.ts");
  const composeTs = read("ui/js/views/compose.ts");
  assert.match(homeTs, /<form class="hm-dispatch glass"/, ".hm-dispatch must carry .glass for identical rim shading");
  assert.match(homeTs, /data-grow="180"/, ".hm-dispatch data-grow must match 180px max-height");
  assert.match(composeTs, /data-grow="180"/, ".composer data-grow must match 180px max-height");
  const tileHeadSpan = cssBlock(pagesCss, /^\.tile-head > b, \.tile-head > span:not\(\.flex\):not\(\.tile-state\)\s*\{/m);
  assert.match(tileHeadSpan, /display:\s*block;/, ".tile-head span trim rule must not override .flex or .tile-state");
  const tileState = cssBlock(pagesCss, /^\.tile-state\s*\{/m);
  assert.match(tileState, /display:\s*block;/, ".tile-state must use display: block with text-box trim");
  assert.match(tileState, /text-box:\s*trim-both cap alphabetic;/, ".tile-state must trim text box");
  assert.match(glassCss, /:is\(\.composer,\s*\.hm-dispatch\)\s*\{/, "Home and Agent chatboxes must share unified glass surface and focus styles");
  assert.doesNotMatch(toolbarTs, /⇧⌘|Ctrl\+Shift\+/, "toolbar.ts must derive stop shortcut via symbols() instead of raw strings");
  assert.match(toolbarTs, /class="title-btn"[\s\S]*?chevrons-up-down/, ".title-btn menu trigger must show chevrons-up-down");
  assert.match(toolbarTs, /conv-title[\s\S]*?chevrons-up-down/, ".conv-title popup must use chevrons-up-down");
  const agentsTs = read("ui/js/views/agents.ts");
  assert.match(agentsTs, /class="popup\$\{plain \? " popup--plain" : ""\}"[\s\S]*?\$\{icon\("chevrons-up-down"\)\}/, "agents.ts popup() must always render chevrons-up-down");

  const allowedGridCenter = new Set([".drop-zone", ".ws-gutter, .ws-corner", ".ws-drop"]);
  for (const file of fs.readdirSync(path.join(UI, "css")).filter((f) => f.endsWith(".css"))) {
    const css = read(`ui/css/${file}`);
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const sel = m[1].trim();
      const body = m[2];
      if (/place-items:\s*center/.test(body) && /display:\s*(inline-)?grid/.test(body) && !allowedGridCenter.has(sel)) {
        assert.fail(`${file} uses grid place-items centering on "${sel}"`);
      }
      if (/display:\s*(inline-)?flex/.test(body) && /text-box\s*:/.test(body)) {
        assert.fail(`${file} applies text-box on flex container "${sel}" (ignored in Chromium)`);
      }
      if (/text-box\s*:/.test(body) && /overflow\s*:\s*hidden/.test(body) && !/padding-block\s*:\s*[1-9]|padding\s*:\s*[1-9]/.test(body)) {
        assert.fail(`${file} combines text-box with overflow:hidden without vertical padding on "${sel}"`);
      }
    }
  }
  const walkTs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkTs(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
  for (const file of walkTs(path.join(UI, "js"))) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/<(button|span)[^>]*class="[^"]*\b(btn|chip|popup|hm-to|hm-chip|mode-chip|control-pill|ntf-chip|sa-child-branch|rv-repo-btn|rv-branch-btn|rv-mini|note-send-btn|note-source-toggle|yaml-chip)\b[^"]*"[^>]*>([^<]*\$\{icon\([^)]+\)\}[^<]*[A-Za-z][^<]*)<\/\1>/g)) {
      const inner = m[3].replace(/\$\{icon\([^)]*\)\}/g, "").trim();
      if (inner) assert.fail(`${rel} has bare text "${inner}" next to icon() inside .${m[2]}`);
    }
    if (rel !== "ui/js/system.ts" && rel !== "ui/js/keys.ts") {
      const osMatch = src.match(/Quick Look|Show in Finder|Show in Explorer|⇧⌘|Ctrl\+Shift\+/);
      if (osMatch) assert.fail(`${rel} has hardcoded OS/shortcut text "${osMatch[0]}" — use system.ts or keys.ts`);
    }
  }
});

test("rendered geometry stays centered and aligned across themes and platforms", async (t) => {
  const browser = findBrowser();
  if (!browser) {
    if (process.env.REQUIRE_BROWSER === "1") assert.fail("No Chromium-based browser found for layout verification");
    t.skip("No Chromium-based browser installed");
    return;
  }

  const indexHtml = read("ui/index.html");
  const cssLinks = [...indexHtml.matchAll(/href="(css\/[^"]+\.css)"/g)].map(
    (m) => `<link rel="stylesheet" href="file://${path.join(UI, m[1])}" />`,
  );
  assert.ok(cssLinks.length >= 10, "expected stylesheet links in ui/index.html");

  const iconsJs = read("ui/js/icons.js");
  const icons = {};
  for (const m of iconsJs.matchAll(/"([a-z0-9-]+)":\s*"((?:\\.|[^"])*)"/g)) {
    icons[m[1]] = JSON.parse('"' + m[2] + '"');
  }
  const ic = (name, cls = "") =>
    `<svg class="lucide${cls ? " " + cls : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${icons[name] || ""}</svg>`;

  const glyphsMod = await import(`file://${path.join(UI, "js/glyphs.js")}`);
  const gEntries = Object.entries(glyphsMod.GLYPHS);
  const av = (i, color, size = "avatar--xs", working = false) =>
    `<span class="avatar unit-badge prov--${color} ${size}${working ? " working" : ""}">${working ? `<span class="unit-orbit"><i></i></span>` : ""}<svg class="unit-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${gEntries[i % gEntries.length][1]}</svg></span>`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-layout-"));
  try {
    const glyphSvgs = gEntries
      .map(([k, v]) => `<svg class="glyph-check" data-k="${k}" width="24" height="24" viewBox="0 0 24 24">${v}</svg>`)
      .join("");

    const modes = [
      { theme: "dark", platform: "macos" },
      { theme: "light", platform: "macos" },
      { theme: "dark", platform: "windows" },
      { theme: "light", platform: "windows" },
    ];

    for (const { theme, platform } of modes) {
      const html = `<!doctype html><html lang="en" data-theme="${theme}" data-platform="${platform}" data-accent="cobalt" data-text-size="default">
<head><meta charset="utf-8"/>${cssLinks.join("\n")}<style>
.settings-window{position:relative;left:auto;top:auto;transform:none;animation:none !important;opacity:1 !important;width:780px;height:auto;}
.sw-body{overflow:visible !important;}
</style></head>
<body>
<div class="settings-window glass--strong">
  <nav class="sw-side"><div class="sw-nav"><button class="row sel"><span id="sq-ic" class="sq-icon" style="--c:var(--blue)">${ic("settings")}</span><span class="name">General</span></button></div></nav>
  <section class="sw-main">
    <header class="sw-head"><h1>General</h1><button id="sw-close" class="ib sw-close">${ic("x")}</button></header>
    <div class="sw-body">
      <div class="group"><div class="group-title">Other computers</div><div class="list">
        <div class="li"><span class="label"><b><span class="peer-name"><span class="peer-dot peer-dot--on"></span>DASHPC</span></b><small>RTX 5070 · Connected</small></span><span class="peer-row-end"><button id="test-btn" class="btn btn--pill">Test</button><button id="peer-more" class="ib peer-more">${ic("ellipsis")}</button></span></div>
        <div class="li set-more-row"><details class="set-more" open><summary>${ic("chevron-right", "chev")}<span>Advanced</span></summary><div class="set-more-list">
          <div class="li"><span class="label"><b>Allow remote jobs</b></span><button class="switch" role="switch" aria-checked="true"></button></div>
          <div class="li"><form class="bot-api-fields"><label class="field"><input value="0.0.0.0"/></label><label class="field bot-port"><input value="48195"/></label><button class="btn btn--pill btn--primary">Save</button></form></div>
          <div class="li" id="tailscale-row"><span class="label"><b>Tailscale</b></span><button class="btn btn--pill">Get Tailscale</button></div>
        </div></details></div>
      </div></div>
      <div class="group"><div class="group-title">Autonomy</div><div class="list">
        <div class="li" id="num-1"><span class="label"><b>At the same time</b></span><span class="set-number"><input type="number" value="4"/><span>agents</span></span></div>
        <div class="li" id="num-2"><span class="label"><b>Keep for you</b></span><span class="set-number"><input type="number" value="25"/><span>%</span></span></div>
        <div class="li" id="num-3"><span class="label"><b>Start fresh at</b><small>Fixed at 160K tokens.</small></span><span class="set-number"><input type="number" value="80"/><span>%</span></span></div>
        <div class="li" id="sw-1"><span class="label"><b>Notify me</b></span><button class="switch" role="switch" aria-checked="true"></button></div>
        <div class="li" id="sw-2"><span class="label"><b>Keep this Mac awake</b><small>While agents work.</small></span><button class="switch" role="switch" aria-checked="false"></button></div>
        <div class="li"><span class="field secret-field"><input value="123456"/><button id="secret-eye" class="secret-eye">${ic("eye")}</button></span></div>
      </div></div>
      <div class="closed-tray is-open">
        <button id="ct-a" class="ct-head">${av(0, "claude", "avatar--xs")}<b>Opus</b><span class="ct-plus">${ic("plus")}</span></button>
        <button id="ct-b" class="ct-head">${av(1, "gemini", "avatar--xs")}<b>Vesta</b><span class="ct-plus">${ic("plus")}</span></button>
        <button id="ct-c" class="ct-head">${av(2, "codex", "avatar--xs")}<b>Oberon</b><span class="ct-plus">${ic("plus")}</span></button>
      </div>
      <div class="sidebar" style="position:relative;inset:auto;">
        <div id="av-sm">${av(0, "claude", "avatar--sm", true)}</div>
        <div id="av-md">${av(1, "gemini", "avatar--md", true)}</div>
        <div id="av-lg">${av(2, "codex", "avatar--lg", true)}</div>
      </div>
      <form id="comp" class="composer glass" style="position:relative;left:auto;bottom:auto;transform:none;width:420px;margin-top:12px;">
        <div class="c-row">
          <button type="button" id="clip-btn" class="ib">${ic("paperclip")}</button>
          <textarea rows="1" placeholder="Message Vesta"></textarea>
          <button type="button" id="modes-btn" class="ib modes-btn">${ic("sliders-horizontal")}</button>
          <button type="submit" id="send-btn" class="send go">${ic("arrow-up")}</button>
        </div>
      </form>
      <form id="hm-comp" class="hm-dispatch glass" style="position:relative;width:420px;margin:12px 0 0;">
        <textarea rows="1" placeholder="Ask your team…"></textarea>
        <button type="submit" id="hm-send" class="send">${ic("arrow-up")}</button>
      </form>
      <div class="tile-head" id="th-row" style="margin-top:12px;"><b>Vesta</b><span class="tile-state">Needs you</span><span class="flex"></span></div>
      <div class="graph-bar" id="gb-row" style="margin-top:8px;"><h2>Vault map</h2><span class="graph-count">12 notes</span></div>
      <div class="ws-tabs" style="margin-top:8px;"><div class="seg"><button type="button" id="ws-tab-btn" aria-selected="true"><span>Agypqj</span></button></div></div>
      <button type="button" class="chip toolbar-branch" id="tb-br-btn" style="margin-top:8px;">${ic("git-branch")}<span>Agypqj</span></button>
      <div class="term-head term-native-bar" id="tn-bar" style="margin-top:8px;"><span class="tn-left"><b>PowerShell</b><span class="tn-cwd">long-folder</span><span class="tn-osc">Not running</span></span><span class="tn-right"><button type="button" class="btn btn--pill" id="tn-end">End session</button></span></div>
      <div class="m m-error" id="err-row" style="margin-top:8px;"><span>Peer timeout</span></div>
      <div style="display:flex;gap:12px;margin-top:12px;">
        <span id="att-ic" class="att-ic">${ic("file-text")}</span>
        <button id="att-x" class="att-x" style="position:relative;inset:auto;opacity:1;">${ic("x")}</button>
        <button id="jump-btn" class="jump" style="position:relative;inset:auto;margin:0;opacity:1;transform:none;">${ic("arrow-down")}</button>
        <span id="sa-mark" class="sa-child-mark">${ic("check")}</span>
        <button id="dk-chk" class="dk-check">${ic("check")}</button>
        <span id="w-mark" class="m-work" style="margin:0;"><span id="w-mark-i" class="w-mark">${ic("check")}</span></span>
        <span id="todo-mk" class="todo-mark">${ic("check")}</span>
        <button id="na-ref" class="na-refresh" style="position:relative;inset:auto;">${ic("refresh-cw")}</button>
        <button id="ban-x" class="banner" style="position:relative;padding:0;width:auto;min-height:0;box-shadow:none;background:none;animation:none;"><span id="ban-x-i" class="x" style="opacity:1;">${ic("x")}</span></button>
      </div>
      <div class="capsule glass" style="margin-top:12px;">
        <div class="seg seg--glass" id="tb-seg">
          <span class="thumb" id="tb-thumb"></span>
          <button type="button" role="tab" id="tb-chat" aria-selected="true">${ic("message-circle")}</button>
          <button type="button" role="tab" id="tb-term" aria-selected="false">${ic("square-terminal")}</button>
        </div>
        <span class="cap-sep"></span>
        <button class="ib" id="tb-diff">${ic("git-compare")}</button>
        <button class="ib" id="tb-ws">${ic("layout-grid")}</button>
        <button class="ib" id="tb-info">${ic("info")}</button>
        <button class="ib" id="tb-more">${ic("ellipsis")}</button>
      </div>
      <div id="all-icons" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:12px;">
        ${Object.keys(icons).map((name) => `<button type="button" class="ib" data-icon-name="${name}">${ic(name)}</button>`).join("")}
      </div>
    </div>
  </section>
</div>
<div style="position:absolute;left:-9999px;">${glyphSvgs}</div>
<pre id="out"></pre>
<script>
const delta = (p, c) => {
  const a = p.getBoundingClientRect(), b = c.getBoundingClientRect();
  return { dx: +((b.left + b.width / 2) - (a.left + a.width / 2)).toFixed(2), dy: +((b.top + b.height / 2) - (a.top + a.height / 2)).toFixed(2) };
};
const r = {};
const tbThumb = document.getElementById("tb-thumb");
const tbChat = document.getElementById("tb-chat");
tbThumb.style.width = tbChat.offsetWidth + "px";
tbThumb.style.transform = "translateX(" + (tbChat.offsetLeft - (parseFloat(getComputedStyle(tbThumb).left) || 0)) + "px)";
r.tbThumbSvg = delta(tbThumb, tbChat.querySelector("svg"));
r.tbThumbSize = { w: +tbThumb.getBoundingClientRect().width.toFixed(2), h: +tbThumb.getBoundingClientRect().height.toFixed(2) };
for (const id of ["sw-close", "peer-more", "secret-eye", "sq-ic", "clip-btn", "modes-btn", "send-btn", "hm-send", "att-ic", "att-x", "jump-btn", "sa-mark", "dk-chk", "w-mark-i", "todo-mk", "na-ref", "ban-x-i", "tb-chat", "tb-term", "tb-diff", "tb-ws", "tb-info", "tb-more"]) {
  const el = document.getElementById(id);
  r[id] = delta(el, el.querySelector("svg"));
}
r.offCenterIcons = [];
for (const btn of document.querySelectorAll("#all-icons > button")) {
  const d = delta(btn, btn.querySelector("svg"));
  if (Math.abs(d.dx) > 0.5 || Math.abs(d.dy) > 0.5) r.offCenterIcons.push({ name: btn.dataset.iconName, ...d });
}
const hmR = document.getElementById("hm-comp").getBoundingClientRect();
const hmSendR = document.getElementById("hm-send").getBoundingClientRect();
r.hmGaps = {
  right: +(hmR.right - hmSendR.right).toFixed(2),
  top: +(hmSendR.top - hmR.top).toFixed(2),
  bottom: +(hmR.bottom - hmSendR.bottom).toFixed(2),
};
const compR = document.getElementById("comp").getBoundingClientRect();
const clipR = document.getElementById("clip-btn").getBoundingClientRect();
const sendR = document.getElementById("send-btn").getBoundingClientRect();
r.composerGaps = {
  left: +(clipR.left - compR.left).toFixed(2),
  right: +(compR.right - sendR.right).toFixed(2),
  top: +(clipR.top - compR.top).toFixed(2),
  bottom: +(compR.bottom - clipR.bottom).toFixed(2),
};
const snapBar = (id) => {
  const el = document.getElementById(id);
  const cs = getComputedStyle(el);
  const bf = getComputedStyle(el, "::before");
  const ta = el.querySelector("textarea");
  const tcs = getComputedStyle(ta);
  const pcs = getComputedStyle(ta, "::placeholder");
  const row = el.querySelector(".c-row") || el;
  const rcs = getComputedStyle(row);
  return {
    radius: cs.borderRadius,
    pad: cs.padding,
    bg: cs.backgroundColor,
    shadow: cs.boxShadow,
    pos: cs.position,
    iso: cs.isolation,
    gap: rcs.gap,
    beforeContent: bf.content,
    beforeBg: bf.backgroundImage,
    beforePad: bf.padding,
    taColor: tcs.color,
    taOutline: tcs.outlineStyle,
    taMaxH: tcs.maxHeight,
    phColor: pcs.color,
  };
};
r.chatParity = { comp: snapBar("comp"), home: snapBar("hm-comp") };
r.cascadeBugs = [];
for (const el of document.querySelectorAll("*")) {
  const cs = getComputedStyle(el);
  const tb = cs.getPropertyValue("text-box-trim") || "";
  if (!tb || tb === "none") continue;
  const d = cs.display;
  if (/flex|grid/.test(d)) {
    r.cascadeBugs.push("text-box on " + d + ": " + el.tagName + "." + el.className);
  }
  if (cs.overflow === "hidden" || cs.overflowY === "hidden") {
    const pt = parseFloat(cs.paddingTop) || 0;
    const pb = parseFloat(cs.paddingBottom) || 0;
    if (pt < 2 || pb < 2) {
      r.cascadeBugs.push("text-box+overflow:hidden pad=" + pt + "/" + pb + ": " + el.tagName + "." + el.className);
    }
  }
}
r.tileStateDisplay = getComputedStyle(document.querySelector("#th-row .tile-state")).display;
const parseRgb = (s) => { const m = s.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/); return m ? [+m[1], +m[2], +m[3]] : [0,0,0]; };
const lum = ([r,g,b]) => { const f = (v) => { v/=255; return v<=0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055,2.4); }; return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b); };
const cr = (a,b) => { const l1=lum(a), l2=lum(b); return +((Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)).toFixed(2); };
r.tnEndContrast = cr(parseRgb(getComputedStyle(document.getElementById("tn-end")).color), parseRgb(getComputedStyle(document.getElementById("tn-bar")).backgroundColor));
r.errContrast = cr(parseRgb(getComputedStyle(document.getElementById("err-row")).color), ${theme === "dark" ? "[30,33,42]" : "[255,255,255]"});
const tb = document.getElementById("test-btn").getBoundingClientRect();
const pm = document.getElementById("peer-more").getBoundingClientRect();
r.testMore = { hDelta: +(tb.height - pm.height).toFixed(2), dy: +((tb.top + tb.height / 2) - (pm.top + pm.height / 2)).toFixed(2) };

const s1r = document.querySelector("#sw-1 .switch").getBoundingClientRect();
const s2r = document.querySelector("#sw-2 .switch").getBoundingClientRect();
const l1r = document.getElementById("sw-1").getBoundingClientRect();
const l2r = document.getElementById("sw-2").getBoundingClientRect();
r.switches = {
  w1: +s1r.width.toFixed(2), h1: +s1r.height.toFixed(2),
  w2: +s2r.width.toFixed(2), h2: +s2r.height.toFixed(2),
  rightDelta: +(s1r.right - s2r.right).toFixed(2),
  dy1: +((s1r.top + s1r.height / 2) - (l1r.top + l1r.height / 2)).toFixed(2),
  dy2: +((s2r.top + s2r.height / 2) - (l2r.top + l2r.height / 2)).toFixed(2),
};

const rights = ["num-1", "num-2", "num-3"].map((id) => document.querySelector("#" + id + " .set-number").getBoundingClientRect().right);
r.numSpread = +(Math.max(...rights) - Math.min(...rights)).toFixed(2);
r.numSwitchDelta = +(rights[0] - s1r.right).toFixed(2);

const tsBefore = getComputedStyle(document.getElementById("tailscale-row"), "::before");
r.tailscaleDivider = { content: tsBefore.content, left: parseFloat(tsBefore.left), right: parseFloat(tsBefore.right), height: parseFloat(tsBefore.height) };

r.tray = ["ct-a", "ct-b", "ct-c"].map((id) => {
  const pill = document.getElementById(id);
  const pr = pill.getBoundingClientRect();
  const avEl = pill.querySelector(".avatar");
  const ar = avEl.getBoundingClientRect();
  const plEl = pill.querySelector(".ct-plus");
  const plr = plEl.getBoundingClientRect();
  return {
    id,
    avSvg: delta(avEl, avEl.querySelector("svg")),
    plSvg: delta(plEl, plEl.querySelector("svg")),
    edgeDelta: +((ar.left - pr.left) - (pr.right - plr.right)).toFixed(2),
    rowDy: +((ar.top + ar.height / 2) - (plr.top + plr.height / 2)).toFixed(2),
  };
});

r.avatars = ["av-sm", "av-md", "av-lg"].map((id) => {
  const avEl = document.querySelector("#" + id + " .avatar");
  const orbit = avEl.querySelector(".unit-orbit");
  return { id, svg: delta(avEl, avEl.querySelector("svg")), orbitShown: getComputedStyle(orbit).display !== "none" };
});

r.offCenterGlyphs = [];
for (const s of document.querySelectorAll("svg.glyph-check")) {
  const b = s.getBBox();
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  if (Math.abs(cx - 12) > 0.75 || Math.abs(cy - 12) > 0.75) r.offCenterGlyphs.push(s.dataset.k);
}
document.getElementById("out").textContent = JSON.stringify(r);
</script></body></html>`;

      const file = path.join(tmp, `${theme}-${platform}.html`);
      fs.writeFileSync(file, html);
      const dom = execFileSync(
        browser,
        ["--headless=new", "--disable-gpu", "--dump-dom", `file://${file}`],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      const m = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
      assert.ok(m, `missing geometry output for ${theme}/${platform}`);
      const r = JSON.parse(m[1]);
      const ctx = `${theme}/${platform}`;

      for (const id of ["sw-close", "peer-more", "secret-eye", "sq-ic", "clip-btn", "modes-btn", "send-btn", "hm-send", "att-ic", "att-x", "jump-btn", "sa-mark", "dk-chk", "w-mark-i", "todo-mk", "na-ref", "ban-x-i", "tb-chat", "tb-term", "tb-diff", "tb-ws", "tb-info", "tb-more"]) {
        assert.ok(Math.abs(r[id].dx) <= 0.5 && Math.abs(r[id].dy) <= 0.5, `${ctx} ${id} off-center: ${JSON.stringify(r[id])}`);
      }
      assert.ok(Math.abs(r.tbThumbSvg.dx) <= 0.5 && Math.abs(r.tbThumbSvg.dy) <= 0.5, `${ctx} tb-thumb SVG off-center: ${JSON.stringify(r.tbThumbSvg)}`);
      assert.equal(r.tbThumbSize.w, 32, `${ctx} tb-thumb width`);
      assert.equal(r.tbThumbSize.h, 32, `${ctx} tb-thumb height`);
      assert.deepEqual(r.offCenterIcons, [], `${ctx} off-center circle icons`);
      assert.ok(Math.abs(r.hmGaps.top - r.hmGaps.bottom) <= 0.5, `${ctx} home dispatch send gaps asymmetric: ${JSON.stringify(r.hmGaps)}`);
      assert.ok(Math.abs(r.composerGaps.left - r.composerGaps.right) <= 0.5 && Math.abs(r.composerGaps.top - r.composerGaps.bottom) <= 0.5, `${ctx} composer gaps asymmetric: ${JSON.stringify(r.composerGaps)}`);
      for (const k of ["radius", "pad", "bg", "shadow", "gap", "beforeContent", "beforeBg", "beforePad", "taColor", "taOutline", "taMaxH", "phColor"]) {
        assert.equal(r.chatParity.home[k], r.chatParity.comp[k], `${ctx} chatbar ${k} mismatch: home=${r.chatParity.home[k]} comp=${r.chatParity.comp[k]}`);
      }
      assert.equal(r.tileStateDisplay, "block", `${ctx} .tile-state must compute display: block`);
      assert.ok(r.tnEndContrast >= 4.5, `${ctx} .tn-right .btn contrast too low: ${r.tnEndContrast}`);
      assert.ok(r.errContrast >= 4.5, `${ctx} .m-error contrast too low: ${r.errContrast}`);
      assert.deepEqual(r.cascadeBugs, [], `${ctx} computed cascade bugs: ${r.cascadeBugs.join("; ")}`);
      assert.ok(Math.abs(r.testMore.hDelta) <= 0.5 && Math.abs(r.testMore.dy) <= 0.5, `${ctx} Test/More mismatch: ${JSON.stringify(r.testMore)}`);
      assert.equal(r.switches.w1, 34, `${ctx} switch1 width`);
      assert.equal(r.switches.h1, 20, `${ctx} switch1 height`);
      assert.equal(r.switches.w2, 34, `${ctx} switch2 width`);
      assert.equal(r.switches.h2, 20, `${ctx} switch2 height`);
      assert.ok(Math.abs(r.switches.rightDelta) <= 0.5, `${ctx} switch rightDelta: ${r.switches.rightDelta}`);
      assert.ok(Math.abs(r.switches.dy1) <= 0.5 && Math.abs(r.switches.dy2) <= 0.5, `${ctx} switch vertical center: ${JSON.stringify(r.switches)}`);
      assert.ok(r.numSpread <= 0.5, `${ctx} team number controls not right-aligned: ${r.numSpread}`);
      assert.ok(Math.abs(r.numSwitchDelta) <= 0.5, `${ctx} team number controls not flush with switches: ${r.numSwitchDelta}`);
      assert.ok(r.tailscaleDivider.height > 0 && r.tailscaleDivider.left > 0 && r.tailscaleDivider.right > 0, `${ctx} tailscale divider missing: ${JSON.stringify(r.tailscaleDivider)}`);
      for (const item of r.tray) {
        assert.ok(Math.abs(item.avSvg.dx) <= 0.5 && Math.abs(item.avSvg.dy) <= 0.5, `${ctx} ${item.id} avatar SVG off-center`);
        assert.ok(Math.abs(item.plSvg.dx) <= 0.5 && Math.abs(item.plSvg.dy) <= 0.5, `${ctx} ${item.id} plus SVG off-center`);
        assert.ok(Math.abs(item.edgeDelta) <= 0.5 && Math.abs(item.rowDy) <= 0.5, `${ctx} ${item.id} tray pill asymmetry: ${JSON.stringify(item)}`);
      }
      for (const avItem of r.avatars) {
        assert.ok(Math.abs(avItem.svg.dx) <= 0.5 && Math.abs(avItem.svg.dy) <= 0.5, `${ctx} ${avItem.id} SVG off-center: ${JSON.stringify(avItem.svg)}`);
        assert.equal(avItem.orbitShown, true, `${ctx} ${avItem.id} spinning orbit ring hidden`);
      }
      assert.deepEqual(r.offCenterGlyphs, [], `${ctx} off-center glyphs`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("button and selector ink stays vertically centered in rendered pixels", async (t) => {
  const browser = findBrowser();
  if (!browser) {
    if (process.env.REQUIRE_BROWSER === "1") assert.fail("No Chromium-based browser found for ink-centering verification");
    t.skip("No Chromium-based browser available");
    return;
  }
  const zlib = require("node:zlib");
  const cssOrder = ["tokens.css", "base.css", "components.css", "pages.css", "markdown.css", "chat.css", "glass.css", "sidebar.css", "agents.css", "screens.css", "settings.css", "sheets.css", "workspace.css", "color.css", "windows.css"];
  const cssLinks = cssOrder.map((f) => `<link rel="stylesheet" href="file://${path.join(ROOT, "ui/css", f)}"/>`);
  const controls = [
    ["Remove", `<button class="btn" id="c0" style="background:#2b303c;color:#f5f7fb;box-shadow:none">Remove</button>`],
    ["Save", `<button class="btn" id="c1" style="background:#2b303c;color:#f5f7fb;box-shadow:none">Save</button>`],
    ["Add server", `<button class="btn btn--primary" id="c2" style="background:#006ee6;color:#fff;box-shadow:none">Add server</button>`],
    ["Reset", `<button class="btn set-disc" id="c3" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>Reset</span></button>`],
    ["$10 a wk", `<button class="popup" id="c4" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>$10 a wk</span></button>`],
    ["Send now", `<button class="btn btn--pill note-send-btn" id="c5" style="background:#1c2538;color:#7ab8ff;box-shadow:none"><span>Send now</span></button>`],
    ["Test", `<button class="btn btn--pill rv-mini" id="c6" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>Test</span></button>`],
    ["Test bare", `<button class="btn btn--pill rv-mini" id="c7" style="background:#2b303c;color:#f5f7fb;box-shadow:none">Test</button>`],
    ["Connected", `<span class="chip chip--ok" id="c8" style="background:#142922;color:#34d399;box-shadow:none"><span>Connected</span></span>`],
    ["Dark", `<div class="seg" style="background:transparent;padding:0"><button role="tab" aria-selected="true" id="c9" style="background:#2b303c;color:#f5f7fb;box-shadow:none">Dark</button></div>`],
    ["Cmd+K", `<button class="kbd-rec" id="c10" style="background:#2b303c;color:#f5f7fb;box-shadow:none">Cmd+K</button>`],
    ["Number 85", `<span class="set-number" id="c11" style="background:#2b303c;box-shadow:none"><input type="number" value="85" style="color:#f5f7fb;background:transparent"/><span>%</span></span>`],
    ["Done", `<span class="act-status act-status--done" id="c12" style="background:#142922;color:#34d399;height:24px;padding:0 8px"><span>Done</span></span>`],
    ["Home to", `<button class="hm-to" id="c13" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>Vesta</span></button>`],
    ["Home chip", `<button class="hm-chip" id="c14" style="background:#2b303c;color:#f5f7fb;box-shadow:none;padding:0 11px"><span>Vesta</span></button>`],
    ["Mode chip", `<button class="mode-chip" id="c15" style="background:#1c2538;color:#7ab8ff;box-shadow:none"><span>Plan first</span></button>`],
    ["Docket head", `<div class="dk-head" id="c16" style="background:#2b303c;color:#f5f7fb;padding:0 12px;height:32px"><b>Docket</b><span>18 left</span></div>`],
    ["Tile head", `<div class="tile-head" id="c17" style="background:#2b303c;color:#f5f7fb;padding:0 12px;height:32px"><b>Vesta</b><span class="tile-state">Needs you</span></div>`],
    ["Graph bar", `<div class="graph-bar" id="c18" style="background:#2b303c;color:#f5f7fb;padding:0 12px;height:36px;width:240px"><h2 style="margin:0;font-size:15px">Vault</h2><span class="graph-count" style="font-size:11px">12 notes</span></div>`],
    ["Descender ws-tab", `<div class="ws-tabs" style="background:transparent"><div class="seg" style="background:transparent;padding:0"><button type="button" id="c19" aria-selected="true" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>Agypqj</span></button></div></div>`],
    ["Descender branch", `<button type="button" class="chip toolbar-branch" id="c20" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>Agypqj</span></button>`],
    ["Descender popup", `<button type="button" class="popup" id="c21" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>Agypqj</span></button>`],
    ["Descender hm-to", `<button type="button" class="hm-to" id="c22" style="background:#2b303c;color:#f5f7fb;box-shadow:none"><span>Agypqj</span></button>`],
    ["Descender hm-chip", `<button type="button" class="hm-chip" id="c23" style="background:#2b303c;color:#f5f7fb;box-shadow:none;padding:0 11px"><span>Agypqj</span></button>`],
  ];
  const html = `<!doctype html><html data-theme="dark" data-platform="${process.platform === "win32" ? "windows" : "macos"}" data-accent="cobalt" data-text-size="default"><head><meta charset="utf-8"/>${cssLinks.join("\n")}<style>html,body{height:auto!important;margin:0;background:#0e1015}html{padding:0}body{padding:16px;display:flex;flex-direction:column;gap:12px;align-items:flex-start}body button,body .chip,body input,body .set-number,body .act-status,body .dk-head,body .tile-head,body .graph-bar{border-radius:0!important;border:0!important;box-shadow:none!important}</style></head><body>${controls.map(([, h]) => h).join("\n")}<script>
    window.addEventListener("load", () => {
      document.title = JSON.stringify(${JSON.stringify(controls.map(([n]) => n))}.map((n, i) => {
        const el = document.getElementById("c" + i);
        const r = el.getBoundingClientRect();
        const kid = el.children.length === 2 ? el.children[1].getBoundingClientRect() : null;
        return { n, x: Math.round(r.left * 2), y: Math.round(r.top * 2), w: Math.round(r.width * 2), h: Math.round(r.height * 2), splitX: kid ? Math.round((kid.left - r.left) * 2) : 0 };
      }));
    });
  </script></body></html>`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-ink-"));
  try {
    const file = path.join(tmp, "ink.html");
    const png = path.join(tmp, "ink.png");
    fs.writeFileSync(file, html);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--window-size=400,1400", "--force-device-scale-factor=2", "--dump-dom", `file://${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const tm = dom.match(/<title>(.*?)<\/title>/s);
    assert.ok(tm, "missing ink geometry title");
    const boxes = JSON.parse(tm[1]);
    execFileSync(browser, ["--headless=new", "--disable-gpu", "--window-size=400,1400", "--force-device-scale-factor=2", `--screenshot=${png}`, `file://${file}`], { stdio: "ignore" });
    const buf = fs.readFileSync(png);
    let pos = 8, w = 0, h = 0, colorType = 6, idat = [];
    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString("ascii", pos + 4, pos + 8);
      const data = buf.subarray(pos + 8, pos + 8 + len);
      if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); colorType = data[9]; }
      else if (type === "IDAT") idat.push(data);
      else if (type === "IEND") break;
      pos += 12 + len;
    }
    const bpp = colorType === 6 ? 4 : 3;
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = w * bpp;
    const px = Buffer.alloc(h * stride);
    const paeth = (a, b, c) => {
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    };
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)];
      const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? px[y * stride + x - bpp] : 0;
        const b = y > 0 ? px[(y - 1) * stride + x] : 0;
        const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
        const v = row[x];
        px[y * stride + x] = (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + b : f === 3 ? v + ((a + b) >> 1) : v + paeth(a, b, c)) & 255;
      }
    }
    const rgb = (x, y) => [px[(y * w + x) * bpp], px[(y * w + x) * bpp + 1], px[(y * w + x) * bpp + 2]];
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    const failures = [];
    for (const b of boxes) {
      const bg = rgb(Math.floor(b.x + b.w / 2), b.y + 2);
      const isDescender = b.n.startsWith("Descender ");
      const scanBounds = (x0, x1) => {
        let y0 = b.y + b.h, y1 = b.y;
        for (let y = b.y + 2; y < b.y + b.h - 2; y++) {
          for (let x = x0; x < x1; x++) {
            if (dist(rgb(x, y), bg) > 45) {
              if (y < y0) y0 = y;
              if (y > y1) y1 = y;
            }
          }
        }
        return y1 >= y0 ? { top: y0 - b.y, bottom: (b.y + b.h - 1) - y1, mid: (y0 + y1) / 2 } : null;
      };
      const all = scanBounds(b.x + 2, b.x + b.w - 2);
      if (!all) {
        failures.push(`${b.n}: no ink pixels detected`);
        continue;
      }
      if (isDescender) {
        if (all.top < 4 || all.bottom < 4) {
          failures.push(`${b.n}: ascender/descender clipped (T=${all.top}px B=${all.bottom}px at 2x)`);
        }
        continue;
      }
      if (b.splitX > 0) {
        const left = scanBounds(b.x + 2, b.x + b.splitX - 2);
        const right = scanBounds(b.x + b.splitX, b.x + b.w - 2);
        if (!left || !right) {
          failures.push(`${b.n}: missing row ink left=${!!left} right=${!!right}`);
        } else if (Math.abs(left.mid - right.mid) > 2) {
          failures.push(`${b.n} mixed-size row ink misaligned: L=${left.mid.toFixed(1)} R=${right.mid.toFixed(1)} (d=${(left.mid - right.mid).toFixed(1)} at 2x)`);
        }
        continue;
      }
      if (all.top < 8 || all.bottom < 8) {
        failures.push(`${b.n}: expected inner text ink bounds, got T=${all.top}px B=${all.bottom}px`);
        continue;
      }
      if (Math.abs(all.top - all.bottom) > 2) {
        failures.push(`${b.n} ink off-center vertically: T=${all.top}px B=${all.bottom}px (dy=${all.top - all.bottom} at 2x)`);
      }
    }
    assert.deepEqual(failures, [], failures.join("\n"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
