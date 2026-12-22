# Working on Blackseal

Read [AGENTS.md](AGENTS.md) for the current code map and project rules. Blackseal is a production Mac app; use a separate test profile when a check needs to launch it.

## Setup

Use macOS, Node.js with npm, Xcode command line tools and Rust. Run `npm ci` from the checkout to install dependencies and compile the service and native helpers. The guide shows how to open a preview with its own data. Provider conversations require your own installed, signed-in CLI.

The [guide](docs/GUIDE.md) covers setup, packaging and updates. The [frontend map](design/README.md) locates the current interface.

## Changes and validation

Keep changes focused. Code comments are not allowed by the repository rules. Run the narrowest test that covers the behavior you changed:

```sh
cargo test -p blackseal --test decisions
node --test test/renderer.test.cjs
```

Those are examples. `npm test` runs all Node tests and `cargo test --workspace` all Rust tests. `npm run update` runs the tests itself and updates the installed app, so it is not a routine validation command.

Describe the change, the checks you ran and anything you did not check. Update user-facing documentation when navigation or behavior changes. Regenerate [screenshots](docs/screenshots/README.md) when the interface changes.

## Sharing material

Use fictional data in screenshots and examples. Keep app profiles, provider logs, tokens, private project paths and personal Brain notes out of commits. Historical plans may describe older behavior; verify current claims against the implementation.

The repository is all rights reserved. See [LICENSE](LICENSE) for the terms; these workflow notes do not grant additional rights.
