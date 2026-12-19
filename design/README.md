# Blackseal interface

The current frontend is a sidebar workspace with focused agent conversations and a multi-agent Workspace. The [user guide](../docs/GUIDE.md) describes the interface; this page maps it to the source.

## Structure

| Area | Source |
| --- | --- |
| Entry, connection and state | `ui/index.html`, `ui/js/start.js`, `ui/js/store.js` |
| Rendering, actions and navigation | `ui/js/app.js`, `ui/js/views/navigation.js` |
| Sidebar and Home | `ui/js/views/sidebar.js`, `ui/js/views/home.js` |
| Focused conversation and composer | `ui/js/views/agent.js`, `ui/js/views/compose.js` |
| Conversation rendering and records | `ui/js/convo.js`, `ui/js/transcript.js`, `ui/js/chats.js` |
| Workspace panels and layouts | `ui/js/views/workspace.js`, `ui/js/layout.js` |
| Terminal | `ui/js/views/terminal.js` |
| Deliveries, questions and messages | `ui/js/views/inbox.js`, `ui/js/views/questions.js` |
| Task handoffs | `ui/js/views/activity.js` |
| Notes and linked-note map | `ui/js/views/notes.js`, `ui/js/graph.js` |
| Usage and settings | `ui/js/views/usage.js`, `ui/js/views/settings.js` |
| Shared styles and tokens | `ui/css/tokens.css`, `ui/css/base.css`, `ui/css/components.css` |
| Appearance and Mac glass | `ui/js/theme.js`, `ui/js/color.js`, `ui/js/glass.js` |

The renderer talks to the background daemon through the preload bridge. Agent processes and chats belong to the daemon, so navigating or quitting the window client does not stop their work.

## Interface conventions

Keep Home focused on assigning work and surfacing results. Keep per-agent model, effort, folder and context controls with the conversation. Use Workspace for concurrent panels, Inbox for deliveries and questions, and Activity for handoffs.

Preserve terminal instances and conversation state when changing views. Use the shared tokens and existing controls, provide labels for icon buttons, and honor reduced motion and transparency preferences. Leave room for Mac window controls.

For current screenshots and how to regenerate them, see [the screenshot workflow](../docs/screenshots/README.md). Older plans and the integration ledger are historical references.
