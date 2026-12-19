const assert = require("node:assert/strict");
const { Menu, dialog } = require("electron");
const { setTimeout: delay } = require("node:timers/promises");
const keybinds = require("../core/keybinds.cjs");
const CODES = { ArrowDown: "Down" };
const MODS = { Cmd: "meta", Ctrl: "control", Alt: "alt", Shift: "shift" };

function menuCombos(items = Menu.getApplicationMenu().items) {
  return items.flatMap((item) => [
    ...[item.accelerator ?? item.getDefaultRoleAccelerator?.()].filter(Boolean).map((keys) => [item.label, String(keys)]),
    ...(item.submenu ? menuCombos(item.submenu.items) : []),
  ]);
}

module.exports = async function keys({ js, until, click, type, wc, home }) {
  const action = (op, args = {}) => js("desk.action(" + JSON.stringify(op) + "," + JSON.stringify(args) + ")");
  async function press(id, repeats = 0) {
    const combo = keybinds.DEFAULTS[id] || id;
    const parts = combo.split("+"),
      key = parts.pop(),
      event = { keyCode: CODES[key] || key, modifiers: parts.map((m) => MODS[m]) };
    for (let i = 0; i <= repeats; i++)
      wc.sendInputEvent({ ...event, type: "keyDown", modifiers: [...event.modifiers, ...(i ? ["isautorepeat"] : [])] });
    wc.sendInputEvent({ ...event, type: "keyUp" });
    await delay(150);
  }
  const has = (selector) => js("!!document.querySelector(" + JSON.stringify(selector) + ")");

  const menu = menuCombos();
  assert.ok(menu.length > 12, JSON.stringify(menu));
  for (const [label, accelerator] of menu) {
    const combo = accelerator.replace(/CommandOrControl|CmdOrCtrl/, "Cmd").replace(/\bPlus$/i, "=");
    if (label === "Settings…") assert.throws(() => keybinds.set({}, "usage", combo), /Settings/, label);
    else assert.throws(() => keybinds.normalize(combo), /reserved/, label + " " + accelerator);
  }
  console.log("Every menu shortcut is unavailable to other actions: " + menu.map((m) => m.join(" ")).join(", "));

  const { id } = await action("addAgent", { name: "Lumen", provider: "claude" });
  const { id: shell } = await action("addAgent", { name: "Vega", provider: "shell" });
  await until('document.querySelectorAll(".row--agent").length === 2');
  let picks = 0;
  const brief = require("node:path").join(home, "brief.txt");
  require("node:fs").writeFileSync(brief, "sample");
  dialog.showOpenDialog = async () => (picks++, { canceled: false, filePaths: [brief] });
  wc.focus();

  await click(".sidebar [data-go=home]");
  await press("attach");
  await until('document.querySelector(".task-box")?.innerText.includes("brief.txt")');
  await click(".sidebar [data-go=usage]");
  await press("attach");
  assert.equal(picks, 1);
  await press("sidebar", 4);
  assert.ok(await has(".window.sidebar-hidden"));
  await press("sidebar");
  assert.ok(!(await has(".window.sidebar-hidden")));
  await press("newAgent", 4);
  await until('document.querySelector(".sheet--na:not(.out)")');
  assert.equal(await js('document.querySelectorAll(".sheet--na").length'), 1);
  await press("newNote");
  await click(".sheet--na [data-close]");
  await until('!document.querySelector(".sheet--na")');
  const before = (await action("notes")).length;
  await press("newNote", 4);
  await until('document.querySelector(".sheet:not(.out) input[name=name]")');
  assert.equal((await action("notes")).length, before + 1);
  await click(".sheet:not(.out) [data-close]");
  await until('!document.querySelector(".sheet")');
  console.log("App shortcuts passed, including held keys and the wrong page");

  await click('.row--agent[data-agent="' + id + '"]');
  await until('document.querySelector(".convo")?.convo?.t');
  await press("attach");
  await until('document.querySelector(".composer .chips")?.innerText.includes("brief.txt")');
  await click(".composer [data-act=dropChip]");
  await press("plan");
  await until('document.querySelector(".composer .mode-chip")?.innerText.includes("Plan First")');
  await press("plan");
  await until('!document.querySelector(".composer .mode-chip")');
  await press("inspector");
  assert.ok(await has(".window.inspecting"));
  await press("inspector");
  assert.ok(!(await has(".window.inspecting")));
  await press("terminal");
  await until('!document.querySelector(".composer")');
  await press("terminal");
  await until('document.querySelector(".composer")');
  await type(".composer textarea", "hold-stop");
  await click(".composer .go");
  await until('document.querySelector(".composer.working") && document.querySelector(".convo .m-agent")');
  await js('document.querySelector(".convo .m-agent").style.minHeight = "4000px"; void 0');
  await delay(700);
  await js('document.querySelector(".convo").scrollTop = 0; void 0');
  await delay(300);
  const left = 'document.querySelector(".convo").scrollHeight - document.querySelector(".convo").clientHeight - document.querySelector(".convo").scrollTop';
  assert.ok((await js(left)) > 1000);
  await press("jump");
  await until(left + " < 80");
  await press("stop");
  await until('document.querySelector(".composer:not(.working)")');
  console.log("Conversation shortcuts passed, including Stop and Jump to latest");

  await click('.row--agent[data-agent="' + shell + '"]');
  await click("[data-act=startTerminal]");
  await until('document.querySelector("[data-act=endTerminal]")');
  for (const key of ["stop", "plan", "attach", "fastMode"]) await press(key);
  await delay(400);
  assert.ok(await has("[data-act=endTerminal]"));
  assert.equal(picks, 2);
  assert.ok(!(await action("snapshot")).agents.find((a) => a.id === shell).plan);
  const zoom = wc.getZoomLevel();
  await press("home");
  await until('document.querySelector(".task-box")');
  assert.equal(wc.getZoomLevel(), zoom);
  console.log("A running terminal survived Stop, and Command-0 went Home");
};
