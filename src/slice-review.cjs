const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function indexGraph(graph) {
  const nodes = new Map((graph?.nodes ?? []).map(node => [node.id, node]));
  const roots = new Map();
  const ownership = new Map();
  function rootOf(id) {
    if (ownership.has(id)) return ownership.get(id);
    const seen = new Set();
    let current = nodes.get(id);
    let component;
    while (current) {
      if (seen.has(current.id)) return undefined;
      seen.add(current.id);
      if (current.kind === 'component') component = current;
      if (!current.parent) {
        ownership.set(id, component);
        return component;
      }
      current = nodes.get(current.parent);
      if (!current) return undefined;
    }
    return undefined;
  }
  for (const node of nodes.values()) {
    const root = rootOf(node.id);
    if (root) roots.set(root.id, root);
  }
  const files = new Map();
  // A file node is authoritative; symbols cannot reassign its ownership.
  const candidates = [...nodes.values()].filter(node => typeof node.file === 'string')
    .sort((a, b) => Number(b.kind === 'file') - Number(a.kind === 'file') || compare(a.id, b.id));
  for (const node of candidates) if (!files.has(node.file)) files.set(node.file, rootOf(node.id));
  const pairs = new Map();
  for (const edge of [...(graph?.edges ?? [])].sort((a, b) =>
    Number(a.confidence === 'inferred') - Number(b.confidence === 'inferred') ||
    Number(!a.file) - Number(!b.file) ||
    compare(a.file ?? '', b.file ?? '') || (a.line ?? 0) - (b.line ?? 0))) {
    const source = rootOf(edge.source);
    const target = rootOf(edge.target);
    if (!source || !target || source.id === target.id) continue;
    const key = JSON.stringify([source.id, target.id]);
    if (!pairs.has(key)) {
      const pair = { source: source.id, target: target.id, sourceLabel: source.label, targetLabel: target.label };
      if (typeof edge.kind === 'string') pair.kind = edge.kind;
      if (edge.confidence === 'inferred') pair.confidence = 'inferred';
      if (typeof edge.file === 'string') {
        pair.evidence = { file: edge.file };
        if (Number.isSafeInteger(edge.line) && edge.line > 0) pair.evidence.line = edge.line;
      }
      pairs.set(key, pair);
    }
  }
  return { roots, files, pairs };
}

function buildReview(graph) {
  const current = indexGraph(graph);
  const topologyCompared = !!graph.baseline && Array.isArray(graph.baseline.nodes) && Array.isArray(graph.baseline.edges);
  const previous = indexGraph(graph.baseline);
  const unique = new Map();
  for (const entry of graph.changes?.files ?? []) {
    if (typeof entry.file !== 'string' || typeof entry.status !== 'string') continue;
    // Stable even when an upstream caller supplies duplicate paths.
    if (!unique.has(entry.file) || compare(entry.status, unique.get(entry.file).status) < 0) {
      unique.set(entry.file, { file: entry.file, status: entry.status });
    }
  }
  const changed = [...unique.values()].sort((a, b) => compare(a.file, b.file));
  const groups = new Map();
  const unmapped = [];
  for (const entry of changed) {
    const owner = entry.status.startsWith('D') ? previous.files.get(entry.file) : current.files.get(entry.file);
    if (!owner) { unmapped.push(entry); continue; }
    if (!groups.has(owner.id)) groups.set(owner.id, {
      id: owner.id, label: owner.label,
      status: !topologyCompared ? 'modified' : !current.roots.has(owner.id) ? 'removed' : !previous.roots.has(owner.id) ? 'added' : 'modified',
      files: []
    });
    groups.get(owner.id).files.push(entry);
  }
  const dependencyChanges = [];
  if (topologyCompared) {
    for (const [key, pair] of current.pairs) if (!previous.pairs.has(key)) dependencyChanges.push({ ...pair, status: 'added', evidenceSide: 'working tree' });
    for (const [key, pair] of previous.pairs) if (!current.pairs.has(key)) dependencyChanges.push({ ...pair, status: 'removed', evidenceSide: 'baseline' });
  }
  dependencyChanges.sort((a, b) => compare(a.source, b.source) || compare(a.target, b.target) || compare(a.status, b.status));
  const statuses = new Set(['Needs evidence', 'Evidence linked · Review pending', 'Missing evidence']);
  const requirements = (graph.requirements ?? []).map(requirement => {
    const paths = new Map();
    for (const citation of [requirement.source && { ...requirement.source, role: 'requirement' }, ...(requirement.evidence ?? [])]) {
      if (citation && typeof citation.file === 'string') {
        const existing = paths.get(citation.file);
        if (!existing || (!existing.role && citation.role)) paths.set(citation.file, citation);
      }
    }
    return {
      id: requirement.id, title: requirement.title,
      status: statuses.has(requirement.status) ? requirement.status : 'Review pending',
      reviewNotes: requirement.reviewNotes ?? '',
      linkedChanges: changed.filter(entry => paths.has(entry.file)).map(entry => {
        const linked = { ...entry };
        const citation = paths.get(entry.file);
        if (citation.role) linked.role = citation.role;
        if (citation.exists === false) linked.evidenceUnavailable = true;
        else if (Number.isSafeInteger(citation.line) && citation.line > 0) linked.line = citation.line;
        return linked;
      })
    };
  }).sort((a, b) => compare(a.id, b.id));
  return {
    project: graph.project, revision: graph.revision, base: graph.changes?.base, baseCommit: graph.changes?.commit,
    topologyCompared,
    topologyNotice: topologyCompared ? undefined : graph.warnings?.find(warning => warning.startsWith('Architecture comparison')),
    coverage: graph.reviewCoverage,
    requirementsStatus: graph.requirementsError ? 'unavailable' : graph.requirements ? 'configured' : 'absent',
    counts: { files: changed.length, mapped: changed.length - unmapped.length, unmapped: unmapped.length },
    components: [...groups.values()].sort((a, b) => compare(a.id, b.id)),
    dependencyChanges, requirements, unmapped
  };
}

