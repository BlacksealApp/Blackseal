const { WINDOWS } = require("./platform.cjs");

module.exports = function secrets() {
  const opened = new Map();
  return {
    learn(pairs) {
      for (const [sealed, plain] of Object.entries(pairs || {}))
        if (typeof plain === "string") opened.set(sealed, plain);
    },
    open(sealed, what) {
      const plain = opened.get(sealed);
      if (plain === undefined)
        throw Error((WINDOWS ? "Open Blackseal to use " : "Open Blackseal and unlock your Mac Keychain to use ") + what + ", or save it again.");
      return plain;
    },
    missing: (state) =>
      [...Object.values(state.keys || {}), ...state.servers.map((s) => s.sealed)].filter(
        (s) => s && !opened.has(s),
      ),
  };
};
