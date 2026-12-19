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
  assert.deepEqual(await js('[...document.querySelectorAll(".ua-meter [role=progressbar]")].map(m=>Number(m.getAttribute("aria-valuenow")))'), [74,42,100,86,38,29,36]);
  assert.equal(await js('document.querySelectorAll(".ua-limit-pill").length'), 1);
  await click(".ua-filter[data-v=claude]");
  await until('document.querySelector(".u-big b").textContent === "406K" && document.querySelector(".u-leg-btn.active")?.dataset.v === "claude"');
  await click(".u-leg-btn.active");
  await until('document.querySelector(".u-big b").textContent === "812K" && !document.querySelector(".u-acc.active")');
  console.log("Populated Notes, Activity and Usage passed");
};
