import { attempt, toast } from "./overlay.js";
import { $, icon } from "./dom.js";
import { call, checkLatestRelease, connect, desk, on } from "./store.js";
import "./glass.js";
import "./backdrop.js";
import "./caption.js";
import "./keys.js";
import "./views/activity.js";
import "./views/agent.js";
import "./views/home.js";
import "./views/inbox.js";
import "./views/notes.js";
import "./views/usage.js";
import "./views/workspace.js";
import { showSidebar } from "./views/sidebar.js";
import { openRemoteJoin, openSettings } from "./views/settings.js";
import "./views/toolbar.js";
import "./views/navigation.js";
import "./views/inspector.js";
import "./views/docket.js";


on("fullscreen", (on: boolean) => document.documentElement.classList.toggle("fullscreen", on));
const banner = $("#connection")!;
const retry = $("[data-conn-retry]", banner)!;
const logBtn = $("[data-conn-log]", banner)!;
const repair = $("[data-conn-pair]", banner)!;
const useLocal = $("[data-conn-local]", banner)!;
let remoteAddr = "";
let checkingRemote = false;
function showRemoteRecovery(failed: boolean) {
  if (!failed) {
    logBtn.hidden = true;
    repair.hidden = true;
    useLocal.hidden = true;
    return;
  }
  logBtn.hidden = false;
  if (checkingRemote) return;
  checkingRemote = true;
  call<{ connected?: boolean; addr?: string }>("remoteStatus")
    .then((info) => {
      const onRemote = !!info?.connected;
      remoteAddr = info?.addr || "";
      logBtn.hidden = onRemote || banner.hidden;
      repair.hidden = !onRemote || banner.hidden;
      useLocal.hidden = !onRemote || banner.hidden;
    })
    .catch(() => {})
    .finally(() => {
      checkingRemote = false;
    });
}
function status(message: string, failed?: boolean) {
  banner.hidden = !message;
  $(".window")!.inert = !desk.connected;
  $("span", banner)!.textContent = message || "";
  retry.hidden = !failed;
  showRemoteRecovery(!!failed);
}
function start() {
  status("Connecting to Blackseal…");
  connect().catch((error) => status(error.message, true));
}
retry.onclick = start;
logBtn.onclick = () => attempt(() => call("openDaemonLog"));
repair.onclick = () => openRemoteJoin(remoteAddr);
useLocal.onclick = () =>
  attempt(async () => {
    await call("remoteDisconnect");
    await call("restartApp");
  });
on("change", ({ connection }: { connection?: boolean }) => {
  if (connection) status(desk.connected ? "" : desk.error || "Reconnecting to Blackseal…", !!desk.error);
});
let checkedUpdates = false;
on("ready", () => {
  if (!checkedUpdates) {
    checkedUpdates = true;
    void checkLatestRelease();
  }
  const alerts = [];
  if (desk.mailDamage === null) alerts.push("The mail file was missing. Check recovered messages in Activity before resending.");
  if (desk.mailDamage) alerts.push("Mail was damaged. The original was saved as " + desk.mailDamage + ". Check Activity before resending.");
  if (desk.brainMissing) alerts.push("Your notes folder is unavailable. Reconnect the drive or choose another folder in Notes.");
  if (alerts.length) toast(alerts.join(" "), { alert: true, stay: 20000 });
  if ((desk.workspace.fresh || !desk.agents.length) && !localStorage.getItem("setupShown")) {
    openSettings("accounts");
    localStorage.setItem("setupShown", "1");
  }
});
$(".side-toggle")!.innerHTML = icon("panel-left");
$(".docket-toggle")!.innerHTML = icon("list-checks");
showSidebar();
start();
