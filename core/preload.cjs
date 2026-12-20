const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("desk", {
  inspectComponent: (action, value) => ipcRenderer.invoke("component-inspection", action, value),
  platform: process.platform,
  action: (op, args) => ipcRenderer.invoke("action", op, args),
  write: (id, text) => ipcRenderer.send("write", id, text),
  resize: (id, cols, rows) => ipcRenderer.send("resize", id, cols, rows),
  pathFor: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  listen: (fn) => {
    const heard = (_, kind, value) => fn(kind, value);
    ipcRenderer.on("event", heard);
    return () => {
      ipcRenderer.off("event", heard);
    };
  },
});
