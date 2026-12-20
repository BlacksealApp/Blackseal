module.exports = function testSummary(output, exit, failed) {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const counts = [...clean.matchAll(/^(?:ℹ|#) (tests|pass|fail|skipped|cancelled) (\d+)\s*$/gm)];
  if (!counts.length) return;
  const failure = clean.match(/^(?:not ok\b|✖|×|Error:|AssertionError|\s*error:)[^\n]*/m)?.[0];
  const bad = failed || exit > 0 || counts.some(([, key, n]) => (key === "fail" || key === "cancelled") && Number(n));
  return [
    counts.map(([, key, n]) => key + " " + n).join(" · "),
    "exit " + (exit ?? (bad ? "failed" : "unknown")),
    bad ? failure?.trim().slice(0, 320) || "Failure reported. Expand output for details." : "",
  ].filter(Boolean).join(" · ");
};
