> Current agent glyph rules (December 2026): mark 10 (asterisk) is retired. IDs 0–9 and 11 remain stable. `ui/js/glyphs.ts` checks every exposed circular boundary at one-degree intervals against the other shapes; each visible arc must reach at least 5 construction units of clearance. This removes shallow bumps such as 0 + 2 + 9. The check is a sampled geometry heuristic, not a guarantee of aesthetic quality. The current approved recipes are in [glyph-library.html](glyph-library.html); the rest of this document describes the earlier animated glyph system.

# glyph-how-2: the circuit glyph system

This file explains how to build Blackseal's glyph system in any project. The reference implementation is `ui/glyph.js` in the Blackseal repo (about 500 lines, no dependencies). This document is the spec. Where it and the code disagree, the code wins.

## 1. What it is

A **sweep** turns a piece of text into glyphs and then back into text.

- The text is laid on a square **cell grid**.
- Every cell the letters fill becomes a **whole glyph**: a small square built from marks on a **3×3 lattice**.
- The letter shape is made *of* glyphs. Glyphs are never clipped to the letter outline.
- Each glyph changes **on its own beat**, adding, dropping or swapping one mark at a time.
- **Circuit traces** grow along the grid lines out of the letters, in right-angle steps, and end in terminals.
- Then every cell fills back up to solid and becomes the real text again.
- Every sweep uses a **new random seed**, so no two sweeps look the same.
- Everything is **vector**, so it stays sharp at any zoom or pixel density.

Sources: two Conrad House (cnrd.art) Instagram reels, studied frame by frame.

