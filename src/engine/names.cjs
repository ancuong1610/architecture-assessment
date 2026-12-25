'use strict';
// Deterministic box names: no AI, only entries, incoming calls and directory structure.

const ENTRY_PRIORITY = ['cli', 'route', 'main', 'decorator', 'export', 'api'];
// What several entries of one kind in one file are called together.
const ENTRY_GROUP = { cli: 'commands', route: 'routes', main: 'scripts', decorator: 'handlers', api: 'API' };
const INDEX_FILE = /^(?:index|__init__|mod|main)$/;
const byName = (a, b) => (a < b ? -1 : Number(a > b));
const base = (file) => file.slice(file.lastIndexOf('/') + 1);
const dirOf = (file) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');

function humanise(text) {
  const words = String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  if (!words.length) return String(text);
  const joined = words.join(' ');
  return joined[0].toUpperCase() + joined.slice(1);
}

function commonDir(files) {
  let parts = null;
  for (const file of files) {
    const d = dirOf(file) ? dirOf(file).split('/') : [];
    if (!parts) parts = d;
    else {
      let i = 0;
      while (i < parts.length && i < d.length && parts[i] === d[i]) i++;
      parts = parts.slice(0, i);
    }
  }
  return (parts ?? []).join('/');
}

// The deepest folder holding at least half of the files, else the folder holding the most; null when every file is
// at the repository root. Names a merged box with no common folder after where most of its code lives.
function mainDir(files) {
  const counts = new Map();
  for (const file of files) {
    const parts = dirOf(file) ? dirOf(file).split('/') : [];
    for (let i = 1; i <= parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
  }
  if (!counts.size) return null;
  const depth = (d) => d.split('/').length;
  const half = [...counts].filter(([, n]) => 2 * n >= files.length)
    .sort((a, b) => depth(b[0]) - depth(a[0]) || b[1] - a[1] || byName(a[0], b[0]));
  if (half.length) return half[0][0];
  return [...counts].sort((a, b) => b[1] - a[1] || depth(a[0]) - depth(b[0]) || byName(a[0], b[0]))[0][0];
}

function nameClusters(facts, clusters, entries) {
  const allFiles = [...facts.files.keys(), ...facts.shallow.keys()];
  const entryRank = (e) => [ENTRY_PRIORITY.indexOf(e.kind), e.id];
  const sortedEntries = [...entries].sort((a, b) => {
    const [ka, ia] = entryRank(a);
    const [kb, ib] = entryRank(b);
    return ka - kb || byName(ia, ib);
  });
  const entryOrder = new Map(sortedEntries.map((e, i) => [e.id, i]));

  // Class sizes (member count) for the largest-class fallback.
  const classSize = new Map();
  for (const s of facts.symbols.values()) if (s.owner) classSize.set(s.owner, (classSize.get(s.owner) ?? 0) + 1);

  // Calls that come from another file, per target. A method's calls count for its class too (`classIncoming`).
  const direct = new Map();
  const classIncoming = new Map();
  for (const call of facts.calls) {
    const to = facts.symbols.get(call.to);
    const from = facts.symbols.get(call.from);
    if (!to || !from || from.file === to.file) continue;
    direct.set(to.id, (direct.get(to.id) ?? 0) + 1);
    classIncoming.set(to.id, (classIncoming.get(to.id) ?? 0) + 1);
    const owner = to.owner ? facts.symbols.get(to.owner) : null;
    if (owner?.kind === 'class') classIncoming.set(owner.id, (classIncoming.get(owner.id) ?? 0) + 1);
  }
  const symbolsOfFile = new Map();
  const classesByName = new Map();
  for (const s of facts.symbols.values()) {
    if (s.kind === 'class') classesByName.set(s.name, [...(classesByName.get(s.name) ?? []), s]);
    if (s.kind === 'module') continue;
    if (!symbolsOfFile.has(s.file)) symbolsOfFile.set(s.file, []);
    symbolsOfFile.get(s.file).push(s);
  }
  // An exception class: a base that is (transitively, inside the repo) an Exception, else the name says so.
  const EXCEPTION_NAME = /(?:Error|Exception|Warning)$/;
  const isException = (cls, seen = new Set()) => {
    if (!cls || seen.has(cls.id)) return false;
    seen.add(cls.id);
    if (!cls.bases?.length) return EXCEPTION_NAME.test(cls.name);
    return cls.bases.some((b) => {
      const last = String(b).split('.').pop().split('[')[0];
      return /^(?:Base)?Exception$/.test(last) || EXCEPTION_NAME.test(last)
        || (classesByName.get(last) ?? []).some((c) => isException(c, seen));
    });
  };
  // Never name a box after a private helper or an exception.
  const eligible = (s) => {
    if (s.name.startsWith('_')) return false;
    const owner = s.owner ? facts.symbols.get(s.owner) : null;
    if (owner && (owner.name.startsWith('_') || (owner.kind === 'class' && isException(owner)))) return false;
    return !(s.kind === 'class' && isException(s));
  };
  // A file that coordinates the box: it calls into more of the box's other files (two at least) than any other file.
  const coordinator = (files) => {
    const inside = new Set(files);
    const reach = new Map();
    for (const call of facts.calls) {
      const from = facts.symbols.get(call.from)?.file;
      const to = facts.symbols.get(call.to)?.file;
      if (from === to || !inside.has(from) || !inside.has(to)) continue;
      if (!reach.has(from)) reach.set(from, new Set());
      reach.get(from).add(to);
    }
    const [first, second] = [...reach].sort((a, b) => b[1].size - a[1].size);
    return first && first[1].size >= 2 && first[1].size > (second?.[1].size ?? 0) ? first[0] : null;
  };
  // The anchor file is the coordinating one. Without one it is the file with the most distinct eligible symbols called
  // from outside (breadth, then volume, then symbol count, then path). In it: the most-called class (methods count),
  // else the most-called function.
  const pickAnchor = (files) => {
    const withSymbols = files.filter((f) => symbolsOfFile.has(f));
    if (!withSymbols.length) return null;
    const usable = withSymbols.filter((f) => symbolsOfFile.get(f).some(eligible));
    const pool = usable.length ? usable : withSymbols;
    const ok = usable.length ? eligible : () => true;
    const stats = (f) => {
      const list = symbolsOfFile.get(f).filter(ok);
      const called = list.filter((s) => direct.get(s.id));
      return { breadth: called.length, volume: called.reduce((n, s) => n + direct.get(s.id), 0), count: list.length };
    };
    const score = new Map(pool.map((f) => [f, stats(f)]));
    const lead = coordinator(files);
    const file = pool.includes(lead) ? lead : [...pool].sort((a, b) => {
      const x = score.get(a), y = score.get(b);
      return y.breadth - x.breadth || y.volume - x.volume || y.count - x.count || byName(a, b);
    })[0];
    const inFile = symbolsOfFile.get(file).filter(ok);
    const order = (a, b) => (classIncoming.get(b.id) ?? 0) - (classIncoming.get(a.id) ?? 0)
      || (classSize.get(b.id) ?? 0) - (classSize.get(a.id) ?? 0) || byName(a.qualifiedName, b.qualifiedName);
    const classes = inFile.filter((s) => s.kind === 'class').sort(order);
    const functions = inFile.filter((s) => s.kind === 'function' || s.kind === 'method').sort(order);
    return classes[0] ?? functions[0] ?? [...inFile].sort(order)[0];
  };

  const hasContent = (f) => facts.shallow.has(f) || symbolsOfFile.has(f);
  const contentFiles = allFiles.filter(hasContent);

  const result = new Map();
  const dirPaths = new Map();
  const nameOne = (cluster) => {
    const fileSet = new Set(cluster.files);
    const files = [...cluster.files].sort(byName);
    const members = [...facts.symbols.values()].filter((s) => fileSet.has(s.file) && s.kind !== 'module');
    const memberIds = new Set(members.map((s) => s.id));
    const incoming = new Map();
    for (const call of facts.calls) {
      if (!memberIds.has(call.to)) continue;
      const from = facts.symbols.get(call.from);
      if (from && fileSet.has(from.file)) continue;
      incoming.set(call.to, (incoming.get(call.to) ?? 0) + 1);
    }
    // An export is a public symbol, not a start of flow: it does not make the box an entry box.
    const inLeaf = sortedEntries.filter((e) => e.kind !== 'export' && fileSet.has(e.file));
    // A leaf full of public-API entries is not named after one of them (the anchor rule applies).
    const here = inLeaf.filter((e) => e.kind === 'api').length <= 3 ? inLeaf : inLeaf.filter((e) => e.kind !== 'api');
    const entrySymbols = new Map();
    for (const e of here) if (!entrySymbols.has(e.symbol)) entrySymbols.set(e.symbol, entryOrder.get(e.id));
    const size = (s) => classSize.get(s.id) ?? 0;
    const ranked = [...members].sort((a, b) =>
      (incoming.get(b.id) ?? 0) - (incoming.get(a.id) ?? 0)
      || (entrySymbols.get(a.id) ?? Infinity) - (entrySymbols.get(b.id) ?? Infinity)
      || (b.kind === 'class') - (a.kind === 'class')
      || size(b) - size(a)
      || byName(a.qualifiedName, b.qualifiedName));
    const anchors = ranked.slice(0, 3);
    const anchor = anchors[0];

    // Folders are judged on files with content: a stray empty __init__.py does not change what a box holds.
    const named = files.filter(hasContent).length ? files.filter(hasContent) : files;
    const dir = commonDir(named);
    const underDir = contentFiles.filter((f) => (dir ? f.startsWith(dir + '/') : true));
    const wholeDir = underDir.length === named.length && underDir.every((f) => fileSet.has(f));

    // Directories the leaf owns whole (every file under them is in it) and that together hold all its files.
    const ownedDirs = () => {
      const dirs = [...new Set(named.map(dirOf))].filter(Boolean);
      const tops = dirs.filter((d) => !dirs.some((o) => o !== d && d.startsWith(o + '/'))).sort(byName);
      if (tops.length < 2 || tops.length > 3) return null;
      if (!named.every((f) => tops.some((d) => f.startsWith(d + '/')))) return null;
      const owned = tops.every((d) => contentFiles.filter((f) => f.startsWith(d + '/')).every((f) => fileSet.has(f)));
      return owned ? tops : null;
    };
    // A file's own name, or its folder's for an index file (index.ts, __init__.py).
    const fileTitle = (file) => {
      const stem = base(file).replace(/\.[^.]*$/, '');
      const own = INDEX_FILE.test(stem) && dirOf(file) ? base(dirOf(file)) : stem;
      return `${humanise(own)} (${base(file)})`;
    };

    const leafAnchor = pickAnchor(files) ?? anchor;
    // Owned folders name the box only while the name stays short enough to read.
    const ownedList = cluster.children.length || (wholeDir && dir) ? null : ownedDirs();
    const ownedName = ownedList && (() => {
      const common = commonDir(ownedList.map((d) => d + '/x'));
      const rel = ownedList.map((d) => (common ? d.slice(common.length + 1) : d));
      return common ? `${common}/${rel.join(' & ')}` : rel.join(' & ');
    })();
    const owned = ownedName && [...ownedName].length <= NAME_LIMIT ? ownedList : null;
    const entryFiles = new Set(here.map((e) => e.file));
    const entryKinds = new Set(here.map((e) => e.kind));
    let name;
    let isDir = true;
    let pathName = null;
    let mostly = false;
    if (cluster.children.length) {
      // No common folder: the folder holding most files names it, never a "Root files" child.
      const main = dir ? null : mainDir(named);
      name = dir || main || 'Root files';
      mostly = Boolean(main);
    } else if (wholeDir && dir) {
      // Exactly one directory (recursively): named by it, not by an entry or anchor.
      name = dir;
    } else if (owned) {
      // A few whole directories (scripts + seed data): named by them, relative to their common parent.
      const common = commonDir(owned.map((d) => d + '/x'));
      const rel = owned.map((d) => (common ? d.slice(common.length + 1) : d));
      name = common ? `${common}/${rel.join(' & ')}` : rel.join(' & ');
      pathName = name;
    } else if (here.length && entryFiles.size === 1 && entryKinds.size === 1 && new Set(here.map((e) => e.name)).size > 1) {
      // Several entries of one kind in one file: the file and the kind, not the first entry.
      isDir = false;
      const e = here[0];
      name = `${fileTitle(e.file).replace(/ \(/, ` ${ENTRY_GROUP[e.kind] ?? 'entries'} (`)}`;
    } else if (here.length) {
      isDir = false;
      const e = here[0];
      // A script entry is named by its module's last segment, not by the dotted path.
      const own = e.kind === 'main' ? e.name.split('.').pop() : e.name;
      name = `${humanise(own)} entry (${base(e.file)})`;
    } else if (wholeDir || (!members.length && named.every((f) => facts.shallow.has(f)))) {
      name = dir || 'Root files';
    } else if (leafAnchor && leafAnchor.kind === 'class') {
      isDir = false;
      name = `${humanise(leafAnchor.name)} (${base(leafAnchor.file)})`;
    } else if (leafAnchor) {
      // A function is not a title: its file names the box.
      isDir = false;
      name = fileTitle(leafAnchor.file);
    } else {
      isDir = false;
      name = fileTitle(named[0]);
    }

    const functions = members.filter((s) => s.kind === 'function' || s.kind === 'method').length;
    let description = `${files.length} files · ${functions} functions`;
    // A directory box says what it centres on, so the title alone is not all a reader gets.
    if (isDir && leafAnchor) description = `Centres on ${leafAnchor.name} (${base(leafAnchor.file)}) · ${description}`;
    const entryNames = [...new Set(here.map((e) => e.name))];
    if (entryNames.length) description += ` · entry points: ${entryNames.join(', ')}`;
    if (anchors.length) description += ` · most used: ${anchors.map((s) => s.name).join(', ')}`;

    let keyEntities = anchors.map((s) => ({
      qualified_name: s.qualifiedName, reference_file: s.file, reference_start_line: s.start, reference_end_line: s.end
    }));
    if (!keyEntities.length) {
      const mod = [...facts.symbols.values()].find((s) => s.file === files[0] && s.kind === 'module');
      keyEntities = [{
        qualified_name: mod?.qualifiedName ?? base(files[0]).replace(/\.[^.]*$/, ''),
        reference_file: files[0], reference_start_line: 1, reference_end_line: Math.max(1, mod?.end ?? 1)
      }];
    }
    result.set(cluster.id, { name, description, keyEntities });
    // Only a name that is a real directory path can be shown relative to its parent.
    // A folder that holds only most of the box's files is not its path, so children keep their full names.
    dirPaths.set(cluster.id, mostly ? null : pathName ?? (isDir && dir ? dir : null));
  };

  // Directory-named boxes are shown relative to the parent's directory; a box whose directory holds a sibling's
  // directory is the "(other)" remainder.
  const relabel = (list, parentDir) => {
    const dirs = list.map((c) => dirPaths.get(c.id));
    list.forEach((c, i) => {
      const dir = dirs[i];
      if (!dir) return;
      // A child in its parent's own directory holds what the parent's other children leave: "<dir> (other)".
      const same = parentDir && dir === parentDir;
      const inner = same || dirs.some((other, j) => j !== i && other && other.startsWith(dir + '/'));
      const shown = same ? base(dir) : parentDir && dir.startsWith(parentDir + '/') ? dir.slice(parentDir.length + 1) : dir;
      result.get(c.id).name = inner ? `${shown} (other)` : shown;
    });
  };

  const walk = (list, parentDir = '') => {
    for (const c of list) nameOne(c);
    relabel(list, parentDir);
    for (const c of list) walk(c.children, dirPaths.get(c.id) ?? '');
    makeUnique(list);
  };

  function makeUnique(siblings) {
    const groups = new Map();
    for (const c of siblings) {
      const n = result.get(c.id).name;
      if (!groups.has(n)) groups.set(n, []);
      groups.get(n).push(c);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const baseSets = group.map((c) => new Set(c.files.map(base)));
      group.forEach((c, i) => {
        // Files with content first: an empty __init__.py says nothing about the box.
        const sorted = [...c.files].sort((x, y) => hasContent(y) - hasContent(x) || byName(x, y));
        const others = baseSets.filter((_, j) => j !== i);
        const pick = sorted.find((f) => others.every((s) => !s.has(base(f))));
        const entry = result.get(c.id);
        entry.name += ` — ${pick ? base(pick) : sorted[0]}`;
      });
    }
    // Last resort so siblings never collide.
    const seen = new Map();
    for (const c of siblings) {
      const entry = result.get(c.id);
      const n = (seen.get(entry.name) ?? 0) + 1;
      seen.set(entry.name, n);
      if (n > 1) entry.name += ` (${n})`;
    }
  }

  walk(clusters);
  return result;
}

const NAME_LIMIT = 60;
// A box title worth showing: not empty, at most 60 characters, no "+N" file list, no control characters.
function cleanBoxName(value) {
  if (typeof value !== 'string') return '';
  const name = value.replace(/\s+/g, ' ').trim();
  return name && [...name].length <= NAME_LIMIT && !/\+\s*\d/.test(name) && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : '';
}

module.exports = { nameClusters, humanise, cleanBoxName, NAME_LIMIT };
