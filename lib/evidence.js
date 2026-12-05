// Evidence red line: a quote is valid only if it appears verbatim in the paper text
// after NFKC / whitespace / punctuation normalization (case-insensitive).
const PUNCT_MAP = new Map([
  ['‘', "'"], ['’', "'"], ['‚', "'"], ['‛', "'"],
  ['“', '"'], ['”', '"'], ['„', '"'], ['‟', '"'],
  ['«', '"'], ['»', '"'], ['‹', "'"], ['›', "'"],
  ['‐', '-'], ['‑', '-'], ['‒', '-'], ['–', '-'],
  ['—', '-'], ['―', '-'], ['−', '-'],
  ['​', ''], ['‌', ''], ['‍', ''], ['﻿', ''],
]);

function normalizeChars(ch) {
  const nfkc = String(ch).normalize('NFKC').toLowerCase();
  let out = '';
  for (const c of nfkc) {
    if (/\s/u.test(c)) out += ' ';
    else out += PUNCT_MAP.has(c) ? PUNCT_MAP.get(c) : c;
  }
  return out;
}

function normalizeWithMap(str) {
  const out = [];
  const map = [];
  let index = 0;
  for (const ch of String(str || '')) {
    const len = ch.length;
    if (/\s/u.test(ch)) {
      if (out.length && out[out.length - 1] !== ' ') {
        out.push(' ');
        map.push({ i: index, len });
      }
    } else {
      const normalized = normalizeChars(ch);
      for (const c of normalized) {
        if (c === ' ') {
          if (out.length && out[out.length - 1] !== ' ') {
            out.push(' ');
            map.push({ i: index, len });
          }
        } else {
          out.push(c);
          map.push({ i: index, len });
        }
      }
    }
    index += len;
  }
  let start = 0;
  let end = out.length;
  while (start < end && out[start] === ' ') start += 1;
  while (end > start && out[end - 1] === ' ') end -= 1;
  return { text: out.slice(start, end).join(''), map: map.slice(start, end) };
}

export function normalizeForMatch(str) {
  return normalizeWithMap(str).text;
}

function splitParagraphs(text) {
  const paragraphs = [];
  const src = String(text || '');
  const re = /\n\s*\n/g;
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    const chunk = src.slice(last, m.index);
    if (chunk.trim()) paragraphs.push({ start: last, end: m.index });
    last = m.index + m[0].length;
  }
  if (last < src.length && src.slice(last).trim()) paragraphs.push({ start: last, end: src.length });
  if (paragraphs.length <= 1 && src.length > 900) {
    paragraphs.length = 0;
    let cursor = 0;
    while (cursor < src.length) {
      let end = Math.min(src.length, cursor + 600);
      if (end < src.length) {
        const window = src.slice(cursor, end);
        const cut = Math.max(window.lastIndexOf('。'), window.lastIndexOf('. '), window.lastIndexOf('\n'));
        if (cut > 300) end = cursor + cut + 1;
      }
      if (src.slice(cursor, end).trim()) paragraphs.push({ start: cursor, end });
      cursor = end;
    }
  }
  if (!paragraphs.length) paragraphs.push({ start: 0, end: src.length });
  return paragraphs.map((p, i) => ({ index: i + 1, ...p, text: src.slice(p.start, p.end) }));
}

function unitsOf(paperText) {
  if (Array.isArray(paperText.pages) && paperText.pages.length) {
    return paperText.pages.map((p) => ({
      kind: 'page', page: Number(p.page) || 0, text: String(p.text || ''), label: `第 ${p.page} 页`,
    }));
  }
  const sections = Array.isArray(paperText.sections) && paperText.sections.length
    ? paperText.sections
    : [{ name: 'abstract', text: String(paperText.text || '') }];
  return sections.map((s) => ({
    kind: 'section', section: String(s.name || 'abstract'), text: String(s.text || ''), label: s.name || 'abstract',
  }));
}

export function createEvidenceIndex(paperText) {
  const units = unitsOf(paperText);
  let orig = '';
  const ranges = [];
  units.forEach((unit, unitIndex) => {
    if (orig.length) orig += '\n';
    const start = orig.length;
    orig += unit.text;
    const end = orig.length;
    ranges.push({ start, end, unitIndex });
    unit.paragraphs = splitParagraphs(unit.text);
  });
  const normalized = normalizeWithMap(orig);
  const totalChars = units.reduce((n, u) => n + u.text.length, 0);
  return {
    paperText,
    units,
    ranges,
    orig,
    norm: normalized.text,
    normMap: normalized.map,
    totalChars,
    sourceType: paperText.sourceType || 'paste',
  };
}

