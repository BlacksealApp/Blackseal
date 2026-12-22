require("../scripts/strip.cjs");
const test = require("node:test"),
  assert = require("node:assert/strict");

const PIECES = ["# Title\n", "\n", "word ", "- item\n", "  more\n", "1. one\n", "```js\n", "```\n", "> quote\n", "| a | b |\n", "|---|---|\n", "| 1 | 2 |\n", "---\n", "**bold** `code`", "\n\n", "\t", "-", " ", "[x](https://a.b)", "\r\n"];

test("a reply drawn piece by piece ends every step the same as one drawn whole", async () => {
  const { growing, markdown } = await import("../ui/js/markdown.js");
  let seed = 7;
  const next = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < 400; round++) {
    let text = "",
      from = 0,
      settled = "";
    for (let step = 0; step < 30; step++) {
      text += PIECES[next(PIECES.length - (round % 4 ? 1 : 0))];
      if (text.includes("\r")) [from, settled] = [0, ""];
      const now = growing(text, from);
      assert.equal(settled + now.settled + now.rest, markdown(text), JSON.stringify(text));
      settled += now.settled;
      from = now.next;
    }
  }
});
