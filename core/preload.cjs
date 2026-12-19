const { contextBridge, ipcRenderer, webUtils } = require("electron");
contextBridge.exposeInMainWorld("desk", {
  action: (op, args) => ipcRenderer.invoke("action", op, args),
  write: (i, s) => ipcRenderer.send("write", i, s),
  resize: (i, c, r) => ipcRenderer.send("resize", i, c, r),
  // Finder-backed drops have a real path; pasted screenshots don't, so this returns "".
  pathFor: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  // Return an unsubscribe function, never ipcRenderer itself (it would cross the bridge).
  listen: (fn) => {
    const h = (_, kind, value) => fn(kind, value);
    ipcRenderer.on("event", h);
    return () => ipcRenderer.off("event", h);
  },
});
