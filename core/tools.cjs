const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const agents = require("./agents.cjs"),
  brain = require("./brain.cjs"),
  history = require("./history.cjs"),
  { team } = require("./team.cjs"),
  { consult } = require("./consult.cjs"),
  { discover } = require("./providers.cjs"),
  { isSecret } = require("./files.cjs");

module.exports = function tools(desk) {
  const { state, jobs, save, sync } = desk;

  function callerOf(token) {
    if (!token) return null;
    for (const [id, job] of jobs) if (job.key === token) return { id, job };
    for (const [id, c] of desk.chats.sessions)
      if (c.key === token) return { id, job: { key: token, env: c.env, cwd: c.cwd, session: c } };
    return null;
  }

  function sendToUser({ id, job }, args) {
    if (typeof args.message !== "string" || !args.message.trim())
      throw Error("Include a message for the user.");
    if (args.files !== undefined && !Array.isArray(args.files))
      throw Error("Pass files as a list of paths.");
    if (!args.files?.length) throw Error("Reply in chat. Inbox is only for finished files for review.");
    const files = args.files.slice(0, 12).map((f) => {
      const full = fs.realpathSync(path.resolve(job.cwd, String(f)));
      if (!fs.statSync(full).isFile()) throw Error("Choose a regular file: " + f);
      if (isSecret(full, { home: desk.env.home, folders: [desk.temp, path.join(desk.data, "launch")] }))
        throw Error("Blackseal won't attach credential files: " + f);
      return full;
    });
    const p = desk.agent(id);
    const message = {
      id: crypto.randomUUID(),
      kind: "delivery",
      from: p.name,
      fromId: p.id,
      title: (String(args.title || "").trim() || args.message.trim().split("\n")[0]).slice(0, 150),
      body: args.message.slice(0, 60000),
      files,
      cwd: job.cwd,
      at: Date.now(),
      read: false,
    };
    state.mail.unshift(message);
    desk.emit("arrived", { id: message.id, kind: "delivery", agent: p.id, from: p.name, title: message.title });
    save();
    sync();
    return { id: message.id, to: "@user", delivery: "Sent to the user’s Inbox." };
  }

  function teamTool({ id, job }, args) {
    if (args.action === "send" && args.to === "@user") return sendToUser({ id, job }, args);
    if (args.files?.length) throw Error("Attachments are for @user only.");
    if (args.action === "consult")
      return consult({
        state,
        jobs,
        sender: id,
        to: args.to,
        message: args.message,
        binary: desk.env.binary,
        env: job.env,
        cwd: desk.advisorFolder,
        servers: discover(),
        status(value) {
          desk.chats.status(id, value);
          sync();
        },
      });
    if (args.action === "handoff") return desk.chats.handoff(id, args);
    const asked = args.action === "ask";
    const result = team({
      state,
      jobs,
      sender: id,
      args,
      changed() {
        save();
        sync();
      },
      wake: desk.wakes.wake,
      notice: (msg) => desk.chats.showMail(msg.toId, msg),
      schedule: desk.wakes.schedule,
    });
    if (asked)
      desk.emit("arrived", {
        id: result.id,
        kind: "question",
        agent: id,
        from: desk.agent(id).name,
        title: String(args.message).slice(0, 200),
      });
    return result;
  }

  function conversations({ id }, args) {
    const read = { list: history.list, read: history.read, search: history.search }[args.action];
    if (!read) throw Error("Use action list, search or read.");
    const result = read(state, jobs, id, ...(args.action === "list" ? [] : [args]), desk.transcripts);
    save();
    return result;
  }

  async function call({ token, name, args = {} }) {
    const caller = callerOf(token);
    if (!caller) throw Error("Inactive session");
    if (name === "brain")
      return brain.tool(state.brainRoot, {
        ...args,
        name:
          args.name || (args.action === "brief" ? "Briefs/" + desk.agent(caller.id).name : undefined),
      });
    if (name === "team") return teamTool(caller, args);
    if (name === "conversations") return conversations(caller, args);
    if (name === "docket") return desk.docket.tool(caller.id, args);
    if (name === "desktop") return desk.control.use(caller.id, jobs.get(caller.id), args);
    throw Error("Unknown tool");
  }
  return { call };
};
