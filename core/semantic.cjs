const { execFile } = require("node:child_process");
const path = require("node:path");

const high = (text, at) => /[\uD800-\uDBFF]/.test(text[at - 1] || "") && /[\uDC00-\uDFFF]/.test(text[at] || "");
function piece(text, from, to = text.length) {
  if (high(text, from)) from++;
  if (high(text, to)) to--;
  return text.slice(from, to);
}
const ignore = new Set("a an the was were is are did do does what which how why when where who we you i they our my it this that about to in for by on of and or with from should would could can have has had earlier previous prior please".split(" "));
const groups = [
  "decision decisions decide decided choose chose chosen choice pick picked agreed approved settled",
  "reject rejected decline declined avoid skipped ruled",
  "local locally offline device private privacy confidential",
  "remote cloud server hosted external",
  "send sent transmit upload uploaded share shared sharing egress",
  "keep kept retain retained retaining retention store stored storage persist persistence save saved preserve",
  "delete deleted remove removed erase purge",
  "history transcript transcripts conversations conversation chats chat messages",
  "search searching lookup retrieval find locate",
  "repository repositories repo code source codebase",
  "usage spending cost costs billing price",
  "limit limits quota cap budget ceiling",
  "team teammates roster members personnel staff",
  "rollback revert restore undo",
  "enable enabled activate optin",
  "disable disabled deactivate optout",
].map(line => line.split(" "));
const tokens = text => text.toLowerCase().match(/[\p{Alphabetic}\p{N}]+/gu) || [];
const terms = text => [...new Set(tokens(text).filter(t => !ignore.has(t)))].slice(0, 16);

async function expand(base, query) {
  if (!base || process.platform !== "darwin" || typeof query !== "string" || query.length > 200) return {};
  return new Promise(resolve => {
    const child = execFile(path.join(base, "build/search"), { timeout: 2500, maxBuffer: 32768 }, (error, out) => {
      if (error) return resolve({});
      try { resolve(JSON.parse(out)); } catch { resolve({}); }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(terms(query)));
  });
}

function ranker(query, neighbors = {}) {
  const concepts = new Map();
  for (const term of terms(query)) {
    const group = groups.find(g => g.includes(term)) || [term];
    const key = group[0];
    const weights = concepts.get(key) || new Map(group.map(w => [w, 0.85]));
    weights.set(term, 1);
    if (Array.isArray(neighbors[term])) for (const word of neighbors[term]) if (!weights.has(word)) weights.set(word, 0.45);
    concepts.set(key, weights);
  }
  const lookup = new Map();
  for (const [key, weights] of concepts) for (const [word, weight] of weights)
    if (!lookup.has(word) || lookup.get(word).weight < weight) lookup.set(word, { key, weight });
  const minimum = Math.min(2, concepts.size);
  const rank = text => {
    let best;
    for (let start = 0; start < text.length; start += 180) {
      const passage = piece(text, start, start + 240);
      const found = new Map();
      for (const token of tokens(passage)) {
        const hit = lookup.get(token);
        if (hit) found.set(hit.key, Math.max(found.get(hit.key) || 0, hit.weight));
      }
      if (!found.size || found.size < minimum) continue;
      const score = [...found.values()].reduce((a,b) => a + b, 0);
      if (!best || score > best.score) best = { score, snippet: passage.replace(/\s+/g, " ") };
    }
    return best;
  };
  rank.possible = contains => {
    let count = 0;
    for (const weights of concepts.values()) {
      if ([...weights.keys()].some(contains) && ++count >= minimum) return true;
    }
    return false;
  };
  rank.concepts = [...concepts.values()].map((weights) => [...weights]);
  return rank;
}

module.exports = { expand, ranker, piece };