function unitAt(index, ranges) {
  let found = null;
  for (const range of ranges) {
    if (index >= range.start && index < range.end) return { range, offset: index - range.start };
    if (index >= range.end) found = { range, offset: range.end - range.start };
  }
  return found;
}

function paragraphAt(unit, offset) {
  const paras = unit.paragraphs || [];
  for (const p of paras) {
    if (offset >= p.start && offset <= p.end) return p.index;
  }
  return paras.length ? paras[paras.length - 1].index : 1;
}

export function findQuoteInIndex(index, quote) {
  const cleanQuote = String(quote || '').trim();
  if (!cleanQuote) return { ok: false, reason: 'EMPTY_QUOTE' };
  if (cleanQuote.length > 1200) return { ok: false, reason: 'QUOTE_TOO_LONG' };
  const nq = normalizeWithMap(cleanQuote);
  if (!nq.text || nq.text.length < 8) return { ok: false, reason: 'QUOTE_TOO_SHORT' };
  const pos = index.norm.indexOf(nq.text);
  if (pos < 0) return { ok: false, reason: 'NOT_FOUND' };
  const startMap = index.normMap[pos];
  const endMap = index.normMap[pos + nq.text.length - 1];
  if (!startMap || !endMap) return { ok: false, reason: 'NOT_FOUND' };
  const startUnit = unitAt(startMap.i, index.ranges);
  const endUnit = unitAt(endMap.i, index.ranges);
  if (!startUnit || !endUnit) return { ok: false, reason: 'NOT_FOUND' };
  const startUnitData = index.units[startUnit.range.unitIndex];
  const endUnitData = index.units[endUnit.range.unitIndex];
  const charStart = Math.max(0, startUnit.offset);
  const charEnd = Math.max(charStart, endUnit.offset);
  const endOrig = endMap.i + endMap.len;
  const contextStart = Math.max(0, startMap.i - 140);
  const contextEnd = Math.min(index.orig.length, endOrig + 140);
  const result = {
    ok: true,
    verified: true,
    quote: cleanQuote,
    sourceType: index.sourceType,
    verificationMethod: 'nfkc_collapse_ws_punct_ci',
    charStart,
    charEnd,
    page: startUnitData.kind === 'page' ? startUnitData.page : null,
    endPage: endUnitData.kind === 'page' ? endUnitData.page : null,
    paragraph: startUnitData.kind === 'page' ? paragraphAt(startUnitData, charStart) : null,
    section: startUnitData.kind === 'section' ? startUnitData.section : null,
    context: index.orig.slice(contextStart, contextEnd).trim().slice(0, 420),
  };
  return result;
}

export function verifyEvidence(index, quote) {
  const located = findQuoteInIndex(index, quote);
  if (!located.ok) return { verified: false, reason: located.reason, quote: String(quote || '').slice(0, 300) };
  return located;
}

export function verifyEvidenceWithPaperText(paperText, quote) {
  return verifyEvidence(createEvidenceIndex(paperText), quote);
}

export function evidenceLocationLabel(ev) {
  if (!ev) return '';
  if (ev.page) {
    const prefix = ev.sourceType === 'pdf' ? 'PDF · ' : ev.sourceType === 'demo' ? '示例文献 · ' : '';
    const pageText = ev.endPage && ev.endPage !== ev.page ? `第 ${ev.page}–${ev.endPage} 页` : `第 ${ev.page} 页`;
    return `${prefix}${pageText} · 第 ${ev.paragraph} 段 · 字符 ${ev.charStart}–${ev.charEnd}`;
  }
  const src = ev.sourceType === 'doi' ? 'DOI' : ev.sourceType === 'web' ? '联网补充' : ev.sourceType === 'paste' ? '粘贴' : String(ev.sourceType || '');
  return `${src} · ${ev.section || 'abstract'} · 字符 ${ev.charStart}–${ev.charEnd}`;
}

export function paperTextFromPlain(text, sourceType = 'paste', section = 'abstract') {
  return {
    sourceType,
    pages: [],
    sections: [{ name: section, text: String(text || '') }],
  };
}
