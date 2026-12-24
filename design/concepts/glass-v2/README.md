# Blackseal glass studies II

Six editable glyph logos, with SVG and 1024px PNG exports. Open `../../logo-options.html` to compare them at large and small sizes. `comparison.png` is the browser-rendered contact sheet.

01–03 are grayscale. 04 has an ice-blue reflection, 05 a champagne reflection, and 06 a violet reflection. Colors are limited to reflected light rather than the tile or the whole glyph.

03, Cut glass, is the current source default. It uses the hatch alone and leaves generous open space. `ui/assets/icon.svg` supplies the app UI; `ui/assets/icon.png` supplies Mac and Windows packaging. PNG preserves the glass masks and shadows that AppKit's SVG renderer omits.

Regenerate from the repository root:

```sh
node scripts/logo-options.mjs
node_modules/electron/dist/Electron.app/Contents/MacOS/Electron scripts/render-logo.cjs
node scripts/glyph-catalog.mjs
swift native/Icon.swift
iconutil -c icns build/Blackseal.iconset
```

Design brief: keep exact approved glyph geometry, fuse overlapping strokes, use silver and graphite glass with directional highlights, and reserve subtle color for refraction. These are code-native SVG studies rendered with Chromium; no image model was used.
