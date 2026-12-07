# Agent link: MCP first, Ask panel removed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user's coding agent (Claude Code or Codex) reaches this project through the `architecture` MCP server after one "Connect Coding Agent" action; the Ask panel is gone; AI explanations come from the connected agent first and the CLI second, always with a visible working state.

**Architecture:** Registration shells out to the agents' own CLIs (`claude mcp add`, `codex mcp add`). The MCP `serve` process writes a heartbeat file so the extension can tell an agent is connected. The existing branch-summary round trip (request placed in the agent's chat draft → agent calls MCP tools → `post_*` writes an artifact → extension waits for it) is generalised into one helper used by "Explain this level" and by the Git summary.

**Tech Stack:** Node (CommonJS, `node:test`), VS Code extension API, cytoscape webview, MCP over stdio (`src/mcp.cjs`).

**Spec:** `docs/superpowers/specs/2026-12-07-agent-link-mcp-first-design.md`

## Global Constraints

- Nothing is written into the user's repository except files under `.architecture-assessment/` (already git-ignored by `ensureAssessmentIgnored`).
- MCP server name: `architecture`. Claude Code registration scope: `local`.
- Never send anything to an AI without a visible state and a Cancel; the existing consent dialog stays for the CLI path.
- Agent-first, CLI fallback (owner decision 2026-12-07).
- ELI5 is 1-2 plain sentences; every ref must exist in the facts or map it cites.
- `npm run check` and `node --test test/*.test.cjs` stay green; current baseline 858 tests, 1 skipped.

## Review Focus

1. **Extension updated after registration** (registered path points to an old version folder): reconnect on activation, without asking. Test in Task 1.
2. **Agent CLI missing or `mcp add` fails** (non-zero exit, CLI not on PATH): a plain error naming the CLI and the manual command to run; no partial state claimed as connected. Test in Task 1.
3. **Stale heartbeat** (agent closed, pid dead or file older than 10 min): treated as not connected, so explain falls back to the CLI instead of waiting 5 minutes. Test in Task 2.
4. **Agent posts an explanation for an old map** (fingerprint changed meanwhile): rejected with a clear tool error; the webview never shows it. Test in Task 3.
5. **User cancels while waiting for the agent**: wait loop aborts at once, status returns to idle, a late artifact is ignored. Test in Task 4.

---

### Task 1: Connect Coding Agent command

**Files:**
- Create: `src/agent-link.cjs`
- Modify: `src/extension.cjs` (register command, call `ensureAgentLink` on activation), `package.json` (command `architectureAssessment.connectAgent`, title "Connect Coding Agent"; add to `check` script)
- Test: `test/agent-link.test.cjs`

**Interfaces:**
- Produces: `registrationCommands({ cliPath, root, engineEnv, agents }) -> Array<{ agent: 'claude'|'codex', file: string, args: string[] }>`
- Produces: `connectAgents({ root, cliPath, engineEnv, find, run }) -> Promise<{ connected: string[], failed: Array<{agent, message, manual}> }>` (`find` = `engine-select.findTool`, `run` = execFile wrapper; injectable for tests)
- Produces: `ensureAgentLink(context, { root, run, find }) -> Promise<void>` — re-registers when the stored `globalState['agentLink.cliPath']` differs from the current `bin/assessment.cjs` path.

- [ ] **Step 1: Write failing tests** in `test/agent-link.test.cjs`:
  - `registrationCommands` for claude returns `['mcp', 'add', '--scope', 'local', 'architecture', '-e', 'ARCHITECTURE_ASSESSMENT_CODEBOARDING_ENGINE=<path>', '--', process.execPath, cliPath, 'serve', root]` (the `-e` pair only when `engineEnv` is set).
  - For codex returns `['mcp', 'add', 'architecture', '--', process.execPath, cliPath, 'serve', '.']` (Codex config is global, so the server resolves the folder from its cwd).
  - `connectAgents` with `find` returning undefined for codex → `connected: ['claude']`, no codex failure (absent CLI is not a failure).
  - `run` rejecting for claude → `failed[0].manual` equals the exact command line a user can paste.
  - Existing registration (`mcp add` exits non-zero with "already exists") → runs `claude mcp remove --scope local architecture` then adds again; result connected.
- [ ] **Step 2:** Run `node --test test/agent-link.test.cjs` — expect FAIL (module missing).
- [ ] **Step 3: Implement** `src/agent-link.cjs`. In `src/mcp.cjs` / `bin/assessment.cjs`, make `serve .` resolve `process.cwd()` (already realpaths the argument; confirm `.` works and add a test in `test/mcp.test.cjs` if not).
- [ ] **Step 4:** Wire the command in `src/extension.cjs`; on success show "Coding agent connected: Claude Code. Restart its session to load the tools."; on failure show the manual command with a Copy button. Call `ensureAgentLink` on activation, silent, errors logged only.
- [ ] **Step 5:** Run `npm run check && node --test test/agent-link.test.cjs test/mcp.test.cjs` — PASS.
- [ ] **Step 6: Commit** `feat: Connect Coding Agent registers the architecture MCP server`.

