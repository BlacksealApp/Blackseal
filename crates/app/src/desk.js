(() => {
  const invoke = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args);
  const heard = new Set();
  let channel = null;
  const base64 = (data) => {
    const bytes = new Uint8Array(data);
    let text = "";
    for (let at = 0; at < bytes.length; at += 32768) text += String.fromCharCode(...bytes.subarray(at, at + 32768));
    return btoa(text);
  };
  const sendable = (op, args) =>
    op === "dropFiles" ? { ...args, blobs: (args.blobs || []).map(({ name, data }) => ({ name, data: base64(data) })) } : args;
  const fail = (error) => {
    throw Error(typeof error === "string" ? error : error?.message || String(error));
  };
  window.desk = Object.freeze({
    platform: navigator.userAgent.includes("Windows") ? "win32" : "darwin",
    action: (op, args) => invoke("action", { op, args: JSON.stringify(sendable(op, args) ?? {}) }).catch(fail),
    write: (id, text) => void invoke("write", { id, text }),
    resize: (id, cols, rows) => void invoke("resize", { id, cols, rows }),
    pathFor: () => "",
    listen: (fn) => {
      heard.add(fn);
      if (!channel) {
        channel = new window.__TAURI__.core.Channel((batch) => {
          for (const [kind, value] of batch) for (const each of heard) each(kind, value);
        });
        invoke("listen", { channel });
        const seen = () => void invoke("seen", { on: !document.hidden });
        document.addEventListener("visibilitychange", seen);
        seen();
      }
      return () => {
        heard.delete(fn);
      };
    },
  });
  const FIXED = 'button, a, input, select, textarea, summary, [role="button"], [role="menuitem"], .sidebar > :not(.sidebar-top), .toolbar > :not(.spacer)';
  const DRAG = ".sidebar, .sidebar-top, .toolbar";
  addEventListener("mousedown", (e) => {
    if (e.button !== 0 || !(e.target instanceof Element)) return;
    const winDrag =
      document.documentElement.dataset.platform === "windows" &&
      !document.documentElement.classList.contains("fullscreen") &&
      e.clientY < 32 &&
      !e.target.closest(FIXED) &&
      !e.target.closest("#layer");
    const area = e.target.closest(`${FIXED}, ${DRAG}`);
    if (!winDrag && (!area || area.matches(FIXED))) return;
    e.preventDefault();
    invoke(e.detail === 2 ? "plugin:window|internal_toggle_maximize" : "plugin:window|start_dragging");
  });
})();
