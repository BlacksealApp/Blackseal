const { piece } = require("./semantic.cjs");

module.exports = function testSummary(output, exit, failed) {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const counts = [...clean.matchAll(/^(?:ℹ|#) (tests|pass|fail|skipped|cancelled) (\d+)\s*$/gm)];
  if (!counts.length) return;
  const failure = clean.match(/^(?:not ok\b|✖|×|Error:|AssertionError|\s*error:)[^\n]*/m)?.[0];
  const bad = failed || exit > 0 || counts.some(([, key, n]) => (key === "fail" || key === "cancelled") && Number(n));
  return [
    counts.map(([, key, n]) => key + " " + n).join(" · "),
    "exit " + (exit ?? (bad ? "failed" : "unknown")),
    bad ? piece(failure?.trim() || "", 0, 320) || "Failure reported. Expand output for details." : "",
  ].filter(Boolean).join(" · ");
};

module.exports.report = function report(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "user") break;
    if (item.kind !== "tool") continue;
    if (item.status !== "done" || !item.testSummary) break;
    const counts = item.testSummary.split(" · ");
    if (!counts.every(part => /^(?:tests|pass|fail|skipped|cancelled) [0-9]{1,9}$|^exit (?:0|unknown)$/.test(part))) break;
    const fields = Object.fromEntries(counts.map(part => part.split(" ")));
    if (Object.keys(fields).length !== counts.length || !fields.exit || !Number(fields.tests) ||
        fields.fail !== "0" || fields.pass !== fields.tests || Number(fields.cancelled) || Number(fields.skipped)) break;
    return "Last tool reported " + fields.pass + "/" + fields.tests + " tests passed (exit " + fields.exit + ").";
  }
  return "";
};
