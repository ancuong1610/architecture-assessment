'use strict';

// A small, safe Markdown subset for AI answers: paragraphs, **bold**, *italic*, `code`, and "-" / "1." lists.
// It builds DOM nodes through the caller's element factory and appends plain strings, so no HTML is ever parsed.
// Links and images stay literal text. Anything that is not closed stays literal too.
(function () {
  const MAX_DEPTH = 3;
  const bullet = /^\s{0,3}[-*•]\s+(.*)$/;
  const numbered = /^\s{0,3}\d{1,3}[.)]\s+(.*)$/;

  function inline(text, depth = 0) {
    const parts = [];
    let literal = '';
    const flush = () => { if (literal) parts.push({ text: literal }); literal = ''; };
    for (let index = 0; index < text.length;) {
      const char = text[index];
      if (char === '`') {
        const end = text.indexOf('`', index + 1);
        if (end > index + 1) {
          flush();
          parts.push({ code: text.slice(index + 1, end) });
          index = end + 1;
          continue;
        }
      } else if (char === '*' && depth < MAX_DEPTH) {
        const strong = text.startsWith('**', index);
        const marker = strong ? '**' : '*';
        const start = index + marker.length;
        let end = text.indexOf(marker, start);
        // A single star closes at the next lone star, never inside a double star.
        while (!strong && end !== -1 && text[end + 1] === '*') end = text.indexOf('*', end + 2);
        const body = end === -1 ? '' : text.slice(start, end);
        if (end > start && !/^\s/.test(body) && !/\s$/.test(body)) {
          flush();
          parts.push({ [strong ? 'strong' : 'em']: inline(body, depth + 1) });
          index = end + marker.length;
          continue;
        }
      }
      literal += char;
      index++;
    }
    flush();
    return parts;
  }

  function blocks(text) {
    const result = [];
    let paragraph;
    let list;
    const close = () => { paragraph = list = undefined; };
    for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
      const line = raw.trimEnd();
      if (!line.trim()) { close(); continue; }
      const item = bullet.exec(line) ?? numbered.exec(line);
      if (item) {
        const kind = bullet.test(line) ? 'ul' : 'ol';
        if (!list || list.type !== kind) {
          list = { type: kind, items: [] };
          result.push(list);
          paragraph = undefined;
        }
        list.items.push(item[1].trim());
      } else if (list && /^\s{2,}\S/.test(line)) {
        list.items[list.items.length - 1] += ' ' + line.trim();
      } else if (paragraph) {
        paragraph.text += ' ' + line.trim();
      } else {
        list = undefined;
        paragraph = { type: 'p', text: line.trim() };
        result.push(paragraph);
      }
    }
    return result.map(block => block.type === 'p' ? { type: 'p', inline: inline(block.text) } :
      { type: block.type, items: block.items.map(item => inline(item)) });
  }

  function inlineNode(tag, parts, make) {
    const node = make(tag);
    appendParts(node, parts, make);
    return node;
  }

  function appendParts(parent, parts, make) {
    for (const part of parts) {
      if (part.code !== undefined) parent.append(make('code', '', part.code));
      else if (part.strong) parent.append(inlineNode('strong', part.strong, make));
      else if (part.em) parent.append(inlineNode('em', part.em, make));
      else parent.append(part.text);
    }
  }

  // make(tag, className, text) is the page's element factory. Returns the block nodes in order.
  function renderMarkdown(text, make) {
    return blocks(text).map(block => {
      if (block.type === 'p') {
        const paragraph = make('p');
        appendParts(paragraph, block.inline, make);
        return paragraph;
      }
      const list = make(block.type);
      for (const item of block.items) {
        const entry = make('li');
        appendParts(entry, item, make);
        list.append(entry);
      }
      return list;
    });
  }

  const api = { renderMarkdown, parseMarkdown: blocks };
  if (typeof module === 'object' && module.exports) module.exports = api;
  globalThis.renderMarkdown = renderMarkdown;
})();
