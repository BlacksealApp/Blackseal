const agents = require("./agents.cjs");

const STATES = ["open", "doing", "done"];
const MAX_TEXT = 300;
const MAX_LEFT = 200;
const DONE_KEPT = 50;
const DONE_LISTED = 10;

module.exports = function docket(desk) {
  const { state } = desk;
  state.docket ??= [];

  const line = (value) => {
    const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    if (!text || text.length > MAX_TEXT) throw Error("Write the docket item in 1 to " + MAX_TEXT + " characters.");
    return text;
  };
  function find(id) {
    const item = state.docket.find((d) => d.id === Number(id));
    if (!item) throw Error("That item isn't on the docket.");
    return item;
  }
  function trim() {
    const extra = state.docket
      .filter((d) => d.state === "done")
      .sort((a, b) => b.doneAt - a.doneAt)
      .slice(DONE_KEPT);
    if (extra.length) state.docket = state.docket.filter((d) => !extra.includes(d));
  }
  function add(value, { by = null, who = null } = {}) {
    const text = line(value);
    const same = state.docket.find((d) => d.state !== "done" && d.text.toLowerCase() === text.toLowerCase());
    if (same) return same;
    if (state.docket.filter((d) => d.state !== "done").length >= MAX_LEFT)
      throw Error("The docket is full. Finish or remove some items first.");
    state.docketCount = (state.docketCount || 0) + 1;
    const item = { id: state.docketCount, text, state: "open", by, who, at: Date.now() };
    state.docket.push(item);
    return item;
  }
  function mark(id, to, by = null) {
    const item = find(id);
    if (!STATES.includes(to)) throw Error("Choose open, doing or done.");
    if (to === "doing" && by) {
      item.who = by;
      const task = desk.jobs?.get(by)?.session?.turn?.task;
      if (task) {
        if (task.docket && task.docket !== item.id) task.links = [...new Set([...(task.links || []), task.docket])];
        task.docket = item.id;
      }
    }
    if (item.state === to) return item;
    item.state = to;
    delete item.doneAt;
    delete item.doneBy;
    if (to === "done") Object.assign(item, { doneAt: Date.now(), doneBy: by });
    trim();
    return item;
  }
  function edit(id, text) {
    find(id).text = line(text);
  }
  function remove(id) {
    const item = find(id);
    state.docket = state.docket.filter((d) => d !== item);
  }
  function clear() {
    state.docket = state.docket.filter((d) => d.state !== "done");
  }
  function forget(agentId) {
    for (const d of state.docket) {
      if (d.who !== agentId) continue;
      d.who = null;
      if (d.state === "doing") d.state = "open";
    }
  }

  const nameOf = (id) => agents.find(state, id)?.name;
  const shown = (d) => ({
    id: d.id,
    text: d.text,
    state: d.state,
    ...(nameOf(d.who) && { agent: nameOf(d.who) }),
    ...(d.state === "done" && { done_by: d.doneBy ? nameOf(d.doneBy) || "a deleted agent" : "the user" }),
  });
  function tool(caller, args) {
    if (args.action === "list") {
      const done = state.docket.filter((d) => d.state === "done").sort((a, b) => b.doneAt - a.doneAt);
      return {
        items: state.docket.filter((d) => d.state !== "done").map(shown),
        recently_done: done.slice(0, DONE_LISTED).map(shown),
      };
    }
    let item;
    if (args.action === "add") {
      item = add(args.text, { by: caller });
      if (args.start === true) mark(item.id, "doing", caller);
    } else {
      const to = { start: "doing", done: "done", reopen: "open" }[args.action];
      if (!to) throw Error("Use action list, add, start, done or reopen.");
      item = mark(args.id, to, caller);
    }
    desk.save();
    desk.sync();
    return shown(item);
  }
  return { add, mark, edit, remove, clear, forget, tool };
};
