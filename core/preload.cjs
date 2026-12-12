const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("desk", {
  action: (op, args) => ipcRenderer.invoke("action", op, args),
  write: (i, s) => ipcRenderer.send("write", i, s),
  resize: (i, c, r) => ipcRenderer.send("resize", i, c, r),
  listen: (fn) => ipcRenderer.on("event", (_, kind, value) => fn(kind, value)),
});
