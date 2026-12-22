export interface DeskApi {
  readonly platform: string;
  action(op: string, args?: unknown): Promise<unknown>;
  write(id: string, text: string): void;
  resize(id: string, cols: number, rows: number): void;
  pathFor(file: File): string;
  listen(heard: (event: string, value: unknown) => void): () => void;
  inspectComponent(action: string, value?: unknown): Promise<unknown>;
}

declare global {
  interface Window {
    readonly desk: DeskApi;
  }
}
