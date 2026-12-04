// DOI/arXiv locator validation, SSRF-safe fetch, Crossref/OpenAlex metadata and supplementation.
import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError } from './store.js';

const ALLOWED_LOCATOR_HOSTS = new Set(['doi.org', 'www.doi.org', 'arxiv.org', 'www.arxiv.org']);
const API_HOSTS = new Set(['api.crossref.org', 'api.openalex.org', 'export.arxiv.org']);
const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const cache = new Map();
const throttleState = new Map();

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return p[0] === 10 || p[0] === 127 || p[0] === 0
      || (p[0] === 169 && p[1] === 254)
      || (p[0] === 172 && p[1] >= 16 && p[1] <= 31)
      || (p[0] === 192 && p[1] === 168)
      || (p[0] === 100 && p[1] >= 64 && p[1] <= 127)
      || (p[0] === 192 && p[1] === 0 && p[2] === 0)
      || (p[0] === 198 && (p[1] === 18 || p[1] === 19))
      || p[0] >= 224;
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd')
      || s.startsWith('fe80') || s.startsWith('ff') || s.startsWith('2001:db8');
  }
  return true;
}

async function assertPublicHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || net.isIP(host)) {
    if (isPrivateIp(host)) throw new AppError(400, 'SSRF_BLOCKED', '不允许访问私网或环回地址。');
    throw new AppError(400, 'URL_NOT_ALLOWED', '仅支持 doi.org 与 arxiv.org 链接。');
  }
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new AppError(502, 'DNS_FAILED', `无法解析域名 ${host}：${err.code || 'DNS error'}`, { host });
  }
  if (!addresses.length) throw new AppError(502, 'DNS_FAILED', `域名 ${host} 没有可用地址。`, { host });
  for (const a of addresses) {
    if (isPrivateIp(a.address)) {
      throw new AppError(400, 'SSRF_BLOCKED', '域名解析到私网/环回地址，已阻止请求。', { host });
    }
  }
}

async function readLimited(res, maxBytes) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new AppError(502, 'RESPONSE_TOO_LARGE', '外部响应超过 5MB 限制，已中止。');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function safeFetch(url, { allowedHosts = API_HOSTS, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, maxRedirects = 3, accept = 'application/json' } = {}) {
  let current;
  try {
    current = new URL(url);
  } catch {
    throw new AppError(400, 'INVALID_URL', '无效的 URL。');
  }
  const started = Date.now();
  let redirects = 0;
  for (;;) {
    if (current.protocol !== 'https:') throw new AppError(400, 'INSECURE_URL', '仅允许 https 链接。');
    if (current.username || current.password) throw new AppError(400, 'URL_NOT_ALLOWED', 'URL 不得包含用户信息。');
    if (current.port && current.port !== '443') throw new AppError(400, 'URL_NOT_ALLOWED', '不允许自定义端口。');
    const host = current.hostname.toLowerCase();
    if (!allowedHosts.has(host)) throw new AppError(400, 'URL_NOT_ALLOWED', '目标域名不在白名单内。', { host });
    await assertPublicHost(host);
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) throw new AppError(504, 'NETWORK_TIMEOUT', '外部请求超时（15 秒）。');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'ResearchGapWorkbench/0.1 (local desktop app; academic metadata lookup)',
          Accept: accept,
        },
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location');
        if (!location) throw new AppError(502, 'BAD_REDIRECT', '外部服务返回了无目标的重定向。');
        redirects += 1;
        if (redirects > maxRedirects) throw new AppError(502, 'TOO_MANY_REDIRECTS', '重定向超过 3 次，已中止。');
        current = new URL(location, current);
        try { await res.body?.cancel(); } catch { /* ignore */ }
        continue;
      }
      const body = await readLimited(res, maxBytes);
      return { status: res.status, headers: res.headers, body, url: current.toString() };
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err.name === 'AbortError') throw new AppError(504, 'NETWORK_TIMEOUT', '外部请求超时（15 秒）。');
      throw new AppError(502, 'NETWORK_ERROR', `外部请求失败：${err.message}`, { host });
    } finally {
      clearTimeout(timer);
    }
  }
}

async function throttle(source, minMs) {
  const last = throttleState.get(source) || 0;
  const wait = minMs - (Date.now() - last);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  throttleState.set(source, Date.now());
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > 10 * 60 * 1000) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (cache.size > 120) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) cache.delete(oldest[0]);
  }
  cache.set(key, { at: Date.now(), value });
}

