export interface Edit {
  name: string;
  text: string;
  rev?: string | null;
  dirty: boolean;
  pending?: Promise<void> | null;
}
type Write = (note: Pick<Edit, "name" | "text" | "rev">) => Promise<string | null | undefined>;

export function saveEdits(edit: Edit, write: Write): Promise<void> {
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