### Task 2: Heartbeat — is an agent connected?

**Files:**
- Modify: `src/mcp.cjs` (`serve` and `callTool` write the heartbeat)
- Modify: `src/agent-link.cjs` (`agentConnected`)
- Test: `test/mcp.test.cjs`, `test/agent-link.test.cjs`

**Interfaces:**
- Produces: heartbeat file `.architecture-assessment/agent.json` = `{ pid: number, client: string|null, startedAt: number, lastCallAt: number }`; `client` from MCP `initialize` `params.clientInfo.name`.
- Produces: `agentConnected(root, { now, alive }) -> Promise<{ connected: boolean, client: string|null }>`; connected when the file parses, `alive(pid)` is true and `now - lastCallAt < 10 * 60 * 1000` OR `now - startedAt < 10 * 60 * 1000`.

- [ ] **Step 1: Failing tests:** serve + `initialize` with `clientInfo.name: 'claude-code'` writes the file with that client; a `tools/call` updates `lastCallAt`; `agentConnected` false for a dead pid, false when both times are older than 10 min, true otherwise. Write through the same symlink-safe path as `writeBranchArtifact`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** `node --test test/mcp.test.cjs test/agent-link.test.cjs` — PASS.
- [ ] **Step 5: Commit** `feat: MCP server heartbeat so the extension knows an agent is connected`.

### Task 3: `post_explanation` MCP tool

**Files:**
- Modify: `src/mcp.cjs` (tool table, new `getLevelFacts` + `postExplanation`)
- Modify: `src/level-explain.cjs` (export `validateExplanation` already; add `eli5` handling)
- Test: `test/mcp.test.cjs`, `test/level-explain.test.cjs`

**Interfaces:**
- Produces MCP tool `get_level_facts { scope?: string, selected?: string }` → `{ key, fingerprint, level, facts, boxes }` from `levelFacts(unified, …)`; stores `context.session.lastFacts`.
- Produces MCP tool `post_explanation { key: string, eli5: Array<{text, refs}> (1-2), sentences, gaps, names }` → writes `.architecture-assessment/explanations/<sha1(key)>.json` = `{ key, fingerprint, postedAt, eli5, sentences, gaps, names, dropped }`.
- Produces: `validateExplanation(raw, facts, boxes)` now also returns `eli5` (max 2 items, same ref rules as sentences, `ai: true`).
- Produces: `readExplanation(root, key) -> Promise<object|undefined>` in `src/level-explain.cjs`.

- [ ] **Step 1: Failing tests:** `post_explanation` without a prior `get_level_facts` in the session → tool error "Call get_level_facts first."; with a key not equal to `lastFacts.key` → error; when the unified fingerprint changed since `get_level_facts` → error "The map changed; call get_level_facts again."; refs not in facts are dropped and counted; all eli5 dropped → error "Every ELI5 sentence must cite known fact IDs."; success writes the file and returns `{ kept, dropped }`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement, reusing `validateExplanation` and `writeBranchArtifact`'s write path. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat: agents post level explanations with an ELI5 through MCP`.

### Task 4: Agent-first request helper (Claude Code and Codex)

**Files:**
- Modify: `src/harness-bridge.cjs` (`attachHarnessDraft` targets Claude Code or Codex)
- Create: `src/agent-request.cjs`
- Modify: `src/branch-summary.cjs` (`requestAgentSummary` uses the helper)
- Test: `test/harness-bridge.test.cjs`, `test/agent-request.test.cjs`, `test/branch-summary.test.cjs`

**Interfaces:**
- Produces: `chatTargets(vscode) -> Array<{ id: 'claude'|'codex', extension: string, command: string }>` with Claude Code = `anthropic.claude-code` / `claude-vscode.addToChat`, Codex = `openai.chatgpt` / `chatgpt.addToThread`; order follows `heartbeat.client` when known, else Claude first.
- Produces: `attachHarnessDraft(vscode, packet, storageDirectory, { isCurrent, target })` — `target` from `chatTargets`.
- Produces: `askAgent({ vscode, root, storageDirectory, packet, read, isCurrent, signal, timeoutMs = 300000 }) -> Promise<{ via: 'agent', result } | { via: 'unavailable' }>`; `read()` polls the artifact once per second; abort returns immediately.

