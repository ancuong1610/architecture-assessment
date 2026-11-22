# Agentic Software Architecture Assessment

A local VS Code extension for reviewing work produced by a coding agent. Explore a repository from project to component, file, and symbol. Follow statically resolved relationships to their source lines, see which paths changed against a Git baseline, and inspect the evidence connected to a requirement before deciding whether to accept it.

## Install and try

Install `architecture-assessment.vsix` from **Extensions: Install from VSIX…** in desktop VS Code. Open a trusted JavaScript, TypeScript, or Python workspace and run **Architecture Assessment: Open Map**. With CodeBoarding 0.14.3 installed, the command uses that extension’s actual renderer. The package includes a fallback renderer for other installations. Python analysis requires `python3` on the extension host’s PATH. The local analyzer runs without a model account, service, or project dependencies.

The sign-in example in `examples/login` shows frontend → backend → data relationships and two acceptance criteria with different evidence states. Open that folder by itself in VS Code.

- **Map** shows npm workspace packages, Python components, and file and symbol evidence. Recognized FastAPI route registrations can be matched with supported HTTP requests. These cross-runtime matches are labeled as inferred.
- **Project Guide** introduces the product and component responsibilities from their local READMEs. It lets a newcomer filter HTTP paths and follow a caller, handler, and router registration directly from one view. Open it from the map or the Command Palette.
- **Change Review** groups changed paths by top-level component and compares directed component dependencies against a Git baseline. It links matching requirement evidence to the corresponding diffs and lists paths outside the mapped components. Open it from the map or the Command Palette, choose a baseline, and use **Copy Markdown report** for a local review handoff.
- **Architecture History** opens from the map toolbar or the Command Palette. Select a local or already fetched branch for its aggregate changes since the merge base with the default branch. The commit graph shows forks, merge parents, and visible branch tips. Select a commit and choose a parent to see that comparison, then browse from component to file to changed declaration. Source and side-by-side diffs show the selected revisions. The initial graph shows 100 commits and can expand to 500 reachable commits.
- **Ask Codex** in the map and History opens a question box and returns an explanation with clickable architecture nodes in the same extension. It uses the installed Codex CLI and its established sign-in. The selected architecture excerpt and question go to Codex. The adapter sends graph identifiers, relations, coverage, and available path/symbol change metadata. The run uses an isolated read-only session. **Codex sidebar** opens the installed VS Code coding harness. Set `architectureAssessment.codexExecutable` to the CLI's absolute path if VS Code cannot find it.
- **Preview changes** in History shows the committed lines for the selected file or symbol inside the Inspector. The preview is local. **Explain these lines with Codex** opens a separate question prompt and includes up to 6 KiB of that preview in the request. The original commit and selected comparison provide the before and after lines.
- **Open Map Against Git Baseline** compares mapped components and dependencies against a selected commit with the CodeBoarding 0.14.3 renderer. The description reports how many changed paths are represented. **Open Evidence and Requirements** provides a path-based baseline selector under **Changes**, the complete Git path list, FR/NFR evidence, and the agent view.
- Select a modified file in the CodeBoarding renderer, or choose **Open diff** in the Changes list, to open VS Code’s side-by-side view of the baseline and working tree. The Changes list also exposes deleted and added files.
- **Open CodeBoarding Analysis** reads a local `analysis.json`. Legacy exports and format `v1` are supported. Open the corresponding checkout before following source links.
- **Compare CodeBoarding Exports** accepts a baseline and current `analysis.json` and shows added, removed and modified components and directed connections. It matches the component IDs and endpoint pairs recorded in the exports. It uses CodeBoarding 0.14.3's installed renderer, including when VS Code has no workspace open. This flattened comparison has no Git diff or live source links.
- **Render CodeBoarding Documentation** generates Markdown with Mermaid, HTML, MDX, or reStructuredText from an existing v1 export using the installed `codeboarding-render`. It creates a new directory in the selected parent folder and opens the overview in the editor on request. Rendering uses the existing export without running a model.
- **Open Pull Request Dashboard** groups open GitHub pull requests by next action. Open it from **Pull requests** in the native map toolbar or from the Command Palette. It uses the signed-in GitHub CLI and opens each pull request either on GitHub or in the CodeBoarding web app. Use **Repositories** to enter up to ten repositories for the session, or set `architectureAssessment.githubRepositories` in VS Code for a persistent list. With neither configured, the command checks the workspace's GitHub `origin`.

