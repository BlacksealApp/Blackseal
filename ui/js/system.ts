export const WINDOWS = globalThis.window?.desk?.platform === "win32";
export const DEVICE = WINDOWS ? "PC" : "Mac";
export const REVEAL = WINDOWS ? "Show in Explorer" : "Show in Finder";
export const PREVIEW = WINDOWS ? "Preview" : "Quick Look";
export const SEPARATOR = WINDOWS ? /[\\/]/ : "/";
export const primary = (e: MouseEvent | KeyboardEvent) => (WINDOWS ? e.ctrlKey : e.metaKey);
if (WINDOWS) document.documentElement.dataset.platform = "windows";