- [ ] **Step 1: Failing tests:** with only Claude Code installed, `attachHarnessDraft` runs `claude-vscode.addToChat`; with neither installed returns false; `askAgent` returns `unavailable` when no agent connected (heartbeat stub) without touching the editor; abort during wait resolves within one tick and a later artifact is ignored; timeout returns `{ via: 'agent', result: undefined }`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement; move the polling loop out of `waitForAgentSummary` into `askAgent` and keep `waitForAgentSummary` as a thin wrapper so `test/branch-summary.test.cjs` stays green. **Step 4:** PASS.
- [ ] **Step 5: Manual check (record in the commit message):** in real VS Code with Claude Code installed, `claude-vscode.addToChat` with a selected read-only text document attaches the text to the Claude Code composer. If it does not, fall back to copying the packet to the clipboard, focusing `claude-vscode.focus`, and showing "Request copied — paste into Claude Code"; adjust the test.
- [ ] **Step 6: Commit** `feat: agent requests go to Claude Code or Codex chat`.

### Task 5: Explain this level, agent first, with a working state

**Files:**
- Modify: `src/unified-tab.cjs:490-545` (explain handler)
- Modify: `media/unified-view.js` (explain status UI), `media/unified.css`
- Modify: `src/git-tab.cjs:176-210` (status text names the agent; uses `askAgent`)
- Test: `test/unified-tab.test.cjs`, `test/unified-view.test.cjs`, `test/git-tab.test.cjs`

**Interfaces:**
- Consumes: `agentConnected`, `askAgent`, `readExplanation`, `get_level_facts` key format.
- Produces webview message `unified-explain-status { state: 'waiting-agent'|'running-cli'|'idle'|'error'|'timeout', agent?: 'Claude Code'|'Codex', startedAt?: number, key }`; `unified-explain` reply gains `eli5` and `via: 'agent'|'cli'`.
- Produces webview message `unified-explain-cancel { key }` → aborts the run.

- [ ] **Step 1: Failing tests:** connected agent → handler posts `waiting-agent` with the agent name and never calls `explainLevel`; artifact arrives → reply has `via: 'agent'` and `eli5`; not connected → existing consent + CLI path, status `running-cli`; cancel → status `idle`, no reply; webview renders "Waiting for Claude Code… 0:12" with a Cancel button for `waiting-agent`, "Running Claude CLI… 0:12" for `running-cli`, and shows the ELI5 above the sentences.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. The packet tells the agent: call `get_level_facts` with `{scope, selected}`, then `post_explanation` with that key, ELI5 first. Git summary status uses the same wording. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat: Explain asks the connected agent first and shows that AI is working`.

### Task 6: Remove the Ask panel

**Files:**
- Modify: `package.json` (remove `architectureAssessment.askCodex` command, menus, keybindings that reference it)
- Modify: `src/extension.cjs` (`register('architectureAssessment.askCodex', 'agent')`, `agent` mode title, `case 'ask-codex'` / `continue-codex` handlers)
- Delete if unused afterwards: `askArchitecture` in `src/codex-view.cjs` and its tests in `test/codex-view.test.cjs`
- Modify: README / in-product guide text that mentions "Ask"
- Test: `test/plugin.test.cjs`, `test/codex-view.test.cjs`, any test asserting the command list

**Interfaces:** none produced.

- [ ] **Step 1:** `grep -rn "askCodex\|ask-codex\|continue-codex\|askArchitecture\|'agent'" src media package.json test README.md` and list every hit in the task notes.
- [ ] **Step 2:** Update tests that assert the Ask command/mode to assert its absence; run — FAIL.
- [ ] **Step 3:** Remove the code paths; keep `draftArchitecture`/`openCodexSidebar` only if still referenced. **Step 4:** `npm run check && node --test test/*.test.cjs` — PASS, no new skips.
- [ ] **Step 5: Commit** `refactor: remove the Ask panel; the coding agent uses MCP instead`.

### Task 7: QA in real VS Code and release

**Files:** `CHANGELOG.md`, `package.json` version `0.12.0`; QA notes + screenshots in the Master Thesis repo `evaluation/codeboarding-twin/2026-12-xx-agent-link/`.

- [ ] **Step 1:** Package the VSIX (`npx vsce package`), install into a fresh profile (`code --user-data-dir /tmp/aavsc/h --install-extension …`), open the A3SE repo.
- [ ] **Step 2:** Run "Connect Coding Agent". In Claude Code: ask "use the architecture tools to give me an overview" → `get_overview` answers. Screenshot.
- [ ] **Step 3:** Explain this level: with Claude Code open → request lands in its composer, ELI5 appears on the map after the agent posts; close Claude Code → CLI path with "Running Claude CLI…"; Cancel works in both. Screenshots.
- [ ] **Step 4:** Confirm the Ask command is gone from the palette. Codex path: not testable on this Mac (Codex CLI not installed) — record as not verified.
- [ ] **Step 5:** Full suite + `npm run check`; commit `release: v0.12.0 agent link`; tag only after the owner's OK.
