const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1024, height: 1024, webPreferences: { offscreen: true } });
  await window.loadURL("data:text/html,<html><body></body></html>");
  const folder = path.join(__dirname, "../design/concepts/glass-v2");
  for (const name of fs.readdirSync(folder).filter(name => /^\d\d\.svg$/.test(name))) {
    const source = fs.readFileSync(path.join(folder, name)).toString("base64");
    const data = await window.webContents.executeJavaScript(`(async () => {
      const image = new Image();
      image.src = "data:image/svg+xml;base64,${source}";
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1024;
      canvas.getContext("2d").drawImage(image, 0, 0);
      return canvas.toDataURL("image/png").split(",")[1];
    })()`);
    fs.writeFileSync(path.join(folder, name.replace(".svg", ".png")), Buffer.from(data, "base64"));
  }
  fs.copyFileSync(path.join(folder, "03.png"), path.join(__dirname, "../ui/assets/icon.png"));
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
