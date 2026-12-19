'use strict';

// One-line documentation summaries per symbol: Python docstrings and JS/TS JSDoc blocks.
// Host-only, pure, and never throws: unknown languages or unreadable input give an empty map.

const MAX_SUMMARY = 140;

function summarize(text) {
  if (typeof text !== 'string') return undefined;
  let value = text.replace(/\s+/g, ' ').trim();
  if (!value) return undefined;
  const stop = value.indexOf('. ');
  if (stop >= 0) value = value.slice(0, stop + 1);
  if (value.length > MAX_SUMMARY) value = value.slice(0, MAX_SUMMARY - 1).trimEnd() + '…';
  return value || undefined;
}

function pythonDocs(text) {
  const docs = {};
  const lines = String(text).split(/\r?\n/);
  const frames = [];
  const indentOf = line => {
    let width = 0;
    for (const ch of line) {
      if (ch === ' ') width++;
      else if (ch === '\t') width += 4;
      else break;
    }
    return width;
  };
  const tripleAt = line => {
    const match = /^\s*(?:[rRuUbBfF]{0,2})("""|''')/.exec(line);
    return match ? { quote: match[1], rest: line.slice(match[0].length) } : null;
  };
  const docAt = (start, quote, rest) => {
    const sameLine = rest.indexOf(quote);
    if (sameLine >= 0) return { summary: summarize(rest.slice(0, sameLine)), end: start };
    let first = rest.trim() ? rest : '';
    for (let index = start + 1; index < lines.length; index++) {
      const at = lines[index].indexOf(quote);
      const part = at >= 0 ? lines[index].slice(0, at) : lines[index];
      if (!first.trim() && part.trim()) first = part;
      if (at >= 0) return { summary: summarize(first), end: index };
    }
    return { summary: summarize(first), end: lines.length - 1 };
  };

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    const triple = tripleAt(line);
    if (triple) {
      if (triple.rest.includes(triple.quote)) {
        i++;
        continue;
      }
      let end = i + 1;
      while (end < lines.length && !lines[end].includes(triple.quote)) end++;
      i = end + 1;
      continue;
    }
    if (trimmed.startsWith('@')) {
      i++;
      continue;
    }
    const def = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
    const klass = def ? null : /^class\s+([A-Za-z_]\w*)\b/.exec(trimmed);
    if (!def && !klass) {
      i++;
      continue;
    }
    const indent = indentOf(line);
    const name = (def ?? klass)[1];
    while (frames.length && indent <= frames.at(-1).indent) frames.pop();
    const qualified = frames.length ? frames.at(-1).name + '.' + name : name;
    frames.push({ indent, name: qualified });

    let endSignature = i;
    while (endSignature < lines.length) {
      const clean = lines[endSignature].replace(/#.*$/, '').trimEnd();
      if (clean.endsWith(':')) break;
      endSignature++;
    }
    if (endSignature >= lines.length) endSignature = lines.length - 1;
    let next = endSignature + 1;
    while (next < lines.length && !lines[next].trim()) next++;
    let after = endSignature + 1;
    if (next < lines.length) {
      const doc = tripleAt(lines[next]);
      if (doc) {
        const extracted = docAt(next, doc.quote, doc.rest);
        if (extracted.summary) docs[qualified] = extracted.summary;
        after = extracted.end + 1;
      }
    }
    i = after;
  }
  return docs;
}

const JS_RESERVED = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'class', 'const', 'let', 'var',
  'else', 'do', 'try', 'finally', 'throw', 'new', 'typeof', 'await', 'yield', 'case', 'default', 'break', 'continue',
  'delete', 'instanceof', 'void', 'in', 'of', 'super', 'this', 'import', 'export', 'with', 'debugger', 'extends']);

function jsDocSummary(block) {
  const inner = block.replace(/^\/\*\*?/, '').replace(/\*\/\s*$/, '');
  for (const raw of inner.split(/\r?\n/)) {
    const line = raw.replace(/^\s*\*?\s?/, '').trim();
    if (!line) continue;
    if (line.startsWith('@')) continue;
    const summary = summarize(line);
    if (summary) return summary;
  }
  return undefined;
}

function stripJsLine(line, state) {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (state.block) {
      const end = line.indexOf('*/', i);
      if (end < 0) return out;
      state.block = false;
      i = end + 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end < 0) {
        state.block = true;
        return out;
      }
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) break;
        i++;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function jsDeclaration(line, depth, classStack) {
  const text = line.trim();
  let match = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/.exec(text);
  if (match) return match[1];
  match = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/.exec(text);
  if (match) return match[1];
  match = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/.exec(text);
  if (match) return match[1];
  const current = classStack.at(-1);
  if (current && depth === current.outerDepth + 1) {
    match = /^(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(text);
    if (match && !JS_RESERVED.has(match[1])) return current.name + '.' + match[1];
  }
  return undefined;
}

function jsDocs(text) {
  const docs = {};
  const lines = String(text).split(/\r?\n/);
  const classStack = [];
  const state = { block: false };
  let depth = 0;
  let pendingClass;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const openAt = raw.indexOf('/**');
    if (openAt >= 0 && !state.block) {
      let endLine = i;
      let block;
      const sameLine = raw.indexOf('*/', openAt + 3);
      if (sameLine >= 0) {
        block = raw.slice(openAt, sameLine + 2);
      } else {
        const parts = [raw.slice(openAt)];
        for (endLine = i + 1; endLine < lines.length; endLine++) {
          const close = lines[endLine].indexOf('*/');
          if (close >= 0) {
            parts.push(lines[endLine].slice(0, close + 2));
            break;
          }
          parts.push(lines[endLine]);
        }
        if (endLine >= lines.length) endLine = lines.length - 1;
        block = parts.join('\n');
      }
      const summary = jsDocSummary(block);
      if (summary) {
        let next = endLine + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        if (next < lines.length) {
          const name = jsDeclaration(lines[next], depth, classStack);
          if (name) docs[name] = summary;
        }
      }
      i = endLine;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) state.block = true;
      continue;
    }
    if (!trimmed || trimmed.startsWith('//')) continue;
    const code = stripJsLine(raw, state);
    const classMatch = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/.exec(code);
    if (classMatch) pendingClass = classMatch[1];
    for (const ch of code) {
      if (ch === '{') {
        if (pendingClass) {
          classStack.push({ name: pendingClass, outerDepth: depth });
          pendingClass = undefined;
        }
        depth++;
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
        while (classStack.length && depth <= classStack.at(-1).outerDepth) classStack.pop();
      }
    }
  }
  return docs;
}

function symbolDocs(file, text) {
  try {
    if (typeof file !== 'string' || typeof text !== 'string') return {};
    const lower = file.toLowerCase();
    if (lower.endsWith('.py')) return pythonDocs(text);
    if (/\.(?:js|cjs|mjs|ts|tsx|jsx)$/.test(lower)) return jsDocs(text);
    return {};
  } catch {
    return {};
  }
}

module.exports = { symbolDocs };