export function parseLocator(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw || raw.length < 4 || raw.length > 500) throw new AppError(400, 'INVALID_DOI', '请输入有效的 DOI 或 arXiv 链接。');
  if (/[\u0000-\u001f\u007f\s]/.test(raw) && !/^https?:/i.test(raw)) {
    throw new AppError(400, 'INVALID_DOI', 'DOI 不得包含空白或控制字符。');
  }
  const bareDoi = raw.replace(/^doi:\s*/i, '');
  if (/^10\.\d{4,9}\/[^\s<>]+$/.test(bareDoi)) {
    if (bareDoi.length > 300) throw new AppError(400, 'INVALID_DOI', 'DOI 过长。');
    return { kind: 'doi', doi: bareDoi, url: `https://doi.org/${bareDoi}` };
  }
  const bareArxiv = raw.match(/^(?:arxiv:)?(\d{4}\.\d{4,5})(v\d+)?$/i);
  if (bareArxiv) {
    const id = `${bareArxiv[1]}${bareArxiv[2] || ''}`;
    return { kind: 'arxiv', arxivId: id, url: `https://arxiv.org/abs/${id}` };
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw new AppError(400, 'INVALID_DOI', '请输入 DOI（如 10.1234/abcd.2024.001）或 doi.org / arxiv.org 链接。');
  }
  let u;
  try { u = new URL(raw); } catch { throw new AppError(400, 'INVALID_URL', '无效的 URL。'); }
  if (u.protocol !== 'https:') throw new AppError(400, 'INSECURE_URL', '仅支持 https 链接。');
  if (u.username || u.password) throw new AppError(400, 'URL_NOT_ALLOWED', 'URL 不得包含用户信息。');
  if (u.port && u.port !== '443') throw new AppError(400, 'URL_NOT_ALLOWED', '不允许自定义端口。');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!ALLOWED_LOCATOR_HOSTS.has(host)) {
    throw new AppError(400, 'URL_NOT_ALLOWED', '仅支持 doi.org 与 arxiv.org 链接；其他网站不在白名单内。', { host });
  }
  if (host === 'doi.org' || host === 'www.doi.org') {
    let doi;
    try {
      doi = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
    } catch {
      throw new AppError(400, 'INVALID_DOI', 'DOI 链接编码无效。');
    }
    if (!/^10\.\d{4,9}\/[^\s<>]+$/.test(doi)) throw new AppError(400, 'INVALID_DOI', 'doi.org 链接中没有有效 DOI。');
    if (doi.length > 300) throw new AppError(400, 'INVALID_DOI', 'DOI 过长。');
    return { kind: 'doi', doi, url: `https://doi.org/${doi}` };
  }
  const m = u.pathname.match(/^\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?$/i);
  if (!m) throw new AppError(400, 'INVALID_ARXIV', 'arXiv 链接应形如 https://arxiv.org/abs/2402.14207。');
  const id = m[1];
  if (!/^\d{4}\.\d{4,5}(v\d+)?$/i.test(id) && !/^[a-z-]+(\.[A-Z]{2})?\/\d{7}(v\d+)?$/.test(id)) {
    throw new AppError(400, 'INVALID_ARXIV', '无法识别 arXiv 编号。');
  }
  return { kind: 'arxiv', arxivId: id, url: `https://arxiv.org/abs/${id}` };
}

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function crossrefAuthors(msg) {
  if (!Array.isArray(msg.author)) return '';
  return msg.author.slice(0, 12).map((a) => {
    const family = a.family || a.name || '';
    const given = a.given || '';
    if (family && given) return `${family}, ${given.split(/\s+/).map((x) => x[0] ? `${x[0]}.` : '').join('')}`;
    return family || given;
  }).filter(Boolean).join('; ');
}