## Generate a CodeBoarding map

**Architecture Assessment: Generate Map With CodeBoarding** invokes the official CLI and opens its analysis. Install the upstream CLI and use the **Codeboarding Executable** setting if it is outside VS Code’s PATH. If **Codeboarding Local Model** is set to an installed Ollama model, inference uses `127.0.0.1:11434`. Otherwise CodeBoarding uses its configured provider, which may receive source excerpts. The upstream CLI may download language tools when it encounters a language for the first time. An isolated local-model run has its own provider configuration and may need to provision language tools again.

```sh
node bin/assessment.cjs upstream /path/to/project --local-model MODEL --depth-cap 1 > analysis.json
```

Generation runs on explicit request and supports cancellation. The adapter uses a temporary output folder. Use **Open Map** for the model-free analyzer.

To render documentation from an existing CodeBoarding export, use the editor command above or its terminal equivalent:

```sh
node bin/assessment.cjs render /path/to/analysis.json --format md --output-dir /path/to/existing/parent
```

The command prints the new directory and overview path. Use `--executable /absolute/path/to/codeboarding-render` when the official renderer is outside your PATH.

## Link your existing artifacts

Add `.architecture-assessment/requirements.json` to a workspace when you want assessment links. Source and evidence paths are relative to the workspace. Line numbers start at one and are optional. The specification can stay in its existing location.

```json
{
  "version": 1,
  "requirements": [
    {
      "id": "FR-01",
      "kind": "FR",
      "title": "Reject unknown accounts",
      "source": {"file": "spec.md", "line": 3},
      "evidence": [{"file": "backend/auth.test.ts", "line": 4}]
    }
  ]
}
```

Use `FR` for functional requirements and `NFR` for non-functional requirements. An empty evidence array shows **Needs evidence**. Existing links show **Evidence linked · Review pending**. Add only references you want reviewers to inspect.

Evidence roles are optional. Use `implementation`, `test`, or `verification` on an evidence reference to label it. Set `reviewNotes` on a requirement to explain which checks remain.

When an evidence file or the requirement source changes against the chosen Git baseline, the assessment offers its diff next to the link. Reviewing the change and its tests remains an explicit decision.

## Ask your existing coding agent

Use **Draft for coding agent** from **Architecture History** or **Ask Codex** to attach a revision-specific brief to the active Codex composer in VS Code. Select the chat, review the attachment, and send it when ready. The brief tells Codex how to publish a visual answer. The board loads the result when the commit, comparison parent, and analysis fingerprint match. **Load agent answer** rechecks the published artifact. The result file is `.architecture-assessment/history-view.json` for History and `.architecture-assessment/view.json` for the working tree. Keep session-specific views out of commits.

**Copy agent prompt** in **Open Evidence and Requirements** provides a clipboard workflow for other coding harnesses. The extension checks the returned IDs and analysis fingerprint before showing an answer. Agent explanations remain proposals for review.

**Continue Codex chat** in History or the Ask Codex view lists saved chats for the current workspace via the local Codex CLI. Choose a chat and submit the question to add a read-only turn to that chat. **Continue chat with these lines** also supplies up to 6 KiB from the selected committed diff. The board validates the reported session and node IDs before showing the answer. The list covers recent chats available to the current account. This action requires a signed-in Codex CLI 0.169.1 or later.

