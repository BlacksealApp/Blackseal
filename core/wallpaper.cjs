const fs = require("node:fs"),
  path = require("node:path"),
  cp = require("node:child_process");
const WIDTH = 1280;

const chosen = (text) => /^\s+WallPaper\s+REG_SZ[ \t]*(.*?)[ \t]*\r?$/im.exec(text)?.[1] || "";
function setting() {
  return new Promise((resolve) =>
    cp.execFile("reg.exe", ["query", "HKCU\\Control Panel\\Desktop", "/v", "WallPaper"], { encoding: "utf8", timeout: 3000, windowsHide: true }, (error, out) => resolve(error ? "" : chosen(out))),
  );
}

module.exports = function wallpaper({ nativeImage, themes = path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Themes"), current = setting }) {
  let seen = "",
    picture = null;
  async function load() {
    const file = await current();
    if (!file) return (seen = ""), (picture = null);
    for (const at of [path.join(themes, "TranscodedWallpaper"), file])
      try {
        const { mtimeMs, size } = await fs.promises.stat(at);
        const key = [at, mtimeMs, size].join();
        if (key === seen) return picture;
        const image = nativeImage.createFromBuffer(await fs.promises.readFile(at));
        if (image.isEmpty()) continue;
        const small = image.getSize().width > WIDTH ? image.resize({ width: WIDTH, quality: "good" }) : image;
        seen = key;
        return (picture = "data:image/jpeg;base64," + small.toJPEG(88).toString("base64"));
      } catch {}
    return (seen = ""), (picture = null);
  }
  return { load };
};
module.exports.chosen = chosen;
