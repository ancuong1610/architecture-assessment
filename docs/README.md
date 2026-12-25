# Documentation

| Page | For |
|---|---|
| [User guide](user-guide.md) | Using the three tabs, the first five minutes, and fixes for common problems. |
| [Reference](reference.md) | How it works, settings, CLI, agent tools, privacy and limitations. |
| [Thesis research brief](thesis-research.md) | The research question behind the tool and the prior work it builds on. |
| [Agent collaboration](agent-collaboration.md) | How coding agents hand over, review and save quota. |
| [Design specs](superpowers/specs/) and [plans](superpowers/plans/) | The design and implementation record of each feature, by date. |

## Code layout

| Folder | Contents |
|---|---|
| `src/` | Extension host, analysers, the native structure engine (`src/engine/`), MCP server. |
| `media/` | Webviews: Architecture (`unified-view.js`), Project (`map.js`), Git (`git-view.js`). |
| `bin/assessment.cjs` | Command-line interface. |
| `plugin/` | Claude Code plugin: MCP server launcher and hooks. |
| `test/` | `node --test` suites. |
| `scripts/` | Evaluation and baseline scripts, not packaged. |
| `examples/` | Sample inputs used in tests and demos. |
