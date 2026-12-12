// Dictation always lands in a review field. Never synthesize Return, even in a shell.
window.voiceInput = (pane, i, host) => {
  const mic = pane.querySelector(".mic");
  const box = document.createElement("div");
  box.className = "voice";
  box.hidden = true;
  box.innerHTML =
    '<input aria-label="Dictated text" maxlength="8000"><button class="accept">Insert</button><button class="discard" aria-label="Discard dictation" title="Discard · Esc">×</button>';
  pane.append(box);
  const input = box.querySelector("input");
  const accept = box.querySelector(".accept");
  let recording = false;
  function setRecording(on) {
    recording = on;
    input.readOnly = on;
    mic.setAttribute("aria-pressed", String(on));
    mic.title = on ? "Finish dictation" : "Dictate · ⌘⇧D";
    mic.setAttribute("aria-label", mic.title);
    accept.textContent = on ? "Done" : "Insert";
  }
  function cancel() {
    if (recording) host.action("voiceCancel", { i }).catch(() => {});
    setRecording(false);
    box.hidden = true;
    input.value = "";
  }
  function event({ kind, text }) {
    if (!recording) return;
    if (kind === "cancel" || kind === "error") {
      setRecording(false);
      cancel();
      if (kind === "error") host.toast(text);
      return;
    }
    if (kind === "listening") input.placeholder = "Listening…";
    if (kind === "partial" || kind === "final") {
      input.value = text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ");
      input.scrollLeft = input.scrollWidth;
    }
    if (kind === "final") {
      setRecording(false);
      if (document.hasFocus() && !pane.hidden) input.focus();
    }
  }
  async function toggle() {
    if (recording) {
      input.placeholder = "Finishing…";
      try {
        await host.action("voiceStop", { i });
      } catch {
        cancel();
      }
      return;
    }
    if (!box.hidden) return input.focus();
    setRecording(true);
    box.hidden = false;
    input.placeholder = "Starting dictation…";
    input.focus();
    try {
      await host.action("voiceStart", { i });
    } catch {
      cancel();
    }
  }
  function insert() {
    if (recording) return toggle();
    const text = input.value
      .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
      .trim();
    if (text) host.insert(text);
    cancel();
  }
  accept.onclick = insert;
  box.querySelector(".discard").onclick = () => {
    cancel();
    host.focus();
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      insert();
    }
  };
  return {
    toggle,
    cancel,
    event,
    hidden: () => box.hidden,
    focus: () => input.focus(),
    dismiss() {
      if (box.hidden) return false;
      cancel();
      host.focus();
      return true;
    },
  };
};
