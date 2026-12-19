const workspace = require("./workspace.cjs");

const GRANT_MS = 10 * 60 * 1000;
const PREVIEW_CHARS = 12000;
const READS = ["apps", "inspect"];

module.exports = function control(desk) {
  const { state, jobs, sync } = desk;
  let access = null,
    expiry = null,
    queue = Promise.resolve();

  function revoke() {
    clearTimeout(expiry);
    if (!access) return;
    access = null;
    sync();
  }
  const expired = () => !!access && Date.now() >= access.until;
  function currentAccess() {
    if (expired()) revoke();
    return access;
  }
  function grant({ agent, all }) {
    if (!all && !desk.launch.chatty(desk.agent(agent)))
      throw Error("Mac control works with Claude, Codex and Gemini agents.");
    revoke();
    access = {
      agent: all ? null : agent,
      scope: all ? "organization" : "agent",
      until: Date.now() + GRANT_MS,
    };
    expiry = setTimeout(revoke, GRANT_MS);
    expiry.unref?.();
    sync();
  }
  function release(agentId) {
    if (access?.scope !== "organization" && access?.agent === agentId) revoke();
  }

  async function perform(agentId, job, args, permission) {
    const valid = () =>
      currentAccess() === permission && workspace.permits(permission, agentId) && (!job || jobs.get(agentId) === job);
    if (!valid()) throw Error("Ask the user to turn on Mac control for you in Blackseal.");
    const result = await desk.ask("control", args);
    if (!valid()) throw Error("Result withheld by Blackseal.");
    if (!READS.includes(args.action)) return result;
    const preview = JSON.stringify(result);
    if (preview.length > PREVIEW_CHARS)
      throw Error("Narrow the filter to return fewer than 12,000 characters for local review.");
    const p = desk.agent(agentId);
    const share = await desk.ask("share", {
      agent: agentId,
      name: p.name,
      provider: p.provider,
      preview,
    });
    if (!share || !valid())
      throw Error("Result withheld by Blackseal.");
    return result;
  }
  function use(agentId, job, args = {}) {
    const permission = currentAccess();
    const run = queue.catch(() => {}).then(() => perform(agentId, job, args, permission));
    queue = run;
    return run;
  }

  return { use, grant, revoke, release, access: currentAccess, policy: () => state.controlPolicy || {} };
};
