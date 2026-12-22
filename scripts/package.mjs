if (process.platform === "win32") await import("./package-windows.mjs");
else {
  process.argv.push("--live");
  await import("./package-tauri.mjs");
}
