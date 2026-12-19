const { app, BrowserWindow, ipcMain, nativeTheme } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { DEFAULTS } = require("../core/keybinds.cjs");
const transcript = require("../ui/js/transcript.js");

const root = path.resolve(__dirname, "..");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-screenshots-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
nativeTheme.themeSource = "light";
const now = Date.now();
const folder = "/Projects/Observatory";
const agents = [
  ["lyra", "Lyra", "claude", "Opus", "lead"],
  ["orion", "Orion", "codex", "Codex", "engineer"],
  ["halley", "Halley", "antigravity", "Gemini", "reviewer"],
].map(([id, name, provider, label, role]) => ({
  id, name, provider, label, roles: [role], model: "", effort: "high",
  enabled: true, chatty: true, running: false, terminal: false,
  folder: { path: folder }, runs: {}, tier: role === "lead" ? "top" : "mid",
  last: { at: now - 120000 },
}));
const mail = [
  { id: "release", kind: "delivery", fromId: "lyra", from: "Lyra", title: "Observatory is ready for review", body: "## Ready for your review\n\nThe team finished the release checklist.\n\n- **Orion** added keyboard navigation and clearer empty states.\n- **Halley** reviewed the changes and checked the focus order.\n- I collected the decisions in the shared launch brief.\n\n### Next step\n\nReview the changes, then choose a release date. The team is ready for your feedback.", files: [], at: now - 180000, read: false },
  { id: "review", kind: "delivery", fromId: "halley", from: "Halley", title: "Interface review", body: "Keyboard navigation and empty states reviewed. Findings are in the shared notes.", files: [], at: now - 420000, read: true },
  { id: "task", kind: "task", fromId: "lyra", from: "Lyra", toId: "orion", toName: "Orion", body: "Add keyboard navigation and clearer empty states to Observatory.", at: now - 1500000, agentRead: true },
  { id: "result", kind: "result", replyTo: "task", fromId: "orion", from: "Orion", toId: "lyra", toName: "Lyra", body: "Keyboard navigation and empty states are ready for review. The focused checks passed.", at: now - 600000, agentRead: true },
];
const state = {
  agents, mail, live: {}, timers: [], roles: [], prefs: {},
  docket: [
    { id: 1, text: "Choose a release date", state: "open" },
    { id: 2, text: "Add keyboard navigation", state: "done", doneBy: "orion", doneAt: now - 600000 },
    { id: 3, text: "Review the interface", state: "done", doneBy: "halley", doneAt: now - 420000 },
  ],
  settings: { keys: {}, keybinds: DEFAULTS, autoWake: true },
  workspace: { folder, organization: "/Projects/Organization", brain: "/Projects/Organization/Brain", focusProject: true, projects: [], locations: [] },
  models: {}, tools: { installed: { claude: true, codex: true, antigravity: true }, servers: [], available: [] },
};
const notes = [
  { name: "Notes/Launch brief.md", text: "# Launch brief\n\nA shared place for decisions, context and the next step.\n\n## Observatory\n\nA small workspace for planning a release together.\n\n## Ready to share\n\n- Keyboard navigation throughout the interface\n- Empty states that explain what to do next\n- A focused review from a second agent\n\n## Decisions\n\nKeep the first release small. Make the primary action clear on every screen.\n\nSee [[Interface review]] for the review notes.\n\n## Next\n\nChoose a release date after the final review.", at: now, rev: "demo" },
  { name: "Notes/Interface review.md", text: "# Interface review\n\nKeyboard navigation and empty states reviewed by Halley.\n\nThe primary actions are reachable from the keyboard. Focus remains visible.\n\nRelated: [[Launch brief]].", at: now - 600000, rev: "demo" },
];
const replies = {
  lyra: "The team has finished the release review.\n\n### What changed\n\n- Orion added **keyboard navigation** and clearer empty states.\n- Halley reviewed the implementation and checked the focus order.\n- I updated the **launch brief** with the decisions and next steps.\n\nThe summary is in your Inbox. Choose a release date when you’re ready.",
  orion: "Keyboard navigation is ready.\n\n- Tab moves through the primary controls in order.\n- Focus stays visible when switching views.\n- Empty states explain the next available action.\n\nThe focused checks passed. I sent the changes to Halley for review.",
  halley: "I reviewed Orion’s changes.\n\n### Review\n\nThe focus order follows the layout, controls have clear labels, and empty states point to a useful next step.\n\nNo blocking findings. I sent the review back to Lyra and saved the notes in the shared Brain.",
};
function chat(id) {
  const t = transcript.create();
  for (const [kind, value, at] of [
    ["user", { text: id === "lyra" ? "Help the team get Observatory ready to share. Ask Orion to improve keyboard navigation, and Halley to review it. Bring me a summary when it’s ready." : id === "orion" ? "Add keyboard navigation and clearer empty states to Observatory. Send it to Halley for review." : "Review Orion’s keyboard navigation and empty states. Share any findings with Lyra." }, now - 1500000],
    ["start", {}, now - 1499000],
    ["tool", { id: "review", name: "Read", label: "Read the launch brief", status: "done", output: "Reviewed Notes/Launch brief.md" }, now - 1490000],
    ["text", { id: "reply", text: replies[id] }, now - 180000],
    ["done", {}, now - 180000],
  ]) transcript.apply(t, kind, value, at);
  return { agent: id, chat: { id: "demo-" + id, title: "Prepare Observatory for release", provider: agents.find(a => a.id === id).provider, at: now }, seq: 5, transcript: t };
}
ipcMain.handle("demo", (_, op, args) => {
  if (op === "hello") return { state, control: {}, platform: "darwin" };
  if (op === "openChat") return chat(args.id);
  if (op === "notes") return notes;
  if (["theme", "glass", "thumb", "used", "markRead"].includes(op)) return null;
  throw Error("Screenshot demo does not implement " + op);
});

