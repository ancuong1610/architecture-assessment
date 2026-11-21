# MasterThesis subagent routing

Use Codex for thesis implementation and review. Run a short command or small edit directly when dispatch would add overhead. Delegate bounded work that can run independently or benefits from a separate reviewer. The lead owns architecture decisions, integration, verification, and final acceptance.

| Task | Default |
| --- | --- |
| File inventory, source lookup, smoke tests, and small mechanical edits | GPT-6.1 Sol, low effort |
| Small WebView fix with an agreed interface and an observable check | GPT-6.1 Sol, low effort |
| WebView integration across editor and browser boundaries | GPT-6.2 Sol, low effort |
| Screenshot and layout comparison | GPT-6.1 Terra, low effort |
| Graph inference or evidence semantics across languages and Git revisions | GPT-6.2 Sol, medium effort |
| Research synthesis, study design, and independent parity review | GPT-6.2 Sol, medium effort |

Assign by task complexity. A graph fixture, source search, or WebView copy edit starts in the first row. Read-only research collection can run there too. Escalate when a concrete failure, ambiguity, or cross-module dependency warrants it. Reserve higher effort for hard architectural decisions or unresolved reviewer findings.

Choose model and effort explicitly when spawning. If an override requires an isolated fork, include the objective, scope, relevant file paths, commands, and acceptance checks in the task packet. Keep the same independent reviewer across fix rounds when available. Use exact source references, test output, or rendered behavior as acceptance evidence.

Group mechanical checks into one packet. Re-review the exact fix and its regressions after a failed gate. Judge routing by first-pass correctness, elapsed time, and total usage through acceptance when usage is available.
