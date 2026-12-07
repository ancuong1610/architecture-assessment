# Agent link: MCP first, Ask panel removed (design, 2026-12-07)

Project 3 of 4 from the professor review (see Master Thesis repo `docs/feedback/2026-12-07-professor-and-owner-feedback.md`).
Order agreed with the owner: 3 (this) -> 2 Git three-pane compare -> 1 architecture view improvements -> 4 forecast.

## Intent

Users already run a coding agent (Claude Code or Codex) in the side panel. The extension's own "Ask" panel duplicates it
and is not used. The professor sees CLI/MCP as the state of the art. So the coding agent should get the project through
MCP with no clicking, and the extension's AI text should come from that agent when it is there.

## Decided (owner, 2026-12-07: "Hướng đề xuất đi")

- **A by default, B as fallback.** AI explanations (level explain, branch summary, later ELI5) are written by the user's
  connected coding agent and posted back through MCP. Only when no agent is connected does the extension run
  `claude -p` / `codex exec` itself (today's path).
- Remove the Ask panel.

## Goals

1. **One action to connect.** Command "Connect Coding Agent" (also offered once on first run) registers the MCP server
   `architecture` for this workspace:
   - Claude Code: `claude mcp add --scope local architecture -- node <extension>/bin/assessment.cjs serve <workspace>`
     (stored in the user's Claude config for this project, nothing written into the repo).
   - Codex: `codex mcp add architecture -- node <extension>/bin/assessment.cjs serve <workspace>`.
   - On activation, if the registered path points at an older extension version, re-register silently.
2. **Remove the Ask panel**: command "Ask About the Architecture", the `agent` mode and the `ask-codex` /
   `continue-codex` messages. Keep MCP tools as they are.
3. **Agent-first explanations.** Generalise the branch-summary pattern (`requestAgentSummary` -> prompt placed in the
   agent's chat draft via `attachHarnessDraft` -> agent calls tools -> `post_*` -> extension waits for the artifact):
   - New MCP tools `get_level_facts {scope?, selected?}` (returns a key and the facts) and
     `post_explanation {key, eli5, sentences, gaps, names}`. A level or a selected box is covered this way; a branch
     comparison keeps `post_branch_summary`. `eli5` is 1-2 plain sentences, the rest is today's explanation. Validated
     like branch summaries (refs must exist in the facts; stale map fingerprint rejected).
   - "Explain" buttons: agent connected -> place the request in the agent's draft; not connected -> run the CLI.
4. **Visible "AI is working" state** on every AI action: spinner with "Waiting for Claude Code…" or "Running Claude
   CLI…", elapsed time, Cancel. (Owner note: "need human indicator that the AI is running".)

## Non-goals

- No new AI features here (ELI5 rendering on the map belongs to project 1; Git layout to project 2).
- No change to the deterministic map, evidence or compare logic.

## Anti-goals

- Writing machine-specific paths into the user's repository (`.mcp.json` with an absolute extension path).
- Silent AI calls: nothing is sent without a visible state and a cancel.

## Approaches considered

- **(chosen) Register via the agents' own CLIs** (`claude mcp add`, `codex mcp add`): one action, per-user, survives
  restarts, no repo change. Trade-off: depends on those CLIs being on PATH (already found by `engine-select.cjs`).
- Write a project `.mcp.json`: visible to the team, but holds an absolute, version-specific path and gets committed.
- Ship only the Claude Code plugin (`plugin/`): gives hooks too, but needs a marketplace install step and does not
  cover Codex. Keep it for hook users; not the main path.

## How "connected" is detected (builder's call, proposal)

Each `serve` process writes its own heartbeat (`.architecture-assessment/agents/<pid>.json`: pid, agent name, start and
last call time) on start and on each tool call. Connected = any heartbeat process alive, or the project was linked with
"Connect Coding Agent" (`.architecture-assessment/agent-link.json`), because Claude Code starts the server only with the
first chat message. Falls back to CLI otherwise. (Changed after QA on 2026-12-07: one shared heartbeat file let a short
second session hide the live one, and a 10-minute freshness window dropped idle sessions.)

## Done when

- Fresh VS Code profile + installed VSIX: "Connect Coding Agent" once, then in Claude Code `get_overview` works without
  any further step; same for Codex.
- The Ask panel and its command are gone; no dead code paths; tests updated.
- "Explain this level" with an agent connected produces an ELI5 + detail posted via MCP; without one, via CLI; both
  show the working state and can be cancelled.
- `npm run check` and the full test suite pass; QA in real VS Code.
