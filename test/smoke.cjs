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
    // + lists agents not on screen and a draft; nothing is created until Create.
    await js("dispatch('addAgent')");
    await delay(150);
    assert.equal(await js("page"), "open");
    await js("dispatch('newAgent')");
    await delay(200);
    assert.equal(await js("page === 'edit:new' && !!$('#agentName').value"), true);
    await js("close()");
    assert.equal(await js("state.panes.length"), 4);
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
    for (let t = 0; t < 40; t++) {
      await delay(100);
      if (await js("slots.every(s=>Array.from({length:s.term.rows},(_,n)=>s.term.buffer.active.getLine(n)?.translateToString(true)).includes('834'))")) break;
    }
    assert.equal(
      await js(
        "slots.every(s=>Array.from({length:s.term.rows},(_,n)=>s.term.buffer.active.getLine(n)?.translateToString(true)).includes('834'))",
      ),
      true,
    );
    await js("api.write(0, \"echo 'Continue with this change?'\\r\")");
    // Wait for the prompt to show rather than a fixed time; startup work can slow the shell.
    for (let t = 0; t < 40 && !(await js("!!document.querySelector('.asking .status')")); t++)
      await delay(100);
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
      "openPage('servers');openPage('mail');openPage('team');openPage('questions');openPage('task');openPage('preview:0');openPage('edit:0');openPage('usage');openPage('control');close()",
    );
    await js(
      "openPage('projects'); openPage('edit:1'); $('#pick').value='claude|opus'; $('#pick').onchange()",
    );
    assert.equal(await js("document.querySelector('#effort').max"), "5");
    assert.equal(
      await js("[...$('#model').options].some(o=>o.value==='fable')"),
      true,
    );
    await js("$('#pick').value='claude|haiku';$('#pick').onchange()");
    assert.equal(await js("$('#effort').disabled"), false);
    await js("$('#pick').value='codex|'; $('#pick').onchange()");
    assert.equal(
      await js("[...$('#model').options].some(o=>o.value==='gpt-6.3-astra')"),
      true,
    );
    await js("$('#pick').value='codex|__custom__';$('#pick').onchange()");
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
    assert.equal(await js("$('#pick').value"), "claude|claude-fable-5-2[1m]");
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
    // Exercise the chat desk without launching a model or spending quota.
    const result = await js(`(async()=>{
      const el=document.createElement('div'),sent=[],answers=[];
      document.body.append(el);
      const chat=chatPane.mount(el,0,{send:async x=>{sent.push(x.text);return {steered:sent.length>1}},answer:(i,id,allow)=>answers.push([id,allow]),unread(){},note(){},stop(){}});
      chat.update({provider:"codex",name:"Sol - M1",model:"",effort:"medium"},"/test",[],true);
      const input=el.querySelector(".ch-input"),bar=el.querySelector(".ch-model").textContent;
      function type(t){input.focus();document.execCommand("insertText",false,t);}
      type("first");
      chat.submit();
      await Promise.resolve();
      const busy=el.querySelector(".ch").classList.contains("busy");
      const stopShown=el.querySelector(".ch-send").classList.contains("stop");
      // Mid-turn: a big paste becomes a chip, and sending steers the running turn.
      input.focus();
      const dt=new DataTransfer();dt.setData("text/plain",Array.from({length:12},(_,n)=>"line "+n).join("\\n"));
      input.dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true}));
      const chipLabel=input.querySelector(".chip")?.textContent;
      type(" and this");
      chat.submit();
      await Promise.resolve();
      chat.event({kind:"landed",value:{text:"first"}});
      chat.event({kind:"think",value:{id:"r",delta:""}});
      chat.event({kind:"think",value:{id:"r",text:"plan",done:true,ms:2000}});
      chat.event({kind:"tool",value:{id:"t",name:"Bash",label:"npm test",status:"running"}});
      chat.event({kind:"tool",value:{id:"t",status:"done",output:"ok",lines:1}});
      chat.event({kind:"text",value:{id:"a",delta:"**Do"}});
      chat.event({kind:"text",value:{id:"a",delta:"ne**"}});
      chat.event({kind:"ask",value:{id:"p1",tool:"Bash",label:"rm -rf build"}});
      await new Promise(r=>requestAnimationFrame(()=>r()));
      el.querySelector("[data-allow]").click();
      const rows=[...el.querySelectorAll(".ch-row:not(.ch-live)")].map(r=>r.className.replace("ch-row ","").split(" ")[0]);
      const thought=el.querySelector(".ch-thought").textContent.trim();
      const tool=el.querySelector(".ch-tool").textContent.replace(/\\s+/g," ").trim();
      const reply=el.querySelector(".ch-md").innerHTML;
      // The steered message never landed: when the turn ends it goes back into the composer.
      chat.event({kind:"done",value:{stopped:false,error:null}});
      const restored=input.textContent;
      const idle=!el.querySelector(".ch").classList.contains("busy");
      el.remove();
      return {bar,busy,stopShown,chipLabel,sentSecond:sent[1].includes("line 11")&&sent[1].endsWith("and this"),rows,thought,tool,reply,answers,restored:restored.includes("line 0"),idle};
    })()`);
    assert.deepEqual(result, {
      bar: "codex · medium",
      busy: true,
      stopShown: true,
      chipLabel: "Pasted · 12 lines",
      sentSecond: true,
      rows: ["user", "user", "think", "tool", "assistant"],
      thought: "thought for 2s ▸",
      tool: "● Bash npm test · 1 line",
      reply: "<p><b>Done</b></p>",
      answers: [["p1", true]],
      restored: true,
      idle: true,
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
