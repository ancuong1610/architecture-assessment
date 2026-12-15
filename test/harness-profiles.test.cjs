'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { PROFILES, classifyDoc, detectHarnesses, docRank } = require('../src/harness-profiles.cjs');

test('PROFILES defines all six harness families', () => {
  assert.deepEqual(PROFILES.map(p => p.id), ['speckit', 'kiro', 'superpowers', 'bmad', 'adr', 'agent-rules']);
});

test('classifyDoc classifies every harness profile row with exact kind, harness and rank', () => {
  const cases = [
    // SpecKit
    ['.specify/memory/constitution.md', { kind: 'rules', harness: 'speckit', rank: 0 }],
    ['specs/001-auth/spec.md', { kind: 'spec', harness: 'speckit', rank: 1 }],
    ['specs/001-auth/plan.md', { kind: 'plan', harness: 'speckit', rank: 3 }],
    ['specs/001-auth/data-model.md', { kind: 'design', harness: 'speckit', rank: 2 }],
    ['specs/001-auth/research.md', { kind: 'design', harness: 'speckit', rank: 2 }],
    ['specs/001-auth/quickstart.md', { kind: 'design', harness: 'speckit', rank: 2 }],
    ['specs/001-auth/contracts/api.md', { kind: 'design', harness: 'speckit', rank: 2 }],
    ['specs/001-auth/contracts/v1/users.md', { kind: 'design', harness: 'speckit', rank: 2 }],
    ['specs/001-auth/tasks.md', { kind: 'tasks', harness: 'speckit', rank: 7 }],
    // Kiro
    ['.kiro/steering/tech.md', { kind: 'rules', harness: 'kiro', rank: 0 }],
    ['.kiro/specs/billing/requirements.md', { kind: 'spec', harness: 'kiro', rank: 1 }],
    ['.kiro/specs/billing/design.md', { kind: 'design', harness: 'kiro', rank: 2 }],
    ['.kiro/specs/billing/tasks.md', { kind: 'tasks', harness: 'kiro', rank: 7 }],
    // Superpowers
    ['docs/superpowers/specs/2026-12-15-foo.md', { kind: 'spec', harness: 'superpowers', rank: 1 }],
    ['docs/superpowers/plans/2026-12-15-foo.md', { kind: 'plan', harness: 'superpowers', rank: 3 }],
    // BMAD
    ['docs/prd.md', { kind: 'spec', harness: 'bmad', rank: 1 }],
    ['docs/architecture.md', { kind: 'design', harness: 'bmad', rank: 2 }],
    ['docs/stories/001-login.md', { kind: 'tasks', harness: 'bmad', rank: 7 }],
    // ADR
    ['docs/adr/0001-use-sqlite.md', { kind: 'design', harness: 'adr', rank: 2 }],
    ['doc/adr/0002-api.md', { kind: 'design', harness: 'adr', rank: 2 }],
    ['adr/0003-cache.md', { kind: 'design', harness: 'adr', rank: 2 }],
    ['docs/decisions/0004-auth.md', { kind: 'design', harness: 'adr', rank: 2 }],
    // Agent rules
    ['AGENTS.md', { kind: 'rules', harness: 'agent-rules', rank: 0 }],
    ['packages/api/AGENTS.md', { kind: 'rules', harness: 'agent-rules', rank: 0 }],
    ['CLAUDE.md', { kind: 'rules', harness: 'agent-rules', rank: 0 }],
    ['services/auth/CLAUDE.md', { kind: 'rules', harness: 'agent-rules', rank: 0 }],
    ['GEMINI.md', { kind: 'rules', harness: 'agent-rules', rank: 0 }],
    ['.github/copilot-instructions.md', { kind: 'rules', harness: 'agent-rules', rank: 0 }],
    ['.cursor/rules/style.md', { kind: 'rules', harness: 'agent-rules', rank: 0 }],
    ['.cursor/rules/arch.mdc', { kind: 'rules', harness: 'agent-rules', rank: 0 }]
  ];
  for (const [file, expected] of cases) {
    assert.deepEqual(classifyDoc(file), expected, file);
  }
});

test('classifyDoc returns null for non-harness paths', () => {
  for (const file of [
    'README.md',
    'docs/README.md',
    'docs/guide.md',
    'packages/a/README.md',
    'docs/flow.puml',
    'src/index.js',
    '.github/workflows/ci.yml',
    '.github/ISSUE_TEMPLATE/bug.md',
    '.specify/other.md',
    'specs/nested/too/deep/spec.md',
    '.cursor/settings.json'
  ]) {
    assert.equal(classifyDoc(file), null, file);
  }
});

test('docRank orders harness and standard docs from rules (0) to uml (8)', () => {
  const ordered = [
    ['AGENTS.md', 0],
    ['specs/001-x/spec.md', 1],
    ['docs/adr/001.md', 2],
    ['specs/001-x/plan.md', 3],
    ['README.md', 4],
    ['docs/README.md', 4],
    ['docs/guide.md', 5],
    ['CHANGELOG.md', 5],
    ['packages/a/README.md', 6],
    ['specs/001-x/tasks.md', 7],
    ['docs/flow.puml', 8]
  ];
  for (const [file, rank] of ordered) {
    assert.equal(docRank(file), rank, file);
  }
});

test('detectHarnesses finds harness ids from directories and files', () => {
  assert.deepEqual(detectHarnesses(new Set(['.', '.specify', '.specify/memory']), []), ['speckit']);
  assert.deepEqual(detectHarnesses(new Set(['.', 'specs', 'specs/001-a']), ['specs/001-a/spec.md']), ['speckit']);
  assert.deepEqual(detectHarnesses(new Set(['.', '.kiro']), []), ['kiro']);
  assert.deepEqual(detectHarnesses(new Set(['.', 'docs', 'docs/superpowers']), []), ['superpowers']);
  assert.deepEqual(detectHarnesses(new Set(['.', '.bmad-core']), []), ['bmad']);
  assert.deepEqual(detectHarnesses(new Set(['.', 'docs']), ['docs/prd.md']), ['bmad']);
  assert.deepEqual(detectHarnesses(new Set(['.', 'docs', 'docs/adr']), []), ['adr']);
  assert.deepEqual(detectHarnesses(new Set(['.']), ['AGENTS.md']), ['agent-rules']);
  assert.deepEqual(detectHarnesses(new Set(['.', 'docs']), ['README.md']), []);
});
