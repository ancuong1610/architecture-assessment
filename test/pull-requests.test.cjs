const assert = require("node:assert/strict");
const test = require("node:test");
const { classifyPullRequest, fetchPullRequestDashboard, isGitHubRepository } = require("../src/pull-requests.cjs");

test("classifies viewer assignments, merge blockers, and confirmed merge readiness", () => {
  const mergeable = { isDraft: false, checkState: "SUCCESS", mergeState: "CLEAN" };
  for (const [entry, category, reason] of [
    [{ ...mergeable, reviewRequested: true }, "needs-you", /review was requested/i],
    [{ ...mergeable, isDraft: true, viewerDidAuthor: true }, "needs-you", /draft/i],
    [{ ...mergeable, isDraft: true }, "waiting-on-others", /draft/i],
    [{ ...mergeable, isDraft: null }, "waiting-on-others", /readiness/i],
    [{ ...mergeable, reviewDecision: "CHANGES_REQUESTED", viewerDidAuthor: true }, "needs-you", /changes/i],
    [{ ...mergeable, reviewDecision: "CHANGES_REQUESTED" }, "blocked", /changes/i],
    [{ ...mergeable, mergeState: "DIRTY", checkState: "PENDING" }, "blocked", /conflicts/i],
    [{ ...mergeable, mergeState: "BEHIND" }, "blocked", /update/i],
    [{ ...mergeable, mergeState: "BLOCKED" }, "blocked", /requirement/i],
    [{ ...mergeable, checkState: "FAILURE" }, "blocked", /failing checks/i],
    [{ ...mergeable, checkState: "PENDING" }, "waiting-on-others", /checks are pending/i],
    [{ ...mergeable, checkState: null }, "waiting-on-others", /readiness/i],
    [{ ...mergeable, reviewDecision: "REVIEW_REQUIRED" }, "waiting-on-others", /reviews/i],
    [mergeable, "ready-to-merge", /clean merge/i],
  ]) {
    const classified = classifyPullRequest(entry);
    assert.equal(classified.category, category);
    assert.match(classified.reason, reason);
  }
});

function page(nodes, pageInfo = { hasNextPage: false }, viewer = "Reader") {
  return JSON.stringify({
    data: { viewer: { login: viewer }, repository: { pullRequests: { nodes, pageInfo } } },
  });
}

function pullRequest(number, overrides = {}) {
  return {
    id: `PR_${number}`,
    number,
    title: `Pull request ${number}`,
    url: "https://example.test/ignored",
    author: { login: "author" },
    viewerDidAuthor: false,
    isDraft: false,
    reviewDecision: null,
    statusCheckRollup: { state: "SUCCESS" },
    mergeStateStatus: "CLEAN",
    reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [] },
    ...overrides,
  };
}

test("loads configured repositories with raw GraphQL arguments, paging and duplicate protection", async () => {
  const argsSeen = [];
  const requested = pullRequest(9, {
    reviewRequests: {
      pageInfo: { hasNextPage: true },
      nodes: [{ requestedReviewer: { __typename: "User", login: "reader" } }],
    },
  });
  const cursor = "@literal cursor";
  const responses = [
    page([requested], { hasNextPage: true, endCursor: cursor }),
    page([requested, pullRequest(8, { statusCheckRollup: null })]),
    page([pullRequest(80, {
      reviewRequests: {
        pageInfo: { hasNextPage: false },
        nodes: [{ requestedReviewer: { __typename: "Team" } }],
      },
    })]),
  ];
  const result = await fetchPullRequestDashboard(["Org/123", "org/123", "Org/true"], {
    runGh: async args => {
      argsSeen.push(args);
      return responses.shift();
    },
  });
  assert.equal(argsSeen.length, 3);
  assert.deepEqual(argsSeen[0].slice(0, 5), ["api", "graphql", "--hostname", "github.com", "-f"]);
  assert.match(argsSeen[0][5], /repository\(owner: \$owner, name: \$repo\)/);
  assert.doesNotMatch(argsSeen[0][5], /Org/);
  assert.deepEqual(argsSeen[0].slice(6), ["-f", "owner=Org", "-f", "repo=123"]);
  assert.deepEqual(argsSeen[1].slice(10), ["-f", `cursor=${cursor}`]);
  assert.deepEqual(argsSeen[2].slice(6), ["-f", "owner=Org", "-f", "repo=true"]);
  assert.equal(result.viewer, "Reader");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.pullRequests.map(pr =>
    [pr.repository, pr.number, pr.category, pr.reviewRequested, pr.checkState]), [
    ["Org/123", 9, "needs-you", true, "SUCCESS"],
    ["Org/123", 8, "waiting-on-others", false, null],
    ["Org/true", 80, "ready-to-merge", null, "SUCCESS"],
  ]);
  assert.equal(result.pullRequests[0].url, "https://github.com/Org/123/pull/9");
  assert.equal(result.pullRequests[0].author, "author");
  assert.equal(result.pullRequests[0].id, "PR_9");
});

test("isolates repo errors, validates names, and redacts CLI output", async () => {
  for (const invalid of ["", "/repo", "owner/.", "owner/..", "owner/repo/extra", "owner/repo\n", "owner/@payload", "https://github.com/owner/repo"]) {
    assert.equal(isGitHubRepository(invalid), false, invalid);
  }
  const started = [];
  const result = await fetchPullRequestDashboard(["https://example.test", "o/fails", "o/bad-json", "o/ok"], {
    runGh: async args => {
      started.push(args[9]);
      if (args[9] === "repo=fails") {
        throw Object.assign(new Error("HTTP 401 private diagnostic"), { stderr: "private diagnostic" });
      }
      if (args[9] === "repo=bad-json") return "private diagnostic";
      return page([pullRequest(1)]);
    },
  });
  assert.deepEqual(started, ["repo=fails", "repo=bad-json", "repo=ok"]);
  assert.equal(result.errors.length, 3);
  assert.equal(result.errors[0].repository, null);
  assert.match(result.errors[1].message, /gh auth login/);
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  assert.equal(result.pullRequests.length, 1);
});

test("stops after a repeated page cursor and preserves valid results", async () => {
  let calls = 0;
  const result = await fetchPullRequestDashboard(["owner/repo"], {
    runGh: async () => page([pullRequest(++calls)], { hasNextPage: true, endCursor: "same-cursor" }),
  });
  assert.equal(calls, 2);
  assert.equal(result.pullRequests.length, 2);
  assert.match(result.errors[0].message, /page cursor/);
});
