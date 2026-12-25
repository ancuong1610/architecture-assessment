'use strict';
// Just enough reStructuredText to read a README: section titles become Markdown headings, directives and their
// indented blocks are dropped, and inline links and literals become their text.

const ADORNMENT = /^([=\-~^"'`#*+.:_])\1{2,}\s*$/;

function rstToMarkdown(source) {
  const lines = source.split(/\r\n?|\n/);
  const out = [];
  let skip = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skip && (!line.trim() || /^\s/.test(line))) continue;
    skip = false;
    if (/^\s*\.\.(\s|$)/.test(line)) { skip = true; out.push(''); continue; }
    if (ADORNMENT.test(line)) continue;
    if (line.trim() && ADORNMENT.test(lines[i + 1] ?? '')) { out.push('', '# ' + line.trim(), ''); continue; }
    out.push(line.replace(/`([^`<]+?)\s*<[^>]*>`__?/g, '$1').replace(/``([^`]+)``/g, '$1')
      .replace(/(:[\w:-]+:)?`([^`]+)`_{0,2}/g, '$2'));
  }
  return out.join('\n');
}

module.exports = { rstToMarkdown };
