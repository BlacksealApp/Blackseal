const fs = require("node:fs");

function report(rows) {
  const groups = new Map();
  for (const row of rows) {
    const solo = ["solo", "blackseal-solo"].includes(row.mode);
    if (!solo && !["native", "blackseal"].includes(row.mode))
      throw Error("Unknown mode");
    const provider = row.provider || "claude";
    if (!row.model || !row.task) throw Error("Missing model or task");
    const key = JSON.stringify([provider, row.model, row.task, solo]);
    if (!groups.has(key))
      groups.set(key, {
        provider,
        model: row.model,
        task: row.task,
        solo,
        cli: [],
        app: [],
        excluded: 0,
      });
    const group = groups.get(key);
    if (
      row.calibration ||
      row.correct !== true ||
      row.complete === false ||
      row.delegated !== !solo ||
      row.observed?.some((model) => model !== row.model) ||
      !Number.isFinite(row.ms) ||
      row.ms <= 0
    ) {
      group.excluded++;
      continue;
    }
    const tokens = row.counters
      ? [
          row.counters.input,
          row.counters.writes,
          row.counters.reads,
          row.counters.output,
        ]
      : [row.tokens];
    const processed = tokens.every((n) => Number.isSafeInteger(n) && n >= 0)
      ? tokens.reduce((s, n) => s + n, 0)
      : null;
    group[row.mode.startsWith("blackseal") ? "app" : "cli"].push({
      ...row,
      processed,
    });
  }
  return [...groups.values()].map(({ cli, app, ...group }) => {
    const paired = cli.length > 0 && cli.length === app.length;
    const reduction = (key) => {
      if (
        !paired ||
        ![...cli, ...app].every(
          (row) => Number.isFinite(row[key]) && row[key] > 0,
        )
      )
        return null;
      const sum = (items) => items.reduce((n, row) => n + row[key], 0);
      return Number((100 * (1 - sum(app) / sum(cli))).toFixed(2));
    };
    const costReduction = reduction("totalEstimate");
    const timeReduction = reduction("ms");
    const both =
      paired && costReduction !== null
        ? cli.filter(
            (r, i) =>
              app[i].totalEstimate < r.totalEstimate && app[i].ms < r.ms,
          ).length
        : null;
    const passed =
      paired &&
      !group.excluded &&
      costReduction !== null &&
      cli.every(
        (r, i) =>
          app[i].totalEstimate <= r.totalEstimate / 100 &&
          app[i].ms <= r.ms / 10,
      );
    return {
      ...group,
      cliRuns: cli.length,
      appRuns: app.length,
      costReduction,
      timeReduction,
      tokenReduction: reduction("processed"),
      both,
      passed,
    };
  });
}
module.exports = { report };
if (require.main === module) {
  const rows = process.argv
    .slice(2)
    .flatMap((file) =>
      fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse),
    );
  if (!rows.length) throw Error("Provide one or more trial JSONL files");
  console.log(JSON.stringify(report(rows), null, 2));
}