The same interface is available from the checkout with Node.js.

```sh
node bin/assessment.cjs snapshot examples/login
node bin/assessment.cjs snapshot /path/to/project --base main
node bin/assessment.cjs focus /path/to/project /path/to/draft.json
```

A focus draft includes `version: 1`, a `title`, a `fingerprint` from the snapshot, optional `summary`, and a `nodes` array of 1–40 existing IDs. Pass the same `--codeboarding /path/to/analysis.json` to both commands when working with an imported graph.

## Extract intent claims from docs

Run **Architecture Assessment: Extract Intent Claims from Docs** in a trusted VS Code workspace, or use the CLI. The default engine is Codex. Select Claude with `architectureAssessment.claimsEngine` or `--engine claude`. The selected CLI receives the Markdown text and a repository path inventory.

```sh
node bin/assessment.cjs extract /path/to/project --docs README.md,docs/architecture.md
node bin/assessment.cjs extract /path/to/project --dry-run
```

Without `--docs`, extraction discovers the root README, agent and architecture documents, Markdown under `docs/`, and first-level package READMEs. The command validates the model's proposed claims, locates quoted lines, and flags unmatched quotes. Review the proposals in `.architecture-assessment/claims.json` before relying on them. A new extraction backs up existing output as `claims.previous.json`. `--dry-run` prints the full result without writing.

## Build and verify

Use Node.js 22 or newer, npm, and Git.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run package
```

The local analyzer uses the TypeScript compiler API and Python’s standard-library AST parser to inspect source. Analysis has size limits. It resolves selected repository-local imports and calls, including some TypeScript path aliases configured at the workspace root. Dynamic dispatch, framework wiring, external libraries, and runtime data can change actual behavior. Imported maps reflect their exported snapshot.

The pilot covers local architecture exploration, source evidence, Git comparisons, on-demand upstream CLI generation, and visual explanations from saved Codex chats. Other coding harnesses can use the manual handoff. The compatible renderer is supplied by the installed CodeBoarding extension. CodeBoarding’s hosted pull-request dashboard is a separate product capability.

See the research brief in `docs/thesis-research.md` for the whiteboard interpretation, source investigation, research questions, and evaluation protocol.

## Review a Git change from the terminal

```sh
node bin/assessment.cjs review /path/to/project --base main > architecture-review.md
node bin/assessment.cjs review /path/to/project --base main --format json
```

The report compares the analysis of the working tree with the selected revision. It records static evidence, linked requirements, and coverage of changed paths. It is ready to paste into a pull request or hand to a coding agent for review. A file diff and a linked test source do not establish test results or approval.

## Automatic GitHub PR review

`examples/github/codeboarding.yml` is a starter workflow for a repository you administer. Add it as `.github/workflows/codeboarding.yml` and replace `main` with that repository's default branch where needed. It uses the pinned official Action to analyze same-repository pull requests, update a Mermaid PR comment, publish head and baseline analysis artifacts, and sync the default branch's baseline. It requires GitHub Actions and the hosted CodeBoarding provider. Hosted inference can send source excerpts to that provider. The template disables the optional remote review guide, source upload for closed features, and problem history.

Use the template in repositories where contributors allowed to change workflows are trusted. The upstream Action persists reusable analysis on `codeboarding/baseline`, including serialized Python state. Its baseline branch and write permissions need protection before use. Fork PRs are outside this starter workflow. The dashboard is read-only. Its CodeBoarding links require an available analysis for that PR and any upstream access the repository requires. [Pinned Action and data handling](https://github.com/CodeBoarding/CodeBoarding-action/tree/811bfe0b622d0f7456caf8abd0b4bb1cb7d6aefe) · [Upstream baseline trust model](https://github.com/CodeBoarding/CodeBoarding-action/blob/811bfe0b622d0f7456caf8abd0b4bb1cb7d6aefe/docs/COMMIT_STRATEGY.md)
