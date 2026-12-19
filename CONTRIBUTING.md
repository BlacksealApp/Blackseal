# Working on Blackseal

Read [AGENTS.md](AGENTS.md) for the current code map and project rules. Blackseal is a production Mac app; use a separate test profile when a check needs to launch it.

## Setup

Use macOS, Node.js with npm and its headers, and Xcode command line tools. Run `npm ci` from the checkout to install dependencies and compile native helpers. `npm start` opens the app and connects to its daemon. Provider conversations require your own installed, signed-in CLI.

The [guide](docs/GUIDE.md) covers setup, packaging and updates. The [frontend map](design/README.md) locates the current interface.

## Changes and validation

Keep changes focused. Code comments are not allowed by the repository rules. Run the narrowest unit test that covers the behavior you changed:

```sh
node --test test/renderer.test.cjs
```

Choose the relevant file under `test/`; the command above is an example for renderer changes. `npm test` runs the full unit suite. Do not run `test/smoke.cjs` or any `test/v2-*` script unless Dash explicitly requests it. `npm run update` runs the tests itself and updates the installed app, so it is not a routine validation command.

Describe the change, the checks you ran and anything you did not check. Update user-facing documentation when navigation or behavior changes. Regenerate [screenshots](docs/screenshots/README.md) when the interface changes.

## Sharing material

Use fictional data in screenshots and examples. Keep app profiles, provider logs, tokens, private project paths and personal Brain notes out of commits. Historical plans may describe older behavior; verify current claims against the implementation.

The repository is all rights reserved. See [LICENSE](LICENSE) for the terms; these workflow notes do not grant additional rights.