- [Glyph ensemble](https://www.instagram.com/p/DgDxt9_KaHS/): stacked glyph cells whose layers change one at a time.
- [Memories of a circuit](https://www.instagram.com/p/Dgk0RgYKnbA/): a monochrome tone-glyph grid with circuit traces.

Blackseal uses its own marks, palette and timing. It does not copy the reels.

## 2. Hard rules

The user set these after rejecting several earlier versions.

1. **Whole glyphs only.** A glyph cell is never masked or clipped to the letter outline. The word *becomes* glyph cells, and the stepped silhouette is intended.
2. **No sliding or jitter.** Glyphs stay in their cell. Change happens only by marks being swapped, added or dropped.
3. **No glyphs laid over intact letters.** Letters do not turn into ghosts with glyphs on top. A cell is either letter or glyph.
4. **No background glyph fields, twinkling or tiled backgrounds.** The effect lives only in the text being swept, plus the traces.
5. **Palette:** the base text colour plus a navy accent. No Mondrian primaries and no hard-filled colour tiles.
6. **Vector:** no bitmap output, at any zoom.
7. **Random every time.**
8. **Out of the way:** about 1.8 s, no layout shift, honour Reduce Motion, skip hidden windows, and always settle back to plain text.

## 3. The grid

- Cell size `C = max(3, fontSize / 10)` in CSS px. At 36 px text that's 3.6 px, so a letter is about 6–8 cells tall.
- The grid is anchored to the element's border box so the clip and the overlay line up exactly.
- **Coverage:** draw the element's own characters into an offscreen canvas. Use the same font and the same per-character positions from `Range.getClientRects()`, at a baseline of `rect.top + fontBoundingBoxAscent`. Then sample the alpha in each cell.
  - The canvas only decides which cells count as letter. It is never shown.
  - In Blackseal the CSP blocks `fetch`, which is why it rasterises instead of parsing the font file.
- Cells with coverage **above 0.3** are letter cells and become glyphs.
- Cells with coverage **between 0 and 0.3** are edge slivers. They simply go blank while their area is in glyph form.

## 4. Marks: the 3×3 lattice

Inside a cell of size `C`:

- padding `P = 0.15·C`
- inner square `IN = C − 2P`
- lattice coordinate `L(k) = P + IN·k/2` for k = 0, 1, 2

Stroke width is `max(0.6, 0.15·C)` with round caps and joins.

| # | Mark | Kind | Geometry |
|---|---|---|---|
| 0 | 3×3 dots | fill | circles r = 0.10·C at all 9 lattice points |
| 1 | corner dots | fill | circles r = 0.11·C at the 4 corners |
| 2 | rows | stroke | 3 horizontal lines, L(0)→L(2) at each row |
| 3 | columns | stroke | 3 vertical lines |
| 4 | diagonal hatch | stroke | (0,2)→(2,0), (0,1)→(1,0), (1,2)→(2,1) |
| 5 | cross | stroke | both diagonals |
| 6 | plus | stroke | the middle row and middle column |
| 7 | frame | stroke | the inner square outline |
| 8 | ring | stroke | circle r = IN/2 at the centre |
| 9 | centre disc | fill | circle r = 0.2·C |
| 10 | asterisk | stroke | plus and cross together |
| 11 | inner block | fill | square from L(0.5), size IN/2 |

A **solid** cell is the inner square grown by 0.04·C on each side and filled. A glyph is **1 to 3 distinct marks overprinted**.

## 5. Tone: how dense a glyph is

- `tone = clamp(0.04 + 0.8·noise + 0.7·heat)`
  - `noise` is smooth 2D value noise over the cell coordinates. The scale is random per sweep (0.16–0.26 per cell), and it drifts over time in a random direction.
  - `heat` comes from nearby live traces: 0.45 × the trace's fade in the 2×2 cells around each point the trace has reached.
- `level = tone + (1 − tone)·phase`. The phase is described in §7; at the start and end of a cell's change it pulls the glyph towards solid.
- **Above 0.97:** draw a solid cell.
- **Otherwise:** draw `k = 1 + floor(level·2.99)` marks.
- **Ink:** the first mark is navy when `level < 0.45`. Everything else uses the text colour.

## 6. Per-cell motion: each glyph changes on its own

Each cell `(i, j)` has its own beat and offset, both from `hash(seed, i, j, …)`:

- `beat = 110 + 140·hash` ms
- `n = floor((t + offset·beat) / beat)`

Slot `s` (0..k−1) picks its mark with `hash(seed, i·7+s, j·3+turn, s+4)`, where `turn = floor((n + 1.7·s) / (1 + s mod 3))`. Different slots therefore turn on different beats, and usually only one mark changes at a time. Duplicate marks inside one cell are skipped.

## 7. The sweep timeline

Default duration is 1800 ms, with `u = t/1800`.

Per sweep, pick at random:

| Parameter | Range | What it does |
|---|---|---|
| `spread` | 0.24–0.36 | how far apart left and right start |
| `ramp` | 0.10–0.15 | how long a cell takes to change |
| `jitter` | 0.05–0.11 | random per-cell offset |
| `tilt` | −0.25 to 0.25 | slants the front |

Then set `hold = 0.93 − spread − ramp − jitter`. That keeps the whole sweep finished before the end.

For each cell:

- `p = (i + tilt·j′) / span` is its reading position, slanted by `tilt`.
- `a = (u − p·spread − jit) / ramp` is the entering ramp.
- `b = (u − p·spread − hold − jit) / ramp` is the leaving ramp.

The cell's phase follows from those:

- If `a ≤ 0` or `b ≥ 1`, the cell is **letter**: real text shows.
- If `a < 1`, the cell is **entering**, with phase = 1 − a. It starts solid and sheds marks down to its tone.
- If `b > 0`, the cell is **leaving**, with phase = b. It gains marks back up to solid, then turns back into letter.
- Otherwise phase is 0 and the cell is **pure glyph**.

## 8. Circuit traces

- **Start points:** letter cells whose up-left neighbour is also letter, so traces start inside a stroke.
- **Count:** `clamp(round(startCells/45), 2, 7)`.
- **Path:** a walk on grid *lines* (cell corners) of `6 + rnd·min(28, 6 + 0.4·cols)` steps.
  - On each step there is a 25% chance to turn left or right.
  - If a step would leave the box of 2 columns or 3 rows past the text, the walk turns back.
- **Timing:**
  - `start = 0.4·(i0/cols) + 0.08·rnd`, so traces follow the reading order.
  - Points grow by `floor((u − start)·speed·len·2.8)`, where `speed` is 0.9–1.5.
  - `fade = min(clamp(1 − (u − start − 0.4)/0.18), clamp((0.86 − u)/0.12))`.
- **Look:** a stroke of width `max(1, 0.26·C)` in the text colour, with round joins.
- **Terminals:** one at each end, with r = `max(2.5, 0.6·C)`. The four kinds are a filled dot, a ringed crosshair, an asterisk and a filled diamond.

## 9. How it stays vector

1. **Resting text stays real text.** Nothing is swapped for an image.
2. **Clip:** each frame sets the element's
   `clip-path: path(evenodd, "M-9999 -9999H9999V9999H-9999Z" + one square per glyph-form cell)`.
   The even-odd rule cuts those cells out of the live text. Coordinates are relative to the element's border box.
3. **Overlay:** one `position: fixed` SVG placed over the element, with 5·C of room on each side for traces. It has `pointer-events: none` and `aria-hidden`.
   - It holds four paths: navy fill, navy stroke, text fill and text stroke.
   - Each trace has three paths: the line, filled terminals and stroked terminals.
   - Each frame rebuilds the `d` strings. Numbers are rounded to two decimals.
4. **Follow the element.** Each frame, move the overlay to the element's current `getBoundingClientRect()`. Titles often sweep while their sheet or pane is still sliding in, and a layer pinned to the first measurement ends up offset, then jumps back when the text returns. Grid and clip coordinates are relative to the element, so only the overlay's position needs updating.
5. **Cleanup:** remove the SVG and restore the element's previous inline `clip-path`. This also runs if the element leaves the DOM or a new sweep starts on it.
6. **Safety timeout:** `DUR + 600 ms`. Covered windows get no `requestAnimationFrame` calls, so text must never be left cut up.

## 10. Randomness

- `seed = Math.random()·2³¹` at the start of each sweep.
- All per-sweep and per-cell choices use a stateless integer hash, `hash(seed, …ints) → [0, 1)`. That covers the front shape, noise scale and drift, beats, marks, traces and terminals.
- Within one sweep everything is stable from frame to frame. Between sweeps it is all different.

## 11. API (Blackseal)

```js
glyph.sweep(el, text?) // optionally set el's text, then sweep it
glyph.set(el, text)    // set the text quietly, with no sweep
glyph.spinner(el)      // one 12-unit glyph cell that changes a mark every ~60 ms; returns stop()
glyph.sigil(i)         // SVG markup for model i's icon: its own fixed glyph stack
```

- **Load order:** load `glyph.js` as a plain script before the scripts that call it. It sets `window.glyph`.
- **Required CSS:**

```css
.glyph-layer { position: fixed; z-index: 50; overflow: visible; pointer-events: none; }
.glyph-spin  { width: 1em; height: 1em; vertical-align: -0.14em; }
```

- **Palette:**
  - Text ink is the element's computed `color`.
  - Navy is `color-mix(in srgb, var(--seal-1), var(--text) 24%)`, with `--seal-1: #475577` and `--text: #efeee9`.
  - On a light theme, swap to darker inks. The rules stay the same.
- **Where Blackseal sweeps:**
  - The wordmark when the app launches.
  - Every click on the name "Blackseal", in the header or on the launcher.
  - The focused agent's name when you switch agents.
  - New sheet titles.
  - The folder label when it changes.
  - The chat's "Working…" row uses the spinner.

## 12. Model icons (glyph stacks)

Each model's icon is its own fixed **glyph stack**: three marks overprinted on the same 3×3 lattice, in a 12-unit cell drawn at 1.35 stroke width.

- The first mark is the bottom layer, at 0.5 opacity, so the stack reads as layers.
- Colour is `currentColor`, set by `.s0`–`.s3`, which map to `--model-1` … `--model-4`.

| Model | Stack (bottom → top) |
|---|---|
| 1 | ring, asterisk, corner dots |
| 2 | frame, cross, centre disc |
| 3 | 3×3 dots, rows, columns (a grid) |
| 4 | diagonal hatch, frame, inner block |

**Hover:**

- While the pointer is on a button that contains an icon, the icon refreshes without end: one of its three marks is swapped for a random new mark every 120 ms.
- On `pointerleave` it returns to the model's own stack. A 400 ms check also stops it if the list re-renders under the pointer.
- Nothing rotates or moves.
- With Reduce Motion on, the icon stays still.

## 13. Accessibility and safety

- With `prefers-reduced-motion: reduce`, don't sweep; just set the text. The spinner shows a still glyph.
- Skip if `document.hidden` is true or the element has no `offsetParent`.
- A new sweep on the same element cancels the old one cleanly.
- Layout never changes: the text node stays where it is, and the overlay is fixed and outside the flow.
- Screen readers read the real text throughout, since the overlay is `aria-hidden`.

## 14. Porting checklist

1. Copy `ui/glyph.js`, then rename the inks or `window.glyph` if you need to.
2. Add the two CSS rules from §11.
3. Make sure the display font has loaded before the first sweep. Blackseal waits for `document.fonts.ready` plus 350 ms.
4. Call `glyph.sweep(el)` on launch and on click of the brand name. Use it only on short single-line display text. Body copy, inputs and code should never sweep.
5. **Test in the real UI, not just unit tests:**
   - Drive it over the Chrome DevTools Protocol (CDP).
   - Capture zoomed screenshots with `Page.captureScreenshot` and `clip.scale` (3× and 10×) to confirm the output is vector.
   - Run three sweeps and confirm they all look different.
   - Check the end frame is the plain text, with no leftover layer and an empty `clip-path`.
   - Call `Page.bringToFront` first, or `document.hidden` is true and the sweep skips.
   - After editing scripts, reload with `Page.reload({ ignoreCache: true })`. A plain `location.reload()` in Electron can keep serving the old script.

## 15. Tuning knobs

| Knob | Default | Effect |
|---|---|---|
| `DUR` | 1800 ms | total sweep length |
| `C` | fontSize/10, at least 3 px | glyph size; smaller means finer texture |
| letter threshold | 0.3 coverage | how far the glyph silhouette spreads past the letter |
| marks per glyph | 1–3 | density range |
| beat | 110–250 ms | how fast each glyph changes |
| trace count | 2–7 | circuit busyness |
| navy threshold | level < 0.45 | how much navy shows |
