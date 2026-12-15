'use strict';

const path = require('node:path');

const RANKS = Object.freeze({
  rules: 0,
  spec: 1,
  design: 2,
  plan: 3,
  overviewReadme: 4,
  docsMarkdown: 5,
  packageReadme: 6,
  tasks: 7,
  uml: 8
});

const HARNESS_DOT_DIRS = new Set(['.specify', '.kiro', '.github', '.cursor']);

const PROFILES = Object.freeze([
  {
    id: 'speckit',
    name: 'SpecKit',
    detectDirs: ['.specify'],
    detectFiles: [/^specs\/[^/]+\/spec\.md$/i],
    rules: [
      { pattern: /^\.specify\/memory\/constitution\.md$/i, kind: 'rules' },
      { pattern: /^specs\/[^/]+\/spec\.md$/i, kind: 'spec' },
      { pattern: /^specs\/[^/]+\/plan\.md$/i, kind: 'plan' },
      { pattern: /^specs\/[^/]+\/(?:data-model|research|quickstart)\.md$/i, kind: 'design' },
      { pattern: /^specs\/[^/]+\/contracts\/(?:.+\/)?[^/]+\.md$/i, kind: 'design' },
      { pattern: /^specs\/[^/]+\/tasks\.md$/i, kind: 'tasks' }
    ]
  },
  {
    id: 'kiro',
    name: 'Kiro',
    detectDirs: ['.kiro'],
    detectFiles: [],
    rules: [
      { pattern: /^\.kiro\/steering\/[^/]+\.md$/i, kind: 'rules' },
      { pattern: /^\.kiro\/specs\/[^/]+\/requirements\.md$/i, kind: 'spec' },
      { pattern: /^\.kiro\/specs\/[^/]+\/design\.md$/i, kind: 'design' },
      { pattern: /^\.kiro\/specs\/[^/]+\/tasks\.md$/i, kind: 'tasks' }
    ]
  },
  {
    id: 'superpowers',
    name: 'Superpowers',
    detectDirs: ['docs/superpowers'],
    detectFiles: [],
    rules: [
      { pattern: /^docs\/superpowers\/specs\/[^/]+\.md$/i, kind: 'spec' },
      { pattern: /^docs\/superpowers\/plans\/[^/]+\.md$/i, kind: 'plan' }
    ]
  },
  {
    id: 'bmad',
    name: 'BMAD',
    detectDirs: ['.bmad-core'],
    detectFiles: [/^docs\/prd\.md$/i],
    rules: [
      { pattern: /^docs\/prd\.md$/i, kind: 'spec' },
      { pattern: /^docs\/architecture\.md$/i, kind: 'design' },
      { pattern: /^docs\/stories\/[^/]+\.md$/i, kind: 'tasks' }
    ]
  },
  {
    id: 'adr',
    name: 'ADR',
    detectDirs: ['docs/adr', 'doc/adr', 'adr', 'docs/decisions'],
    detectFiles: [],
    rules: [
      { pattern: /^(?:docs\/adr|doc\/adr|adr|docs\/decisions)\/[^/]+\.md$/i, kind: 'design' }
    ]
  },
  {
    id: 'agent-rules',
    name: 'Agent rules',
    detectDirs: [],
    detectFiles: [
      /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/,
      /^\.github\/copilot-instructions\.md$/i,
      /^\.cursor\/rules\/[^/]+\.mdc?$/i
    ],
    rules: [
      { pattern: /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/, kind: 'rules' },
      { pattern: /^\.github\/copilot-instructions\.md$/i, kind: 'rules' },
      { pattern: /^\.cursor\/rules\/[^/]+\.mdc?$/i, kind: 'rules' }
    ]
  }
]);

const HARNESS_DOT_DIR_PATHS = [
  /^\.specify(?:\/memory)?$/,
  /^\.kiro(?:\/(?:steering|specs(?:\/[^/]+)?))?$/,
  /^\.github$/,
  /^\.cursor(?:\/rules)?$/
];

function walkHarnessDotDir(folder) {
  return HARNESS_DOT_DIR_PATHS.some(pattern => pattern.test(folder));
}

function classifyDoc(file) {
  if (typeof file !== 'string' || !file) return null;
  for (const profile of PROFILES) {
    for (const rule of profile.rules) {
      if (rule.pattern.test(file)) {
        return { kind: rule.kind, harness: profile.id, rank: RANKS[rule.kind] };
      }
    }
  }
  return null;
}

function docRank(file) {
  const classified = classifyDoc(file);
  if (classified) return classified.rank;
  const name = path.posix.basename(file);
  const dir = path.posix.dirname(file);
  if (file.startsWith('docs/') && /\.puml$/i.test(name)) return RANKS.uml;
  if (name === 'README.md') return dir === '.' || file.startsWith('docs/') ? RANKS.overviewReadme : RANKS.packageReadme;
  return RANKS.docsMarkdown;
}

function detectHarnesses(directories, files) {
  const dirSet = directories instanceof Set ? directories : new Set(directories ?? []);
  const fileList = Array.isArray(files) ? files : [...(files ?? [])];
  const found = [];
  for (const profile of PROFILES) {
    const byDir = profile.detectDirs.some(dir => dirSet.has(dir));
    const byFile = profile.detectFiles.some(pattern => fileList.some(file => pattern.test(file)));
    if (byDir || byFile) found.push(profile.id);
  }
  return found;
}

module.exports = { PROFILES, RANKS, HARNESS_DOT_DIRS, walkHarnessDotDir, classifyDoc, docRank, detectHarnesses };
