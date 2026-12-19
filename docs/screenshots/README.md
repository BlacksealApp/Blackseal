# Screenshots

These images show the current frontend with fictional Observatory project data. They are interface demonstrations, not transcripts of actual agent work. No personal profile, provider login or running agent is used.

| Image | View |
| --- | --- |
| [workspace.png](workspace.png) | Three conversations in Workspace |
| [chat.png](chat.png) | A focused agent conversation |
| [home.png](home.png) | Task entry and recent deliveries |
| [inbox.png](inbox.png) | A finished-work summary |
| [notes.png](notes.png) | A shared Markdown brief |
| [activity.png](activity.png) | A delegated task and its result |

## Regenerate

On macOS, install dependencies with `npm ci`, then run from the repository root:

```sh
node scripts/icons.mjs
node_modules/.bin/electron scripts/screenshots.cjs
```

The capture script loads the real `ui/index.html` in an isolated Electron window, supplies a read-only demo bridge and writes PNGs here. It creates and removes a temporary profile. It does not launch the Blackseal daemon, start providers or run the smoke tests. Captures use a 1440 × 960 window; pixel dimensions depend on display scale. Native window chrome and native glass are not included.

Review each image after regenerating, check that text fits and that the current navigation is visible, and update the captions in the README and guide when needed. Edit the fictional fixture in `scripts/screenshots.cjs` to change the example story.
