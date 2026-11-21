const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const MAX_PAGES = 20;

const OPEN_PULL_REQUESTS = `
  query($owner: String!, $repo: String!, $cursor: String) {
    viewer { login }
    repository(owner: $owner, name: $repo) {
      pullRequests(first: 50, after: $cursor, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          number
          title
          author { login }
          viewerDidAuthor
          isDraft
          reviewDecision
          mergeStateStatus
          statusCheckRollup { state }
          reviewRequests(first: 25) {
            pageInfo { hasNextPage }
            nodes { requestedReviewer { __typename ... on User { login } } }
          }
        }
      }
    }
  }
`;

function isGitHubRepository(repository) {
  if (typeof repository !== "string") return false;
  const parts = repository.split("/");
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  return owner.length <= 39 && /^[a-z\d]+(?:-[a-z\d]+)*$/i.test(owner) &&
    repo.length <= 100 && /^[\w.-]+$/.test(repo) && repo !== "." && repo !== "..";
}

function classifyPullRequest(entry) {
  const { isDraft, reviewRequested, reviewDecision, checkState, mergeState } = entry;
  if (isDraft === true) {
    return entry.viewerDidAuthor
      ? { category: "needs-you", reason: "Your pull request is a draft." }
      : { category: "waiting-on-others", reason: "The author is still preparing this draft." };
  }
  if (reviewRequested === true) {
    return { category: "needs-you", reason: "Your review was requested." };
  }
  if (reviewDecision === "CHANGES_REQUESTED") {
    return entry.viewerDidAuthor
      ? { category: "needs-you", reason: "Changes were requested on your pull request." }
      : { category: "blocked", reason: "Changes were requested." };
  }
  if (mergeState === "DIRTY") {
    return { category: "blocked", reason: "The pull request has merge conflicts." };
  }
  if (checkState === "FAILURE" || checkState === "ERROR") {
    return { category: "blocked", reason: "The pull request has failing checks." };
  }
  if (mergeState === "BEHIND") {
    return { category: "blocked", reason: "The branch needs an update before merging." };
  }
  if (reviewDecision === "REVIEW_REQUIRED") {
    return { category: "waiting-on-others", reason: "Required reviews are pending." };
  }
  if (checkState === "PENDING" || checkState === "EXPECTED") {
    return { category: "waiting-on-others", reason: "Checks are pending." };
  }
  if (mergeState === "BLOCKED") {
    return { category: "blocked", reason: "GitHub reports a merge requirement is unmet." };
  }
  if (isDraft === false && checkState === "SUCCESS" && mergeState === "CLEAN") {
    return { category: "ready-to-merge", reason: "GitHub reports a clean merge and passing checks." };
  }
  return { category: "waiting-on-others", reason: "GitHub has not confirmed merge readiness." };
}

function getReviewRequested(reviewRequests, viewer) {
  if (!viewer || !Array.isArray(reviewRequests?.nodes)) return null;
  const reviewers = reviewRequests.nodes.map(request => request?.requestedReviewer);
  if (reviewers.some(reviewer =>
    reviewer?.__typename === "User" && reviewer.login?.toLowerCase() === viewer.toLowerCase()
  )) return true;
  if (reviewRequests.pageInfo?.hasNextPage !== false || reviewers.some(reviewer =>
    !reviewer || reviewer.__typename === "Team" || reviewer.__typename === "EnterpriseTeam"
  )) return null;
  return false;
}

function normalizePullRequest(repository, viewer, node) {
  if (!Number.isSafeInteger(node?.number) || node.number < 1 || typeof node.title !== "string") {
    return null;
  }
  const entry = {
    repository,
    viewer,
    id: node.id ?? null,
    number: node.number,
    title: node.title,
    url: `https://github.com/${repository}/pull/${node.number}`,
    author: node.author?.login ?? null,
    viewerDidAuthor: node.viewerDidAuthor === true,
    isDraft: typeof node.isDraft === "boolean" ? node.isDraft : null,
    reviewRequested: getReviewRequested(node.reviewRequests, viewer),
    reviewDecision: node.reviewDecision ?? null,
    checkState: node.statusCheckRollup?.state ?? null,
    mergeState: node.mergeStateStatus ?? null,
  };
  return { ...entry, ...classifyPullRequest(entry) };
}

