export interface Attachment {
  kind: string;
  name?: string;
  path?: string;
}

export interface Item {
  key: string;
  kind: string;
  at: number;
  text?: string;
  id?: string;
  files?: Attachment[];
  wake?: { kind?: string; from?: string | null; label: string };
  pending?: boolean;
  steered?: boolean;
  streaming?: boolean;
  sealed?: boolean;
  done?: boolean;
  ms?: number | null;
  name?: string;
  label?: string;
  status?: string;
  output?: string;
  bytes?: number;
  lines?: number;
  taskId?: string;
  error?: boolean;
  testSummary?: string;
  diff?: { plus: number; minus: number; text: string };
  mailId?: string;
  team?: boolean;
  title?: string;
}

export interface Ask {
  id: string;
  tool: string;
  detail?: string;
  label?: string;
  keep?: string[];
}

export interface Todo {
  content?: string;
  text?: string;
  status?: string;
  done?: boolean;
}

export interface Transcript {
  items: Item[];
  asks: Ask[];
  todos: Todo[] | null;
  usage: { used?: number; window?: number; cost?: number } | null;
  model: string | null;
  status: string;
  busy: boolean;
  startedAt: number | null;
  count: number;
}

export interface TranscriptApi {
  create(saved?: Partial<Transcript>): Transcript;
  apply(t: Transcript, kind: string, value: unknown, at?: number): Item[] | null;
}

declare global {
  interface Window {
    readonly Transcript: TranscriptApi;
  }
}