async function capture() {
  const out = path.join(root, "docs/screenshots");
  fs.mkdirSync(out, { recursive: true });
  const win = new BrowserWindow({
    width: 1440, height: 960, show: false, frame: false,
    webPreferences: { preload: path.join(__dirname, "screenshot-preload.cjs"), contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  const errors = [];
  win.webContents.on("console-message", (event) => {
    if (event.level === "error") errors.push(event.message);
  });
  const js = source => win.webContents.executeJavaScript(source);
  await win.loadFile(path.join(root, "ui/index.html"));
  for (let i = 0; i < 100; i++) {
    if (await js('document.querySelector("#connection").hidden')) break;
    if (i === 99) throw Error("Renderer did not connect to the screenshot fixture");
    await delay(100);
  }
  await js('localStorage.setItem("theme","light"); document.documentElement.dataset.theme="light"; document.documentElement.dataset.motion="reduce"');
  await js('document.fonts.ready.then(() => true)');
  for (const page of ["home", "chat", "workspace", "inbox", "notes", "activity"]) {
    await js(`(async () => {
      const {ui} = await import("./js/store.js");
      const {go} = await import("./js/app.js");
      if (${JSON.stringify(page)} === "workspace") ui.panels = ["lyra", "orion", "halley"];
      if (${JSON.stringify(page)} === "inbox") ui.mail.selected = "release";
      if (${JSON.stringify(page)} === "notes") ui.notes.selected = "Notes/Launch brief.md";
      go(${JSON.stringify(page === "chat" ? "agent" : page)}, "lyra");
    })()`);
    await delay(500);
    await js('document.activeElement?.blur()');
    if (errors.length) throw Error(errors.join("\n"));
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, page + ".png"), image.toPNG());
    console.log("Captured " + page + ".png");
  }
  win.destroy();
}
app.whenReady().then(capture).then(() => app.quit()).catch(error => {
  console.error(error);
  app.exit(1);
});
app.on("will-quit", () => fs.rmSync(profile, { recursive: true, force: true }));
