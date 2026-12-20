const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const wallpaper = require("../core/wallpaper.cjs");

const image = (width) => ({
  isEmpty: () => !width,
  getSize: () => ({ width }),
  resize: ({ width: to }) => image(to),
  toJPEG: () => Buffer.from("w" + width),
});
test("the wallpaper is found, shrunk, reused and dropped for a plain color", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-wall-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let reads = 0, current = "C:\\missing.jpg";
  const desktop = wallpaper({ themes: dir, current: async () => current, nativeImage: { createFromBuffer: (b) => (reads++, image(b.length ? 3840 : 0)) } });
  assert.equal(await desktop.load(), null);
  fs.writeFileSync(path.join(dir, "TranscodedWallpaper"), "picture");
  const expected = "data:image/jpeg;base64," + Buffer.from("w1280").toString("base64");
  assert.equal(await desktop.load(), expected);
  assert.equal(await desktop.load(), expected);
  assert.equal(reads, 1);
  current = "";
  assert.equal(await desktop.load(), null);
  assert.equal(wallpaper.chosen("\r\nHKEY_CURRENT_USER\\Control Panel\\Desktop\r\n    WallPaper    REG_SZ    C:\\My Pictures\\a b.jpg\r\n"), "C:\\My Pictures\\a b.jpg");
  assert.equal(wallpaper.chosen("    WallPaper    REG_SZ    \r\n"), "");
});
