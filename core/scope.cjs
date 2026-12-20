const modes = {
  quick: { name: "Quick Fix", files: 3, lines: 150 },
  standard: { name: "Standard", files: 8, lines: 500 },
  deep: { name: "Deep Work" },
};
const reasons = ["related test", "dependency", "missing context", "unexpected failure"];
function select(enabled, mode) {
  return enabled && Object.hasOwn(modes, mode) ? mode : null;
}
function prompt(mode) {
  if (!mode) return "";
  const m = modes[mode];
  const limit = m.files ? "Aim for " + m.files + " files or " + m.lines + " lines. If you need more, explain why with reason on the next code read." : "No preset read target.";
  return "[Blackseal · " + m.name + " for this request] " + limit + " Use code search and read for project sources. Give a short reason in chat if expanding native reads. Verify with the narrowest relevant test.\n\n";
}
function charge(turn, file, lines, reason) {
  const task = turn.task;
  const mode = modes[task?.mode];
  if (!mode?.files || !lines) return;
  const scope = turn.scope ??= new Map();
  if (!scope.has(task.id)) scope.set(task.id, { files: new Set(), lines: 0 });
  const s = scope.get(task.id);
  if (!task.reason && (s.files.size + Number(!s.files.has(file)) > mode.files || s.lines + lines > mode.lines)) {
    if (!reasons.includes(reason)) throw Error("Read target reached. Retry with reason: " + reasons.join(", ") + ".");
    task.reason = reason;
    task.expandedAt = Date.now();
  }
  s.files.add(file);
  s.lines += lines;
  task.readFiles = s.files.size;
  task.readLines = s.lines;
}
function strip(text) {
  if (!text?.startsWith("[Blackseal · ")) return text;
  for (const mode of Object.keys(modes)) {
    const prefix = prompt(mode);
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}
module.exports = { prompt, select, charge, strip };
