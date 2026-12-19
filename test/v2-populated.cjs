const assert = require("node:assert/strict");

exports.fixtures = (ipc) => {
  const handle = ipc.handle.bind(ipc);
  ipc.handle = (channel, run) => handle(channel, (event, op, args) => {
    if (channel === "action" && op === "usage") {
      const hours = {};
      for (const [key, scale] of Object.entries({ claude: 70, codex: 30, gemini: 40 }))
        hours[key] = Array.from({ length: 672 }, (_, i) => i % 24 < 11 ? scale * (i % 7 + 2) * 100 : 0);
      return { hours, days: 28, start: new Date().setHours(0, 0, 0, 0) - 27 * 86400000 };
    }
    if (channel === "action" && op === "openrouter")
      return { summary: { cap: 10, spent: 3.58, remaining: 6.42, label: "Monthly budget" } };
    return run(event, op, args);
  });
};

exports.check = async ({ js, until, click, type, shot, win }) => {
  win.setContentSize(1280, 820);
  await js('document.documentElement.dataset.theme="light";document.documentElement.dataset.transparency="reduce"');
  const action = (op, args) => js("desk.action(" + JSON.stringify(op) + "," + JSON.stringify(args) + ")");
  const { id: a } = await action("addAgent", { name: "Atlas", provider: "claude" });
  const { id: b } = await action("addAgent", { name: "Vega", provider: "claude" });
  await action("saveNote", { name: "Notes/Design", text: "See [[Notes/Launch]]." });
  await action("saveNote", { name: "Notes/Launch", text: "---\ntags: [launch, plan]\n---\n# Launch\n\nReview [[Notes/Design]] before shipping.\n\n## Steps\n\n- [x] Test hover\n- [ ] Verify sidebar\n\n| Page | Status |\n| --- | --- |\n| Inbox | Ready |" });
  await click("[data-go=notes]");
  await click('.note-row[data-name="Notes/Launch"]');
  await until('document.querySelector(".note-page table") && document.querySelector(".note-backlinks")');
  await shot("notes");
  await click("[data-act=noteMap]");
  await until('document.querySelector(".vg-edge") && document.querySelector(".vg-svg").clientHeight >= 300');
  await shot("map");
  assert.ok(await js(`(() => {
    const boxes = [...document.querySelectorAll(".vg-pill")].map(el => el.getBoundingClientRect());
    return boxes.length >= 2 && boxes.every((a,i) => a.width && boxes.slice(i+1).every(b =>
      a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));
  })()`));
  await js('document.querySelector(".vg-node").dispatchEvent(new PointerEvent("pointerover", {bubbles:true}))');
  await until('document.querySelector(".vg-hover-card.on .vg-hc-title")?.textContent');
  await type(".graph-sheet input", "Launch");
  await until('document.querySelector(".vg-node.dim")');
  await click("[data-zoom=in]");
  await until('document.querySelector(".vg-zpct").textContent === "125%"');
  await click("[data-fit]");
  await until('document.querySelector(".vg-zpct").textContent === "100%"');
  await click(".graph-sheet [data-close]");
  await until('!document.querySelector(".graph-sheet")');
  assert.equal(await js('document.querySelector(".yaml-chip--tag").textContent'), "#launch");
  assert.ok(await js('document.querySelector("[data-act=copyNote]")?.offsetWidth > 0'));
  await click(".yaml-chip--tag");
  await until('document.querySelectorAll(".note-row").length === 1');
  await click(".ntf-chip");
  await until('document.querySelectorAll(".note-row").length === 2');
  const now = Date.now();
  const task = { id: "job", kind: "task", body: "Check the sidebar", fromId: a, toId: b, from: "Atlas", toName: "Vega", at: now - 86400000, agentRead: true };
  const result = { id: "reply", kind: "result", replyTo: "job", body: "Sidebar passed", fromId: b, toId: a, from: "Vega", toName: "Atlas", at: now };
  const other = { ...task, id: "next", body: "Check the toolbar", agentRead: false, at: now };
  const inject = (mail) => js('import("./js/store.js").then(({desk, emit})=>{desk.mail=' + JSON.stringify(mail) + ';emit("change",{mail:true})})');
  await inject([result, other, task]);
  await click("[data-go=activity]");
  await until('document.querySelector(".act-row")');
  await shot("activity");
  assert.equal(await js('document.querySelectorAll(".act-row").length'), 2);
  assert.equal(await js('document.querySelector(".act-meta").textContent'), "2 events · 1 completed · 1 waiting");
  for (const order of ["012", "021", "102", "120", "201", "210"]) {
    await inject([...order].map(i => [task, result, other][i]));
    await js("new Promise(resolve => requestAnimationFrame(() => resolve(true)))");
    assert.deepEqual(await js('[...document.querySelectorAll(".act-row")].map(row=>row.dataset.id).sort()'), ["job", "next"], order);
  }
  await click('.act-row[data-id=job]');
  await until('document.querySelector(".act-result")?.innerText.includes("Sidebar passed")');
  await type("[data-input=activitySearch]", "passed");
  await until('document.querySelectorAll(".act-row").length === 1');
  await type("[data-input=activitySearch]", "");
  await inject([task, other, result, { ...result, id: "extra", body: "Second check" }]);
  await until('document.querySelectorAll(".act-result").length === 2');
  assert.equal(await js('document.querySelectorAll(".act-row").length'), 2);
  await inject([result, { ...other, at: now - 86400000 }]);
  await until('document.querySelectorAll(".act-meta").length === 2');
  assert.equal(await js('document.querySelectorAll(".act-row").length'), 2);
  const usage = {};
  for (const [kind, primary, secondary] of [["claude", 74, 42], ["codex", 100, 86], ["gemini", 38, 29]])
    usage[kind] = { limits: { primary: { used_percent: primary, window_minutes: 300, resets_at: now / 1000 + 3600 }, secondary: { used_percent: secondary, window_minutes: 10080, resets_at: now / 1000 + 172800 } } };
  await js('import("./js/store.js").then(({desk})=>{desk.settings.keys={openrouter:true};desk.usage=' + JSON.stringify(usage) + '})');
  await click("[data-go=usage]");
  await until('document.querySelectorAll(".ua-meter").length === 7');
  await shot("usage");
  assert.deepEqual(await js('[...document.querySelectorAll(".ua-meter [role=progressbar]")].map(m=>Number(m.getAttribute("aria-valuenow")))'), [26,58,0,14,62,71,64]);
  assert.equal(await js('document.querySelectorAll(".ua-limit-pill").length'), 1);
  await click(".ua-filter[data-v=claude]");
  await until('document.querySelector(".u-big b").textContent === "406K" && document.querySelector(".u-leg-btn.active")?.dataset.v === "claude"');
  await click(".u-leg-btn.active");
  await until('document.querySelector(".u-big b").textContent === "812K" && !document.querySelector(".u-acc.active")');
  assert.equal(await js('document.querySelectorAll(".hbars--today .hb").length'), 11);
  await js('document.querySelector(".hb").dispatchEvent(new PointerEvent("pointerover",{bubbles:true}))');
  await until('document.querySelector(".u-tip.on")?.textContent.includes("tokens")');
  for (const [range, selector, count] of [["week", ".hb-pair", 7], ["month", ".hb", 28]]) {
    await click("[data-act=usageRange][data-v=" + range + "]");
    await until('document.querySelectorAll(".hbars--' + range + ' ' + selector + '").length === ' + count);
  }
  for (const page of ["home", "workspace", "inbox", "activity", "notes", "usage", "agent"]) {
    await click(page === "agent" ? ".row--agent" : ".sidebar [data-go=" + page + "]");
    await until(page === "home" ? 'document.querySelector(".home-hero")' : page === "agent" ? 'document.querySelector(".title-btn")' : 'document.querySelector(".toolbar h1")?.innerText.toLowerCase() === "' + page + '"');
    for (const fullscreen of [true, false]) {
      win.webContents.send("event", "fullscreen", fullscreen);
      for (const hidden of [false, true]) {
        if (hidden) await click(".side-toggle");
        await until(`(() => {
          const rect = s => document.querySelector(s).getBoundingClientRect();
          const button = rect(".side-toggle"), title = rect(".toolbar-title");
          return button.left === ${fullscreen ? 12 : 86} &&
            Math.abs(button.top + button.bottom - title.top - title.bottom) <= 2 &&
            ${hidden ? "Math.abs(title.left - button.right - 14) <= 1" : "title.left > 180"};
        })()`);
        if (hidden && fullscreen && page === "agent") await shot("chat");
      }
      await click(".side-toggle");
    }
  }
  console.log("Populated Notes, Activity and Usage passed");
  await click(".sidebar [data-go=usage]");
  await until('document.querySelector(".toolbar [data-seg=usage] .thumb")?.style.width');
  await click('.row--agent[data-agent="' + a + '"]');
  await until('document.querySelector(".toolbar .cap-sep")');
  assert.equal(await js('document.querySelector(".toolbar .cap-sep").offsetWidth'), 1);
  assert.equal(await js('document.querySelector(".toolbar .cap-sep").getAttribute("style")'), null);
  const long = "x".repeat(900);
  const text = long + "\n\n`" + long + "`\n\n```js\nconst a = \"" + long + "\";\n```\n\n| A | B | C | D | E | F |\n|---|---|---|---|---|---|\n|" + "averyveryverylongunbrokentablecell|".repeat(6);
  await js('import("./js/chats.js").then(async c=>{const s=await import("./js/store.js");const o=await c.openChat(' + JSON.stringify(a) + ');const push=(kind,value)=>s.emit("chat",{agent:o.agent,chat:o.chat.id,seq:c.chatOf(o.agent).seq+1,at:Date.now(),kind,value});push("start",{});push("text",{id:"wide",text:' + JSON.stringify(text) + '});push("tool",{id:"t",name:"Bash",label:' + JSON.stringify(long) + ',status:"done",output:' + JSON.stringify(long) + '});push("done",{})})');
  await until('document.querySelector(".md-table") && document.querySelector("details.step")');
  await js('document.querySelectorAll(".m-work, details.step").forEach(d=>d.open=true)');
  const fits = (host) => js(`(() => {
    const host = document.querySelector(${JSON.stringify(host)}), table = host.querySelector(".md-table");
    const wide = [host, ...host.querySelectorAll("*")].filter(el => !el.closest(".md-table, svg") && getComputedStyle(el).display !== "inline" && el.scrollWidth > el.clientWidth + 1 && el.clientWidth);
    table.scrollLeft = 50;
    return { wide: wide.map(el => el.className || el.tagName), table: table.scrollWidth > table.clientWidth ? table.scrollLeft : "fits" };
  })()`);
  const inChat = await fits(".convo");
  await shot("wide");
  await js('import("./js/store.js").then(({desk,emit})=>{desk.timers=[{id:"r",kind:"continue",reset:true,toId:' + JSON.stringify(a) + ',at:Date.now()+3600000}];emit("change",{timers:true})})');
  await until('document.querySelector("[data-act=cancelResume]")');
  await shot("resume");
  await js('import("./js/store.js").then(({desk,emit})=>{desk.timers=[];emit("change",{timers:true})})');
  await click(".sidebar [data-go=workspace]");
  await until('document.querySelector(".tile .md-table")');
  await js('document.querySelectorAll(".m-work, details.step").forEach(d=>d.open=true)');
  const inTile = await fits('.tile[data-tile="' + a + '"] .tile-body');
  assert.equal(await js('getComputedStyle(document.querySelector(".toolbar"),"::before").display'), "none");
  await shot("tiles");
  assert.deepEqual([inChat.wide, inTile.wide], [[], []]);
  assert.equal(inTile.table, 50);
  await click('.tile[data-tile="' + a + '"] [data-act=newChat]');
  await until('document.activeElement.matches("textarea[data-input=draft]")');
  assert.equal(await js('document.querySelector(".toolbar h1").textContent'), "Workspace");
  await action("setting", { resumeAfterReset: false });
  await until('import("./js/store.js").then(({desk})=>desk.settings.resumeAfterReset === false)');
  console.log("Toolbar change, wide chat text, resume notice and workspace button passed");
};
