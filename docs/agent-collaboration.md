# Working together: agents and owner

`CLAUDE.md` says who does what. This file says how. It is adapted from the
TeachOnce project.

## One task, one owner

Every task has one agent responsible for it, named on its issue or pull request.
Only that agent changes the task. A reviewer reports problems and the author
fixes them.

## Work orders

The lead gives a helper a small work order:

    Goal:
    Spec or plan task:
    Files it may change:
    What not to do:
    Acceptance checks:
    Commands to run:
    When to stop:

The helper reports in about 10 lines: result, failed tests, open questions. The
lead does not trust the report alone and looks at the diff and the test output.

## Handing over (also when you run out of quota)

1. Push your branch, as a draft pull request if it is not finished.
2. Comment on the pull request:

       Handing over to <agent or model>
       Branch and SHA:
       Done / missing:
       Files it may change:
       Acceptance checks:
       How to run it:
       Already run / not verified:

Everything needed must be in the repository, the issue or that comment, never
only on one computer. Push whenever a step works, so a sudden stop loses little.

## Review and merge

- One independent final review per pull request, of an exact SHA, read-only, by a
  model or session that did not write the code.
- Reproduce a finding before reporting it. After a fix, re-test only that change.
- Merging into `main` needs the owner's yes. A yes covers only the pull request
  it was given for.

## Habits that save quota

- One short session per task, started from a brief handover note and ended when
  the pull request is ready. A long session re-reads its history at every step.
- Check the remaining quota before starting a large batch.
- A cheaper model writes. The strong one is for design and the final review.
- Look at GitHub at the start and end of a task. Do not poll.
- Collect QA feedback in one round, then fix it in one batch.
- One Git worktree and branch per agent. No two agents on the same files:

      git worktree add ../<repository>-<task> -b <branch> origin/main

- Never print environment variables or files that hold keys.
