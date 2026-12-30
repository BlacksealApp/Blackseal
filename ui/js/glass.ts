import { call } from "./store.js";

const root = document.documentElement;
delete root.dataset.glass;
call("theme", { mode: localStorage.getItem("theme") || "auto" }).catch(() => {});
call("glass", { on: false }).catch(() => {});
