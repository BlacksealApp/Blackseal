const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desk", {
  action: (op, args) => ipcRenderer.invoke("demo", op, args),
  listen: () => {},
  write: () => {},
  resize: () => {},
  pathFor: () => "",
});
