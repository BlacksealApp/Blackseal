export function saveEdits(edit, write) {
  if (edit.pending) return edit.pending;
  async function drain() {
    while (edit.dirty) {
      const { name, text, rev } = edit;
      const next = await write({ name, text, rev });
      if (!next) throw Error("Unable to confirm the saved note. Copy your edits before continuing.");
      edit.rev = next;
      edit.dirty = text !== edit.text;
    }
  }
  edit.pending = drain().finally(() => { edit.pending = null; });
  return edit.pending;
}
