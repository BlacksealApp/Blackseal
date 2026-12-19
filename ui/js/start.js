import { $, icon } from "./dom.js";
import { connect, desk, on } from "./store.js";
import "./keys.js";
import "./views/activity.js";
import "./views/agent.js";
import "./views/home.js";
import "./views/inbox.js";
import "./views/notes.js";
import "./views/usage.js";
import "./views/workspace.js";
import { showSidebar } from "./views/sidebar.js";
import { openSettings } from "./views/settings.js";
import "./views/toolbar.js";
import "./views/navigation.js";

const banner = $("#connection");
const retry = $("button", banner);
function status(message, failed) {
  banner.hidden = !message;
  $(".window").inert = !desk.connected;
  $("span", banner).textContent = message || "";
  retry.hidden = !failed;
}
function start() {
  status("Connecting to Blackseal…");
  connect().catch((error) => status(error.message, true));
}
retry.onclick = start;
on("change", ({ connection }) => {
  if (connection) status(desk.connected ? "" : desk.error || "Reconnecting to Blackseal…", !!desk.error);
});
on("ready", () => {
  if (desk.workspace.fresh && !localStorage.getItem("setupShown")) {
    openSettings("accounts");
    localStorage.setItem("setupShown", "1");
  }
});
$(".side-toggle").innerHTML = icon("panel-left");
showSidebar();
start();
