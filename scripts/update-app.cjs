const readline = require("node:readline"),
  path = require("node:path"),
  updater = require("../core/updater.cjs"),
  updates = require("../core/update-window.cjs");

const [target, pid] = process.argv.slice(2);
const say = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const answers = [];
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => answers.shift()?.(JSON.parse(line)));
lines.on("close", () => process.exit(1));

const source = path.join(__dirname, "..");
const update = updates({
  target,
  pid: Number(pid),
  installed: updater.stamp(updater.resourcesOf(target)),
  source: () => source,
  ask: (options) =>
    new Promise((done) => {
      answers.push(done);
      say({ ask: options });
    }),
  show: (show) => say({ show }),
  quit: () => say({ quit: true }),
});
update().then(
  () => process.exit(0),
  (error) => {
    console.error(error.message);
    process.exit(1);
  },
);