function reconstructOpenAlexAbstract(inv) {
  if (!inv || typeof inv !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(inv)) {
    for (const pos of positions || []) words[pos] = word;
  }
  return words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

async function fetchCrossrefDoi(doi) {
  const url = `https://api.crossref.org/works/${doi.split('/').map(encodeURIComponent).join('/')}`;
  const res = await safeFetch(url, { allowedHosts: new Set(['api.crossref.org']), accept: 'application/json' });
  if (res.status === 404) throw new AppError(404, 'DOI_NOT_FOUND', 'Crossref 中未找到该 DOI。');
  if (res.status < 200 || res.status >= 300) throw new AppError(502, 'CROSSREF_ERROR', `Crossref 返回 HTTP ${res.status}。`);
  const msg = JSON.parse(res.body)?.message;
  if (!msg) throw new AppError(502, 'CROSSREF_ERROR', 'Crossref 返回格式异常。');
  const year = String(msg.issued?.['date-parts']?.[0]?.[0] || msg['published-print']?.['date-parts']?.[0]?.[0] || msg['published-online']?.['date-parts']?.[0]?.[0] || '');
  return {
    doi: msg.DOI || doi,
    title: stripTags(Array.isArray(msg.title) ? msg.title[0] : msg.title) || '',
    authors: crossrefAuthors(msg),
    year,
    venue: stripTags(Array.isArray(msg['container-title']) ? msg['container-title'][0] : msg['container-title']) || stripTags(msg.publisher) || 'Crossref',
    abstract: stripTags(msg.abstract || ''),
    url: msg.URL || `https://doi.org/${doi}`,
    source: 'Crossref',
  };
}

async function fetchOpenAlexDoi(doi) {
  const pathDoi = doi.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.openalex.org/works/https://doi.org/${pathDoi}`;
  const res = await safeFetch(url, { allowedHosts: new Set(['api.openalex.org']), accept: 'application/json' });
  if (res.status === 404) throw new AppError(404, 'DOI_NOT_FOUND', 'OpenAlex 中未找到该 DOI。');
  if (res.status < 200 || res.status >= 300) throw new AppError(502, 'OPENALEX_ERROR', `OpenAlex 返回 HTTP ${res.status}。`);
  const msg = JSON.parse(res.body);
  if (!msg || !msg.id) throw new AppError(502, 'OPENALEX_ERROR', 'OpenAlex 返回格式异常。');
  const authors = (msg.authorships || []).slice(0, 12).map((a) => a.author?.display_name).filter(Boolean).join('; ');
  const venue = msg.primary_location?.source?.display_name || msg.host_venue?.display_name || 'OpenAlex';
  return {
    doi: String(msg.doi || '').replace(/^https?:\/\/doi\.org\//i, '') || doi,
    title: msg.title || msg.display_name || '',
    authors,
    year: String(msg.publication_year || ''),
    venue,
    abstract: reconstructOpenAlexAbstract(msg.abstract_inverted_index),
    url: msg.doi || `https://doi.org/${doi}`,
    source: 'OpenAlex',
  };
}

export async function getDoiMetadata(doi) {
  const key = `doi:${doi.toLowerCase()}`;
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };
  const errors = [];
  try {
    await throttle('crossref', 800);
    const cr = await fetchCrossrefDoi(doi);
    if (cr.title) {
      cacheSet(key, cr);
      return cr;
    }
    errors.push('Crossref 未返回题目');
  } catch (err) {
    errors.push(`Crossref: ${err.message}`);
  }
  try {
    await throttle('openalex', 300);
    const oa = await fetchOpenAlexDoi(doi);
    if (oa.title) {
      cacheSet(key, oa);
      return oa;
    }
    errors.push('OpenAlex 未返回题目');
  } catch (err) {
    errors.push(`OpenAlex: ${err.message}`);
  }
  throw new AppError(404, 'DOI_NOT_FOUND', '未能获取该 DOI 的元数据；可改用粘贴题目+摘要。', { errors });
}

export async function getArxivMetadata(arxivId) {
  const key = `arxiv:${arxivId}`;
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };
  await throttle('arxiv', 3000);
  const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}&max_results=1`;
  const res = await safeFetch(url, { allowedHosts: new Set(['export.arxiv.org']), accept: 'application/atom+xml' });
  if (res.status < 200 || res.status >= 300) throw new AppError(502, 'ARXIV_ERROR', `arXiv 返回 HTTP ${res.status}。`);
  const xml = res.body;
  const entry = xml.match(/<entry>([\s\S]*?)<\/entry>/i)?.[1] || '';
  const pick = (tag, src = entry) => {
    const m = src.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? stripTags(m[1]) : '';
  };
  const title = pick('title');
  if (!title) throw new AppError(404, 'ARXIV_NOT_FOUND', 'arXiv 中未找到该编号。');
  const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi)].map((m) => stripTags(m[1])).slice(0, 12).join('; ');
  const published = pick('published');
  const result = {
    arxivId,
    title,
    authors,
    year: published ? published.slice(0, 4) : '',
    venue: 'arXiv',
    abstract: pick('summary'),
    doi: pick('arxiv:doi'),
    url: `https://arxiv.org/abs/${arxivId}`,
    source: 'arXiv',
  };
  cacheSet(key, result);
  return result;
}

function dedupeKey(r) {
  return r.doi ? `doi:${String(r.doi).toLowerCase()}` : `title:${String(r.title).toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '')}`;
}

