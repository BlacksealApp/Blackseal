const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

function fixture(mode, dir, workload) {
  assert.ok(["longCoding", "shortDelegation"].includes(workload));
  assert.ok(["setup", "check"].includes(mode));
  const long = workload === "longCoding";
  const turns = long ? 12 : 1;
  const width = long ? 1200 : 24;
  const prompts = [];
  if (mode === "setup") {
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, "summary.cjs"),
      "module.exports = rows => rows.reduce((total, row) => total + row.amount, 0);\n",
    );
  }
  for (let day = 1; day <= turns; day++) {
    const data = Array.from({ length: width }, (_, i) => ({
      id: day * 10000 + i,
      amount: ((i + 1) * 137 + day * 53) % 997,
      void: (i * 19 + day) % 7 === 0,
    }));
    const input = "day-" + day + ".json",
      output = "total-" + day + ".json";
    const source = path.join(dir, input);
    if (mode === "setup") {
      fs.writeFileSync(source, JSON.stringify(data, null, 2) + "\n");
      const instruction =
        (day === 1
          ? "Fix summary.cjs to sum only non-void amounts. "
          : "Use summary.cjs. ") +
        "Read " +
        input +
        " programmatically and write " +
        output +
        " as a JSON number with the non-void total. Keep input files unchanged. Verify the result and report it in one line.";
      prompts.push(
        long
          ? instruction
          : "Delegate this whole task to one teammate using team delegate, then review the returned result and report the total. " +
              instruction,
      );
    } else {
      assert.deepEqual(JSON.parse(fs.readFileSync(source, "utf8")), data);
      const expected = data
        .filter((row) => !row.void)
        .reduce((n, row) => n + row.amount, 0);
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(dir, output), "utf8")),
        expected,
      );
    }
  }
  if (mode === "check") {
    const summary = require(path.resolve(dir, "summary.cjs"));
    assert.equal(summary([]), 0);
    assert.equal(
      summary([
        { void: false, amount: 7 },
        { void: true, amount: 19 },
        { void: false, amount: -3 },
      ]),
      4,
    );
    return "PASS";
  }
  return prompts.join("\n\n");
}
module.exports = { fixture };
if (require.main === module) console.log(fixture(...process.argv.slice(2)));
