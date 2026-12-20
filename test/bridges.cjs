const fs = require("node:fs"),
  path = require("node:path");

const built = path.join(__dirname, "../build/blackseal");
module.exports = {
  javascript: [process.execPath, path.join(__dirname, "../core/bridge.cjs")],
  ...(fs.existsSync(built) && { rust: [built, "bridge"] }),
};