// Plain text only: escape Markdown, HTML, newlines and GitHub mentions.
function plain(value) {
  return String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/([\\`*_{}\[\]()#+.!|~\-])/g, '\\$1')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/@/g, '&#64;');
}

function reviewMarkdown(review) {
  const lines = ['## Architecture slice review', '',
    `Project: ${plain(review.project)}`, '',
    `Revision: ${plain(review.revision || 'unavailable')} · Base: ${plain(review.base || 'unavailable')}${review.baseCommit ? ' (' + plain(review.baseCommit) + ')' : ''}`, '',
    `${review.counts.files} changed files · ${review.counts.mapped} mapped · ${review.counts.unmapped} unmapped.`, '',
    'Review pending. File and dependency evidence does not establish requirement acceptance.', '', '### Components', ''];
  if (!review.components.length) lines.push('No changed files mapped to root components.');
  for (const component of review.components) {
    lines.push(`- ${plain(component.label)} (${plain(component.status)}): ${component.files.map(entry => plain(entry.file) + ' [' + plain(entry.status) + ']').join(', ')}`);
  }
  lines.push('', '### Top-level dependency changes', '');
  if (!review.topologyCompared) lines.push(plain(review.topologyNotice || 'Topology comparison unavailable; no dependency changes inferred.'));
  else if (!review.dependencyChanges.length) lines.push('No changed top-level dependency pairs.');
  if (review.coverage) lines.push('',
    `${review.coverage.mapped} of ${review.coverage.inventory} Git inventory paths appear in the working-tree map.` +
    (review.topologyCompared ? ' Dependency results cover the analyzed source.' : ''), '');
  for (const edge of review.dependencyChanges) lines.push(`- ${plain(edge.status)}: ${plain(edge.sourceLabel)} → ${plain(edge.targetLabel)}${edge.kind ? ' · ' + plain(edge.kind) : ''}${edge.confidence === 'inferred' ? ' (inferred)' : ''}${edge.evidence ? ' (' + plain(edge.evidenceSide) + ': ' + plain(edge.evidence.file) + (edge.evidence.line ? ':' + edge.evidence.line : '') + ')' : ''}`);
  lines.push('', '### Requirements', '');
  const linked = review.requirements.filter(requirement => requirement.linkedChanges.length);
  if (review.requirementsStatus === 'unavailable') lines.push('The configured requirement mapping could not be read.');
  else if (review.requirementsStatus === 'absent') lines.push('No requirement mapping configured.');
  else if (!linked.length) lines.push('No changed paths match the configured links.');
  for (const requirement of linked) {
    lines.push(`- ${plain(requirement.id)}: ${plain(requirement.title)} — ${plain(requirement.status)}. Changed links: ${requirement.linkedChanges.map(entry => plain(entry.file) + (entry.line ? ':' + entry.line : '') + ' [' + plain(entry.status) + ']' + (entry.role ? ' (' + plain(entry.role) + ')' : '') + (entry.evidenceUnavailable ? ' (configured location unavailable)' : '')).join(', ')}.${requirement.reviewNotes ? ' Notes: ' + plain(requirement.reviewNotes) : ''}`);
  }
  if (review.unmapped.length) {
    lines.push('', '### Unmapped files', '');
    for (const entry of review.unmapped) lines.push(`- ${plain(entry.file)} [${plain(entry.status)}]`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { buildReview, reviewMarkdown };