async function defaultRunGh(args, signal) {
  const { stdout } = await execFileAsync("gh", args, {
    encoding: "utf8",
    timeout: 12000,
    maxBuffer: 2 * 1024 * 1024,
    signal,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_DEBUG: "" },
  });
  return stdout;
}

function transportError(error) {
  if (error.code === "ENOENT") return "Install GitHub CLI (gh) to load pull requests.";
  if (error.killed || error.code === "ETIMEDOUT") return "GitHub CLI timed out.";
  const output = [error.message, error.stderr].filter(value => typeof value === "string").join(" ");
  if (/gh auth login|authentication required|HTTP 401|bad credentials/i.test(output)) {
    return "Sign in to GitHub with gh auth login to load pull requests.";
  }
  if (/HTTP 40[34]|could not resolve to a repository|resource not accessible/i.test(output)) {
    return "GitHub could not access this repository. Check its name and your access.";
  }
  return "GitHub CLI could not load pull requests for this repository.";
}

async function fetchPullRequestDashboard(repositories, { runGh = defaultRunGh, signal } = {}) {
  const result = { viewer: null, pullRequests: [], errors: [] };
  const visited = new Set();
  for (const repository of repositories) {
    if (signal?.aborted) break;
    if (!isGitHubRepository(repository)) {
      result.errors.push({ repository: null, message: "Use a GitHub repository name in owner/repo format." });
      continue;
    }
    const name = repository.toLowerCase();
    if (visited.has(name)) continue;
    visited.add(name);

    const [owner, repo] = repository.split("/");
    const numbers = new Set();
    const cursors = new Set();
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const args = ["api", "graphql", "--hostname", "github.com", "-f", `query=${OPEN_PULL_REQUESTS}`,
        "-f", `owner=${owner}`, "-f", `repo=${repo}`];
      if (cursor !== null) args.push("-f", `cursor=${cursor}`);

      let output;
      try {
        if (signal?.aborted) break;
        output = await runGh(args, signal);
      } catch (error) {
        if (signal?.aborted) break;
        result.errors.push({ repository, message: transportError(error) });
        break;
      }

      let response;
      try {
        response = JSON.parse(output);
      } catch {
        result.errors.push({ repository, message: "GitHub CLI returned an unreadable response." });
        break;
      }
      const viewer = response?.data?.viewer?.login;
      const pullRequests = response?.data?.repository?.pullRequests;
      if (response?.errors?.length || typeof viewer !== "string" || !Array.isArray(pullRequests?.nodes)) {
        result.errors.push({ repository, message: "GitHub did not return complete pull request data. Check repository access." });
        break;
      }
      if (result.viewer !== null && result.viewer !== viewer) {
        result.errors.push({ repository, message: "The GitHub CLI account changed while loading pull requests." });
        break;
      }
      result.viewer = viewer;
      for (const node of pullRequests.nodes) {
        const entry = normalizePullRequest(repository, viewer, node);
        if (entry && !numbers.has(entry.number)) {
          numbers.add(entry.number);
          result.pullRequests.push(entry);
        }
      }

      const pageInfo = pullRequests.pageInfo;
      if (pageInfo?.hasNextPage === false) break;
      cursor = pageInfo?.endCursor;
      if (pageInfo?.hasNextPage !== true || typeof cursor !== "string" || !cursor || cursors.has(cursor)) {
        result.errors.push({ repository, message: "GitHub did not return a valid pull request page cursor." });
        break;
      }
      cursors.add(cursor);
      if (page + 1 === MAX_PAGES) {
        result.errors.push({ repository, message: "Showing the first 1,000 open pull requests for this repository." });
      }
    }
  }
  return result;
}

module.exports = { classifyPullRequest, fetchPullRequestDashboard, isGitHubRepository };
