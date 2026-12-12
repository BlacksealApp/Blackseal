// Run with node_modules/.bin/electron test/smoke.cjs
const { app, BrowserWindow } = require("electron"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const folder = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "bs-smoke-")),
);
app.setPath("userData", folder);
fs.mkdirSync(path.join(folder, "ProjectA"));
fs.mkdirSync(path.join(folder, "ProjectB"));
fs.writeFileSync(
  path.join(folder, "workspace.json"),
  JSON.stringify({
    cwd: folder,
    vaults: { [folder]: folder },
    servers: [],
    mail: [],
    panes: Array.from({ length: 4 }, (_, i) => ({
      name: "Test " + i,
      cwd: i < 2 ? path.join(folder, i ? "ProjectB" : "ProjectA") : "",
      provider: "shell",
      enabled: [],
      model: "",
    })),
  }),
);
require("../core/main.cjs");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app
  .whenReady()
  .then(async () => {
    const w = BrowserWindow.getAllWindows()[0],
      wc = w.webContents;
    wc.on("console-message", (_, m) => {
      if (m.level === "error") console.error(m.message);
    });
    const js = (source) => wc.executeJavaScript(source);
    await new Promise((r) => wc.once("did-finish-load", r));
    await delay(650);
    // The bundled display face loads under the page's Content-Security-Policy.
    assert.equal(
      await js(
        "document.fonts.load('400 36px \"Grenze Gotisch\"').then((f) => f.length > 0 && getComputedStyle($('.wordmark')).fontFamily.includes('Grenze Gotisch'))",
      ),
      true,
    );
    assert.equal(await js("document.querySelectorAll('section').length"), 4);
    assert.equal(
      await js(
        "!$('#start').hidden && $('#grid').hidden && !state.running.length",
      ),
      true,
    );
    assert.equal(
      await js("document.querySelectorAll('#agents .sigil').length"),
      4,
    );
    await js("$('#agents button').click()");
    await delay(450);
    assert.equal(
      await js("focus === 0 && !!document.activeElement.closest('.term')"),
      true,
    );
    await js("display(null); enter(0)");
    assert.equal(await js("state.running.length"), 1);
    await js("display(-1); Promise.all([1,2,3].map(launch))");
    await delay(550);
    assert.equal(await js("state.running.length"), 4);
    const before = await js("api.action('read')");
    assert.equal(before.agentProjects[0], path.join(folder, "ProjectA"));
    assert.equal(before.agentProjects[1], path.join(folder, "ProjectB"));
    await js("api.action('organization')");
    const after = await js("api.action('read')");
    assert.equal(after.cwd, after.organization);
    assert.deepEqual(after.agentProjects, before.agentProjects);
    await js("api.action('project',{path:" + JSON.stringify(folder) + "})");
    console.log(
      "PASS: separate agent folders and shared focus changes during active sessions",
    );
    await js("slots.forEach((_,i)=>api.write(i,'echo $((278*3))\\r'))");
    await delay(700);
    assert.equal(
      await js(
        "slots.every(s=>Array.from({length:s.term.rows},(_,n)=>s.term.buffer.active.getLine(n)?.translateToString(true)).includes('834'))",
      ),
      true,
    );
    await js("api.write(0, \"echo 'Continue with this change?'\\r\")");
    await delay(700);
    assert.equal(
      await js("document.querySelector('.asking .status')?.textContent"),
      "QUESTION",
    );
    assert.equal(await js("$('#attention').hidden"), false);
    await js("slots[0].term.input('\\r')");
    await delay(500);
    assert.equal(await js("$('#attention').hidden"), true);
    console.log("PASS: question highlight and keyboard dismissal");
    await js("display(0)");
    assert.equal(
      await js("document.querySelectorAll('header .paneHead').length"),
      1,
    );
    await js("display(2);display(0);display(-1)");
    assert.equal(
      await js("document.querySelectorAll('#grid .paneHead').length"),
      4,
    );
    await js(
      "openPage('servers');openPage('mail');openPage('usage');openPage('control');close()",
    );
    await js(
      "openPage('projects'); openPage('edit:1'); $('#provider').value='claude'; $('#provider').onchange(); $('#model').value='opus'; $('#model').onchange()",
    );
    assert.equal(await js("document.querySelector('#effort').max"), "5");
    assert.equal(
      await js("[...$('#model').options].some(o=>o.value==='fable')"),
      true,
    );
    await js("$('#model').value='haiku';$('#model').onchange()");
    assert.equal(await js("$('#effort').disabled"), false);
    await js("$('#provider').value='codex'; $('#provider').onchange()");
    assert.equal(
      await js("[...$('#model').options].some(o=>o.value==='gpt-6.3-astra')"),
      true,
    );
    await js("$('#model').value='__custom__';$('#model').onchange()");
    assert.equal(await js("$('#customModel').hidden"), false);
    await js("api.action('stop',{i:1})");
    await delay(200);
    await js(
      "$('#customModel').value='gpt-6.3-astra';api.action('configure',{i:1,name:'Astra test',provider:'codex',model:$('#customModel').value,effort:''})",
    );
    assert.equal(
      await js("(async()=> (await api.action('read')).panes[1].model)()"),
      "gpt-6.3-astra",
    );
    await js(
      "api.action('configure',{i:1,name:'Claude test',provider:'claude',model:'claude-fable-5-2[1m]',effort:'medium'})",
    );
    assert.equal(
      await js("(async()=> (await api.action('read')).panes[1].model)()"),
      "claude-fable-5-2[1m]",
    );
    await js(
      "(async()=>{Object.assign(state,await api.action('read'));openPage('edit:1')})()",
    );
    assert.equal(await js("$('#model').value"), "claude-fable-5-2[1m]");
    assert.equal(await js("$('#effort').dataset.level"), "medium");
    await js("close();openPage('brain')");
    await delay(300);
    assert.equal(await js("!!document.querySelector('#network')"), true);
    await js(
      "document.querySelector('#noteName').value='Brief';document.querySelector('#noteText').value='[[Notes]]';document.querySelector('#saveNote').click()",
    );
    await delay(250);
    assert.equal(
      fs.readFileSync(path.join(folder, "Brief.md"), "utf8"),
      "[[Notes]]",
    );
    console.log("PASS: model picker, effort slider, Brain and saved Markdown");
    console.log(
      "PASS: four interactive shells, terminal output and all drawers",
    );
    // Exercise the optional composer without launching a model or spending quota.
    const result = await js(`(async()=>{
      const el=document.createElement('div'),sent=[];
      document.body.append(el);
      const chat=chatPane.mount(el,0,{send:async x=>sent.push(x.text),unread(){}});
      chat.update({provider:"codex",name:"Example",model:""},"/test",[],true);
      const input=el.querySelector("textarea");
      function send(text){
        input.value=text;input.oninput();
        input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));
      }
      send("first");send("second");send("third");
      const before=sent.length;
      chat.event({kind:"done"});
      await Promise.resolve();
      chat.event({kind:"done",stopped:true});
      await Promise.resolve();
      const paused=!el.querySelector(".ch-queue").hidden;
      const after=sent.slice();
      el.querySelector('[data-c="resume"]').click();
      el.remove();
      return {before,after,paused,sent};
    })()`);
    assert.deepEqual(result, {
      before: 1,
      after: ["first", "second"],
      paused: true,
      sent: ["first", "second", "third"],
    });
    // Settings offers a single update button; an unpackaged run has no build stamp.
    await js("openPage('settings')");
    assert.deepEqual(
      await js(
        "({button: $('[data-act=update]')?.textContent, disabled: $('[data-act=update]')?.disabled, update: state.update, build: state.build})",
      ),
      {
        button: "Check for updates",
        disabled: false,
        update: null,
        build: null,
      },
    );
    await js("close()");
    app.quit();
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
setTimeout(() => app.exit(2), 15000).unref();
