# Visual handoff • Opus

Work in design/ only for a visual pass. Use npm start from the repository root. The application starts idle, so previewing layouts does not spend model tokens.

- theme.css contains the entire stylesheet, @font-face declarations, dark palette, pane accents, grid, drawers and compact-height rules. Preserve .term dimensions and .xterm selectors. The live terminal color palette is passed into xterm in ui/desk.js and needs coordination if you change the terminal background.
- art.js exports window.engraving(index), returning a decorative inline SVG string for slots 0–3. Keep the .etch class, use currentColor, preserve the four distinct silhouettes and avoid network assets.
- seal.svg is the title-bar mark and the source for the app icon. native/Icon.swift renders it on a dark tile at packaging time.
- Keep the first 90 px of the header clear for Mac window controls. Check 960×680 and 1440×900. Prioritize readability while four terminals are active, including the access indicator and stop button.
- For layout changes coordinate with the implementer on ui/index.html and ui/desk.js. Leave IPC, permissions, provider options and credentials untouched.

Suggested brief for a new visual pass

“Refine Blackseal as a quiet, precise macOS terminal desk with engraved celestial instruments. Work only in design/. Preserve contrast, keyboard focus, four independent accents, and the emergency stop affordance. Keep the terminal areas visually plain.”
