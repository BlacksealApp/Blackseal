const fs = require("node:fs"),
  { writeAtomic } = require("./store.cjs");

const READ = "JSON.stringify(Object.fromEntries(Object.entries(localStorage)))";

module.exports = function keepSettings(win, file) {
  let kept = null;
  const keep = async () => {
    try {
      const text = await win.webContents.executeJavaScript(READ);
      if (typeof text !== "string" || text === kept) return;
      kept ??= fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      if (text !== kept) writeAtomic(file, text);
      kept = text;
    } catch {}
  };
  win.webContents.on("did-finish-load", keep);
  win.on("blur", keep);
  win.on("hide", keep);
  return keep;
};