function mapOpenAlexWork(w, index, total) {
  const abstract = reconstructOpenAlexAbstract(w.abstract_inverted_index);
  const doi = String(w.doi || '').replace(/^https?:\/\/doi\.org\//i, '');
  let relevance = Number(w.relevance_score || 0);
  if (relevance > 1) relevance = relevance / 100;
  if (!Number.isFinite(relevance) || relevance <= 0) relevance = Math.max(0.3, 0.9 - index * 0.03);
  return {
    id: `cand_oa_${String(w.id || index).replace(/[^a-zA-Z0-9]/g, '').slice(-16)}_${index}`,
    title: w.title || w.display_name || '',
    authors: (w.authorships || []).slice(0, 6).map((a) => a.author?.display_name).filter(Boolean).join('; '),
    year: String(w.publication_year || ''),
    venue: w.primary_location?.source?.display_name || 'OpenAlex',
    doi,
    url: doi ? `https://doi.org/${doi}` : '',
    abstract,
    source: 'OpenAlex',
    relevance: Math.round(Math.min(0.99, Math.max(0.3, relevance)) * 100) / 100,
    canAdd: abstract.length >= 50,
    mock: false,
    rank: index,
    total,
  };
}

function mapCrossrefWork(w, index, total) {
  const abstract = stripTags(w.abstract || '');
  const doi = w.DOI || '';
  const year = String(w.issued?.['date-parts']?.[0]?.[0] || '');
  return {
    id: `cand_cr_${String(doi || index).replace(/[^a-zA-Z0-9]/g, '').slice(-16)}_${index}`,
    title: stripTags(Array.isArray(w.title) ? w.title[0] : w.title),
    authors: crossrefAuthors(w),
    year,
    venue: stripTags(Array.isArray(w['container-title']) ? w['container-title'][0] : w['container-title']) || 'Crossref',
    doi,
    url: doi ? `https://doi.org/${doi}` : (w.URL || ''),
    abstract,
    source: 'Crossref',
    relevance: Math.round(Math.max(0.3, 0.75 - index * 0.03) * 100) / 100,
    canAdd: abstract.length >= 50,
    mock: false,
    rank: index,
    total,
  };
}

export async function searchSupplement(query, { limit = 20 } = {}) {
  const q = String(query || '').trim().slice(0, 200);
  if (q.length < 2) throw new AppError(400, 'INVALID_QUERY', '检索关键词至少 2 个字符。');
  const key = `search:${q.toLowerCase()}`;
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };
  const errors = [];
  const results = [];
  const sources = [];
  const jobs = [
    (async () => {
      await throttle('openalex', 300);
      const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=10`;
      const res = await safeFetch(url, { allowedHosts: new Set(['api.openalex.org']) });
      if (res.status < 200 || res.status >= 300) throw new AppError(502, 'OPENALEX_ERROR', `OpenAlex HTTP ${res.status}`);
      const body = JSON.parse(res.body);
      sources.push('OpenAlex');
      return (body.results || []).map((w, i, arr) => mapOpenAlexWork(w, i, arr.length)).filter((r) => r.title);
    })(),
    (async () => {
      await throttle('crossref', 800);
      const url = `https://api.crossref.org/works?query=${encodeURIComponent(q)}&rows=10`;
      const res = await safeFetch(url, { allowedHosts: new Set(['api.crossref.org']) });
      if (res.status < 200 || res.status >= 300) throw new AppError(502, 'CROSSREF_ERROR', `Crossref HTTP ${res.status}`);
      const body = JSON.parse(res.body);
      sources.push('Crossref');
      return (body.message?.items || []).map((w, i, arr) => mapCrossrefWork(w, i, arr.length)).filter((r) => r.title);
    })(),
  ];
  const settled = await Promise.allSettled(jobs);
  for (const s of settled) {
    if (s.status === 'fulfilled') results.push(...s.value);
    else errors.push(s.reason?.message || '检索失败');
  }
  const dedup = new Map();
  for (const r of results) {
    const k = dedupeKey(r);
    const existing = dedup.get(k);
    if (!existing || (r.abstract || '').length > (existing.abstract || '').length) dedup.set(k, r);
  }
  const list = [...dedup.values()]
    .sort((a, b) => Number(b.canAdd) - Number(a.canAdd) || b.relevance - a.relevance)
    .slice(0, Math.min(20, limit))
    .map((r, i) => ({ ...r, rank: i }));
  if (!list.length && errors.length) {
    throw new AppError(502, 'SEARCH_FAILED', '开放学术库检索失败；可跳过联网补充，不影响主流程。', { errors });
  }
  const out = { query: q, sources, results: list, errors };
  cacheSet(key, out);
  return out;
}

export function clearSearchCache() {
  cache.clear();
  throttleState.clear();
}

export { safeFetch, isPrivateIp };
