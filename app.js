import {
  AppError, nowIso, newId, sha256Hex, withTaskLock,
  createTaskObject, saveTask, loadTask, deleteTask,
  savePdf, readPdf, savePaperText, readPaperText, deletePaperFiles,
  clearAll, exportBackup, importBackup, recoverInterruptedJobs,
} from './lib/store.js';
import { extractPdf, PdfError } from './lib/pdf.js';
import {
  callJson, verifyKey, getTokenBudgets, getModel, getFastModel,
  maskKey, pricing, getProviderInfo, getProviderPresets,
} from './lib/llm.js';
import {
  parseLocator, getDoiMetadata, getArxivMetadata, searchSupplement, clearSearchCache,
} from './lib/search.js';
import {
  classifyInputTypes, computeAnalysisHash, computeInputHash,
  buildNormalReport, renderReportMarkdown,
} from './lib/report.js';
import {
  createEvidenceIndex, verifyEvidence, evidenceLocationLabel, paperTextFromPlain,
} from './lib/evidence.js';
import {
  PROMPT_VERSIONS, EXTRACT_MAX_CHARS, GAP_TYPES,
  buildExtractMessages, buildGapMessages, buildGapRepairMessages,
  buildTopicsMessages, buildFollowupMessages,
  normalizeGapClaim, validateExtraction, validateGaps, validateTopics, validateFollowup,
  extractInputChars,
} from './lib/prompts.js';
import {
  demoPaperSeeds, mockExtract, mockGaps, mockTopics, mockFollowup, mockSearch,
  mockDoiMetadata, mockArxivMetadata,
} from './lib/mock.js';
import { buildInsufficientReport } from './lib/insufficient.js';

'use strict';

const TASK_KEY = 'gapfinder.taskId';
const STEP_KEY = 'gapfinder.step';
const WELCOME_KEY = 'gapfinder.welcomeSeen';
const LLM_SESSION_KEY = 'gapfinder.llmConfig';
const STEPS = [
  { n: 1, label: '任务创建' }, { n: 2, label: '文献导入' }, { n: 3, label: '解析确认' },
  { n: 4, label: '联网补充' }, { n: 5, label: '缺口分析' }, { n: 6, label: '选题生成' },
  { n: 7, label: '审阅导出' },
];
const DEFAULT_LIMITS = {
  minPapers: 2, maxPapers: 10, maxPaperMB: 30, maxTotalMB: 200,
  maxPaperBytes: 30 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024,
  pasteTitleMin: 5, pasteAbstractMin: 100, pasteAbstractMax: 2000,
  extractMaxChars: 60000, materialsMaxChars: 200000,
};
const state = {
  step: 1,
  task: null,
  config: null,
  health: null,
  importTab: 'pdf',
  importError: null,
  batchDraft: '',
  upload: { active: false, percent: 0, name: '' },
  searchLoading: false,
  searchError: '',
  webSelected: new Set(),
  gapView: 'cards',
  gapFilter: { type: 'all', conf: 'all' },
  followupLoading: '',
  lastFollowup: null,
  report: null,
  reportMarkdown: '',
  reportLoading: false,
  reportError: '',
  modal: null,
  pollTimer: null,
  polling: false,
  parseKey: '',
  fatal: '',
};
const actions = {};
let toastTimer = null;

function lsGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage disabled: degrade to in-session only */ }
}
function lsRemove(key) {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

function getSessionLlm() {
  try {
    const raw = sessionStorage.getItem(LLM_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.apiKey) return null;
    return parsed;
  } catch {
    return null;
  }
}

function setSessionLlm(config) {
  try {
    sessionStorage.setItem(LLM_SESSION_KEY, JSON.stringify(config));
  } catch { /* sessionStorage unavailable: requests will run without a session key */ }
}

function clearSessionLlm() {
  try {
    sessionStorage.removeItem(LLM_SESSION_KEY);
  } catch { /* ignore */ }
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[m]));
}

function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function modelsUsedMap(calls) {
  const map = {};
  for (const c of calls || []) {
    if (!c?.model || c.model === 'mock') continue;
    const purpose = c.purpose || 'other';
    if (!map[purpose]) map[purpose] = [];
    if (!map[purpose].includes(c.model)) map[purpose].push(c.model);
  }
  return map;
}

function renderCallDetailsRow(audit) {
  const details = audit.callDetails || [];
  const lines = details.map((c) => `${c.purpose}${c.paperId ? `(${c.paperId})` : ''}: 模型 ${c.model} · max_tokens ${c.maxTokens ?? '—'} · finish_reason ${c.finishReason || '—'} · reasoning ${c.reasoningTokens || 0} · ${c.status}`);
  const warnings = audit.tokenExpansionWarnings || [];
  return `<tr><th>调用明细（模型 / max_tokens）</th><td class="mono small">${lines.length ? lines.map(esc).join('<br>') : '—（Mock 无模型调用）'}</td></tr>
    ${warnings.length ? `<tr><th>Token 自动扩容警告</th><td>${warnings.map(esc).join('<br>')}</td></tr>` : ''}`;
}

function inputTypesLabel(inputTypes) {
  if (!inputTypes?.counts?.length) return '未分类（启发式）';
  return `${inputTypes.counts.map((c) => `${c.label || c.type} ${c.count}`).join(' · ')}（启发式，不改变证据结论）`;
}

function gapSelectable(g) {
  const claim = g?.claimType || g?.claim_type;
  return claim === 'fact' && (g.confidence === 'high' || g.confidence === 'medium');
}

function sourceLabel(t) {
  return ({ pdf: 'PDF 文件', doi: 'DOI/链接', paste: '手动粘贴', demo: '示例文献', web: '联网补充' }[t] || t || '未知');
}

function confLabel(c) {
  return c === 'high' ? '高' : c === 'medium' ? '中' : '低';
}

function claimLabel(c) {
  return c === 'inference' ? 'AI 推断' : '事实';
}

function statusLabel(s) {
  return ({
    draft: '草稿', importing: '导入中', parsing: '解析中', parse_confirm: '解析确认',
    analyzing_gaps: '分析中', gaps_ready: '缺口就绪', generating_topics: '生成选题中',
    topics_ready: '选题就绪', report_ready: '报告就绪', completed: '已完成',
    partial: '部分完成', failed: '失败',
  }[s] || s || '—');
}

function shortTitle(t, n = 22) {
  const s = String(t || '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function paperById(id) {
  return state.task?.papers?.find((p) => p.id === id) || null;
}

function paperTitle(id) {
  return paperById(id)?.title || id || '未知文献';
}

function evidenceLocation(e) {
  if (!e) return '';
  if (e.page) {
    const page = e.endPage && e.endPage !== e.page ? `第 ${e.page}–${e.endPage} 页` : `第 ${e.page} 页`;
    return `${page} · 第 ${e.paragraph || 1} 段 · 字符 ${e.charStart}–${e.charEnd}`;
  }
  const src = e.sourceType === 'doi' ? 'DOI' : e.sourceType === 'web' ? '联网补充' : e.sourceType === 'paste' ? '粘贴' : String(e.sourceType || '');
  return `${src} · ${e.section || 'abstract'} · 字符 ${e.charStart}–${e.charEnd}`;
}

function toast(message, kind = '') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = String(message || '');
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3600);
}

class ApiError extends Error {
  constructor(message, { code = 'ERROR', status = 0, details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// 任务对象辅助（旧 app/lib/store.js audit/pushError/bumpInputVersion 等价移植）
// ---------------------------------------------------------------------------

function sanitizeText(value, max = 4000) {
  if (value == null) return '';
  const src = String(value);
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const code = src.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 1 && code <= 8) continue;
    if (code === 11 || code === 12) continue;
    if (code >= 14 && code <= 31) continue;
    if (code === 127) continue;
    out += src[i];
  }
  out = out.replace(/\r\n?/g, '\n');
  return out.trim().slice(0, max);
}

function sanitizeFileName(name) {
  const base = String(name || 'document.pdf').split(/[\\/]/).pop() || 'document.pdf';
  let out = '';
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) { out += '_'; continue; }
    if ('<>:"|?*'.includes(ch)) { out += '_'; continue; }
    out += ch;
  }
  return out.slice(0, 180) || 'document.pdf';
}

function audit(task, action, target = '') {
  task.audit.push({
    eventId: newId('e'),
    at: nowIso(),
    action: sanitizeText(action, 120),
    target: sanitizeText(target, 200),
  });
  if (task.audit.length > 200) task.audit = task.audit.slice(-200);
}

function pushError(task, step, err) {
  task.errors.push({
    errorId: newId('e'),
    step: sanitizeText(step, 80),
    code: sanitizeText(err.code || 'ERROR', 80),
    message: sanitizeText(err.message || '未知错误', 500),
    retryable: err.retryable !== false,
    createdAt: nowIso(),
  });
  if (task.errors.length > 100) task.errors = task.errors.slice(-100);
}

function bumpInputVersion(task, reason) {
  task.inputVersion += 1;
  task.history.push({
    at: nowIso(),
    inputVersion: task.inputVersion - 1,
    reason: sanitizeText(reason, 200),
    gaps: task.gaps,
    gapStats: task.gapStats,
    gapsInputVersion: task.gapsInputVersion,
    topics: task.topics,
    topicsInputVersion: task.topicsInputVersion,
    reportMeta: task.reportMeta,
    insufficient: task.insufficient,
  });
  if (task.history.length > 3) task.history = task.history.slice(-3);
  task.selectedGapIds = [];
  task.reviewedGapIds = [];
  task.includedTopicIds = [];
  task.reviewedTopicIds = [];
  task.reportMeta = null;
  task.insufficient = null;
  task.followups = {};
  task.gapFollowups = {};
  task.completed = false;
  task.status = 'parse_confirm';
  audit(task, 'input_changed', reason);
}

// ===========================================================================
// 本地端点引擎（T-48/T-49）：旧 app/server.js 的 22 个 /api 端点等价移植为
// 页面内函数调用。任务/文献 CRUD → ./lib/store.js（IndexedDB）；解析 / 缺口
// 分析 / 选题生成三类后台任务 → 本地 async 编排（startJob + worker）。
// 语义基准：旧 app/server.js 与 app/lib/*.js 的既有行为（错误码、限额、字段名）。
// ===========================================================================

const APP_VERSION = '1.2.0';
const PRODUCT_ID = 'MVP-R1';
const SERVICE_ID = 'research-gap-workbench';
const MIN_PAPERS = 2;
const MAX_PAPERS = 10;
const JOB_HARD_TIMEOUT_MS = 10 * 60 * 1000;
const ESTIMATE_TOKENS = { inLow: 60000, inHigh: 300000, outLow: 8000, outHigh: 45000 };
const runningJobs = new Map(); // taskId -> { cancelled, deletedByClear, controller, task, done }

// Mock 模式：旧 MVP_MOCK=1 启动旗标 → 静态站以 ?mock=1 启动；保存 Key 后
// 等价于旧 process.env.MVP_MOCK = '0'，自动切回真实模式。
let mockMode = false;
try {
  mockMode = /^(1|true|yes)$/i.test(String(new URLSearchParams(window.location.search).get('mock') || '').trim());
} catch { /* 无 location 时保持关闭 */ }

function isMockEnv() {
  return mockMode;
}

function getKey() {
  return String(getSessionLlm()?.apiKey || '').trim();
}

function llmCfg() {
  const s = getSessionLlm();
  return {
    provider: s?.provider || '',
    baseUrl: s?.baseUrl || '',
    model: s?.model || '',
    fastModel: s?.fastModel || '',
    jsonMode: s?.jsonMode,
    key: String(s?.apiKey || ''),
  };
}

function llmMode() {
  if (isMockEnv()) return 'mock';
  return getKey() ? 'real' : 'unconfigured';
}

function keyMissingMessage(action) {
  return `未配置模型服务 API Key（当前 provider：${getProviderInfo(llmCfg()).label}），无法${action}。请在「设置」中填写 API Key（仅保存在当前浏览器会话），或使用 Mock 模式（?mock=1）。`;
}

function redact(text, extraSecrets = []) {
  let s = String(text == null ? '' : text);
  const extras = Array.isArray(extraSecrets) ? extraSecrets : [extraSecrets];
  const secrets = [getKey(), ...extras]
    .map((value) => String(value == null ? '' : value).trim())
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) s = s.split(secret).join('****');
  return s
    .replace(/sk-[A-Za-z0-9_\-]{8,}/g, 'sk-****')
    .replace(/(["']?authorization["']?\s*[:=]\s*["']?)[^\r\n"',}]+/gi, '$1****')
    .replace(/(["']?x-api-key["']?\s*[:=]\s*["']?)[^\r\n"',}]+/gi, '$1****')
    .slice(0, 800);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonModeInput(value) {
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return null;
}

function hasControlChars(value) {
  const s = String(value == null ? '' : value);
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function resolveConfiguredBaseUrl(raw, preset, providerId) {
  const explicit = raw == null ? '' : String(raw).trim();
  const resolved = explicit || preset.baseUrl || '';
  if ((providerId === 'custom' || providerId === 'openai') && !resolved) {
    throw new AppError(400, 'BASE_URL_REQUIRED', `${preset.label} 需要 Base URL；请填写 http/https 地址。`);
  }
  if (!resolved) return '';
  if (hasControlChars(resolved)) {
    throw new AppError(400, 'INVALID_BASE_URL', 'Base URL 不得包含换行或控制字符。');
  }
  let parsed;
  try {
    parsed = new URL(resolved);
  } catch {
    throw new AppError(400, 'INVALID_BASE_URL', 'Base URL 格式无效，必须是 http/https 地址。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(400, 'INVALID_BASE_URL', 'Base URL 仅支持 http/https 协议。');
  }
  if (parsed.username || parsed.password) {
    throw new AppError(400, 'INVALID_BASE_URL', 'Base URL 不得包含用户名或密码。');
  }
  return resolved.replace(/\/+$/, '');
}

function buildCostEstimate(mode, priceInfo) {
  if (mode === 'mock') {
    return { currency: 'CNY', low: 0, high: 0, configured: true, note: 'Mock 模式零 API 成本；结果来自确定性演示数据。' };
  }
  if (!priceInfo.configured || (!priceInfo.inputPerMillion && !priceInfo.outputPerMillion)) {
    return {
      currency: priceInfo.currency,
      low: 0,
      high: 0,
      configured: false,
      note: '当前模型服务的价格未配置，无法预估费用；实际费用以你的模型服务商账单为准。',
    };
  }
  const low = (ESTIMATE_TOKENS.inLow / 1e6) * priceInfo.inputPerMillion
    + (ESTIMATE_TOKENS.outLow / 1e6) * priceInfo.outputPerMillion;
  const high = (ESTIMATE_TOKENS.inHigh / 1e6) * priceInfo.inputPerMillion
    + (ESTIMATE_TOKENS.outHigh / 1e6) * priceInfo.outputPerMillion;
  return {
    currency: priceInfo.currency,
    low: Number(low.toFixed(4)),
    high: Number(high.toFixed(4)),
    configured: true,
    note: '按 5 篇文献粗估（输入约 6–30 万 tokens、输出约 0.8–4.5 万 tokens）；实际费用取决于文本长度、重试次数与所选模型。',
  };
}

// ---------------------------------------------------------------------------
// 文本 / 去重 / PDF 元数据辅助（旧 app/server.js:499-593 等价移植）
// ---------------------------------------------------------------------------

function cleanHtml(value) {
  let s = String(value == null ? '' : value);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
  return s.replace(/\s+/g, ' ').trim();
}

function charLength(s) {
  return [...String(s || '')].length;
}

function detectLanguage(text) {
  const s = String(text || '');
  const han = (s.match(/[一-鿿]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  return han > 20 && han >= latin * 0.08 ? 'zh' : 'en';
}

function titleKey(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function titleSimilarity(a, b) {
  const x = titleKey(a);
  const y = titleKey(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 4 || y.length < 4) return 0;
  const grams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = grams(x);
  const gb = grams(y);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  return inter / (ga.size + gb.size - inter);
}

function findDuplicateTitle(task, title, excludeId = '') {
  let best = null;
  for (const p of task.papers) {
    if (p.id === excludeId) continue;
    const sim = titleSimilarity(p.title, title);
    if (sim >= 0.9 && (!best || sim > best.sim)) best = { paper: p, sim };
  }
  return best;
}

const PDF_TITLE_PLACEHOLDERS = new Set(['标题', '题目', 'title', 'untitled', '未命名']);
const PDF_AUTHOR_PLACEHOLDERS = new Set(['作者', 'author', 'anonymous', 'unknown', '未报告']);
const PDF_INSTITUTION_RE = /(?:\b(?:ltd|inc|corp|company|university|college|institute)\b|出版社|大学|学院|研究所|有限公司|集团|中心)/i;
const PDF_EMAIL_URL_RE = /(?:https?:\/\/|www\.|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i;

function isPlaceholderTitle(value) {
  const s = String(value || '').trim();
  return !s || charLength(s) < 4 || s === '未报告' || PDF_TITLE_PLACEHOLDERS.has(s.toLowerCase());
}

function isInvalidPdfAuthor(value) {
  const s = String(value || '').trim();
  if (!s) return true;
  if (PDF_AUTHOR_PLACEHOLDERS.has(s.toLowerCase())) return true;
  if (/^\d+$/.test(s)) return true;
  if (PDF_INSTITUTION_RE.test(s)) return true;
  if (PDF_EMAIL_URL_RE.test(s)) return true;
  return false;
}

function trustedPdfTitle(rawTitle, pages) {
  const title = sanitizeText(rawTitle, 300);
  if (isPlaceholderTitle(title)) return '';
  const firstPage = Array.isArray(pages) && pages.length ? String(pages[0]?.text || '') : '';
  const key = titleKey(title);
  if (!key || !titleKey(firstPage).includes(key)) return '';
  return title;
}

function trustedPdfAuthor(rawAuthor) {
  const author = sanitizeText(rawAuthor, 300);
  return isInvalidPdfAuthor(author) ? '' : author;
}

function isInvalidExtractedTitle(value) {
  const s = String(value || '').trim();
  return isPlaceholderTitle(s) || /^\d+$/.test(s);
}

// ---------------------------------------------------------------------------
// 任务状态辅助（旧 app/server.js:594-708 等价移植）
// ---------------------------------------------------------------------------

function signature(ids) {
  return [...(ids || [])].sort().join('|');
}

function staleFlags(task) {
  const gaps = task.gapsInputVersion !== task.inputVersion;
  const topics = gaps || task.topicsInputVersion !== task.inputVersion
    || (task.topics.length > 0 && task.topicsSelectionSignature !== signature(task.selectedGapIds));
  const report = gaps || (task.gaps.length > 0
    ? (topics || !task.reportMeta || !(task.includedTopicIds || []).length)
    : !task.insufficient);
  return { gaps, topics, report };
}

function isReportReady(task) {
  if (task.job?.status === 'running') return false;
  const stale = staleFlags(task);
  if (stale.report) return false;
  if (task.mode === 'review') {
    if ((task.gaps || []).some((g) => !(task.reviewedGapIds || []).includes(g.id))) return false;
    const included = (task.includedTopicIds || []).filter((id) => (task.topics || []).some((t) => t.id === id));
    if (included.some((id) => !(task.reviewedTopicIds || []).includes(id))) return false;
  }
  return true;
}

function assertNotBusy(task) {
  if (task.job?.status === 'running' || runningJobs.has(task.id)) {
    throw new AppError(409, 'TASK_BUSY', '任务正在处理中，请等待当前后台任务结束后再操作。');
  }
}

function publicTask(task) {
  const clone = JSON.parse(JSON.stringify(task));
  clone.papers = (clone.papers || []).map((p) => {
    delete p.fileHash;
    delete p.titleFromContent;
    return p;
  });
  clone.history = (clone.history || []).map((h) => ({
    ...h,
    gapCount: (h.gaps || []).length,
    topicCount: (h.topics || []).length,
    reportKind: h.reportMeta ? 'normal' : h.insufficient ? 'insufficient' : null,
  }));
  const stale = staleFlags(task);
  clone.stale = stale;
  clone.reportReady = isReportReady(task);
  clone.counts = {
    papers: (task.papers || []).length,
    parsed: (task.papers || []).filter((p) => p.parseStatus === 'parsed').length,
    failed: (task.papers || []).filter((p) => p.parseStatus === 'failed').length,
    pending: (task.papers || []).filter((p) => p.parseStatus === 'pending' || p.parseStatus === 'parsing').length,
    gaps: (task.gaps || []).length,
    verifiedEvidence: (task.gaps || []).reduce((n, g) => n + (g.evidence || []).length, 0),
    topics: (task.topics || []).length,
  };
  clone.totalUploadBytes = (task.papers || []).reduce((n, p) => n + Number(p.size || 0), 0);
  clone.canAnalyze = (task.papers || []).filter((p) => p.parseStatus !== 'failed').length >= MIN_PAPERS
    && !(task.job?.status === 'running');
  return clone;
}

function archiveResults(task, reason) {
  if (!task.gaps.length && !task.topics.length && !task.insufficient && !task.reportMeta) return;
  task.history.push({
    at: nowIso(),
    inputVersion: task.inputVersion,
    reason,
    gaps: task.gaps,
    gapStats: task.gapStats,
    gapsInputVersion: task.gapsInputVersion,
    topics: task.topics,
    topicsInputVersion: task.topicsInputVersion,
    reportMeta: task.reportMeta,
    insufficient: task.insufficient,
  });
  if (task.history.length > 3) task.history = task.history.slice(-3);
}

function registerPaperChange(task, reason) {
  if (task.gaps.length || task.topics.length || task.reportMeta || task.insufficient || task.gapsInputVersion !== null) {
    bumpInputVersion(task, reason);
  } else {
    task.inputVersion += 1;
    task.status = 'importing';
    audit(task, 'input_changed', reason);
  }
}

function jobStepStatus(task, stepName) {
  const job = task.job;
  if (!job || !Array.isArray(job.steps)) return;
  const index = job.steps.findIndex((s) => s.name === stepName);
  job.steps = job.steps.map((s, i) => ({
    ...s,
    status: i < index ? 'done' : i === index ? 'current' : 'pending',
  }));
}

async function setJobStep(task, stepName, progress) {
  const job = task.job;
  if (!job) return;
  job.step = stepName;
  job.progress = Math.max(Number(job.progress || 0), Math.min(100, Math.round(progress)));
  jobStepStatus(task, stepName);
  const elapsed = Date.now() - new Date(job.startedAt).getTime();
  if (job.progress > 5 && job.progress < 100) {
    const remain = Math.round((elapsed / job.progress) * (100 - job.progress) / 1000);
    job.etaSeconds = Math.max(0, Math.min(600, remain));
  } else if (job.progress >= 100) {
    job.etaSeconds = 0;
  }
  await saveTask(task);
}

function textOfModel(model) {
  if (!model) return '';
  if (Array.isArray(model.pages) && model.pages.length) return model.pages.map((p) => p.text || '').join('\n');
  if (Array.isArray(model.sections) && model.sections.length) return model.sections.map((s) => s.text || '').join('\n');
  return String(model.text || '');
}

function recordModelCall(task, meta) {
  task.modelCalls.push({ ...meta, mock: false });
  if (task.modelCalls.length > 100) task.modelCalls = task.modelCalls.slice(-100);
  for (const warning of meta.warnings || []) {
    audit(task, 'token_budget_expanded', warning);
    if (task.job) {
      task.job.warnings = task.job.warnings || [];
      task.job.warnings.push(warning);
    }
  }
}

function recordMockCall(task, purpose, promptVersion, status = 'ok', errorCode = null) {
  task.modelCalls.push({
    callId: `mock_${Date.now().toString(36)}`,
    purpose,
    promptVersion,
    model: 'mock',
    maxTokens: null,
    initialMaxTokens: null,
    tokenExpanded: false,
    warnings: [],
    finishReason: null,
    reasoningTokens: 0,
    tokensIn: 0,
    tokensOut: 0,
    costEstimate: 0,
    durationMs: 0,
    status,
    errorCode,
    attempts: 1,
    mock: true,
    at: nowIso(),
  });
  if (task.modelCalls.length > 100) task.modelCalls = task.modelCalls.slice(-100);
}

function checkToken(token, deadline) {
  if (token.cancelled || token.controller.signal.aborted) {
    throw new AppError(499, 'JOB_CANCELLED', '任务已取消。');
  }
  if (deadline && Date.now() > deadline) {
    throw new AppError(504, 'JOB_TIMEOUT', '任务超过 10 分钟硬超时，已停止。');
  }
}

function setPaperFailure(task, paper, code, stage, title, reason, detail, suggestion, retryable = true) {
  paper.parseStatus = 'failed';
  paper.confirmed = false;
  paper.fail = { code, stage, title, reason, detail, suggestion, retryable };
  pushError(task, stage, { code, message: reason, retryable });
}

// ---------------------------------------------------------------------------
// 端点处理器（返回值即旧 sendJson 的响应体）
// ---------------------------------------------------------------------------

async function createTaskHandler(body = {}) {
  const field = sanitizeText(cleanHtml(body.field), 200);
  if (body.goal != null && !['开题', '综述', '选题探索'].includes(body.goal)) {
    throw new AppError(400, 'INVALID_GOAL', '分析目标只能是 开题 / 综述 / 选题探索。');
  }
  if (body.mode != null && !['fast', 'review'].includes(body.mode)) {
    throw new AppError(400, 'INVALID_MODE', '模式只能是 fast 或 review。');
  }
  const wantedScenario = body.mockScenario;
  if (wantedScenario && wantedScenario !== 'normal' && !isMockEnv()) {
    throw new AppError(400, 'MOCK_ONLY', '模拟场景仅在 Mock 模式（?mock=1）下可用。');
  }
  const task = createTaskObject({
    field,
    goal: body.goal || '开题',
    mode: body.mode || 'fast',
    mockScenario: isMockEnv() ? wantedScenario || 'normal' : 'normal',
  });
  if (body.demo === true) {
    const seeds = demoPaperSeeds();
    for (const seed of seeds) {
      await savePaperText(task.id, seed.paper.id, seed.text);
    }
    task.papers = seeds.map((s) => ({ ...s.paper, confirmed: task.mode === 'fast' }));
    task.status = 'parse_confirm';
    audit(task, 'demo_loaded', `${seeds.length} papers`);
  } else {
    task.status = 'draft';
  }
  audit(task, 'task_created', task.field || '(no field)');
  await saveTask(task);
  return { task: publicTask(task) };
}

async function getTaskHandler(taskId) {
  const task = await loadTask(taskId);
  return { task: publicTask(task) };
}

async function deleteTaskHandler(taskId) {
  const result = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    await deleteTask(taskId);
    return { ok: true, deletedTask: taskId };
  });
  return result;
}

async function cancelJobHandler(taskId) {
  const task = await loadTask(taskId);
  const token = runningJobs.get(taskId);
  if (!token || task.job?.status !== 'running') {
    throw new AppError(409, 'NO_ACTIVE_JOB', '当前没有正在运行的后台任务。');
  }
  token.cancelled = true;
  token.controller.abort();
  audit(task, 'job_cancel_requested', task.job.kind);
  return { cancelRequested: true, jobKind: task.job.kind };
}

async function clearAllHandler(body = {}) {
  if (body.confirm !== 'DELETE_ALL_LOCAL_DATA') {
    throw new AppError(400, 'CONFIRM_REQUIRED', '需要二次确认：confirm 必须为 DELETE_ALL_LOCAL_DATA。');
  }
  const tokens = [...runningJobs.values()];
  for (const token of tokens) {
    token.cancelled = true;
    token.deletedByClear = true;
    if (token.task) token.task.deletedByClear = true;
    token.controller.abort();
  }
  if (tokens.length) {
    await Promise.race([
      Promise.allSettled(tokens.map((t) => t.done).filter(Boolean)),
      sleep(3000),
    ]);
  }
  const result = await clearAll();
  clearSearchCache();
  return { ok: true, ...result };
}

async function patchTaskHandler(taskId, body = {}) {
  const result = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    let changed = false;
    if (body.mode != null) {
      if (!['fast', 'review'].includes(body.mode)) throw new AppError(400, 'INVALID_MODE', '模式只能是 fast 或 review。');
      if (body.mode !== task.mode) {
        task.mode = body.mode;
        registerPaperChange(task, 'mode_changed');
        if (task.gapsInputVersion === null && task.status === 'importing') task.status = 'parse_confirm';
        for (const p of task.papers) {
          if (p.parseStatus === 'failed') continue;
          const f = p.fields || {};
          const complete = ['researchQuestion', 'method', 'conclusion', 'limitation']
            .every((k) => f[k] && f[k] !== '未报告');
          p.confirmed = task.mode === 'fast' && p.confidence === 'high' && complete && !(p.anomalies || []).length;
        }
        audit(task, 'mode_changed', task.mode);
        changed = true;
      }
    }
    if (body.webEnabled != null) {
      task.webEnabled = Boolean(body.webEnabled);
      audit(task, 'web_toggled', String(task.webEnabled));
      changed = true;
    }
    if (body.selectedGapIds != null) {
      if (!Array.isArray(body.selectedGapIds)) throw new AppError(400, 'INVALID_SELECTION', 'selectedGapIds 必须是数组。');
      const ids = [...new Set(body.selectedGapIds.map(String))].slice(0, 5);
      const valid = ids.filter((id) => task.gaps.some((g) => g.id === id && isGapSelectable(g)));
      if (valid.length !== ids.length) throw new AppError(400, 'INVALID_SELECTION', '只能选择已校验且非低置信的缺口，最多 5 条。');
      task.selectedGapIds = valid;
      task.completed = false;
      const newSignature = signature(valid);
      if (task.topics.length) {
        if (task.topicsSelectionSignature !== newSignature) {
          archiveResults(task, 'gap_selection_changed');
          task.topics = [];
          task.topicsInputVersion = null;
          task.topicsSelectionSignature = null;
          task.reportMeta = null;
          task.includedTopicIds = [];
          task.reviewedTopicIds = [];
          task.followups = {};
        }
      } else if (task.reportMeta) {
        task.reportMeta = null;
        task.includedTopicIds = [];
      }
      audit(task, 'gaps_selected', valid.join(','));
      changed = true;
    }
    if (body.reviewedGapIds != null) {
      if (!Array.isArray(body.reviewedGapIds)) throw new AppError(400, 'INVALID_SELECTION', 'reviewedGapIds 必须是数组。');
      const allowed = new Set(task.gaps.map((g) => g.id));
      task.reviewedGapIds = [...new Set(body.reviewedGapIds.map(String))].filter((id) => allowed.has(id));
      task.completed = false;
      audit(task, 'gaps_reviewed', task.reviewedGapIds.join(','));
      changed = true;
    }
    if (body.reviewedTopicIds != null) {
      if (!Array.isArray(body.reviewedTopicIds)) throw new AppError(400, 'INVALID_SELECTION', 'reviewedTopicIds 必须是数组。');
      const allowed = new Set(task.topics.map((t) => t.id));
      task.reviewedTopicIds = [...new Set(body.reviewedTopicIds.map(String))].filter((id) => allowed.has(id));
      task.completed = false;
      audit(task, 'topics_reviewed', task.reviewedTopicIds.join(','));
      changed = true;
    }
    if (body.includedTopicIds != null) {
      if (!Array.isArray(body.includedTopicIds)) throw new AppError(400, 'INVALID_SELECTION', 'includedTopicIds 必须是数组。');
      const allowed = new Set(task.topics.map((t) => t.id));
      const ids = [...new Set(body.includedTopicIds.map(String))].filter((id) => allowed.has(id));
      task.includedTopicIds = ids;
      task.completed = false;
      if (task.reportMeta) {
        task.reportMeta.inputHash = await computeInputHash(task, ids);
      }
      audit(task, 'topics_included', ids.join(','));
      changed = true;
    }
    if (body.status != null) {
      if (body.status !== 'completed') throw new AppError(400, 'INVALID_STATUS', '仅支持将状态置为 completed。');
      if (!isReportReady(task)) throw new AppError(409, 'REPORT_NOT_READY', '报告尚未就绪或结果已过期，无法完成任务。');
      task.completed = true;
      task.status = 'completed';
      audit(task, 'task_completed', task.id);
      changed = true;
    }
    if (!changed) throw new AppError(400, 'NO_CHANGES', '没有可更新的字段。');
    await saveTask(task);
    return publicTask(task);
  });
  return { task: result };
}

async function configureKeyHandler(body = {}) {
  const apiKey = String(body.apiKey || '').trim();
  if (!apiKey) throw new AppError(400, 'KEY_INVALID_FORMAT', 'API Key 不能为空。');

  const presets = getProviderPresets();
  const current = getProviderInfo(llmCfg());
  const requestedProvider = body.provider == null || body.provider === ''
    ? current.id
    : String(body.provider).trim().toLowerCase();
  if (!['mimo', 'deepseek', 'openai', 'anthropic', 'custom'].includes(requestedProvider)) {
    throw new AppError(400, 'INVALID_PROVIDER', 'provider 仅支持 mimo / deepseek / openai / anthropic / custom。');
  }
  const preset = presets.find((p) => p.id === requestedProvider);
  const baseUrl = resolveConfiguredBaseUrl(body.baseUrl, preset, requestedProvider);

  const model = (body.model != null
    ? String(body.model)
    : String(requestedProvider === current.id ? current.model : preset.model || ''))
    .trim().slice(0, 120);
  if (!model) {
    throw new AppError(400, 'MODEL_REQUIRED', `${preset.label} 需要提供 model；请填写模型 ID 或使用预设默认值。`);
  }
  if (hasControlChars(model)) throw new AppError(400, 'INVALID_MODEL', 'model 不得包含换行或控制字符。');
  let fastModel = body.fastModel != null
    ? String(body.fastModel).trim().slice(0, 120)
    : String(requestedProvider === current.id ? current.fastModel : preset.fastModel || '').trim().slice(0, 120);
  if (!fastModel) fastModel = model;
  if (hasControlChars(fastModel)) throw new AppError(400, 'INVALID_MODEL', 'fastModel 不得包含换行或控制字符。');

  let jsonMode;
  if (requestedProvider === 'anthropic') {
    jsonMode = false;
  } else if (body.jsonMode != null) {
    jsonMode = parseJsonModeInput(body.jsonMode);
    if (jsonMode == null) throw new AppError(400, 'INVALID_JSON_MODE', 'jsonMode 仅支持 true/false 或 1/0。');
  } else {
    jsonMode = requestedProvider === current.id ? current.jsonMode !== false : true;
  }

  const verified = await verifyKey({ provider: requestedProvider, baseUrl, key: apiKey, model });
  mockMode = false; // 等价旧 process.env.MVP_MOCK = '0'
  setSessionLlm({
    provider: requestedProvider,
    baseUrl,
    model,
    fastModel,
    jsonMode,
    apiKey,
  });
  return {
    ok: true,
    keyConfigured: true,
    keyMasked: maskKey(apiKey),
    keySource: 'session',
    mode: 'real',
    model,
    fastModel,
    provider: { id: requestedProvider, label: preset.label },
    baseUrl,
    jsonMode,
    availableModels: (verified.models || []).slice(0, 20),
    message: 'Key 已在本次浏览器会话启用并通过连通测试；仅保存在浏览器 sessionStorage，关闭标签页即清除。',
  };
}

async function uploadPdfHandler(taskId, payload = {}) {
  const file = payload.file;
  const force = payload.force === true;
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new AppError(400, 'FILE_REQUIRED', '未收到 PDF 文件（字段名应为 file）。');
  }
  const filename = String(file.name || '');
  if (!filename.toLowerCase().endsWith('.pdf')) {
    throw new AppError(415, 'PDF_ONLY', '仅支持 .pdf 文件；扩展名伪装或非 PDF 文件会被拒绝。');
  }
  if (file.type && !/pdf|octet-stream/i.test(file.type)) {
    throw new AppError(415, 'PDF_ONLY', '文件 MIME 类型不是 PDF。');
  }
  const fileData = new Uint8Array(await file.arrayBuffer());
  if (!fileData.length) throw new AppError(400, 'EMPTY_FILE', '上传的文件为 0 字节，无法解析。');
  if (fileData.length > DEFAULT_LIMITS.maxPaperBytes) {
    throw new AppError(413, 'FILE_TOO_LARGE', '单篇 PDF 不得超过 30MB。');
  }
  const headLimit = Math.min(fileData.length, 1024);
  let hasMagic = false;
  for (let i = 0; i + 5 <= headLimit; i += 1) {
    if (fileData[i] === 0x25 && fileData[i + 1] === 0x50 && fileData[i + 2] === 0x44
      && fileData[i + 3] === 0x46 && fileData[i + 4] === 0x2d) { hasMagic = true; break; }
  }
  if (!hasMagic) {
    throw new AppError(400, 'NOT_PDF', '文件头缺少 PDF 标识，可能是伪装文件或已损坏。');
  }
  const hash = await sha256Hex(fileData);
  const displayName = sanitizeFileName(filename);
  const created = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    if (task.papers.length >= MAX_PAPERS) {
      throw new AppError(409, 'LIMIT_REACHED', `最多 ${MAX_PAPERS} 篇文献（当前 ${task.papers.length} 篇）；请在文献清单中先剔除不需要的文件。`);
    }
    const total = task.papers.reduce((n, p) => n + Number(p.size || 0), 0);
    if (total + fileData.length > DEFAULT_LIMITS.maxTotalBytes) {
      throw new AppError(413, 'TOTAL_TOO_LARGE', '总上传量将超过 200MB，已拒绝。');
    }
    const duplicate = task.papers.find((p) => p.fileHash === hash && p.sourceType === 'pdf');
    if (duplicate && !force) {
      throw new AppError(409, 'DUPLICATE_FILE', '相同文件已在上传列表中。', {
        existingPaperId: duplicate.id, title: duplicate.title, confirmable: true,
      });
    }
    const paper = {
      id: newId('p'),
      sourceType: 'pdf',
      name: displayName,
      size: fileData.length,
      doi: '',
      arxivId: '',
      title: displayName.replace(/\.pdf$/i, '') || '未命名 PDF',
      titleFromContent: false,
      authors: '未报告',
      year: '未报告',
      venue: 'PDF 上传',
      abstract: '',
      lang: detectLanguage(displayName),
      parseStatus: 'pending',
      fail: null,
      confidence: 'low',
      fields: { researchQuestion: '未报告', method: '未报告', conclusion: '未报告', limitation: '未报告' },
      fieldConfidence: {},
      fieldQuotes: [],
      confirmed: false,
      isDemo: false,
      mock: false,
      origin: 'user',
      anomalies: [],
      textStats: null,
      fileHash: hash,
      addedAt: nowIso(),
    };
    await savePdf(task.id, paper.id, fileData);
    task.papers.push(paper);
    registerPaperChange(task, 'pdf_added');
    audit(task, 'paper_added', `${paper.id}:pdf`);
    await saveTask(task);
    return { task: publicTask(task), paperId: paper.id };
  });
  return created;
}

async function addUrlPaperHandler(taskId, body = {}) {
  const locator = parseLocator(body.url);
  const force = body.force === true;
  const prelim = await loadTask(taskId);
  if (!force && locator.kind === 'doi') {
    const dup = prelim.papers.find((p) => p.doi && p.doi.toLowerCase() === locator.doi.toLowerCase());
    if (dup) throw new AppError(409, 'DUPLICATE_DOI', '该 DOI 已在文献列表中。', { existingPaperId: dup.id, title: dup.title, confirmable: true });
  }
  if (!force && locator.kind === 'arxiv') {
    const dup = prelim.papers.find((p) => p.arxivId && p.arxivId.toLowerCase() === locator.arxivId.toLowerCase());
    if (dup) throw new AppError(409, 'DUPLICATE_ARXIV', '该 arXiv 编号已在文献列表中。', { existingPaperId: dup.id, title: dup.title, confirmable: true });
  }
  let meta;
  try {
    meta = isMockEnv()
      ? (locator.kind === 'doi' ? mockDoiMetadata(locator.doi) : mockArxivMetadata(locator.arxivId))
      : (locator.kind === 'doi' ? await getDoiMetadata(locator.doi) : await getArxivMetadata(locator.arxivId));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'METADATA_FAILED', `元数据抓取失败：${err.message}`, { hint: '可改用粘贴题目+摘要。' });
  }
  const title = sanitizeText(cleanHtml(meta.title || ''), 300);
  if (!title) {
    throw new AppError(502, 'METADATA_EMPTY', '未获取到题名；可改用粘贴题目+摘要。', meta.hint ? { hint: meta.hint } : null);
  }
  const abstract = sanitizeText(cleanHtml(meta.abstract || ''), 4000);
  const created = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    if (task.papers.length >= MAX_PAPERS) throw new AppError(409, 'LIMIT_REACHED', `最多 ${MAX_PAPERS} 篇文献（当前 ${task.papers.length} 篇）。`);
    const dupeTitle = findDuplicateTitle(task, title);
    if (dupeTitle && !force) {
      throw new AppError(409, 'DUPLICATE_TITLE', '文献列表中已有高度相似的题目，请确认是否重复。', {
        existingPaperId: dupeTitle.paper.id, title: dupeTitle.paper.title, similarity: Number(dupeTitle.sim.toFixed(3)), confirmable: true,
      });
    }
    const paper = {
      id: newId('p'),
      sourceType: 'doi',
      name: '',
      size: 0,
      doi: locator.kind === 'doi' ? locator.doi : '',
      arxivId: locator.kind === 'arxiv' ? locator.arxivId : '',
      title,
      titleFromContent: true,
      authors: sanitizeText(meta.authors || '未报告', 300) || '未报告',
      year: String(meta.year || '').match(/\b(19|20)\d{2}\b/)?.[0] || '未报告',
      venue: sanitizeText(meta.venue || (locator.kind === 'arxiv' ? 'arXiv' : 'DOI 元数据'), 300) || '未报告',
      abstract,
      lang: detectLanguage(`${title} ${abstract}`),
      parseStatus: 'pending',
      fail: null,
      confidence: 'low',
      fields: { researchQuestion: '未报告', method: '未报告', conclusion: '未报告', limitation: '未报告' },
      fieldConfidence: {},
      fieldQuotes: [],
      confirmed: false,
      isDemo: false,
      mock: Boolean(meta.mock),
      origin: 'user',
      anomalies: [],
      textStats: null,
      addedAt: nowIso(),
    };
    if (abstract) await savePaperText(task.id, paper.id, paperTextFromPlain(abstract, 'doi', 'abstract'));
    task.papers.push(paper);
    registerPaperChange(task, 'url_added');
    audit(task, 'paper_added', `${paper.id}:${locator.kind}`);
    await saveTask(task);
    return { task: publicTask(task), paperId: paper.id, warning: abstract ? null : '未获取到摘要；请在解析确认页补充摘要后再解析，或剔除该文献。' };
  });
  return created;
}

async function addPastePaperHandler(taskId, body = {}) {
  const title = sanitizeText(cleanHtml(body.title), 300);
  const rawAbstract = cleanHtml(body.abstract);
  const force = body.force === true;
  const tLen = charLength(title);
  const rawLen = charLength(rawAbstract);
  if (tLen < 5) throw new AppError(400, 'TITLE_TOO_SHORT', '题目至少 5 个字。');
  if (rawLen < 100) throw new AppError(400, 'ABSTRACT_TOO_SHORT', `摘要至少 100 字（当前 ${rawLen} 字）。`);
  if (rawLen > 2000) throw new AppError(400, 'ABSTRACT_TOO_LONG', `摘要不得超过 2000 字（当前 ${rawLen} 字）。`);
  const abstract = sanitizeText(rawAbstract, 2000);
  const aLen = charLength(abstract);
  if (aLen < 100) throw new AppError(400, 'ABSTRACT_TOO_SHORT', `清洗后的摘要不足 100 字（当前 ${aLen} 字）。`);
  const created = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    if (task.papers.length >= MAX_PAPERS) throw new AppError(409, 'LIMIT_REACHED', `最多 ${MAX_PAPERS} 篇文献（当前 ${task.papers.length} 篇）。`);
    const dup = findDuplicateTitle(task, title);
    if (dup && !force) {
      throw new AppError(409, 'DUPLICATE_TITLE', '相同或高度相似的题目已在列表中，请确认后强制添加或修改题目。', {
        existingPaperId: dup.paper.id, title: dup.paper.title, similarity: Number(dup.sim.toFixed(3)), confirmable: true,
      });
    }
    const paper = {
      id: newId('p'),
      sourceType: 'paste',
      name: '',
      size: 0,
      doi: '',
      arxivId: '',
      title,
      titleFromContent: true,
      authors: '未报告',
      year: '未报告',
      venue: '手动粘贴',
      abstract,
      lang: detectLanguage(`${title} ${abstract}`),
      parseStatus: 'pending',
      fail: null,
      confidence: 'low',
      fields: { researchQuestion: '未报告', method: '未报告', conclusion: '未报告', limitation: '未报告' },
      fieldConfidence: {},
      fieldQuotes: [],
      confirmed: false,
      isDemo: false,
      mock: false,
      origin: 'user',
      anomalies: [],
      textStats: { chars: abstract.length, pages: 0 },
      addedAt: nowIso(),
    };
    await savePaperText(task.id, paper.id, paperTextFromPlain(abstract, 'paste', 'abstract'));
    task.papers.push(paper);
    registerPaperChange(task, 'paste_added');
    audit(task, 'paper_added', `${paper.id}:paste`);
    await saveTask(task);
    return { task: publicTask(task), paperId: paper.id };
  });
  return created;
}

async function patchPaperHandler(taskId, paperId, body = {}) {
  const result = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    const paper = task.papers.find((p) => p.id === paperId);
    if (!paper) throw new AppError(404, 'PAPER_NOT_FOUND', '文献不存在。');
    let dataChanged = false;
    let onlyConfirm = false;
    if (body.title != null) {
      const title = sanitizeText(cleanHtml(body.title), 300);
      if (!title) throw new AppError(400, 'INVALID_TITLE', '题目不能为空。');
      if (title !== paper.title) { paper.title = title; paper.titleFromContent = true; dataChanged = true; }
    }
    for (const key of ['authors', 'year', 'venue']) {
      if (body[key] != null) {
        const value = sanitizeText(cleanHtml(body[key]), 300) || '未报告';
        if (value !== paper[key]) { paper[key] = value; dataChanged = true; }
      }
    }
    if (body.abstract != null) {
      const abstract = sanitizeText(cleanHtml(body.abstract), 4000);
      const len = charLength(abstract);
      if (paper.sourceType === 'paste') {
        if (len < 100) throw new AppError(400, 'ABSTRACT_TOO_SHORT', '粘贴文献摘要不得少于 100 字。');
        if (len > 2000) throw new AppError(400, 'ABSTRACT_TOO_LONG', '摘要不得超过 2000 字。');
      } else if (len > 4000) {
        throw new AppError(400, 'ABSTRACT_TOO_LONG', '摘要不得超过 4000 字。');
      }
      if (abstract !== (paper.abstract || '')) {
        paper.abstract = abstract;
        paper.lang = detectLanguage(abstract);
        paper.confirmed = false;
        paper.fieldQuotes = [];
        paper.fail = null;
        if (paper.sourceType !== 'pdf') {
          await savePaperText(task.id, paper.id, paperTextFromPlain(abstract, paper.sourceType, 'abstract'));
          paper.parseStatus = 'pending';
          paper.textStats = { chars: abstract.length, pages: 0 };
        }
        dataChanged = true;
      }
    }
    if (body.fields && typeof body.fields === 'object') {
      const map = {
        researchQuestion: 'researchQuestion', method: 'method',
        conclusion: 'conclusion', limitation: 'limitation',
      };
      paper.fields = paper.fields || {};
      for (const [k, target] of Object.entries(map)) {
        if (body.fields[k] == null) continue;
        const value = sanitizeText(cleanHtml(body.fields[k]), 2000) || '未报告';
        if (value !== paper.fields[target]) {
          paper.fields[target] = value;
          paper.fieldConfidence = paper.fieldConfidence || {};
          paper.fieldConfidence[target] = 'high';
          dataChanged = true;
        }
      }
      if (dataChanged && paper.parseStatus === 'failed') {
        paper.parseStatus = 'parsed';
        paper.fail = null;
      }
      if (dataChanged) paper.confirmed = true;
    }
    if (body.confirmed != null) {
      paper.confirmed = Boolean(body.confirmed);
      onlyConfirm = !dataChanged;
    }
    if (!dataChanged && !onlyConfirm) throw new AppError(400, 'NO_CHANGES', '没有可更新的字段。');
    if (dataChanged) {
      registerPaperChange(task, 'paper_edited');
      audit(task, 'paper_edited', paper.id);
    }
    await saveTask(task);
    return { task: publicTask(task) };
  });
  return result;
}

async function deletePaperHandler(taskId, paperId) {
  const result = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    const paper = task.papers.find((p) => p.id === paperId);
    if (!paper) throw new AppError(404, 'PAPER_NOT_FOUND', '文献不存在。');
    await deletePaperFiles(task.id, paper.id);
    task.papers = task.papers.filter((p) => p.id !== paperId);
    registerPaperChange(task, 'paper_removed');
    audit(task, 'paper_removed', paperId);
    await saveTask(task);
    return { task: publicTask(task) };
  });
  return result;
}

async function parseHandler(taskId, body = {}) {
  const response = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    let targets;
    if (Array.isArray(body.paperIds)) {
      const ids = [...new Set(body.paperIds.map(String))];
      targets = task.papers.filter((p) => ids.includes(p.id));
      if (targets.length !== ids.length) throw new AppError(400, 'INVALID_PAPER', '包含不属于该任务的文献。');
    } else {
      targets = task.papers.filter((p) => p.parseStatus === 'pending' || p.parseStatus === 'parsing');
    }
    if (body.force !== true) targets = targets.filter((p) => !(p.isDemo && p.parseStatus === 'parsed'));
    if (!targets.length) return { started: false, task: publicTask(task), message: '没有待解析的文献。' };
    if (llmMode() === 'unconfigured') {
      throw new AppError(503, 'KEY_MISSING', keyMissingMessage('进行字段抽取'));
    }
    if (task.gaps.length || task.topics.length || task.reportMeta || task.insufficient) {
      bumpInputVersion(task, 'reparse');
    }
    const eta = isMockEnv() ? Math.max(2, targets.length * 1) : Math.max(10, targets.length * 20);
    await startJob(task, 'parse', ['文本提取', '字段抽取', '完成'], targets.length, eta,
      (token, deadline) => parseWorker(task, token, deadline, targets, body.force === true));
    return { started: true, task: publicTask(task) };
  });
  return response;
}

async function supplementSearchHandler(taskId, body = {}) {
  const query = sanitizeText(cleanHtml(body.query), 200);
  if (query.length < 2) throw new AppError(400, 'INVALID_QUERY', '检索关键词至少 2 个字符。');
  const task = await loadTask(taskId);
  assertNotBusy(task);
  if (!task.webEnabled) throw new AppError(400, 'WEB_DISABLED', '联网补充默认关闭；请先开启开关。');
  let data;
  try {
    data = isMockEnv() ? mockSearch() : await searchSupplement(query);
    data = { ...data, query };
  } catch (err) {
    const message = err instanceof AppError ? err.message : String(err.message || err);
    await withTaskLock(taskId, async () => {
      const t = await loadTask(taskId);
      t.supplement = { query, results: [], sources: [], errors: [message], at: nowIso(), error: message };
      audit(t, 'supplement_search_failed', message.slice(0, 200));
      await saveTask(t);
    });
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'SEARCH_FAILED', `联网补充检索失败：${message}`, { hint: '可跳过联网补充，不影响主流程。' });
  }
  const saved = await withTaskLock(taskId, async () => {
    const t = await loadTask(taskId);
    assertNotBusy(t);
    t.supplement = {
      query: data.query || query,
      results: data.results || [],
      sources: data.sources || [],
      errors: data.errors || [],
      at: nowIso(),
      error: null,
    };
    audit(t, 'supplement_search', query);
    await saveTask(t);
    return publicTask(t);
  });
  return {
    task: saved,
    results: data.results || [],
    sources: data.sources || [],
    errors: data.errors || [],
    mock: isMockEnv(),
  };
}

async function supplementAddHandler(taskId, body = {}) {
  if (!Array.isArray(body.candidateIds) || !body.candidateIds.length) {
    throw new AppError(400, 'INVALID_SELECTION', '请至少勾选 1 条检索结果。');
  }
  const ids = [...new Set(body.candidateIds.map(String))];
  const result = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    if (!task.webEnabled) throw new AppError(400, 'WEB_DISABLED', '联网补充已关闭。');
    const candidates = task.supplement?.results || [];
    const selected = candidates.filter((c) => ids.includes(c.id));
    if (!selected.length) throw new AppError(400, 'INVALID_SELECTION', '勾选结果已失效，请重新检索。');
    const capacity = MAX_PAPERS - task.papers.length;
    if (capacity <= 0) throw new AppError(409, 'LIMIT_REACHED', `已达 ${MAX_PAPERS} 篇上限，无法再加入补充文献。`);
    if (selected.length > capacity) throw new AppError(409, 'CAPACITY_EXCEEDED', `最多还能加入 ${capacity} 篇；请减少勾选。`);
    const added = [];
    const skipped = [];
    for (const c of selected) {
      const title = sanitizeText(cleanHtml(c.title), 300);
      if (!title) { skipped.push({ id: c.id, reason: '缺题名' }); continue; }
      if (task.papers.some((p) => p.doi && c.doi && p.doi.toLowerCase() === String(c.doi).toLowerCase())) {
        skipped.push({ id: c.id, reason: 'DOI 已在列表中' });
        continue;
      }
      if (findDuplicateTitle(task, title)) {
        skipped.push({ id: c.id, reason: '题目高度相似' });
        continue;
      }
      const abstract = sanitizeText(cleanHtml(c.abstract || ''), 4000);
      if (abstract.length < 50) { skipped.push({ id: c.id, reason: '无可用摘要' }); continue; }
      const paper = {
        id: newId('p'),
        sourceType: 'web',
        name: '',
        size: 0,
        doi: String(c.doi || '').slice(0, 200),
        arxivId: '',
        title,
        titleFromContent: true,
        authors: sanitizeText(c.authors || '未报告', 300) || '未报告',
        year: String(c.year || '').match(/\b(19|20)\d{2}\b/)?.[0] || '未报告',
        venue: sanitizeText(c.venue || c.source || '开放学术库', 300) || '未报告',
        abstract,
        lang: detectLanguage(`${title} ${abstract}`),
        parseStatus: 'pending',
        fail: null,
        confidence: 'low',
        fields: { researchQuestion: '未报告', method: '未报告', conclusion: '未报告', limitation: '未报告' },
        fieldConfidence: {},
        fieldQuotes: [],
        confirmed: false,
        isDemo: false,
        mock: Boolean(c.mock),
        origin: 'supplement',
        anomalies: [],
        textStats: { chars: abstract.length, pages: 0 },
        addedAt: nowIso(),
      };
      await savePaperText(task.id, paper.id, paperTextFromPlain(abstract, 'web', 'abstract'));
      task.papers.push(paper);
      added.push(paper.id);
      const candidate = task.supplement.results.find((x) => x.id === c.id);
      if (candidate) candidate.added = true;
    }
    if (!added.length) throw new AppError(409, 'NO_ADDED', '勾选的文献均因重复或无摘要未加入。', { skipped });
    registerPaperChange(task, 'supplement_added');
    audit(task, 'supplement_added', `${added.length} papers`);
    await saveTask(task);
    return { task: publicTask(task), addedPaperIds: added, skipped };
  });
  return result;
}

async function analyzeHandler(taskId) {
  const response = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    if (llmMode() === 'unconfigured') {
      throw new AppError(503, 'KEY_MISSING', keyMissingMessage('进行缺口分析'));
    }
    const possible = task.papers.filter((p) => p.parseStatus !== 'failed');
    if (possible.length < MIN_PAPERS) {
      throw new AppError(400, 'MIN_PAPERS', `至少需要 ${MIN_PAPERS} 篇文献才能分析（当前可用 ${possible.length} 篇）。`);
    }
    if (possible.length > MAX_PAPERS) {
      throw new AppError(400, 'MAX_PAPERS', `最多 ${MAX_PAPERS} 篇文献。`);
    }
    if (task.mode === 'review') {
      const unconfirmed = task.papers.filter((p) => p.parseStatus === 'parsed' && !p.confirmed);
      if (unconfirmed.length) {
        throw new AppError(409, 'UNCONFIRMED_PAPERS', `审阅模式仍有 ${unconfirmed.length} 篇解析结果未确认；请在第 3 步逐项确认后再分析。`);
      }
    }
    const eta = isMockEnv() ? 3 : 30 + possible.length * 12;
    await startJob(task, 'analyze', ['文献对齐', '缺口识别', '证据校验', '结果整理'], possible.length, eta,
      (token, deadline) => analyzeWorker(task, token, deadline));
    return { task: publicTask(task) };
  });
  return response;
}

function buildMaterials(items, task) {
  const cue = /limitation|future research|lack|rarely|understud|scarce|little|insufficient|fragmented|no agreed|mixed|few studies|不足|局限|缺乏|尚缺|有待|稀缺|较少|横断面|非英语|冲突|矛盾|不一致/i;
  const materials = [];
  let total = 0;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const { paper, index } = items[itemIndex];
    const excerpts = [];
    if (paper.abstract && paper.sourceType !== 'pdf' && paper.sourceType !== 'demo') {
      excerpts.push({ page: null, paragraph: null, section: 'abstract', text: paper.abstract.slice(0, 1500) });
    }
    const units = index.units || [];
    const firstKind = units[0]?.kind;
    if (firstKind === 'page') {
      for (const unit of units) {
        for (const para of unit.paragraphs || []) {
          const text = String(para.text || '').trim();
          if (!text) continue;
          if (cue.test(text) || excerpts.length < 3) {
            excerpts.push({ page: unit.page, paragraph: para.index, section: null, text: text.slice(0, 1200) });
          }
          if (excerpts.length >= 9) break;
        }
        if (excerpts.length >= 9) break;
      }
    } else if (units[0]) {
      excerpts.push({ page: null, paragraph: 1, section: units[0].section, text: String(units[0].text || '').slice(0, 2200) });
    }
    if (!excerpts.length) {
      excerpts.push({ page: null, paragraph: null, section: 'text', text: String(index.orig || '').slice(0, 2000) });
    }
    const material = {
      paperId: paper.id,
      title: paper.title,
      authors: paper.authors,
      year: paper.year,
      sourceType: paper.sourceType,
      researchQuestion: paper.fields?.researchQuestion || '未报告',
      method: paper.fields?.method || '未报告',
      conclusion: paper.fields?.conclusion || '未报告',
      limitation: paper.fields?.limitation || '未报告',
      excerpts,
    };
    const size = JSON.stringify(material).length;
    if (total + size > DEFAULT_LIMITS.materialsMaxChars) {
      const omitted = items.length - itemIndex;
      task.job.warnings = task.job.warnings || [];
      task.job.omittedPapers = Math.max(Number(task.job.omittedPapers || 0), omitted);
      task.job.warnings.push(`上下文预算已满：${omitted} 篇文献未纳入缺口提示；证据仍只在已提供片段中核验。`);
      break;
    }
    total += size;
    materials.push(material);
  }
  return materials;
}

function cleanGaps(rawGaps, itemsMap) {
  const gaps = [];
  const failedQuotes = [];
  let rejectedEvidence = 0;
  let rejectedGaps = 0;
  const seenDesc = new Set();
  for (const g of rawGaps) {
    if (!g || typeof g !== 'object') { rejectedGaps += 1; continue; }
    const rule = GAP_TYPES.find(([t]) => t === g.type);
    if (!rule) { rejectedGaps += 1; continue; }
    const evidence = [];
    const seenQuotes = new Set();
    for (const e of Array.isArray(g.evidence) ? g.evidence : []) {
      const paperId = String(e?.paper_id || e?.paperId || '');
      const item = itemsMap.get(paperId);
      if (!item) { rejectedEvidence += 1; continue; }
      const located = verifyEvidence(item.index, e.quote);
      if (!located.verified) {
        rejectedEvidence += 1;
        failedQuotes.push({ paperId, quote: String(e.quote || '').slice(0, 300) });
        continue;
      }
      const key = `${paperId}:${located.quote}`;
      if (seenQuotes.has(key)) continue;
      seenQuotes.add(key);
      evidence.push({
        evidenceId: newId('e'),
        paperId,
        quote: located.quote,
        sourceType: located.sourceType,
        page: located.page,
        endPage: located.endPage,
        paragraph: located.paragraph,
        section: located.section,
        charStart: located.charStart,
        charEnd: located.charEnd,
        context: located.context,
        verified: true,
        verificationMethod: located.verificationMethod,
        createdAt: nowIso(),
      });
      if (evidence.length >= 3) break;
    }
    if (!evidence.length) { rejectedGaps += 1; continue; }
    const description = sanitizeText(g.description, 900);
    if (description.length < 10) { rejectedGaps += 1; continue; }
    const claim = normalizeGapClaim(g.claimType ?? g.claim_type, g.confidence);
    const claimType = claim.claimType;
    let confidence = claim.confidence;
    let confidenceReason = sanitizeText(g.confidenceReason || g.confidence_reason, 400) || '未提供依据';
    if (claim.inferenceCapped && !confidenceReason.includes('推断类缺口置信度上限为低')) {
      confidenceReason = `${confidenceReason}（推断类缺口置信度上限为低，PRD D-11）`.slice(0, 400);
    }
    const distinctPapers = new Set(evidence.map((e) => e.paperId)).size;
    if (confidence === 'high' && distinctPapers < 2) {
      confidence = 'medium';
      confidenceReason = `${confidenceReason}（仅单一来源，已降为中）`.slice(0, 400);
    }
    const descKey = description.replace(/\s+/g, '').toLowerCase();
    if (seenDesc.has(descKey)) { rejectedGaps += 1; continue; }
    seenDesc.add(descKey);
    const typeLabel = rule[1];
    gaps.push({
      id: newId('g'),
      type: rule[0],
      typeLabel,
      title: sanitizeText(g.title || `${typeLabel}：${description}`, 240),
      description,
      claimType,
      confidence,
      confidenceReason,
      status: 'verified',
      evidence,
    });
  }
  return { gaps, failedQuotes, rejectedEvidence, rejectedGaps };
}

function isGapSelectable(gap) {
  if (!gap) return false;
  return normalizeGapClaim(gap.claimType ?? gap.claim_type, gap.confidence).confidence !== 'low';
}

async function analyzeWorker(task, token, deadline) {
  task.job.warnings = [];
  task.job.omittedPapers = 0;
  await setJobStep(task, '文献对齐', 5);
  checkToken(token, deadline);
  const pending = task.papers.filter((p) => p.parseStatus === 'pending' || p.parseStatus === 'parsing');
  for (const paper of pending) {
    checkToken(token, deadline);
    const res = await parseOnePaper(task, paper, { force: false, token, deadline });
    audit(task, 'analysis_autoparse', `${paper.id}:${res.ok ? 'ok' : 'failed'}`);
    await saveTask(task);
  }
  checkToken(token, deadline);
  const usable = task.papers.filter((p) => p.parseStatus === 'parsed');
  if (usable.length < MIN_PAPERS) {
    throw new AppError(400, 'MIN_PAPERS', `至少需要 ${MIN_PAPERS} 篇解析成功的文献（当前 ${usable.length} 篇）。`);
  }
  if (task.mode === 'review') {
    const unconfirmed = usable.filter((p) => !p.confirmed);
    if (unconfirmed.length) {
      throw new AppError(409, 'UNCONFIRMED_PAPERS', `审阅模式仍有 ${unconfirmed.length} 篇解析结果未确认（可能来自本轮补充文献）；请回到第 3 步确认后重试。`);
    }
  }
  const items = [];
  const itemsMap = new Map();
  for (const paper of usable) {
    let textModel = await readPaperText(task.id, paper.id);
    if (!textModel) {
      const abstract = String(paper.abstract || '').trim();
      if (!abstract) continue;
      textModel = paperTextFromPlain(abstract, paper.sourceType, 'abstract');
      await savePaperText(task.id, paper.id, textModel);
    }
    const index = createEvidenceIndex(textModel);
    if (!index.norm) continue;
    const item = { paper, textModel, index };
    items.push(item);
    itemsMap.set(paper.id, item);
  }
  if (items.length < MIN_PAPERS) {
    throw new AppError(400, 'MIN_PAPERS', `至少需要 ${MIN_PAPERS} 篇有可核验文本的文献（当前 ${items.length} 篇）。`);
  }
  const extractionTruncatedPapers = items.filter((i) => extractInputChars(i.textModel) > EXTRACT_MAX_CHARS).length;
  if (extractionTruncatedPapers > 0) {
    task.job.warnings.push(`${extractionTruncatedPapers} 篇文献文本超过 ${EXTRACT_MAX_CHARS} 字符抽取窗口，按头 70%/尾 30% 抽取，中间内容未纳入；相关字段可能不完整。`);
  }
  await setJobStep(task, '缺口识别', 25);
  checkToken(token, deadline);
  let rawGaps = [];
  let checkedGaps = 0;
  let mockReason = '';
  if (isMockEnv()) {
    if (task.mockScenario === 'error') {
      recordMockCall(task, 'gaps', PROMPT_VERSIONS.gaps, 'failed', 'MODEL_ERROR');
      throw new AppError(503, 'MODEL_ERROR', 'Mock 场景：模拟模型服务 503，请重试。');
    }
    const generated = mockGaps({ items, scenario: task.mockScenario });
    rawGaps = generated.gaps;
    checkedGaps = generated.stats.checkedGaps;
    mockReason = generated.stats.reason || '';
    if (task.mockScenario === 'forged_quote' || task.mockScenario === 'evidence_fail') {
      task.job.warnings.push('Mock 场景：注入 1 条伪造引文（原文不存在的 quote），预期被逐字证据校验丢弃；该缺口不应输出。');
      audit(task, 'mock_forged_quote_injected', '1 forged quote; expected to be rejected');
    }
    recordMockCall(task, 'gaps', PROMPT_VERSIONS.gaps);
  } else {
    const materials = buildMaterials(items, task);
    const { data, meta } = await callJson(llmCfg(), buildGapMessages({ task, materials }), {
      purpose: 'gaps',
      promptVersion: PROMPT_VERSIONS.gaps,
      validate: validateGaps,
      maxTokens: getTokenBudgets().pro,
      temperature: 0.2,
      deadline,
      signal: token.controller.signal,
    });
    recordModelCall(task, meta);
    rawGaps = data.gaps;
    checkedGaps = rawGaps.length;
  }
  await setJobStep(task, '证据校验', 60);
  checkToken(token, deadline);
  let cleaned = cleanGaps(rawGaps, itemsMap);
  const stats = {
    checkedGaps,
    rejectedEvidence: cleaned.rejectedEvidence,
    rejectedGaps: cleaned.rejectedGaps,
    repairUsed: false,
    reason: mockReason,
  };
  if (!isMockEnv() && cleaned.failedQuotes.length) {
    try {
      checkToken(token, deadline);
      const materials = buildMaterials(items, task);
      const { data, meta } = await callJson(llmCfg(), buildGapRepairMessages({
        task,
        materials,
        previous: rawGaps,
        failedQuotes: cleaned.failedQuotes.map((f) => f.quote),
      }), {
        purpose: 'gaps_repair',
        promptVersion: PROMPT_VERSIONS.gaps,
        validate: validateGaps,
        maxTokens: getTokenBudgets().pro,
        temperature: 0.1,
        deadline,
        signal: token.controller.signal,
      });
      recordModelCall(task, meta);
      const second = cleanGaps(data.gaps, itemsMap);
      const score = (c) => c.gaps.length * 100 + c.gaps.reduce((n, g) => n + g.evidence.length, 0);
      if (score(second) >= score(cleaned)) {
        cleaned = second;
        stats.rejectedEvidence = second.rejectedEvidence;
        stats.rejectedGaps = second.rejectedGaps;
        stats.repairUsed = true;
      }
      task.job.warnings.push('证据逐字校验触发了一次重新抽取');
    } catch (err) {
      if (err?.meta) recordModelCall(task, err.meta);
      if (err.code === 'JOB_CANCELLED') throw err;
      task.job.warnings.push(`证据修复重试失败：${redact(err.message)}`);
    }
  }
  checkToken(token, deadline);
  await setJobStep(task, '结果整理', 85);
  const analysisHash = await computeAnalysisHash(task);
  const previousAnalysis = task.analysisInfo;
  task.analysisInfo = {
    inputHash: analysisHash,
    previousInputHash: previousAnalysis?.inputHash || null,
    sameInput: Boolean(previousAnalysis?.inputHash && previousAnalysis.inputHash === analysisHash),
    at: nowIso(),
    warnings: [...new Set(task.job.warnings || [])],
    omittedPapers: Number(task.job.omittedPapers || 0),
    extractionTruncatedPapers,
    inputTypes: classifyInputTypes(usable),
    inputVersion: task.inputVersion,
  };
  archiveResults(task, '重新分析');
  const rank = { high: 3, medium: 2, low: 1 };
  const finalGaps = cleaned.gaps.slice().sort((a, b) => (
    (rank[b.confidence] || 0) - (rank[a.confidence] || 0)
    || (b.evidence?.length || 0) - (a.evidence?.length || 0)
    || String(a.title).localeCompare(String(b.title), 'zh')
  ));
  if (!finalGaps.length) {
    task.gaps = [];
    task.gapsInputVersion = task.inputVersion;
    task.selectedGapIds = [];
    task.reviewedGapIds = [];
    task.topics = [];
    task.topicsInputVersion = null;
    task.topicsSelectionSignature = null;
    task.includedTopicIds = [];
    task.reviewedTopicIds = [];
    task.reportMeta = null;
    task.followups = {};
    task.gapFollowups = {};
    task.completed = false;
    task.gapStats = stats;
    task.insufficient = buildInsufficientReport({
      task,
      papers: usable,
      gapStats: stats,
      model: isMockEnv() ? 'mock' : getModel(llmCfg()),
      promptVersion: PROMPT_VERSIONS.insufficient,
      inputHash: await computeInputHash(task, []),
    });
    task.status = 'gaps_ready';
    task.job.summary = { gaps: 0, evidence: 0, insufficient: true, checkedGaps };
  } else {
    task.gaps = finalGaps;
    task.gapsInputVersion = task.inputVersion;
    task.gapStats = stats;
    const selectable = finalGaps.filter((g) => isGapSelectable(g));
    task.selectedGapIds = selectable.slice(0, 3).map((g) => g.id);
    task.reviewedGapIds = [];
    task.topics = [];
    task.topicsInputVersion = null;
    task.topicsSelectionSignature = null;
    task.includedTopicIds = [];
    task.reviewedTopicIds = [];
    task.reportMeta = null;
    task.insufficient = null;
    task.followups = {};
    task.gapFollowups = {};
    task.completed = false;
    task.status = 'gaps_ready';
    task.job.summary = {
      gaps: finalGaps.length,
      evidence: finalGaps.reduce((n, g) => n + g.evidence.length, 0),
      insufficient: false,
      checkedGaps,
    };
  }
  await saveTask(task);
}

async function topicsHandler(taskId) {
  const response = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    if (llmMode() === 'unconfigured') {
      throw new AppError(503, 'KEY_MISSING', keyMissingMessage('生成候选选题'));
    }
    if (task.gapsInputVersion !== task.inputVersion) {
      throw new AppError(409, 'STALE_GAPS', '文献或解析结果已变更，缺口结果已过期；请重新分析缺口。');
    }
    if (!task.gaps.length) {
      throw new AppError(409, 'NO_GAPS_USE_INSUFFICIENT', '没有通过证据校验的缺口；请查看证据不足分析报告。');
    }
    if (task.mode === 'review') {
      const unreviewed = task.gaps.filter((g) => !(task.reviewedGapIds || []).includes(g.id));
      if (unreviewed.length) {
        throw new AppError(409, 'UNREVIEWED_GAPS', `审阅模式仍有 ${unreviewed.length} 条缺口未逐项确认；请在第 5 步确认后再生成选题。`);
      }
    }
    const selected = task.gaps.filter((g) => task.selectedGapIds.includes(g.id) && isGapSelectable(g));
    if (!selected.length) throw new AppError(400, 'NO_GAPS_SELECTED', '请至少勾选 1 条非低置信缺口。');
    if (selected.length > 5) throw new AppError(400, 'TOO_MANY_GAPS', '最多勾选 5 条缺口。');
    const eta = isMockEnv() ? 2 : 25 + selected.length * 8;
    await startJob(task, 'topics', ['选题生成', '字段校验'], selected.length, eta,
      (token, deadline) => topicsWorker(task, token, deadline, selected));
    return { task: publicTask(task), count: selected.length };
  });
  return response;
}

function normalizeTopics(list, selectedGaps, task) {
  const gapMap = new Map(selectedGaps.filter(isGapSelectable).map((g) => [g.id, g]));
  const paperIds = new Set(task.papers.map((p) => p.id));
  const titles = new Set();
  const topics = [];
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const rawGapIds = t.gapIds || t.gap_ids || [];
    const gapIds = [...new Set(rawGapIds.map(String).filter((id) => gapMap.has(id)))];
    if (!gapIds.length) continue;
    const evidencePaperIds = new Set(
      gapIds.flatMap((id) => (gapMap.get(id)?.evidence || []).map((e) => e.paperId)),
    );
    const rawSupport = t.supportPaperIds || t.support_paper_ids || [];
    const support = [...new Set(rawSupport.map(String).filter((id) => paperIds.has(id) && evidencePaperIds.has(id)))]
      .slice(0, 4);
    if (!support.length) {
      support.push(...[...evidencePaperIds].filter((id) => paperIds.has(id)).slice(0, 4));
    }
    if (!support.length) continue;
    const title = sanitizeText(t.title, 240);
    const key = titleKey(title);
    if (title.length < 5 || !key || titles.has(key)) continue;
    const rq = sanitizeText(t.research_question || t.researchQuestion, 800);
    const innovation = sanitizeText(t.innovation, 800);
    const risks = sanitizeText(t.risks, 600);
    if (!rq || !innovation || !risks) continue;
    const f = t.feasibility || {};
    const feasibility = {
      data: sanitizeText(f.data || t.feasibilityData, 400) || '待评估',
      method: sanitizeText(f.method || t.feasibilityMethod, 400) || '待评估',
      duration: sanitizeText(f.duration || t.feasibilityDuration, 200) || '待评估',
    };
    titles.add(key);
    topics.push({
      id: newId('tp'),
      title,
      researchQuestion: rq,
      innovation,
      feasibility,
      risks,
      gapIds,
      supportPaperIds: support,
      claimType: 'inference',
      status: 'candidate',
    });
  }
  return topics;
}

async function topicsWorker(task, token, deadline, selected) {
  await setJobStep(task, '选题生成', 20);
  checkToken(token, deadline);
  let rawTopics;
  if (isMockEnv()) {
    rawTopics = mockTopics({ gaps: selected, papers: task.papers }).topics;
    recordMockCall(task, 'topics', PROMPT_VERSIONS.topics);
  } else {
    const { data, meta } = await callJson(llmCfg(), buildTopicsMessages({ task, gaps: selected, papers: task.papers }), {
      purpose: 'topics',
      promptVersion: PROMPT_VERSIONS.topics,
      validate: validateTopics,
      maxTokens: getTokenBudgets().pro,
      temperature: 0.3,
      deadline,
      signal: token.controller.signal,
    });
    recordModelCall(task, meta);
    rawTopics = data.topics;
  }
  await setJobStep(task, '字段校验', 70);
  checkToken(token, deadline);
  const normalized = normalizeTopics(rawTopics, selected, task);
  const min = selected.length >= 2 ? 3 : 1;
  const max = selected.length >= 2 ? 5 : 3;
  if (normalized.length < min) {
    throw new AppError(502, 'TOPIC_COUNT', `模型只生成了 ${normalized.length} 个有效选题，低于要求的 ${min} 个；请重试或调整缺口勾选。`);
  }
  const finalTopics = normalized.slice(0, max);
  archiveResults(task, '重新生成选题');
  task.selectedGapIds = selected.map((g) => g.id);
  task.topics = finalTopics;
  task.topicsInputVersion = task.inputVersion;
  task.topicsSelectionSignature = signature(task.selectedGapIds);
  task.includedTopicIds = finalTopics.map((t) => t.id);
  task.reviewedTopicIds = [];
  task.reportMeta = {
    reportId: newId('r'),
    createdAt: nowIso(),
    model: isMockEnv() ? 'mock' : getModel(llmCfg()),
    mode: llmMode(),
    promptVersion: `${PROMPT_VERSIONS.gaps} / ${PROMPT_VERSIONS.topics}`,
    params: { temperature: 0.3, maxTokens: getTokenBudgets().pro, gaps: PROMPT_VERSIONS.gaps, topics: PROMPT_VERSIONS.topics },
    inputHash: await computeInputHash(task, task.includedTopicIds),
  };
  task.followups = {};
  task.completed = false;
  task.status = 'topics_ready';
  task.job.summary = { topics: finalTopics.length, gapCount: selected.length };
  await saveTask(task);
}

async function followupHandler(taskId, body = {}) {
  const action = String(body.action || '');
  if (!['evidence', 'angle', 'feasibility', 'regenerate'].includes(action)) {
    throw new AppError(400, 'INVALID_ACTION', '仅支持 evidence / angle / feasibility / regenerate 四个预设动作。');
  }
  const gapId = String(body.gapId || '').trim();
  const topicId = String(body.topicId || '').trim();
  if ((gapId && topicId) || (!gapId && !topicId)) {
    throw new AppError(400, 'TARGET_REQUIRED', '必须且只能提供 gapId 或 topicId 之一。');
  }
  const targetType = gapId ? 'gap' : 'topic';
  const result = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    let topic;
    let gap;
    let state;
    let related;
    if (targetType === 'gap') {
      gap = task.gaps.find((g) => g.id === gapId);
      if (!gap) throw new AppError(404, 'GAP_NOT_FOUND', '缺口不存在。');
      if (!Array.isArray(gap.evidence) || !gap.evidence.length) {
        throw new AppError(409, 'GAP_NO_EVIDENCE', '该缺口没有已校验证据，按证据红线不能生成追问结论。');
      }
      related = [gap];
      topic = {
        title: gap.title,
        researchQuestion: gap.description,
        innovation: `围绕该${gap.typeLabel || gap.type}的候选研究方向；只能以该缺口的已校验证据为基础。`,
        feasibility: { data: '待评估', method: '待评估', duration: '待评估' },
        gapIds: [gap.id],
        supportPaperIds: [...new Set(gap.evidence.map((e) => e.paperId))],
      };
      if (!task.gapFollowups) task.gapFollowups = {};
      state = task.gapFollowups[gap.id] || { count: 0, results: {} };
    } else {
      topic = task.topics.find((t) => t.id === topicId);
      if (!topic) throw new AppError(404, 'TOPIC_NOT_FOUND', '选题不存在。');
      related = task.gaps.filter((g) => (topic.gapIds || []).includes(g.id));
      if (!task.followups) task.followups = {};
      state = task.followups[topic.id] || { count: 0, results: {} };
    }
    if (!state.results) state.results = {};
    const baseResponse = {
      targetType,
      gapId: gap?.id || null,
      topicId: targetType === 'topic' ? topic.id : null,
      action,
      count: Number(state.count || 0),
    };
    if (state.results[action]) {
      return { ...baseResponse, result: state.results[action], cached: true };
    }
    if (state.count >= 3) {
      throw new AppError(429, 'FOLLOWUP_LIMIT', `每个${targetType === 'gap' ? '缺口' : '选题'}最多 3 次受限追问（重复查看已生成结果不计数）。`);
    }
    let followup;
    if (action === 'evidence') {
      const evidence = related.flatMap((g) => g.evidence || []);
      const paperMap = new Map(task.papers.map((p) => [p.id, p]));
      followup = {
        summary: `本${targetType === 'gap' ? '缺口' : '选题'}关联 ${related.length} 条${targetType === 'gap' ? '证据来源' : '缺口'}、${evidence.length} 条已校验证据。`,
        points: evidence.slice(0, 5).map((e) => `“${String(e.quote).slice(0, 220)}” — ${paperMap.get(e.paperId)?.title || e.paperId}`),
        caveat: '证据逐字可核验，但缺口是否成立仍需人工判断。',
      };
    } else if (isMockEnv()) {
      recordMockCall(task, 'followup', PROMPT_VERSIONS.followup);
      followup = mockFollowup({ action, topic, gaps: related });
    } else {
      if (llmMode() === 'unconfigured') throw new AppError(503, 'KEY_MISSING', keyMissingMessage('生成追问结果'));
      try {
        const { data, meta } = await callJson(llmCfg(), buildFollowupMessages({ action, task, topic, gaps: related }), {
          purpose: `followup_${action}`,
          promptVersion: PROMPT_VERSIONS.followup,
          validate: (d) => validateFollowup(d, action),
          maxTokens: getTokenBudgets().followup,
          temperature: 0.4,
          deadline: Date.now() + 130000,
        });
        recordModelCall(task, meta);
        followup = data;
      } catch (err) {
        if (err?.meta) {
          recordModelCall(task, err.meta);
          await saveTask(task);
        }
        throw err;
      }
    }
    if (targetType === 'gap') {
      followup = {
        ...followup,
        gapId: gap.id,
        basisEvidence: gap.evidence.map((e) => ({
          evidenceId: e.evidenceId,
          paperId: e.paperId,
          quote: e.quote,
          location: evidenceLocationLabel(e),
          verified: Boolean(e.verified),
        })),
        evidencePolicy: '仅以该缺口已校验证据为依据；新增观点均为 AI 推断，需人工核对。',
      };
      task.gapFollowups[gap.id] = state;
    } else {
      task.followups[topic.id] = state;
    }
    state.results[action] = followup;
    state.count = (state.count || 0) + 1;
    audit(task, targetType === 'gap' ? 'gap_followup_generated' : 'followup_generated', `${gap?.id || topic.id}:${action}`);
    await saveTask(task);
    return {
      targetType,
      gapId: gap?.id || null,
      topicId: targetType === 'topic' ? topic.id : null,
      action,
      result: followup,
      cached: false,
      count: state.count,
    };
  });
  return result;
}

async function buildReportForTask(task) {
  if (task.job?.status === 'running') {
    throw new AppError(409, 'TASK_BUSY', '任务正在处理中，暂不能生成报告。');
  }
  if (task.gapsInputVersion !== task.inputVersion) {
    throw new AppError(409, 'STALE_GAPS', '文献或解析结果已变更，缺口结果已过期；请重新分析后再导出。');
  }
  if (task.gaps.length) {
    if (task.topicsInputVersion !== task.inputVersion) {
      throw new AppError(409, 'STALE_TOPICS', '缺口勾选或文献已变更，选题结果已过期；请重新生成选题。');
    }
    if (task.topicsSelectionSignature !== signature(task.selectedGapIds)) {
      throw new AppError(409, 'STALE_TOPICS', '缺口勾选已变更，选题结果已过期；请重新生成选题。');
    }
    const included = (task.includedTopicIds || []).filter((id) => task.topics.some((t) => t.id === id));
    if (!included.length) {
      throw new AppError(409, 'NO_TOPICS_INCLUDED', '请至少纳入 1 个候选选题后再生成报告。');
    }
    if (task.mode === 'review') {
      const unreviewedGaps = task.gaps.filter((g) => !(task.reviewedGapIds || []).includes(g.id));
      if (unreviewedGaps.length) {
        throw new AppError(409, 'UNREVIEWED_GAPS', `审阅模式仍有 ${unreviewedGaps.length} 条缺口未逐项确认。`);
      }
      const unreviewedTopics = included.filter((id) => !(task.reviewedTopicIds || []).includes(id));
      if (unreviewedTopics.length) {
        throw new AppError(409, 'UNREVIEWED_TOPICS', `审阅模式仍有 ${unreviewedTopics.length} 个纳入报告的选题未确认。`);
      }
    }
    if (!task.reportMeta) {
      task.reportMeta = {
        reportId: newId('r'),
        createdAt: nowIso(),
        model: isMockEnv() ? 'mock' : getModel(llmCfg()),
        mode: llmMode(),
        promptVersion: `${PROMPT_VERSIONS.gaps} / ${PROMPT_VERSIONS.topics}`,
        params: { temperature: 0.3, maxTokens: getTokenBudgets().pro, gaps: PROMPT_VERSIONS.gaps, topics: PROMPT_VERSIONS.topics },
        inputHash: '',
      };
      await saveTask(task);
    }
    return buildNormalReport(task, {
      includedTopicIds: included,
      inputHash: await computeInputHash(task, included),
    });
  }
  if (!task.insufficient) {
    task.insufficient = buildInsufficientReport({
      task,
      papers: task.papers.filter((p) => p.parseStatus !== 'failed'),
      gapStats: task.gapStats || {},
      model: isMockEnv() ? 'mock' : getModel(llmCfg()),
      promptVersion: PROMPT_VERSIONS.insufficient,
      inputHash: await computeInputHash(task, []),
    });
    await saveTask(task);
  }
  return task.insufficient;
}

async function reportHandler(taskId) {
  const report = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    const built = await buildReportForTask(task);
    if (task.status !== 'completed') task.status = 'report_ready';
    audit(task, 'report_viewed', built.kind);
    await saveTask(task);
    return built;
  });
  return { report };
}

async function reportMarkdownHandler(taskId) {
  const payload = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    const built = await buildReportForTask(task);
    if (task.status !== 'completed') task.status = 'report_ready';
    audit(task, 'report_exported_md', built.kind);
    await saveTask(task);
    return built;
  });
  const markdown = renderReportMarkdown(payload);
  const filename = payload.kind === 'insufficient' ? '证据不足分析报告.md' : '研究缺口与选题报告.md';
  return { markdown, filename };
}

// ---------------------------------------------------------------------------
// 后台任务本地编排（旧 startJob 体系：进度写 task.job、AbortController 取消、
// 10 分钟硬超时、页面须保持打开；worker 在页面内异步执行，不等待完成即返回）
// ---------------------------------------------------------------------------

async function startJob(task, kind, steps, total, etaSeconds, worker) {
  const token = {
    cancelled: false,
    deletedByClear: false,
    controller: new AbortController(),
    task,
  };
  const job = {
    id: newId('j'),
    kind,
    status: 'running',
    progress: 0,
    step: steps[0],
    steps: steps.map((name, i) => ({ name, status: i === 0 ? 'current' : 'pending' })),
    startedAt: nowIso(),
    finishedAt: null,
    etaSeconds: Math.max(1, Math.round(etaSeconds)),
    total,
    done: 0,
    prevStatus: task.status,
    error: null,
    summary: null,
    warnings: [],
    cancelRequested: false,
  };
  task.job = job;
  if (kind === 'parse') task.status = 'parsing';
  else if (kind === 'analyze') task.status = 'analyzing_gaps';
  else if (kind === 'topics') task.status = 'generating_topics';
  runningJobs.set(task.id, token);
  try {
    await saveTask(task);
  } catch (err) {
    runningJobs.delete(task.id);
    throw err;
  }
  const run = (async () => {
    try {
      await worker(token, Date.now() + JOB_HARD_TIMEOUT_MS);
      if (token.cancelled) throw new AppError(499, 'JOB_CANCELLED', '任务已取消。');
      job.status = 'done';
      job.progress = 100;
      job.step = '完成';
      job.steps = job.steps.map((s) => ({ ...s, status: 'done' }));
      job.finishedAt = nowIso();
      job.etaSeconds = 0;
      job.durationMs = Date.now() - new Date(job.startedAt).getTime();
    } catch (err) {
      if (err?.meta) recordModelCall(task, err.meta);
      const cancelled = token.cancelled || err?.code === 'JOB_CANCELLED';
      job.status = cancelled ? 'cancelled' : 'failed';
      job.finishedAt = nowIso();
      job.etaSeconds = 0;
      job.durationMs = Date.now() - new Date(job.startedAt).getTime();
      job.error = {
        code: cancelled ? 'CANCELLED' : (err?.code || 'JOB_FAILED'),
        message: redact(cancelled ? '任务已取消，已完成的结果保留。' : (err?.message || '后台任务失败。')),
        details: err?.details || null,
        retryable: err?.retryable !== false,
      };
      if (cancelled) {
        task.status = job.prevStatus || task.status;
      } else {
        task.status = task.gaps.length ? 'partial' : 'failed';
        pushError(task, kind, err);
      }
      if (token.deletedByClear) return;
    } finally {
      runningJobs.delete(task.id);
    }
    try {
      await saveTask(task);
    } catch (err) {
      console.error(`failed to persist job ${job.id}: ${err.message}`, { taskId: task.id });
    }
  })();
  token.done = run;
  return job;
}

async function parseWorker(task, token, deadline, targets, force) {
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < targets.length; i += 1) {
    checkToken(token, deadline);
    await setJobStep(task, i === 0 ? '文本提取' : '字段抽取', Math.round((i / targets.length) * 100));
    const res = await parseOnePaper(task, targets[i], { force, token, deadline });
    if (res.ok) ok += 1;
    else failed += 1;
    task.job.done = i + 1;
    task.job.progress = Math.round(((i + 1) / targets.length) * 100);
    task.job.step = '字段抽取';
    audit(task, 'paper_parsed', `${targets[i].id}:${res.ok ? 'ok' : 'failed'}`);
    await saveTask(task);
  }
  task.job.summary = { total: targets.length, ok, failed };
  task.status = 'parse_confirm';
  await saveTask(task);
}

async function extractFields(task, paper, textModel, token, deadline) {
  if (isMockEnv()) {
    recordMockCall(task, 'extract', PROMPT_VERSIONS.extract);
    return mockExtract(paper, textModel);
  }
  const { data, meta } = await callJson(llmCfg(), buildExtractMessages({ paper, paperText: textModel, maxChars: EXTRACT_MAX_CHARS }), {
    purpose: 'extract',
    promptVersion: PROMPT_VERSIONS.extract,
    validate: validateExtraction,
    maxTokens: getTokenBudgets().extract,
    deadline,
    signal: token.controller.signal,
    model: getFastModel(llmCfg()),
  });
  recordModelCall(task, { ...meta, paperId: paper.id, modelRole: 'fast-extract' });
  return data;
}

function applyExtraction(task, paper, textModel, data) {
  const fields = {
    researchQuestion: sanitizeText(data.research_question, 2000) || '未报告',
    method: sanitizeText(data.method, 2000) || '未报告',
    conclusion: sanitizeText(data.conclusion, 2000) || '未报告',
    limitation: sanitizeText(data.limitation, 2000) || '未报告',
  };
  let index = null;
  try { index = createEvidenceIndex(textModel); } catch { index = null; }
  const fieldQuotes = [];
  for (const q of data.quotes || []) {
    if (!index) break;
    const located = verifyEvidence(index, q.quote);
    if (!located.verified) continue;
    fieldQuotes.push({
      field: q.field,
      quote: located.quote,
      page: located.page,
      paragraph: located.paragraph,
      section: located.section,
      charStart: located.charStart,
      charEnd: located.charEnd,
      verified: true,
      location: evidenceLocationLabel(located),
    });
  }
  paper.fields = fields;
  paper.fieldQuotes = fieldQuotes.slice(0, 20);
  const complete = Object.values(fields).every((v) => v && v !== '未报告');
  const conf = data.confidence === 'high' || data.confidence === 'medium' || data.confidence === 'low' ? data.confidence : 'low';
  let confidence = conf;
  if (confidence === 'high' && (!complete || fieldQuotes.length < 1)) confidence = 'medium';
  if (!complete && confidence === 'low' && fieldQuotes.length > 0) confidence = 'medium';
  paper.confidence = confidence;
  paper.fieldConfidence = {
    researchQuestion: fields.researchQuestion === '未报告' ? 'low' : confidence,
    method: fields.method === '未报告' ? 'low' : confidence,
    conclusion: fields.conclusion === '未报告' ? 'low' : confidence,
    limitation: fields.limitation === '未报告' ? 'low' : confidence,
  };
  if (paper.sourceType === 'pdf' || paper.sourceType === 'demo') {
    const modelTitle = sanitizeText(data.title, 300);
    if (!paper.titleFromContent && !isInvalidExtractedTitle(modelTitle)) {
      paper.title = modelTitle;
      paper.titleFromContent = true;
    }
    if (!paper.authors || paper.authors === '未报告') {
      const modelAuthors = sanitizeText(data.authors, 300);
      paper.authors = isInvalidPdfAuthor(modelAuthors) ? '未报告' : modelAuthors;
    }
    if ((!paper.year || paper.year === '未报告') && data.year && data.year !== '未报告') paper.year = String(data.year).match(/\b(19|20)\d{2}\b/)?.[0] || '未报告';
    if ((!paper.venue || paper.venue === '未报告') && data.venue && data.venue !== '未报告') paper.venue = sanitizeText(data.venue, 300);
    if ((!paper.abstract || paper.abstract.length < 50) && data.abstract && data.abstract !== '未报告' && data.abstract.length >= 50) {
      paper.abstract = sanitizeText(data.abstract, 4000);
    }
  } else if (paper.sourceType === 'web') {
    if ((!paper.abstract || paper.abstract.length < 50) && data.abstract && data.abstract !== '未报告') {
      paper.abstract = sanitizeText(data.abstract, 4000);
    }
  }
  paper.lang = detectLanguage(`${textOfModel(textModel)} ${paper.abstract || ''}`);
  paper.anomalies = [];
  if (!complete) paper.anomalies.push('部分字段未报告');
  if (extractInputChars(textModel) > EXTRACT_MAX_CHARS) paper.anomalies.push(`文本超过抽取窗口（${EXTRACT_MAX_CHARS} 字符），中间内容未纳入抽取（头 70% / 尾 30%）`);
  const duplicateTitle = findDuplicateTitle(task, paper.title, paper.id);
  if (duplicateTitle && duplicateTitle.sim >= 0.9) {
    paper.anomalies.push(`题目与「${duplicateTitle.paper.title}」高度相似，请确认是否重复`);
  }
  paper.confirmed = task.mode === 'fast' && confidence === 'high' && complete && paper.anomalies.length === 0;
  paper.textStats = {
    chars: textOfModel(textModel).length,
    pages: Array.isArray(textModel.pages) ? textModel.pages.length : 0,
  };
}

async function parseOnePaper(task, paper, { force, token, deadline }) {
  if (paper.isDemo && !force) return { ok: true, skipped: true };
  try {
    paper.parseStatus = 'parsing';
    paper.fail = null;
    let textModel = await readPaperText(task.id, paper.id);
    if (paper.sourceType === 'pdf') {
      const buffer = await readPdf(task.id, paper.id);
      if (!buffer) {
        setPaperFailure(task, paper, 'PDF_FILE_MISSING', '文件读取', '找不到上传的 PDF 文件', '本地文件缺失或已被删除。', '任务本地存储中没有对应文件。', '请重新上传该 PDF，或剔除后改用粘贴摘要。', true);
        return { ok: false, code: 'PDF_FILE_MISSING' };
      }
      let extracted;
      try {
        extracted = await extractPdf(buffer);
      } catch (err) {
        if (err instanceof PdfError) {
          const f = err.fail;
          setPaperFailure(task, paper, f.code, f.stage, f.title, f.reason, f.detail, f.suggestion, f.retryable);
          return { ok: false, code: f.code };
        }
        throw err;
      }
      if (token.deletedByClear) throw new AppError(499, 'JOB_CANCELLED', '任务已清除，停止解析写入。');
      textModel = {
        sourceType: 'pdf',
        pages: extracted.pages,
        sections: [],
        text: extracted.pages.map((p) => p.text).join('\n'),
        meta: { pageCount: extracted.pageCount, charCount: extracted.charCount },
      };
      await savePaperText(task.id, paper.id, textModel);
      paper.textStats = { chars: extracted.charCount, pages: extracted.pageCount };
      paper.lang = detectLanguage(textModel.text);
      if (!paper.titleFromContent && extracted.metadata.title) {
        const metaTitle = trustedPdfTitle(extracted.metadata.title, extracted.pages);
        if (metaTitle) paper.title = metaTitle;
      }
      if ((!paper.authors || paper.authors === '未报告') && extracted.metadata.author) {
        const metaAuthor = trustedPdfAuthor(extracted.metadata.author);
        if (metaAuthor) paper.authors = metaAuthor;
      }
    } else if (!textModel || !textOfModel(textModel).trim()) {
      const abstract = String(paper.abstract || '').trim();
      if (!abstract) {
        setPaperFailure(task, paper, 'NO_ABSTRACT', '文本读取', '没有可分析的摘要', '该文献既无正文文本，也没有摘要。', '非 PDF 文献依赖题目+摘要；当前摘要为空。', '请在解析确认页编辑补充摘要（≥100 字）后重新解析，或剔除该文献。', true);
        return { ok: false, code: 'NO_ABSTRACT' };
      }
      textModel = paperTextFromPlain(abstract, paper.sourceType, 'abstract');
      if (token.deletedByClear) throw new AppError(499, 'JOB_CANCELLED', '任务已清除，停止解析写入。');
      await savePaperText(task.id, paper.id, textModel);
    }
    checkToken(token, deadline);
    let extracted;
    try {
      extracted = await extractFields(task, paper, textModel, token, deadline);
    } catch (err) {
      if (err?.meta) recordModelCall(task, { ...err.meta, paperId: paper.id, modelRole: 'fast-extract' });
      if (err instanceof AppError && err.code === 'KEY_MISSING') {
        setPaperFailure(task, paper, 'MODEL_KEY_MISSING', '字段抽取', '未配置模型 Key', err.message, '', '在「设置」中填写模型服务 API Key，或使用 Mock 模式（?mock=1）。', true);
      } else if (err instanceof AppError) {
        setPaperFailure(task, paper, err.code, '字段抽取', '字段抽取失败', err.message, JSON.stringify(err.details || {}).slice(0, 300), '检查网络/Key/余额后点击「重新解析」；或手动编辑字段。', err.retryable !== false);
      } else {
        setPaperFailure(task, paper, 'PARSE_ERROR', '字段抽取', '解析过程异常', String(err.message || err).slice(0, 300), '', '可重新解析或剔除该文献。', true);
      }
      return { ok: false, code: err.code || 'PARSE_ERROR' };
    }
    applyExtraction(task, paper, textModel, extracted);
    paper.parseStatus = 'parsed';
    paper.fail = null;
    audit(task, 'paper_fields', paper.id);
    return { ok: true };
  } catch (err) {
    if (err instanceof AppError && err.code === 'JOB_CANCELLED') throw err;
    setPaperFailure(task, paper, err.code || 'PARSE_ERROR', '解析', '解析失败', String(err.message || err).slice(0, 400), '', '可重新解析或剔除该文献。', true);
    return { ok: false, code: err.code || 'PARSE_ERROR' };
  }
}

// ---------------------------------------------------------------------------
// 本地 dispatcher：api() 咽喉等价收编（22 个端点 → 本地函数调用）
// ---------------------------------------------------------------------------

function getConfigResponse() {
  const cfg = llmCfg();
  const info = getProviderInfo(cfg);
  const mode = llmMode();
  const p = pricing(info.id);
  return {
    service: SERVICE_ID,
    product: PRODUCT_ID,
    appVersion: APP_VERSION,
    mode,
    model: info.model,
    fastModel: info.fastModel,
    maxTokens: getTokenBudgets(),
    keyConfigured: Boolean(cfg.key),
    keyMasked: cfg.key ? maskKey(cfg.key) : '',
    keySource: cfg.key ? 'session' : null,
    mock: isMockEnv(),
    provider: { id: info.id, label: info.label },
    baseUrl: info.baseUrl,
    jsonMode: info.jsonMode,
    providers: getProviderPresets(),
    limits: { ...DEFAULT_LIMITS },
    web: { defaultEnabled: false, sources: ['OpenAlex', 'Crossref'] },
    pricing: p,
    costEstimate: buildCostEstimate(mode, p),
    disclaimer: '本工具仅辅助研究选题，不代写论文正文；所有缺口结论须回到原文证据核对。',
  };
}

function getHealthResponse() {
  const cfg = llmCfg();
  const info = getProviderInfo(cfg);
  return {
    ok: true,
    service: SERVICE_ID,
    product: PRODUCT_ID,
    appVersion: APP_VERSION,
    version: APP_VERSION,
    mode: llmMode(),
    model: info.model,
    fastModel: info.fastModel,
    maxTokens: getTokenBudgets(),
    keyConfigured: Boolean(cfg.key),
    keyMasked: cfg.key ? maskKey(cfg.key) : '',
    mock: isMockEnv(),
    provider: { id: info.id, label: info.label },
    baseUrl: info.baseUrl,
    jsonMode: info.jsonMode,
  };
}

async function dispatchLocal(path, method, body) {
  const clean = String(path || '').split('?')[0];
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) throw new AppError(404, 'NOT_FOUND', '接口不存在。');
  if (parts[0] === 'health' && parts.length === 1) {
    if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET。');
    return getHealthResponse();
  }
  if (parts[0] === 'config' && parts.length === 1) {
    if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET。');
    return getConfigResponse();
  }
  if (parts[0] === 'config' && parts[1] === 'key' && parts.length === 2) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST /config/key。');
    return configureKeyHandler(body || {});
  }
  if (parts[0] === 'clear' && parts.length === 1) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST /clear。');
    return clearAllHandler(body || {});
  }
  if (parts[0] !== 'tasks') throw new AppError(404, 'NOT_FOUND', '接口不存在。');
  if (parts.length === 1) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST /tasks。');
    return createTaskHandler(body || {});
  }
  const taskId = parts[1];
  if (parts.length === 2) {
    if (method === 'GET') return getTaskHandler(taskId);
    if (method === 'PATCH') return patchTaskHandler(taskId, body || {});
    if (method === 'DELETE') return deleteTaskHandler(taskId);
    throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的方法。');
  }
  const sub = parts[2];
  if (sub === 'jobs' && parts[3] === 'cancel' && parts.length === 4) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    return cancelJobHandler(taskId);
  }
  if (sub === 'papers' && parts.length === 4) {
    const paperId = parts[3];
    if (method === 'POST' && paperId === 'pdf') return uploadPdfHandler(taskId, body || {});
    if (method === 'POST' && paperId === 'url') return addUrlPaperHandler(taskId, body || {});
    if (method === 'POST' && paperId === 'paste') return addPastePaperHandler(taskId, body || {});
    if (method === 'PATCH') return patchPaperHandler(taskId, paperId, body || {});
    if (method === 'DELETE') return deletePaperHandler(taskId, paperId);
    throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的方法。');
  }
  if (sub === 'parse' && parts.length === 3) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    return parseHandler(taskId, body || {});
  }
  if (sub === 'analyze' && parts.length === 3) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    return analyzeHandler(taskId, body || {});
  }
  if (sub === 'topics' && parts.length === 3) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    return topicsHandler(taskId, body || {});
  }
  if (sub === 'followup' && parts.length === 3) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    return followupHandler(taskId, body || {});
  }
  if (sub === 'supplement' && parts[3] === 'search' && parts.length === 4) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    return supplementSearchHandler(taskId, body || {});
  }
  if (sub === 'supplement' && parts[3] === 'add' && parts.length === 4) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    return supplementAddHandler(taskId, body || {});
  }
  if (sub === 'report' && parts.length === 3) {
    if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET。');
    return reportHandler(taskId);
  }
  if (sub === 'report.md' && parts.length === 3) {
    if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET。');
    return reportMarkdownHandler(taskId);
  }
  throw new AppError(404, 'NOT_FOUND', '接口不存在。');
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  try {
    return await dispatchLocal(path, String(method || 'GET').toUpperCase(), body);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof AppError) {
      throw new ApiError(err.message, { code: err.code, status: err.status, details: err.details });
    }
    throw new ApiError(err?.message || '本地操作失败，请重试。', { code: err?.code || 'INTERNAL_ERROR' });
  }
}

function handleError(err) {
  if (!err) return;
  if (err.name === 'AbortError') return;
  if (err.code === 'JOB_CANCELLED') { toast('任务已取消。', 'warn'); return; }
  if (err.status === 409 && err.code === 'TASK_BUSY') {
    toast(err.message, 'warn');
    refreshTask().catch(() => {});
    return;
  }
  if (err.code === 'TASK_LOCKED' || err.code === 'TASK_CONFLICT') {
    toast(err.message, 'warn');
    refreshTask().catch(() => {});
    return;
  }
  toast(err.message || '操作失败，请重试。', 'danger');
}

function setTask(task) {
  state.task = task || null;
  if (task?.id) {
    lsSet(TASK_KEY, task.id);
  } else {
    lsRemove(TASK_KEY);
  }
  if (task?.job?.status === 'running') ensurePolling();
}

function saveStep() {
  lsSet(STEP_KEY, String(state.step));
}

function openModal(title, bodyHtml, modalActions = [{ label: '关闭' }], wide = false) {
  state.modal = { title, bodyHtml, actions: modalActions, wide };
  renderModal();
}

function closeModal() {
  state.modal = null;
  renderModal();
}

function renderModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (!state.modal) { root.innerHTML = ''; return; }
  const btns = state.modal.actions.map((a, i) => (
    `<button class="btn ${a.kind || 'ghost'}" data-modal-index="${i}">${esc(a.label)}</button>`
  )).join('');
  root.innerHTML = `<div class="modal-overlay" data-modal-overlay>
    <div class="modal ${state.modal.wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true">
      <h2>${esc(state.modal.title)}</h2>
      <div class="modal-body">${state.modal.bodyHtml}</div>
      <div class="modal-actions">${btns}</div>
    </div>
  </div>`;
}

function askConfirm(title, message, confirmLabel = '确定', danger = false) {
  return new Promise((resolve) => {
    openModal(title, `<p class="muted">${esc(message)}</p>`, [
      { label: '取消', run: () => { resolve(false); } },
      { label: confirmLabel, kind: danger ? 'danger' : 'primary', run: () => { resolve(true); } },
    ]);
  });
}

function askText(title, message, placeholder = '') {
  return new Promise((resolve) => {
    openModal(title, `<p class="muted">${esc(message)}</p>
      <input type="text" id="modalTextInput" placeholder="${esc(placeholder)}" autocomplete="off">`, [
      { label: '取消', run: () => { resolve(null); } },
      { label: '确定', kind: 'primary', run: () => { resolve(document.getElementById('modalTextInput')?.value.trim() || ''); } },
    ]);
  });
}

async function refreshTask() {
  if (!state.task?.id) return null;
  const { task } = await api(`/tasks/${state.task.id}`);
  setTask(task);
  return task;
}

async function refreshConfig() {
  const [config, health] = await Promise.all([api('/config'), api('/health')]);
  state.config = config;
  state.health = health;
  render();
  return config;
}

function keyFormPrefix(inputId) {
  return String(inputId || '').startsWith('firstRun') ? 'firstRun' : 'settings';
}

function readKeyConfigForm(prefix) {
  const ids = ['Provider', 'BaseUrl', 'Model', 'FastModel', 'JsonMode'].map((name) => `${prefix}${name}`);
  const [providerEl, baseUrlEl, modelEl, fastModelEl, jsonModeEl] = ids.map((id) => document.getElementById(id));
  if (!providerEl || !baseUrlEl || !modelEl || !fastModelEl || !jsonModeEl) return null;
  return {
    provider: providerEl.value,
    baseUrl: baseUrlEl.value.trim(),
    model: modelEl.value.trim(),
    fastModel: fastModelEl.value.trim(),
    jsonMode: jsonModeEl.checked,
  };
}

async function saveApiKey(inputId, statusId) {
  const input = document.getElementById(inputId);
  const status = document.getElementById(statusId);
  const apiKey = input?.value.trim() || '';
  if (status) status.textContent = '';
  if (!apiKey) {
    if (status) status.textContent = '请先输入模型服务 API Key。';
    return null;
  }
  const form = readKeyConfigForm(keyFormPrefix(inputId));
  if (status) status.textContent = '正在校验 Key 并测试模型服务连通性…';
  try {
    const data = await api('/config/key', {
      method: 'POST',
      body: { ...(form || {}), apiKey },
    });
    if (input) input.value = '';
    try {
      await refreshConfig();
    } catch {
      state.config = {
        ...(state.config || {}),
        mode: data.mode,
        model: data.model,
        fastModel: data.fastModel,
        provider: data.provider || state.config?.provider,
        baseUrl: data.baseUrl,
        jsonMode: data.jsonMode,
        keyConfigured: true,
        keyMasked: data.keyMasked,
        keySource: 'session',
        mock: false,
      };
      render();
    }
    toast(data.message || 'Key 已保存并通过连通测试；已切换为真实模式。', 'success');
    return data;
  } catch (err) {
    if (status) status.textContent = err.message;
    else toast(err.message, 'danger');
    return null;
  }
}

function maxAllowed(task = state.task) {
  if (!task) return 1;
  if ((task.papers || []).length < DEFAULT_LIMITS.minPapers) return 2;
  if (task.job?.status === 'running') return task.job.kind === 'topics' ? 6 : 5;
  if (task.gapsInputVersion === null || task.gapsInputVersion !== task.inputVersion) return 5;
  if (!(task.gaps || []).length) return 7;
  if (task.mode === 'review' && (task.gaps || []).some((g) => !(task.reviewedGapIds || []).includes(g.id))) return 5;
  if (!(task.topics || []).length || task.stale?.topics) return 6;
  if (!task.reportReady) return 6;
  return 7;
}

function stepAllowed(n) {
  const max = maxAllowed();
  if (n > max) {
    if (n === 3 && (state.task?.papers || []).length < 2) toast('请先导入至少 2 篇文献。', 'warn');
    else if (n === 6) toast('请先完成缺口分析并勾选缺口。', 'warn');
    else if (n === 7) toast('报告尚未就绪或结果已过期。', 'warn');
    else toast('请先完成前置步骤。', 'warn');
    return false;
  }
  return true;
}

async function go(n) {
  if (!Number.isInteger(n) || n < 1 || n > 7) return;
  if (!stepAllowed(n)) return;
  if (n === 7) {
    state.step = 7;
    saveStep();
    render();
    await loadReport();
    if (state.reportError) toast(state.reportError, 'danger');
    return;
  }
  state.step = n;
  saveStep();
  render();
  try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch { /* ignore */ }
  if (n === 3) maybeStartParse();
  if (n === 5 && state.task?.job?.status === 'running') ensurePolling();
  if (n === 6 && state.task?.job?.status === 'running') ensurePolling();
}

async function loadReport() {
  if (!state.task?.id) return;
  state.reportLoading = true;
  state.reportError = '';
  state.report = null;
  state.reportMarkdown = '';
  render();
  try {
    const { report } = await api(`/tasks/${state.task.id}/report`);
    const { markdown } = await api(`/tasks/${state.task.id}/report.md`);
    state.reportMarkdown = markdown;
    state.report = report;
    await refreshTask().catch(() => {});
  } catch (err) {
    state.reportError = err.message || '报告加载失败。';
  } finally {
    state.reportLoading = false;
    render();
  }
}

function ensurePolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(pollOnce, 900);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function pollOnce() {
  if (state.polling || !state.task?.id) return;
  state.polling = true;
  try {
    const { task } = await api(`/tasks/${state.task.id}`);
    const wasRunning = state.task?.job?.status === 'running';
    const previousKind = state.task?.job?.kind;
    setTask(task);
    if (task.job?.status !== 'running') {
      stopPolling();
      if (wasRunning && task.job?.status === 'done') {
        const s = task.job.summary || {};
        if (previousKind === 'parse') toast(`解析完成：成功 ${s.ok ?? 0} 篇，失败 ${s.failed ?? 0} 篇。`, (s.failed ? 'warn' : 'success'));
        else if (previousKind === 'analyze') toast(s.insufficient ? '分析完成：没有缺口通过证据校验，已生成证据不足分析报告。' : `分析完成：${s.gaps ?? 0} 条缺口。`, s.insufficient ? 'warn' : 'success');
        else if (previousKind === 'topics') toast(`已生成 ${s.topics ?? 0} 个候选选题。`, 'success');
      }
      if (wasRunning && task.job?.status === 'failed') toast(`后台任务失败：${task.job.error?.message || '未知错误'}`, 'danger');
      if (wasRunning && task.job?.status === 'cancelled') toast('后台任务已取消。', 'warn');
    }
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
  } catch (err) {
    stopPolling();
    handleError(err);
  } finally {
    state.polling = false;
  }
}

function render() {
  if (state.fatal) {
    document.getElementById('app').innerHTML = `<div class="card"><h2>无法启动界面</h2>
      <p class="muted" style="margin-top:8px">${esc(state.fatal)}</p>
      <div class="row" style="margin-top:14px"><button class="btn btn-primary" data-act="reload">重试</button></div></div>`;
    return;
  }
  const config = state.config;
  const banner = document.getElementById('mode-banner');
  if (!config) {
    banner.className = 'mode-banner';
    banner.textContent = '正在初始化…';
  } else if (config.mode === 'mock') {
    banner.className = 'mode-banner mock';
    banner.textContent = 'Mock 演示模式：结果为确定性示例数据，不代表对所选文献的真实分析；不调用外部模型。';
  } else if (config.mode === 'real') {
    banner.className = 'mode-banner real';
    const providerLabel = config.provider?.label || '模型服务';
    banner.textContent = `真实模式：${providerLabel} · ${config.model}；轻量抽取 ${config.fastModel || '—'}；Key：仅当前浏览器会话（sessionStorage，关标签即失）`;
  } else {
    banner.className = 'mode-banner error';
    banner.textContent = '未配置模型 API Key：可以导入/查看文献，但解析与缺口分析不可用。请点击「设置」，填写仅保存在当前浏览器 sessionStorage 的 Key（关闭标签页即清除），或使用 Mock 模式（?mock=1）体验完整流程。';
  }
  const stepbar = document.getElementById('stepbar');
  stepbar.innerHTML = STEPS.map((s) => {
    const cls = state.step === s.n ? 'active' : (s.n < state.step ? 'done' : '');
    return `<button class="step-item ${cls}" data-act="nav" data-step="${s.n}" title="第 ${s.n} 步：${esc(s.label)}">
      <span class="step-num">${s.n < state.step ? '✓' : s.n}</span><span>${esc(s.label)}</span></button>`;
  }).join('');
  const app = document.getElementById('app');
  let html = '';
  switch (state.step) {
    case 1: html = renderS1(); break;
    case 2: html = renderS2(); break;
    case 3: html = renderS3(); break;
    case 4: html = renderS4(); break;
    case 5: html = renderS5(); break;
    case 6: html = renderS6(); break;
    case 7: html = renderS7(); break;
    default: html = renderS1();
  }
  const storageWarn = state.task?.storageDegraded
    ? `<div class="notice amber no-print" style="margin-bottom:14px"><b>存储降级</b>：任务暂存于内存，尚未写入浏览器本地存储；<b>刷新或关闭页面会丢失</b>。请导出报告并检查浏览器存储空间或隐私模式设置。后续写入成功后会自动恢复持久化。</div>`
    : '';
  app.innerHTML = storageWarn + html;
}

async function boot() {
  // 零配置初始化：无既有会话配置时，以 MiMo 默认预设 + 内置演示 Key 初始化
  // （走 setSessionLlm 既有组装路径，仅写 sessionStorage，不落 localStorage）。
  if (!getSessionLlm()) {
    const mimo = getProviderPresets().find((p) => p.id === 'mimo');
    if (mimo?.defaultKey) {
      setSessionLlm({
        provider: mimo.id,
        baseUrl: mimo.baseUrl,
        model: mimo.model,
        fastModel: mimo.fastModel,
        jsonMode: true,
        apiKey: mimo.defaultKey,
      });
    }
  }
  try {
    localStorage.setItem('gapfinder.probe', '1');
    localStorage.removeItem('gapfinder.probe');
  } catch {
    setTimeout(() => toast('浏览器本地存储不可用：任务数据可能无法持久保存，刷新后可能丢失。', 'warn'), 600);
  }
  try {
    const [config, health] = await Promise.all([api('/config'), api('/health')]);
    state.config = config;
    state.health = health;
  } catch (err) {
    state.fatal = `${err.message}。请刷新页面重试；若使用 file:// 直接打开，请改用任意静态托管或本地静态服务器访问。`;
    render();
    return;
  }
  try {
    await recoverInterruptedJobs();
  } catch { /* 存储不可用时忽略中断任务标记 */ }
  const last = lsGet(TASK_KEY);
  if (last) {
    try {
      const { task } = await api(`/tasks/${last}`);
      setTask(task);
      if (task.job?.status === 'running') {
        state.step = task.job.kind === 'parse' ? 3 : task.job.kind === 'topics' ? 6 : 5;
        ensurePolling();
      } else if (task.reportReady && task.topics?.length) {
        state.step = 7;
      } else {
        const saved = Number(lsGet(STEP_KEY) || '2');
        state.step = Math.max(1, Math.min(Number.isFinite(saved) ? saved : 2, maxAllowed(task)));
      }
    } catch (err) {
      if (err.status === 404) {
        lsRemove(TASK_KEY);
        lsRemove(STEP_KEY);
      } else {
        toast(`恢复上次任务失败：${err.message}`, 'warn');
      }
    }
  }
  render();
  if (!lsGet(WELCOME_KEY)) {
    setTimeout(() => openWelcome(0), 350);
  }
}

actions.reload = () => window.location.reload();
actions.home = () => {
  state.step = 1;
  saveStep();
  render();
};
actions.nav = (el) => go(Number(el.dataset.step));

document.addEventListener('click', async (event) => {
  const modalBtn = event.target.closest('[data-modal-index]');
  if (modalBtn) {
    const action = state.modal?.actions[Number(modalBtn.dataset.modalIndex)];
    if (!action) return;
    const keep = action.run ? action.run() : undefined;
    if (keep === false) { if (!action.noRerender) renderModal(); return; }
    closeModal();
    return;
  }
  if (event.target.closest('[data-modal-overlay]') && !event.target.closest('.modal')) {
    if (state.modal?.title?.startsWith('新手引导')) markWelcomeSeen();
    closeModal();
    return;
  }
  const el = event.target.closest('[data-act]');
  if (!el) return;
  const fn = actions[el.dataset.act];
  if (!fn) return;
  event.preventDefault();
  try {
    await fn(el, event);
  } catch (err) {
    handleError(err);
  }
});

document.addEventListener('change', async (event) => {
  const el = event.target.closest('[data-change]');
  if (!el) return;
  const fn = actions[el.dataset.change];
  if (!fn) return;
  try {
    await fn(el, event);
  } catch (err) {
    handleError(err);
  }
});

document.addEventListener('input', (event) => {
  if (event.target.id === 'taskField') {
    const counter = document.getElementById('fieldCount');
    if (counter) counter.textContent = String(event.target.value.length);
  }
  if (event.target.id === 'batchPaste') state.batchDraft = event.target.value;
  if (event.target.id === 'webKeyword') state.searchQuery = event.target.value;
});

function blockPasswordExposure(event) {
  if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'password') return;
  event.preventDefault();
  toast('API Key 不可复制，请重新输入 Key。', 'warn');
}
document.addEventListener('copy', blockPasswordExposure);
document.addEventListener('cut', blockPasswordExposure);
document.addEventListener('dragstart', blockPasswordExposure);

const DEMO_PASTE = [
  {
    title: '生成式 AI 辅助研究生学术写作的实证研究',
    abstract: '采用准实验与问卷结合的方法，考察生成式 AI 对研究生学术写作能力的影响。现有研究多为单学科、短期观察，尚缺乏跨学科的理论整合。多数研究采用横断面问卷或单次准实验，缺少对写作能力变化的纵向追踪。本文建议后续研究关注不同学科与写作阶段的差异，并补充可核验的过程证据。',
  },
  {
    title: '非英语母语研究生的 AI 写作使用与导师规范',
    abstract: '通过访谈与课堂观察，分析非英语母语研究生使用生成式 AI 的策略与困惑。非英语母语研究生的写作过程数据仍然不足，中文语境下的实证研究尤为稀缺。导师缺少可操作的 AI 使用规范与评估标准，制度层面的证据也比较有限。研究建议补充跨院校样本与纵向追踪。',
  },
  {
    title: 'LLM 文献综述支持工具的过程数据研究',
    abstract: 'A field study of LLM-assisted literature review in graduate programs. LLMs reduce search time but rarely support synthesis or gap identification on their own. We collected chat logs and revision histories, but few studies share such process data. Instructors lack actionable guidelines for integrating AI tools into thesis supervision, and there is no agreed evaluation standard. Further research should examine how process data can be compared across contexts.',
  },
];

function renderS1() {
  const task = state.task;
  const config = state.config || {};
  const isMock = config.mode === 'mock';
  const goals = ['开题', '综述', '选题探索'];
  const modes = [
    { v: 'fast', t: '快速模式（默认）', d: '仅自动通过「高置信度 + 字段完整 + 无异常」的解析项；其余需确认。' },
    { v: 'review', t: '审阅模式', d: '每篇文献、每条缺口与选题逐项确认。' },
  ];
  return `
  <section class="card hero">
    <span class="hero-badge">MVP-R1 · 形态 A 向导式工作台</span>
    <h1>从一批文献中，找到有证据的研究缺口与候选选题</h1>
    <p>导入 2–10 篇文献（PDF / DOI / 粘贴摘要），识别研究缺口，生成可讨论的候选选题；每条缺口都必须回到逐字原文证据。</p>
    <div class="hero-points"><span>✓ 七步向导</span><span>✓ 逐字证据校验</span><span>✓ 缺口 → 选题</span><span>✓ 中文 · 本地存储</span></div>
  </section>
  ${task ? `<section class="card" style="margin-top:18px">
    <div class="row between">
      <div><h2>当前任务</h2><p class="muted small">${esc(task.field || '未填写方向')} · ${esc(task.goal)} · ${task.mode === 'fast' ? '快速模式' : '审阅模式'}</p></div>
      <span class="badge ${task.completed ? 'green' : 'blue'}">${esc(statusLabel(task.status))}</span>
    </div>
    <div class="audit-grid" style="margin-top:12px">
      <div class="stat"><b>${task.papers.length}</b><span>文献</span></div>
      <div class="stat"><b>${task.gaps.length}</b><span>缺口</span></div>
      <div class="stat"><b>${task.topics.length}</b><span>选题</span></div>
      <div class="stat"><b>${task.reportReady ? '已就绪' : '未就绪'}</b><span>报告</span></div>
    </div>
    <div class="row" style="margin-top:14px">
      <button class="btn btn-primary" data-act="continueTask">继续当前任务</button>
      <button class="btn" data-act="settings">设置与 Key 状态</button>
      <span class="small muted">新建任务不会删除当前任务数据；如需清理请使用「设置 → 清除全部本地数据」。</span>
    </div>
  </section>` : ''}
  <div class="grid2">
    <section class="card">
      <h2>1. 新建分析任务</h2>
      <div class="stack">
        <div>
          <label class="label" for="taskField">研究领域 / 方向（可选，≤200 字）</label>
          <input type="text" id="taskField" maxlength="200" placeholder="例如：生成式 AI 辅助研究生学术写作">
          <div class="hint"><span id="fieldCount">0</span>/200 · 用于提示相关性，不填写也可继续</div>
        </div>
        <div>
          <label class="label">分析目标</label>
          <div class="row">
            ${goals.map((g) => `<label class="badge checkbox-row" style="padding:7px 12px"><input type="radio" name="goal" value="${g}" ${g === '开题' ? 'checked' : ''}> ${g}</label>`).join('')}
          </div>
        </div>
        <div>
          <label class="label">交互模式</label>
          <div class="stack" style="gap:8px">
            ${modes.map((m) => `<label class="notice checkbox-row" style="display:block;padding:10px 12px">
              <input type="radio" name="mode" value="${m.v}" ${m.v === 'fast' ? 'checked' : ''}>
              <span><b>${m.t}</b><br><span class="small">${m.d}</span></span></label>`).join('')}
          </div>
        </div>
        ${isMock ? `<div>
          <label class="label" for="mockScenario">Mock 演示场景（仅 Mock 模式 ?mock=1 可用）</label>
          <select id="mockScenario">
            <option value="normal">正常：从文献文本生成缺口与选题</option>
            <option value="single_gap">单缺口：仅 1 条缺口（验证 1–3 个选题）</option>
            <option value="insufficient">证据不足：0 条缺口（验证证据不足报告）</option>
            <option value="forged_quote">证据校验失败：注入原文不存在的 quote（应被丢弃）</option>
            <option value="error">模型错误：模拟 503（验证失败与重试）</option>
          </select>
          <div class="hint">Mock 结果来自确定性规则，不代表真实分析；用于验收流程与异常路径。</div>
        </div>` : ''}
        <div class="row">
          <button class="btn btn-primary" data-act="createTask">下一步：导入文献</button>
          <button class="btn" data-act="loadDemo">载入示例项目（3 篇）</button>
        </div>
        <div class="notice amber"><b>示例项目</b>为虚构文献与演示数据；不代表真实研究结论。Mock 模式下可直接跑通完整链路。</div>
      </div>
    </section>
    <aside class="card">
      <h3>开始前需要知道</h3>
      <div class="divider"></div>
      <div class="stack" style="gap:10px">
        <div class="notice blue"><b>预计耗时</b><br>${config.mode === 'mock' ? 'Mock 模式：约数秒。' : '5–10 篇文献、快速模式、联网关闭：约 3–5 分钟。'}</div>
        <div class="notice"><b>输入上限</b><br>合计 2–10 篇；单篇 PDF ≤30MB；总上传 ≤200MB。</div>
        <div class="notice"><b>本地优先</b><br>任务与结果保存在本浏览器（IndexedDB）；不上传云存储，不建账号。</div>
        <div class="notice green"><b>证据红线</b><br>每条缺口至少 1 条逐字原文证据；校验失败不输出；低置信缺口不进入选题。</div>
      </div>
      <div class="divider"></div>
      <p class="small muted">不确定怎么开始？点击「载入示例项目」，或先阅读右上角「帮助」。</p>
    </aside>
  </div>`;
}

function readS1Form() {
  return {
    field: document.getElementById('taskField')?.value.trim() || '',
    goal: document.querySelector('input[name="goal"]:checked')?.value || '开题',
    mode: document.querySelector('input[name="mode"]:checked')?.value || 'fast',
    mockScenario: document.getElementById('mockScenario')?.value || 'normal',
  };
}

async function createNewTask(demo = false) {
  if (state.task) {
    const ok = await askConfirm('开始新任务', '当前任务仍保留在浏览器本地存储，但界面将切换到新任务。是否继续？', '开始新任务');
    if (!ok) return;
  }
  const form = readS1Form();
  const body = { ...form, demo };
  const data = await api('/tasks', { method: 'POST', body });
  state.task = data.task;
  lsSet(TASK_KEY, data.task.id);
  state.step = 2;
  state.report = null;
  state.reportMarkdown = '';
  state.reportError = '';
  state.reportLoading = false;
  state.parseKey = '';
  state.importTab = 'pdf';
  state.importError = null;
  state.batchDraft = '';
  state.searchError = '';
  state.searchQuery = '';
  state.webSelected = new Set();
  state.followupLoading = '';
  state.lastFollowup = null;
  state.upload = { active: false, percent: 0, name: '' };
  state.gapView = 'cards';
  state.gapFilter = { type: 'all', conf: 'all' };
  saveStep();
  render();
  toast(demo ? '已载入 3 篇示例文献（虚构数据）。' : '任务已创建，请导入 2–10 篇文献。', 'success');
}

function resumeStep(task = state.task) {
  if (!task) return 1;
  if (task.job?.status === 'running') {
    return task.job.kind === 'parse' ? 3 : task.job.kind === 'topics' ? 6 : 5;
  }
  if ((task.papers || []).length < DEFAULT_LIMITS.minPapers) return 2;
  if ((task.papers || []).some((p) => p.parseStatus === 'pending' || p.parseStatus === 'parsing')) return 3;
  if (task.mode === 'review' && (task.papers || []).some((p) => p.parseStatus === 'parsed' && !p.confirmed)) return 3;
  if (task.gapsInputVersion === null) return 3;
  if (task.gapsInputVersion !== task.inputVersion) return 5;
  if (!(task.gaps || []).length) return 5;
  if (task.mode === 'review' && (task.gaps || []).some((g) => !(task.reviewedGapIds || []).includes(g.id))) return 5;
  if (!(task.topics || []).length || task.stale?.topics) return 6;
  if (task.reportReady) return 7;
  return 6;
}

actions.createTask = () => createNewTask(false);
actions.loadDemo = () => createNewTask(true);
actions.continueTask = () => {
  go(resumeStep()).catch(handleError);
};

function renderS2() {
  const task = state.task;
  if (!task) return `<div class="card"><h2>尚未创建任务</h2><button class="btn btn-primary" data-act="home">返回第一步</button></div>`;
  const limits = state.config?.limits || DEFAULT_LIMITS;
  const count = task.papers.length;
  const valid = count >= limits.minPapers && count <= limits.maxPapers;
  const total = task.papers.reduce((n, p) => n + Number(p.size || 0), 0);
  const tabs = [{ v: 'pdf', t: '上传 PDF' }, { v: 'doi', t: 'DOI / 链接' }, { v: 'paste', t: '粘贴题目+摘要' }];
  return `
  <div class="row between" style="margin-bottom:14px">
    <div><h2 style="font-size:20px">2. 导入文献</h2><p class="muted small">所有来源合计 ${limits.minPapers}–${limits.maxPapers} 篇；单篇 ≤30MB；总上传 ≤200MB。支持混合输入。</p></div>
    <span class="badge ${valid ? 'green' : 'amber'}">${count} / ${limits.maxPapers} 篇 · 合计 ${fmtSize(total)}</span>
  </div>
  ${state.importError ? `<div class="notice red" style="margin-bottom:12px"><b>导入失败（${esc(state.importError.code || 'ERROR')}）</b><br>${esc(state.importError.message)} <button class="btn btn-sm" style="margin-left:8px" data-act="clearImportError">知道了</button></div>` : ''}
  <div class="grid2">
    <section class="card">
      <div class="tabs">
        ${tabs.map((t) => `<button class="tab ${state.importTab === t.v ? 'active' : ''}" data-act="setImportTab" data-tab="${t.v}">${t.t}</button>`).join('')}
      </div>
      ${state.importTab === 'pdf' ? renderPdfTab() : ''}
      ${state.importTab === 'doi' ? renderDoiTab() : ''}
      ${state.importTab === 'paste' ? renderPasteTab() : ''}
      <div class="divider"></div>
      <div class="row">
        <button class="btn" data-act="pickFiles">选择 PDF 文件</button>
        <span class="small muted">单次可多选；失败项可在 S3 单独处理。</span>
      </div>
    </section>
    <aside class="card">
      <div class="row between"><h3>文献清单</h3><span class="small muted">${count} 篇</span></div>
      <div class="divider"></div>
      ${renderPaperRows()}
      <div class="divider"></div>
      <div class="notice ${valid ? 'green' : 'amber'}">${valid ? '数量符合要求，可进入解析确认。' : `还需 ${Math.max(0, limits.minPapers - count)} 篇；最多 ${limits.maxPapers} 篇。`}</div>
      <div class="row" style="margin-top:14px">
        <button class="btn" data-act="nav" data-step="1">返回上一步</button>
        <span class="spacer"></span>
        <button class="btn btn-primary" data-act="nextToParse">下一步：解析确认</button>
      </div>
    </aside>
  </div>`;
}

function renderPdfTab() {
  return `
    <div class="dropzone" data-dropzone data-act="pickFiles">
      <div class="big">⇪</div>
      <div style="font-weight:650">点击选择或拖入 PDF 文件</div>
      <div class="hint">支持多选；仅支持文本型 PDF，不支持扫描件/OCR。上传后仍可移除。</div>
    </div>
    <input type="file" id="fileInput" multiple accept="application/pdf,.pdf" style="display:none" data-change="fileInput">
    ${state.upload.active ? `<div class="notice blue" style="margin-top:12px">正在上传「${esc(state.upload.name)}」… <b id="uploadPercent">${state.upload.percent}%</b></div>
      <div class="progress" style="margin-top:8px"><span id="uploadBar" style="width:${state.upload.percent}%"></span></div>` : ''}
    <div class="notice amber" style="margin-top:12px">PDF 将用 pdfjs-dist 逐页提取文本；若解析库未安装，会明确报错并给出安装指引，不会伪造解析结果。</div>`;
}

function renderDoiTab() {
  return `
    <label class="label" for="doiInput">DOI 或 arXiv 链接</label>
    <input type="text" id="doiInput" placeholder="例如：10.1234/abcd.2024.001 或 https://arxiv.org/abs/2402.14207">
    <div class="hint">仅允许 doi.org / arxiv.org；会调用 Crossref / OpenAlex / arXiv 获取元数据与摘要。${state.config?.mode === 'mock' ? ' Mock 模式返回标注过的演示元数据。' : ''}</div>
    <div class="warn-text" id="doiError"></div>
    <button class="btn btn-primary" style="margin-top:10px" data-act="addDoi">添加 DOI / arXiv 文献</button>`;
}

function renderPasteTab() {
  const limits = state.config?.limits || DEFAULT_LIMITS;
  return `
    <label class="label" for="pasteTitle">题目（至少 ${limits.pasteTitleMin} 字）</label>
    <input type="text" id="pasteTitle" maxlength="300" placeholder="例如：生成式 AI 对研究生写作能力的影响">
    <label class="label" for="pasteAbstract" style="margin-top:10px">摘要（${limits.pasteAbstractMin}–${limits.pasteAbstractMax} 字）</label>
    <textarea id="pasteAbstract" maxlength="2000" placeholder="粘贴摘要；不要包含网页脚本或无关导航文本"></textarea>
    <div class="warn-text" id="pasteError"></div>
    <button class="btn btn-primary" style="margin-top:10px" data-act="addPaste">添加粘贴文献</button>
    <details>
      <summary>批量粘贴（可选）：每篇用空行或「---」分隔，第一行为题目，其余为摘要</summary>
      <textarea id="batchPaste" style="min-height:150px" placeholder="题目 A&#10;摘要 A……&#10;&#10;题目 B&#10;摘要 B……">${esc(state.batchDraft || '')}</textarea>
      <div class="row" style="margin-top:8px">
        <button class="btn btn-sm" data-act="addBatchPaste">批量添加</button>
        <button class="btn btn-sm btn-ghost" data-act="fillDemoPaste">填入示例摘要（3 篇）</button>
      </div>
    </details>`;
}

function renderPaperRows() {
  const task = state.task;
  if (!task.papers.length) return `<div class="empty">还没有文献<br><span class="small">从左侧上传 PDF、输入 DOI 或粘贴摘要</span></div>`;
  return task.papers.map((p) => {
    const status = p.parseStatus === 'parsed' ? 'green' : p.parseStatus === 'failed' ? 'red' : 'amber';
    return `<div class="paper-row">
      <div class="paper-main">
        <div class="paper-title" title="${esc(p.title)}">${esc(p.title)}</div>
        <div class="muted small">${sourceLabel(p.sourceType)}${p.size ? ` · ${fmtSize(p.size)}` : ''}${p.doi ? ` · ${esc(p.doi)}` : ''}${p.arxivId ? ` · arXiv:${esc(p.arxivId)}` : ''}</div>
        <div class="row" style="gap:5px;margin-top:4px">
          <span class="badge ${status}">${p.parseStatus === 'parsed' ? '已解析' : p.parseStatus === 'failed' ? '解析失败' : '待解析'}</span>
          ${p.isDemo ? '<span class="badge purple">示例</span>' : ''}
          ${p.mock ? '<span class="badge amber">Mock 元数据</span>' : ''}
        </div>
      </div>
      <button class="btn btn-sm btn-ghost" data-act="removePaper" data-id="${p.id}" title="移除">移除</button>
    </div>`;
  }).join('');
}

function syncTask(task) {
  setTask(task);
}

actions.setImportTab = (el) => { state.importTab = el.dataset.tab; render(); };
actions.clearImportError = () => { state.importError = null; render(); };
actions.pickFiles = () => {
  const input = document.getElementById('fileInput');
  if (input) { input.click(); return; }
  state.importTab = 'pdf';
  render();
  document.getElementById('fileInput')?.click();
};
actions.fileInput = (el) => {
  const files = el.files ? Array.from(el.files) : [];
  el.value = '';
  if (files.length) addPdfFiles(files).catch(handleError);
};

function updateUploadProgress(percent) {
  state.upload.percent = percent;
  const pct = document.getElementById('uploadPercent');
  const bar = document.getElementById('uploadBar');
  if (pct) pct.textContent = `${percent}%`;
  if (bar) bar.style.width = `${percent}%`;
}

// 上传旁路收编（T-49）：File API 读入 → store.savePdf（解析在 parse 任务里走 pdf.extractPdf）。
async function uploadPdfLocal(file, force = false, taskId = state.task.id) {
  updateUploadProgress(10);
  const data = await api(`/tasks/${taskId}/papers/pdf`, { method: 'POST', body: { file, force } });
  updateUploadProgress(100);
  return data;
}

async function addPdfFiles(files) {
  const limits = state.config?.limits || DEFAULT_LIMITS;
  const list = Array.from(files || []);
  if (!list.length || !state.task) return;
  const taskId = state.task.id;
  state.importError = null;
  let added = 0;
  for (const file of list) {
    if (state.task?.id !== taskId) return;
    if (state.task.papers.length >= limits.maxPapers) {
      state.importError = { code: 'LIMIT_REACHED', message: `已达 ${limits.maxPapers} 篇上限。` };
      break;
    }
    if (!/\.pdf$/i.test(file.name)) {
      state.importError = { code: 'PDF_ONLY', message: `「${file.name}」不是 .pdf 文件。` };
      continue;
    }
    if (!file.size) {
      state.importError = { code: 'EMPTY_FILE', message: `「${file.name}」为 0 字节。` };
      continue;
    }
    if (file.size > limits.maxPaperBytes) {
      state.importError = { code: 'FILE_TOO_LARGE', message: `「${file.name}」超过 30MB。` };
      continue;
    }
    const total = state.task.papers.reduce((n, p) => n + Number(p.size || 0), 0);
    if (total + file.size > limits.maxTotalBytes) {
      state.importError = { code: 'TOTAL_TOO_LARGE', message: '总上传量将超过 200MB。' };
      break;
    }
    state.upload = { active: true, percent: 0, name: file.name };
    render();
    try {
      let data;
      try {
        data = await uploadPdfLocal(file, false, taskId);
      } catch (err) {
        if (err.code === 'DUPLICATE_FILE' && err.details?.confirmable) {
          const ok = await askConfirm('重复文件', `「${file.name}」与已有文献重复：${err.details.title || ''}。仍要添加吗？`, '仍然添加');
          if (!ok) continue;
          data = await uploadPdfLocal(file, true, taskId);
        } else {
          throw err;
        }
      }
      if (state.task?.id === taskId) {
        syncTask(data.task);
        added += 1;
      }
    } catch (err) {
      state.importError = { code: err.code, message: err.message };
    } finally {
      state.upload = { active: false, percent: 0, name: '' };
    }
  }
  render();
  if (added) toast(`已加入 ${added} 个 PDF 文件。`, 'success');
  if (state.importError) toast(state.importError.message, 'danger');
}

async function addPastePaper(title, abstract, force = false) {
  try {
    const data = await api(`/tasks/${state.task.id}/papers/paste`, { method: 'POST', body: { title, abstract, force } });
    syncTask(data.task);
    return { ok: true };
  } catch (err) {
    if (err.details?.confirmable && !force) {
      const ok = await askConfirm('疑似重复题目', `与已有文献「${err.details.title || ''}」高度相似。仍要添加吗？`, '仍然添加');
      if (ok) return addPastePaper(title, abstract, true);
      return { ok: false, skipped: true };
    }
    throw err;
  }
}

actions.addPaste = async () => {
  const title = document.getElementById('pasteTitle')?.value || '';
  const abstract = document.getElementById('pasteAbstract')?.value || '';
  try {
    const r = await addPastePaper(title, abstract, false);
    if (r.skipped) return;
    const t = document.getElementById('pasteTitle');
    const a = document.getElementById('pasteAbstract');
    if (t) t.value = '';
    if (a) a.value = '';
    state.importError = null;
    render();
    toast('已添加粘贴文献。', 'success');
  } catch (err) {
    const errEl = document.getElementById('pasteError');
    if (errEl) errEl.textContent = err.message;
    else { state.importError = { code: err.code, message: err.message }; render(); }
  }
};

actions.addBatchPaste = async () => {
  const raw = document.getElementById('batchPaste')?.value || '';
  state.batchDraft = raw;
  const byDash = raw.split(/\n\s*-{3,}\s*\n/);
  const blocks = (byDash.length > 1 ? byDash : raw.split(/\n\s*\n+/)).map((b) => b.trim()).filter(Boolean);
  if (!blocks.length) { toast('请先填写批量粘贴内容。', 'warn'); return; }
  let ok = 0;
  const errors = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const title = (lines.shift() || '').trim();
    const abstract = lines.join('\n').trim();
    if (title.length < 5 || abstract.length < 100) {
      errors.push(`${title || '(无题目)'}：题目至少 5 字、摘要至少 100 字`);
      continue;
    }
    try {
      const r = await addPastePaper(title, abstract, false);
      if (r.ok) ok += 1;
    } catch (err) {
      errors.push(`${title}：${err.message}`);
    }
  }
  state.importError = errors.length ? { code: 'BATCH_PARTIAL', message: errors.join('；') } : null;
  if (!errors.length) state.batchDraft = '';
  render();
  toast(`批量添加完成：成功 ${ok} 篇${errors.length ? `，失败 ${errors.length} 篇（内容已保留，可修正后重试）` : ''}。`, errors.length ? 'warn' : 'success');
};

actions.fillDemoPaste = () => {
  state.importTab = 'paste';
  state.batchDraft = DEMO_PASTE.map((d) => `${d.title}\n${d.abstract}`).join('\n\n');
  render();
  toast('已填入 3 篇示例摘要；点击「批量添加」即可（虚构数据）。', 'success');
};

actions.addDoi = async () => {
  const input = document.getElementById('doiInput');
  const errEl = document.getElementById('doiError');
  const url = input?.value.trim() || '';
  if (errEl) errEl.textContent = '';
  if (!url) { if (errEl) errEl.textContent = '请输入 DOI 或 arXiv 链接。'; return; }
  try {
    let data;
    try {
      data = await api(`/tasks/${state.task.id}/papers/url`, { method: 'POST', body: { url } });
    } catch (err) {
      if (err.details?.confirmable) {
        const ok = await askConfirm('疑似重复文献', `与已有文献「${err.details.title || ''}」重复。仍要添加吗？`, '仍然添加');
        if (!ok) return;
        data = await api(`/tasks/${state.task.id}/papers/url`, { method: 'POST', body: { url, force: true } });
      } else {
        throw err;
      }
    }
    syncTask(data.task);
    if (input) input.value = '';
    state.importError = null;
    render();
    toast(data.warning || '已添加 DOI / arXiv 文献。', data.warning ? 'warn' : 'success');
  } catch (err) {
    if (errEl) errEl.textContent = err.message;
    else { state.importError = { code: err.code, message: err.message }; render(); }
  }
};

actions.removePaper = async (el) => {
  const id = el.dataset.id;
  const paper = paperById(id);
  if (!paper) return;
  const ok = await askConfirm('移除文献', `确定移除「${paper.title}」吗？下游分析结果会标记为过期。`, '移除', true);
  if (!ok) return;
  const data = await api(`/tasks/${state.task.id}/papers/${id}`, { method: 'DELETE' });
  syncTask(data.task);
  state.step = 2;
  saveStep();
  render();
  toast('已移除文献。', 'success');
};

actions.nextToParse = async () => {
  const limits = state.config?.limits || DEFAULT_LIMITS;
  if (!state.task) return;
  if (state.task.papers.length < limits.minPapers) { toast(`至少需要 ${limits.minPapers} 篇文献。`, 'warn'); return; }
  if (state.task.papers.length > limits.maxPapers) { toast(`最多 ${limits.maxPapers} 篇文献。`, 'warn'); return; }
  await go(3);
  maybeStartParse();
};

document.addEventListener('dragover', (event) => {
  if (event.target.closest('[data-dropzone]')) event.preventDefault();
});
document.addEventListener('drop', (event) => {
  const zone = event.target.closest('[data-dropzone]');
  if (!zone) return;
  event.preventDefault();
  if (event.dataTransfer?.files?.length) addPdfFiles(event.dataTransfer.files).catch(handleError);
});

function renderJobProgress(job, heading) {
  const steps = job.steps || [];
  const elapsed = job.startedAt ? Math.max(0, Math.round((Date.now() - new Date(job.startedAt).getTime()) / 1000)) : 0;
  const eta = Number(job.etaSeconds || 0);
  return `<div class="card">
    <div class="row between"><h3>${esc(heading)}</h3><span class="badge blue">${Number(job.progress || 0)}%</span></div>
    <div class="progress" style="margin-top:14px"><span style="width:${Math.min(100, Number(job.progress || 0))}%"></span></div>
    <div class="progress-steps">
      ${steps.map((s) => `<div class="pstep ${s.status || ''}">${s.status === 'done' ? '✓' : ''} ${esc(s.name)}</div>`).join('')}
    </div>
    <div class="notice" style="margin-top:14px">当前步骤：<b>${esc(job.step || '处理中')}</b> · 已用时 ${elapsed}s${eta ? ` · 预计剩余约 ${eta}s` : ''}。后台任务在本页面执行；请保持页面打开，关闭或刷新会中断任务（中断后可重试）。</div>
    ${(job.warnings || []).length ? `<div class="notice amber" style="margin-top:8px">${job.warnings.map((w) => esc(w)).join('<br>')}</div>` : ''}
    <div class="row" style="margin-top:12px"><button class="btn btn-sm" data-act="cancelJob">取消任务</button></div>
  </div>`;
}

async function maybeStartParse() {
  const task = state.task;
  if (!task || state.step !== 3) return;
  if (task.job?.status === 'running') {
    if (task.job.kind === 'parse') ensurePolling();
    return;
  }
  const pending = task.papers.filter((p) => p.parseStatus === 'pending');
  if (!pending.length) return;
  const key = `${task.id}:${task.inputVersion}:${pending.map((p) => p.id).join(',')}`;
  if (state.parseKey === key) return;
  state.parseKey = key;
  try {
    const data = await api(`/tasks/${task.id}/parse`, { method: 'POST', body: {} });
    if (data.started) {
      syncTask(data.task);
      ensurePolling();
      render();
    } else {
      toast(data.message || '没有待解析的文献。', 'warn');
    }
  } catch (err) {
    state.importError = { code: err.code, message: err.message };
    handleError(err);
    render();
  }
}

async function startParseFor(ids, force = true) {
  if (!state.task) return;
  const body = { force };
  if (ids && ids.length) body.paperIds = ids;
  const data = await api(`/tasks/${state.task.id}/parse`, { method: 'POST', body });
  syncTask(data.task);
  if (data.started) {
    ensurePolling();
    toast('已开始解析，请稍候。', 'success');
  } else {
    toast(data.message || '没有待解析的文献。', 'warn');
  }
  render();
}

function renderS3() {
  const task = state.task;
  if (!task) return `<div class="card"><h2>尚未创建任务</h2><button class="btn btn-primary" data-act="home">返回第一步</button></div>`;
  const jobRunning = task.job?.status === 'running' && task.job.kind === 'parse';
  const jobFailed = task.job?.kind === 'parse' && ['failed', 'cancelled'].includes(task.job?.status);
  const parsed = task.papers.filter((p) => p.parseStatus === 'parsed');
  const failed = task.papers.filter((p) => p.parseStatus === 'failed');
  const pending = task.papers.filter((p) => p.parseStatus === 'pending' || p.parseStatus === 'parsing');
  const unconfirmed = parsed.filter((p) => !p.confirmed);
  if (pending.length && !jobRunning) setTimeout(() => { maybeStartParse().catch(handleError); }, 0);
  return `
  <div class="row between" style="margin-bottom:14px">
    <div><h2 style="font-size:20px">3. 解析确认</h2><p class="muted small">检查字段与置信度；失败项需重新解析或剔除。${task.mode === 'review' ? '审阅模式：逐项确认。' : '快速模式：仅自动通过高置信、完整且无异常的解析项。'}</p></div>
    <div class="row">
      <span class="badge ${failed.length ? 'red' : jobRunning || pending.length ? 'amber' : 'green'}">${jobRunning ? '解析中' : failed.length ? `${failed.length} 篇失败` : pending.length ? `${pending.length} 篇待解析` : '解析完成'}</span>
      <span class="badge">已确认 ${parsed.filter((p) => p.confirmed).length}/${parsed.length}</span>
      <button class="btn btn-sm" data-act="toggleMode">切换到${task.mode === 'fast' ? '审阅' : '快速'}模式</button>
    </div>
  </div>
  ${task.gapsInputVersion !== null && task.stale?.gaps ? '<div class="notice amber" style="margin-bottom:12px">文献、字段或模式已变更：此前的缺口/选题/报告已标记为过期，需要重新分析。</div>' : ''}
  ${jobRunning ? renderJobProgress(task.job, '正在解析文献') : ''}
  ${jobFailed ? `<div class="notice red" style="margin-bottom:12px"><b>解析任务失败（${esc(task.job.error?.code || 'ERROR')}）</b><br>${esc(task.job.error?.message || '未知错误')}
    <div class="row" style="margin-top:8px"><button class="btn btn-sm" data-act="retryParseFailed">重试失败项</button><button class="btn btn-sm" data-act="settings">检查设置</button></div></div>` : ''}
  ${state.importError ? `<div class="notice red" style="margin-bottom:12px"><b>${esc(state.importError.code || 'ERROR')}</b>：${esc(state.importError.message)} <button class="btn btn-sm btn-ghost" data-act="clearImportError">知道了</button></div>` : ''}
  <div class="stack">${task.papers.map((p) => renderPaperCard(p)).join('')}</div>
  <div class="row" style="margin-top:16px">
    <button class="btn" data-act="nav" data-step="2">返回导入</button>
    <span class="spacer"></span>
    ${task.mode === 'review' && unconfirmed.length ? '<button class="btn" data-act="confirmAllPapers">全部确认</button>' : ''}
    <button class="btn btn-primary" data-act="continueFromParse">处理完成，继续</button>
  </div>`;
}

function renderPaperCard(p) {
  if (p.parseStatus === 'failed') {
    const f = p.fail || {};
    return `<div class="card fail-card" id="fail-${p.id}">
      <div class="row between" style="align-items:flex-start">
        <div style="flex:1;min-width:0">
          <div class="row">
            <span class="badge red">解析失败</span>
            <span class="badge">阶段：${esc(f.stage || '未知')}</span>
            <span class="badge">错误码：${esc(f.code || 'ERROR')}</span>
          </div>
          <h3 style="margin-top:7px">${esc(p.title)}</h3>
          <div class="muted small">${sourceLabel(p.sourceType)} · ${esc(p.authors || '未报告')} · ${esc(p.year || '未报告')}</div>
        </div>
        <div class="row">
          <button class="btn btn-sm" data-act="reparsePaper" data-id="${p.id}">重新解析</button>
          <button class="btn btn-sm" data-act="replacePaper" data-id="${p.id}">替换文件</button>
          <button class="btn btn-sm btn-danger" data-act="removePaperS3" data-id="${p.id}">剔除</button>
        </div>
      </div>
      <div class="notice red" style="margin-top:12px"><b>失败原因：${esc(f.title || '解析失败')}</b><br>${esc(f.reason || '')}<br><span class="small">${esc(f.detail || '')}</span></div>
      <div class="notice" style="margin-top:8px"><b>建议下一步：</b>${esc(f.suggestion || '可重新解析或剔除该文献。')}</div>
      <div class="small muted" style="margin-top:8px">该文献不会进入分析；其余文献不受影响。可重试：${f.retryable ? '是' : '否'}。</div>
    </div>`;
  }
  if (p.parseStatus === 'pending' || p.parseStatus === 'parsing') {
    return `<div class="card" style="border-color:#fde68a;background:#fffdf5">
      <div class="row between">
        <div><span class="badge amber">${p.parseStatus === 'parsing' ? '解析中' : '待解析'}</span><h3 style="margin-top:6px">${esc(p.title)}</h3>
          <div class="muted small">${sourceLabel(p.sourceType)} · ${fmtSize(p.size)}</div></div>
        <div class="row">
          <button class="btn btn-sm" data-act="reparsePaper" data-id="${p.id}">立即解析</button>
          <button class="btn btn-sm btn-danger" data-act="removePaperS3" data-id="${p.id}">剔除</button>
        </div>
      </div>
    </div>`;
  }
  return `<div class="card" style="${p.confidence === 'high' ? '' : 'border-color:#fde68a;background:#fffdf5'}">
    <div class="row between" style="align-items:flex-start">
      <div style="flex:1;min-width:0">
        <div class="row">
          <span class="badge ${p.confidence === 'high' ? 'green' : p.confidence === 'medium' ? 'amber' : 'red'}">置信度 ${confLabel(p.confidence)}</span>
          <span class="badge">${sourceLabel(p.sourceType)}</span>
          <span class="badge ${p.confirmed ? 'green' : 'amber'}">${p.confirmed ? '已确认' : '待确认'}</span>
          ${p.isDemo ? '<span class="badge purple">示例文献</span>' : ''}
          ${p.mock ? '<span class="badge amber">Mock 元数据</span>' : ''}
        </div>
        <h3 style="margin-top:7px">${esc(p.title)}</h3>
        <div class="muted small">${esc(p.authors || '未报告')} · ${esc(p.year || '未报告')} · ${esc(p.venue || '未报告')}${p.textStats ? ` · ${p.textStats.chars} 字符 / ${p.textStats.pages || 0} 页` : ''}</div>
      </div>
      <div class="row">
        ${!p.confirmed ? `<button class="btn btn-sm btn-primary" data-act="confirmPaper" data-id="${p.id}">确认</button>` : `<button class="btn btn-sm" data-act="confirmPaper" data-id="${p.id}">取消确认</button>`}
        <button class="btn btn-sm" data-act="editPaper" data-id="${p.id}">编辑</button>
        <button class="btn btn-sm" data-act="reparsePaper" data-id="${p.id}">重新解析</button>
        <button class="btn btn-sm btn-danger" data-act="removePaperS3" data-id="${p.id}">剔除</button>
      </div>
    </div>
    <div class="field-grid">
      <div class="field"><b>研究问题</b><p>${esc(p.fields?.researchQuestion || '未报告')}</p></div>
      <div class="field"><b>方法</b><p>${esc(p.fields?.method || '未报告')}</p></div>
      <div class="field"><b>主要结论</b><p>${esc(p.fields?.conclusion || '未报告')}</p></div>
      <div class="field"><b>局限性</b><p>${esc(p.fields?.limitation || '未报告')}</p></div>
    </div>
    ${p.abstract ? `<div class="evidence-mini"><b>摘要片段</b><br>${esc(String(p.abstract).slice(0, 260))}${String(p.abstract).length > 260 ? '…' : ''}</div>` : ''}
    ${(p.fieldQuotes || []).length ? `<div class="small muted" style="margin-top:6px">已校验字段引文 ${p.fieldQuotes.length} 条（高风险字段均可回到原文）。</div>` : ''}
    ${(p.anomalies || []).length ? `<div class="notice amber" style="margin-top:8px">需注意：${p.anomalies.map(esc).join('；')}</div>` : ''}
  </div>`;
}

actions.confirmPaper = async (el) => {
  const p = paperById(el.dataset.id);
  if (!p) return;
  const data = await api(`/tasks/${state.task.id}/papers/${p.id}`, { method: 'PATCH', body: { confirmed: !p.confirmed } });
  syncTask(data.task);
  render();
};

actions.confirmAllPapers = async () => {
  const parsed = state.task.papers.filter((p) => p.parseStatus === 'parsed' && !p.confirmed);
  for (const p of parsed) {
    const data = await api(`/tasks/${state.task.id}/papers/${p.id}`, { method: 'PATCH', body: { confirmed: true } });
    syncTask(data.task);
  }
  render();
  toast('已全部确认。', 'success');
};

actions.toggleMode = async () => {
  const next = state.task.mode === 'fast' ? 'review' : 'fast';
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { mode: next } });
  syncTask(data.task);
  render();
  toast(`已切换到${next === 'fast' ? '快速' : '审阅'}模式；请重新确认解析项。`, 'success');
};

function editPaperModal(id) {
  const p = paperById(id);
  if (!p) return;
  const body = `<div class="stack">
    <div><label class="label" for="editTitle">题目</label><input type="text" id="editTitle" value="${esc(p.title)}"></div>
    <div class="row" style="gap:10px">
      <div style="flex:1"><label class="label" for="editAuthors">作者</label><input type="text" id="editAuthors" value="${esc(p.authors || '')}"></div>
      <div style="width:120px"><label class="label" for="editYear">年份</label><input type="text" id="editYear" value="${esc(p.year || '')}"></div>
    </div>
    <div><label class="label" for="editVenue">期刊/会议</label><input type="text" id="editVenue" value="${esc(p.venue || '')}"></div>
    <div><label class="label" for="editAbstract">摘要（${p.sourceType === 'pdf' ? 'PDF 摘要仅作元数据，正文证据仍来自页级文本' : '将作为该文献的文本与证据来源'}）</label>
      <textarea id="editAbstract" maxlength="4000">${esc(p.abstract || '')}</textarea></div>
    <div><label class="label" for="editRq">研究问题</label><textarea id="editRq">${esc(p.fields?.researchQuestion || '')}</textarea></div>
    <div><label class="label" for="editMethod">方法</label><textarea id="editMethod">${esc(p.fields?.method || '')}</textarea></div>
    <div><label class="label" for="editConclusion">主要结论</label><textarea id="editConclusion">${esc(p.fields?.conclusion || '')}</textarea></div>
    <div><label class="label" for="editLimitation">局限性</label><textarea id="editLimitation">${esc(p.fields?.limitation || '')}</textarea></div>
    <div class="notice amber">编辑会改变输入版本，旧的缺口/选题/报告将标记为过期。人工编辑字段等同确认该篇。</div>
  </div>`;
  openModal('编辑解析字段', body, [
    { label: '取消' },
    {
      label: '保存',
      kind: 'primary',
      noRerender: true,
      run: () => {
        savePaperEdit(p.id).then(() => { closeModal(); toast('已保存；下游结果已标记过期。', 'success'); render(); }).catch(handleError);
        return false;
      },
    },
  ], true);
}

async function savePaperEdit(id) {
  const body = {
    title: document.getElementById('editTitle')?.value.trim(),
    authors: document.getElementById('editAuthors')?.value.trim(),
    year: document.getElementById('editYear')?.value.trim(),
    venue: document.getElementById('editVenue')?.value.trim(),
    abstract: document.getElementById('editAbstract')?.value,
    fields: {
      researchQuestion: document.getElementById('editRq')?.value,
      method: document.getElementById('editMethod')?.value,
      conclusion: document.getElementById('editConclusion')?.value,
      limitation: document.getElementById('editLimitation')?.value,
    },
  };
  const data = await api(`/tasks/${state.task.id}/papers/${id}`, { method: 'PATCH', body });
  syncTask(data.task);
  const pending = state.task.papers.filter((p) => p.parseStatus === 'pending');
  state.parseKey = pending.length
    ? `${state.task.id}:${state.task.inputVersion}:${pending.map((p) => p.id).join(',')}`
    : '';
}

actions.editPaper = (el) => editPaperModal(el.dataset.id);

actions.reparsePaper = async (el) => {
  await startParseFor([el.dataset.id], true);
};

actions.retryParseFailed = async () => {
  const ids = state.task.papers.filter((p) => p.parseStatus === 'failed' || p.parseStatus === 'pending').map((p) => p.id);
  if (!ids.length) { toast('没有失败或待解析的文献。', 'warn'); return; }
  await startParseFor(ids, true);
};

actions.removePaperS3 = async (el) => {
  const p = paperById(el.dataset.id);
  if (!p) return;
  const ok = await askConfirm('剔除文献', `确定剔除「${p.title}」吗？该文献不参与分析；下游结果将过期。`, '剔除', true);
  if (!ok) return;
  const data = await api(`/tasks/${state.task.id}/papers/${p.id}`, { method: 'DELETE' });
  syncTask(data.task);
  render();
  toast('已剔除文献。', 'success');
};

actions.replacePaper = async (el) => {
  const p = paperById(el.dataset.id);
  if (!p) return;
  const ok = await askConfirm('替换失败文献', '将移除该失败文献并返回导入页重新选择文件。是否继续？', '替换');
  if (!ok) return;
  const data = await api(`/tasks/${state.task.id}/papers/${p.id}`, { method: 'DELETE' });
  syncTask(data.task);
  state.parseKey = '';
  state.step = 2;
  saveStep();
  render();
  toast('请重新选择文本型 PDF。', 'success');
};

actions.continueFromParse = async () => {
  const task = state.task;
  if (task.job?.status === 'running' && task.job.kind === 'parse') { toast('解析仍在进行，请稍候。', 'warn'); return; }
  const failed = task.papers.filter((p) => p.parseStatus === 'failed');
  if (failed.length) {
    toast('请先重新解析或剔除失败文献。', 'warn');
    document.getElementById(`fail-${failed[0].id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  const parsed = task.papers.filter((p) => p.parseStatus === 'parsed');
  if (parsed.length < DEFAULT_LIMITS.minPapers) { toast(`至少需要 ${DEFAULT_LIMITS.minPapers} 篇解析成功的文献。`, 'warn'); return; }
  const unconfirmed = parsed.filter((p) => !p.confirmed);
  if (task.mode === 'review' && unconfirmed.length) {
    const ok = await askConfirm('仍有未确认项', `还有 ${unconfirmed.length} 篇未确认。是否全部确认并继续？`, '全部确认并继续');
    if (!ok) return;
    for (const p of unconfirmed) {
      const data = await api(`/tasks/${state.task.id}/papers/${p.id}`, { method: 'PATCH', body: { confirmed: true } });
      syncTask(data.task);
    }
  } else if (task.mode === 'fast' && unconfirmed.length) {
    const ok = await askConfirm('存在未自动通过的解析项', `有 ${unconfirmed.length} 篇非高置信/不完整/有异常的解析项未确认。快速模式只自动通过「高置信 + 完整 + 无异常」。确认后将以你的确认状态继续。`, '确认并继续');
    if (!ok) return;
    for (const p of unconfirmed) {
      const data = await api(`/tasks/${state.task.id}/papers/${p.id}`, { method: 'PATCH', body: { confirmed: true } });
      syncTask(data.task);
    }
  }
  await go(4);
};

actions.cancelJob = async () => {
  if (!state.task?.job || state.task.job.status !== 'running') { toast('没有正在运行的任务。', 'warn'); return; }
  await api(`/tasks/${state.task.id}/jobs/cancel`, { method: 'POST' });
  toast('已请求取消，等待后台停止…', 'warn');
  ensurePolling();
};

function renderS4() {
  const task = state.task;
  if (!task) return `<div class="card"><h2>尚未创建任务</h2><button class="btn btn-primary" data-act="home">返回第一步</button></div>`;
  const limits = state.config?.limits || DEFAULT_LIMITS;
  const capacity = limits.maxPapers - task.papers.length;
  const results = task.supplement?.results || [];
  const searchError = state.searchError || task.supplement?.error || '';
  return `
  <div class="row between" style="margin-bottom:14px">
    <div><h2 style="font-size:20px">4. 联网补充（可选）</h2><p class="muted small">默认关闭。开启后检索 OpenAlex / Crossref；结果需勾选才纳入，合计仍不超过 ${limits.maxPapers} 篇。失败不影响主流程。</p></div>
    <span class="badge ${task.webEnabled ? 'green' : ''}">${task.webEnabled ? '已开启' : '默认关闭'}</span>
  </div>
  <div class="grid2">
    <section class="card">
      <div class="row between">
        <div><h3>联网补充开关</h3><p class="muted small">仅开放学术库；不接入 CNKI / 万方。</p></div>
        <button class="switch ${task.webEnabled ? 'on' : ''}" role="switch" aria-checked="${task.webEnabled ? 'true' : 'false'}" data-act="toggleWeb"><span></span></button>
      </div>
      <div class="divider"></div>
      ${!task.webEnabled ? `<div class="notice">联网补充已关闭，可直接进入缺口分析；当前流程不依赖联网。</div>` : `
        <label class="label" for="webKeyword">检索关键词</label>
        <div class="row">
          <input type="text" id="webKeyword" style="flex:1" value="${esc(state.searchQuery || task.field || '')}" maxlength="200">
          <button class="btn btn-primary" data-act="searchWeb" ${state.searchLoading ? 'disabled' : ''}>${state.searchLoading ? '检索中…' : '检索'}</button>
        </div>
        <div class="hint">${state.config?.mode === 'mock' ? 'Mock 模式：返回内置示例候选，不访问真实网络。' : '将访问 api.openalex.org 与 api.crossref.org；仅发送检索关键词，通常 1–5 秒。'}</div>
        <div class="hint">联网检索本身不产生模型费用；纳入补充文献后，后续分析的 token 与时长会增加。</div>
        ${state.searchLoading ? '<div class="notice blue" style="margin-top:12px">正在检索开放学术库…</div>' : ''}
        ${searchError ? `<div class="notice red" style="margin-top:12px">${esc(searchError)} <button class="btn btn-sm" style="margin-left:8px" data-act="searchWeb">重试</button></div>` : ''}
        ${(task.supplement?.errors || []).length ? `<div class="notice amber" style="margin-top:8px">部分来源失败：${(task.supplement.errors || []).map(esc).join('；')}。已返回的结果仍可使用。</div>` : ''}
        ${renderWebResults(results, capacity)}
      `}
      <div class="divider"></div>
      <div class="row">
        <button class="btn" data-act="nav" data-step="3">返回解析确认</button>
        <span class="spacer"></span>
        <button class="btn btn-primary" data-act="nextToAnalysis">${task.webEnabled ? '完成补充，进入缺口分析' : '跳过，进入缺口分析'}</button>
      </div>
    </section>
    <aside class="card">
      <h3>当前文献集</h3>
      <div class="divider"></div>
      <div class="stat"><b>${task.papers.length} 篇</b><span>还可加入 ${Math.max(0, capacity)} 篇</span></div>
      <div class="notice" style="margin-top:12px">补充文献加入后仍为「待解析」；开始缺口分析时会先自动解析，失败项不会阻断其余文献。</div>
      <div class="divider"></div>
      <p class="small muted">补充论文会进入本次任务白名单；未勾选的检索结果不会参与证据校验。</p>
    </aside>
  </div>`;
}

function renderWebResults(results, capacity) {
  if (!results.length) return '';
  return `<div style="margin-top:14px">
    <div class="row between"><b>检索结果</b><span class="small muted">已选 ${state.webSelected.size} 条 · 还可加入 ${Math.max(0, capacity)} 篇</span></div>
    ${results.map((r) => {
      const added = r.added || state.task.papers.some((p) => (p.doi && r.doi && p.doi.toLowerCase() === String(r.doi).toLowerCase()));
      const disabled = added || !r.canAdd;
      return `<div class="paper-row">
        <input type="checkbox" ${state.webSelected.has(r.id) ? 'checked' : ''} ${disabled ? 'disabled' : ''} data-change="toggleWebSelect" data-id="${esc(r.id)}">
        <div class="paper-main">
          <div class="paper-title" title="${esc(r.title)}">${esc(r.title)}</div>
          <div class="muted small">${esc(r.authors || '作者未报告')} · ${esc(r.year || '年份未报告')} · ${esc(r.source || '')} · 相关度 ${Math.round(Number(r.relevance || 0) * 100)}%${added ? ' · 已加入' : ''}${!r.canAdd ? ' · 无可用摘要' : ''}</div>
          ${r.abstract ? `<div class="small" style="margin-top:3px;color:#374151">${esc(r.abstract.slice(0, 160))}${r.abstract.length > 160 ? '…' : ''}</div>` : ''}
          ${r.doi ? `<div class="small muted">DOI: ${esc(r.doi)}</div>` : ''}
        </div>
      </div>`;
    }).join('')}
    <div class="row" style="margin-top:10px">
      <button class="btn btn-primary" data-act="addWebSelected" ${state.webSelected.size ? '' : 'disabled'}>加入所选（${state.webSelected.size}）</button>
      <span class="small muted">只能加入有摘要的结果；重复 DOI/题目会自动跳过。</span>
    </div>
  </div>`;
}

actions.toggleWeb = async () => {
  const next = !state.task.webEnabled;
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { webEnabled: next } });
  syncTask(data.task);
  if (!next) state.webSelected = new Set();
  render();
  toast(next ? '已开启联网补充；检索会访问开放学术库。' : '已关闭联网补充。', 'success');
};

actions.searchWeb = async () => {
  if (!state.task?.webEnabled) { toast('请先开启联网补充。', 'warn'); return; }
  const input = document.getElementById('webKeyword');
  const query = (input?.value || state.searchQuery || '').trim();
  if (query.length < 2) { toast('请输入至少 2 个字符的检索关键词。', 'warn'); return; }
  state.searchQuery = query;
  state.searchLoading = true;
  state.searchError = '';
  state.webSelected = new Set();
  render();
  try {
    const data = await api(`/tasks/${state.task.id}/supplement/search`, { method: 'POST', body: { query } });
    syncTask(data.task);
    if ((data.errors || []).length) state.searchError = `部分来源失败：${data.errors.join('；')}`;
    state.searchLoading = false;
    render();
    toast(`检索完成：${(data.results || []).length} 条候选。`, 'success');
  } catch (err) {
    state.searchLoading = false;
    state.searchError = err.message;
    render();
  }
};

actions.toggleWebSelect = (el) => {
  const id = el.dataset.id;
  if (el.checked) {
    const capacity = (state.config?.limits?.maxPapers || 10) - state.task.papers.length;
    if (state.webSelected.size >= capacity) {
      el.checked = false;
      toast(`最多还能加入 ${capacity} 篇。`, 'warn');
      return;
    }
    state.webSelected.add(id);
  } else {
    state.webSelected.delete(id);
  }
  render();
};

actions.addWebSelected = async () => {
  const ids = [...state.webSelected];
  if (!ids.length) { toast('请先勾选检索结果。', 'warn'); return; }
  const data = await api(`/tasks/${state.task.id}/supplement/add`, { method: 'POST', body: { candidateIds: ids } });
  syncTask(data.task);
  state.webSelected = new Set();
  render();
  const skipped = data.skipped || [];
  toast(`已加入 ${data.addedPaperIds?.length || 0} 篇补充文献${skipped.length ? `，跳过 ${skipped.length} 条` : ''}。`, skipped.length ? 'warn' : 'success');
};

actions.nextToAnalysis = async () => {
  if (state.task.mode === 'review' && (state.task.papers || []).some((p) => p.parseStatus === 'pending' || (p.parseStatus === 'parsed' && !p.confirmed))) {
    toast('审阅模式：请先在解析确认页解析并逐项确认文献。', 'warn');
    await go(3);
    return;
  }
  await go(5);
};

function gapById(id) {
  return state.task?.gaps?.find((g) => g.id === id) || null;
}

function costText() {
  const config = state.config;
  if (!config) return '—';
  if (config.mode === 'mock') return '¥0（Mock 模式）';
  const base = config.costEstimate || {};
  const n = Math.max(1, (state.task?.papers || []).filter((p) => p.parseStatus !== 'failed').length);
  const low = Number(base.low || 0) * n / 5;
  const high = Number(base.high || 0) * n / 5;
  return `约 ¥${low.toFixed(2)}–¥${high.toFixed(2)}`;
}

function renderS5() {
  const task = state.task;
  if (!task) return `<div class="card"><h2>尚未创建任务</h2><button class="btn btn-primary" data-act="home">返回第一步</button></div>`;
  const job = task.job;
  let badgeClass = 'amber';
  let badgeText = '待分析';
  if (job?.status === 'running') { badgeClass = 'blue'; badgeText = '处理中'; }
  else if (task.gapsInputVersion !== null && task.gapsInputVersion === task.inputVersion) {
    if (task.gaps.length) { badgeClass = 'green'; badgeText = `${task.gaps.length} 条缺口`; }
    else { badgeClass = 'amber'; badgeText = '证据不足'; }
  } else if (task.gapsInputVersion !== null) { badgeClass = 'red'; badgeText = '结果过期'; }
  const header = `<div class="row between" style="margin-bottom:14px">
    <div><h2 style="font-size:20px">5. 缺口分析</h2><p class="muted small">六类缺口 + 逐字证据 + 置信度；无证据不输出，低置信不进入选题。</p></div>
    <span class="badge ${badgeClass}">${esc(badgeText)}</span>
  </div>`;
  if (job?.status === 'running' && job.kind === 'parse') {
    return header + renderJobProgress(job, '正在解析补充文献') + `<div class="row" style="margin-top:12px"><button class="btn" data-act="nav" data-step="3">返回解析确认</button></div>`;
  }
  if (job?.status === 'running' && job.kind === 'analyze') {
    return header + renderJobProgress(job, '正在分析') + `<div class="row" style="margin-top:12px"><button class="btn" data-act="nav" data-step="4">返回联网补充</button></div>`;
  }
  if (job?.kind === 'analyze' && job.status === 'failed') {
    return header + `<div class="card" style="border-color:#fecaca">
      <span class="badge red">分析失败</span>
      <h3 style="margin-top:8px">${esc(job.error?.code || 'MODEL_ERROR')}</h3>
      <p class="muted" style="margin-top:6px">${esc(job.error?.message || '模型服务暂时不可用。')}</p>
      ${(job.warnings || []).length ? `<div class="notice amber" style="margin-top:8px">${job.warnings.map(esc).join('<br>')}</div>` : ''}
      <div class="row" style="margin-top:14px">
        <button class="btn btn-primary" data-act="retryAnalysis">重试</button>
        <button class="btn" data-act="nav" data-step="4">返回联网补充</button>
        <button class="btn btn-ghost" data-act="settings">检查设置</button>
        ${task.history?.length ? '<button class="btn btn-ghost" data-act="openHistory">历史版本</button>' : ''}
      </div>
      <div class="notice" style="margin-top:10px">已完成的解析结果不会丢失；分析失败不会输出任何未经校验的缺口。</div>
    </div>`;
  }
  if (job?.kind === 'analyze' && job.status === 'cancelled') {
    return header + `<div class="notice amber">上一次分析已取消；已完成的解析结果保留，可重新开始。</div>` + renderAnalysisIdle();
  }
  const gapsStale = task.gapsInputVersion === null || task.gapsInputVersion !== task.inputVersion;
  if (gapsStale) {
    return header + renderAnalysisIdle(true);
  }
  if (!task.gaps.length) return header + renderAnalysisInsufficient();
  return header + renderAnalysisDone();
}

function renderAnalysisIdle(stale = false) {
  const task = state.task;
  const config = state.config || {};
  const providerLabel = config.provider?.label || '模型服务';
  const limits = config.limits || DEFAULT_LIMITS;
  const extractMaxChars = Number(limits.extractMaxChars) || 60000;
  const materialsMaxChars = Number(limits.materialsMaxChars) || 200000;
  const usable = task.papers.filter((p) => p.parseStatus !== 'failed').length;
  const parsed = task.papers.filter((p) => p.parseStatus === 'parsed').length;
  const likelyTruncated = task.papers.filter((p) => Number(p.textStats?.chars || 0) > extractMaxChars).length;
  const totalChars = task.papers.reduce((n, p) => n + Number(p.textStats?.chars || 0), 0);
  const contextRisk = likelyTruncated > 0 || totalChars > materialsMaxChars;
  return `<div class="grid2">
    <section class="card">
      ${stale && task.gapsInputVersion !== null ? '<div class="notice amber" style="margin-bottom:12px">文献或解析结果已变更，上一次缺口结果已过期；旧结果保留在历史版本中，不再参与导出。</div>' : ''}
      <h3>准备分析 ${usable} 篇文献</h3>
      <p class="muted small" style="margin-top:6px">预计耗时：${config.mode === 'mock' ? '约 3 秒（Mock）' : '约 1–3 分钟'} · 费用：${costText()} · 联网${task.webEnabled ? '开启' : '关闭'} · 已解析 ${parsed} 篇</p>
      <div class="divider"></div>
      <div class="stack">
        <div class="notice blue">按六类缺口展开：理论 theory、方法 method、情境 context、数据 data、结论冲突 conflict、实践空白 practice。</div>
        ${config.mode === 'unconfigured' ? '<div class="notice red">未配置模型服务 API Key，分析不可用。请在「设置」中填写 API Key，或使用 Mock 模式（?mock=1）体验完整流程。</div>' : ''}
        ${task.mode === 'review' && task.papers.some((p) => p.parseStatus === 'pending' || (p.parseStatus === 'parsed' && !p.confirmed))
          ? '<div class="notice amber">审阅模式仍有未解析或未确认的文献；请先返回第 3 步处理。<button class="btn btn-sm" style="margin-left:8px" data-act="nav" data-step="3">返回解析确认</button></div>'
          : ''}
        ${config.mode === 'mock' ? '<div class="notice amber">Mock 模式：结果由确定性规则从文献文本中提取，不是真实模型分析，也不调用外部 API。</div>' : `<div class="notice">分析会调用 ${esc(providerLabel)}；文献文本将发送给该模型服务。请勿导入敏感或未授权材料。</div>`}
        ${contextRisk ? `<div class="notice amber"><b>上下文预检</b>：预计 ${likelyTruncated} 篇超过 ${extractMaxChars} 字符抽取窗口（超长文本按头 70% / 尾 30% 抽取，中间内容不送入模型），当前已解析文本合计 ${totalChars} 字符；超过上下文预算 ${materialsMaxChars} 字符的文献可能不会被纳入缺口提示，完成后会在审计与报告中记录截断/未纳入数量。</div>` : ''}
        <div class="row">
          <button class="btn btn-primary" data-act="startAnalysis" ${config.mode === 'unconfigured' ? 'disabled' : ''}>开始分析</button>
          <button class="btn" data-act="nav" data-step="4">返回联网补充</button>
          <button class="btn btn-ghost" data-act="settings">设置与 Key 状态</button>
          ${task.history?.length ? '<button class="btn btn-ghost" data-act="openHistory">历史版本</button>' : ''}
        </div>
      </div>
    </section>
    <aside class="card">
      <h3>证据红线</h3>
      <div class="divider"></div>
      <ul class="help-list small">
        <li>每条缺口至少 1 条逐字证据</li>
        <li>证据必须属于本次任务且逐字匹配（NFKC / 空白 / 标点 / 大小写归一化）</li>
        <li>PDF 证据记录页码与段落；粘贴/DOI 记录 section 与字符偏移</li>
        <li>校验失败 → 重试一次 → 仍失败则丢弃证据；缺口无证据则不输出</li>
        <li>低置信缺口可以查看，但不会进入候选选题</li>
      </ul>
      <div class="divider"></div>
      <div class="notice">审计视图会记录模型、提示词版本、输入哈希、token 与费用估算。</div>
    </aside>
  </div>`;
}

function renderAnalysisInsufficient() {
  const task = state.task;
  const stats = task.gapStats || {};
  return `<div class="card">
    <span class="badge amber">证据不足</span>
    ${task.analysisInfo?.sameInput ? '<div class="notice amber" style="margin-top:10px"><b>同输入重跑</b>：输入哈希与上一版相同，模型输出可能有差异；请以证据和补充方向逐条核对。</div>' : ''}
    ${(task.analysisInfo?.warnings || []).length ? `<div class="notice amber" style="margin-top:10px"><b>上下文/截断警告</b><br>${task.analysisInfo.warnings.map(esc).join('<br>')}</div>` : ''}
    <h3 style="margin-top:8px">没有缺口通过证据校验</h3>
    <p class="muted" style="margin-top:6px">本轮检查 ${Number(stats.checkedGaps || 0)} 条候选缺口，0 条通过逐字证据校验。系统按证据红线拒绝输出缺口结论；这不等于文献没有可研究的问题。</p>
    <div class="notice blue" style="margin-top:12px"><b>证据不足分析报告</b>：文献重合度矩阵与 Top3 重合对、共通主题、输入覆盖观察、≥3 条补充方向（检索式 / 论文类型 / 优先级）；全部标注「非缺口结论/待验证」。</div>
    ${Number(stats.rejectedEvidence || 0) ? `<div class="small muted" style="margin-top:8px">被拒绝的未匹配证据：${stats.rejectedEvidence} 条；被丢弃缺口：${stats.rejectedGaps || 0} 条。</div>` : ''}
    <div class="row" style="margin-top:14px">
      <button class="btn btn-primary" data-act="viewInsufficientReport">查看证据不足分析报告</button>
      <button class="btn" data-act="addMorePapers">补充文献</button>
      <button class="btn" data-act="enableWebAndBack">开启联网补充</button>
      <button class="btn" data-act="retryAnalysis">重新分析</button>
      ${task.history?.length ? '<button class="btn btn-ghost" data-act="openHistory">历史版本</button>' : ''}
    </div>
    <div class="notice amber" style="margin-top:12px">该报告是描述性分析与检索建议，不是研究缺口结论；补充文献后需重新分析，再由逐字证据决定是否成立。</div>
  </div>`;
}

function renderAnalysisDone() {
  const task = state.task;
  const gaps = task.gaps || [];
  const papers = task.papers.filter((p) => p.parseStatus !== 'failed');
  const types = [...new Set(gaps.map((g) => g.typeLabel))];
  const filtered = gaps.filter((g) => (
    (state.gapFilter.type === 'all' || g.typeLabel === state.gapFilter.type)
    && (state.gapFilter.conf === 'all' || g.confidence === state.gapFilter.conf)
  ));
  const selected = new Set(task.selectedGapIds || []);
  const selectable = gaps.filter((g) => gapSelectable(g));
  const evidenceCount = gaps.reduce((n, g) => n + g.evidence.length, 0);
  const reviewMode = task.mode === 'review';
  const reviewedGapIds = new Set(task.reviewedGapIds || []);
  const unreviewedGaps = gaps.filter((g) => !reviewedGapIds.has(g.id));
  return `
  <div class="grid3">
    <div class="stat"><b>${gaps.length}</b><span>研究缺口</span></div>
    <div class="stat"><b>100%</b><span>证据完整率（${evidenceCount} 条已校验）</span></div>
    <div class="stat"><b>${task.papers.length}</b><span>纳入文献</span></div>
  </div>
  ${task.analysisInfo?.sameInput ? '<div class="notice amber" style="margin-top:12px"><b>同输入重跑</b>：本次分析输入与上一版相同（inputHash 相同），模型输出可能有差异；请以逐字证据逐条核对，并在报告中对比上一版哈希。</div>' : ''}
  ${(task.analysisInfo?.warnings || []).length ? `<div class="notice amber" style="margin-top:12px"><b>上下文/截断警告</b><br>${task.analysisInfo.warnings.map(esc).join('<br>')}<br><span class="small">未纳入上下文文献 ${task.analysisInfo.omittedPapers || 0} 篇；超过抽取窗口 ${task.analysisInfo.extractionTruncatedPapers || 0} 篇。以上信息会进入报告审计。</span></div>` : ''}
  <section class="card" style="margin-top:14px">
    <div class="row between">
      <div><h3>一页速读</h3><p class="muted small">先看 Top3 缺口；详细证据与矩阵在下方。</p></div>
      <div class="row">
        <select data-change="gapFilter" data-key="type" style="width:auto">
          <option value="all">全部类型</option>
          ${types.map((t) => `<option ${state.gapFilter.type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
        </select>
        <select data-change="gapFilter" data-key="conf" style="width:auto">
          <option value="all" ${state.gapFilter.conf === 'all' ? 'selected' : ''}>全部置信度</option>
          <option value="high" ${state.gapFilter.conf === 'high' ? 'selected' : ''}>高</option>
          <option value="medium" ${state.gapFilter.conf === 'medium' ? 'selected' : ''}>中</option>
          <option value="low" ${state.gapFilter.conf === 'low' ? 'selected' : ''}>低</option>
        </select>
        <button class="btn btn-sm" data-act="setGapView" data-view="${state.gapView === 'cards' ? 'matrix' : 'cards'}">${state.gapView === 'cards' ? '矩阵视图' : '卡片视图'}</button>
      </div>
    </div>
    <div class="divider"></div>
    ${state.gapView === 'cards'
      ? `<div class="stack">${gaps.slice(0, 3).map((g) => renderGapCard(g, true, selected, selectable)).join('')}</div>`
      : renderGapMatrix(filtered, papers)}
  </section>
  <section class="card" style="margin-top:14px">
    <div class="row between"><h3>${state.gapView === 'cards' ? '全部缺口' : '缺口矩阵'}</h3><span class="small muted">已选 ${selected.size} 条用于生成选题 · 可选 ${selectable.length} 条</span></div>
    <div class="divider"></div>
    ${state.gapView === 'cards'
      ? (filtered.length ? `<div class="stack">${filtered.map((g) => renderGapCard(g, false, selected, selectable)).join('')}</div>` : '<div class="empty">当前筛选下没有缺口</div>')
      : renderGapMatrix(filtered, papers)}
  </section>
  <section class="card" style="margin-top:14px">
    ${renderAuditBlock()}
  </section>
  ${selectable.length === 0 ? '<div class="notice amber" style="margin-top:12px">全部缺口均为低置信，按规则不能进入选题。建议补充文献或重新分析。</div>' : ''}
  ${reviewMode ? `<div class="notice ${unreviewedGaps.length ? 'amber' : 'green'}" style="margin-top:12px">
    <b>审阅模式</b>：已逐项确认 ${gaps.length - unreviewedGaps.length}/${gaps.length} 条缺口。${unreviewedGaps.length ? '生成候选选题前需逐条确认（低置信缺口也需确认，但不会进入选题）。' : '缺口已全部确认，可生成候选选题。'}
    <div class="row" style="margin-top:8px"><button class="btn btn-sm" data-act="reviewAllGaps">全部确认缺口</button></div>
  </div>` : ''}
  <div class="row" style="margin-top:16px">
    <button class="btn" data-act="nav" data-step="4">返回联网补充</button>
    <button class="btn" data-act="reanalyze">重新分析</button>
    ${task.history?.length ? '<button class="btn btn-ghost" data-act="openHistory">历史版本</button>' : ''}
    <span class="spacer"></span>
    <span class="small muted">已选 ${selected.size} 条缺口</span>
    <button class="btn btn-primary" data-act="generateTopics">${task.topics?.length && !task.stale?.topics ? '进入选题生成' : '生成候选选题'}</button>
  </div>`;
}

const FOLLOWUP_ACTIONS = [
  ['evidence', '展开证据'], ['angle', '换角度'], ['feasibility', '评估可行性'], ['regenerate', '再生成'],
];

function renderGapFollowupBlock(g) {
  const gf = state.task.gapFollowups?.[g.id] || { count: 0, results: {} };
  const count = Number(gf.count || 0);
  let display = null;
  if (state.lastFollowup?.targetType === 'gap' && state.lastFollowup.targetId === g.id) display = state.lastFollowup;
  else {
    const entries = Object.entries(gf.results || {});
    if (entries.length) display = { action: entries[entries.length - 1][0], result: entries[entries.length - 1][1] };
  }
  let resultHtml = '';
  if (display?.result) {
    const r = display.result;
    resultHtml = `<div class="followup">
      <b>${esc((FOLLOWUP_ACTIONS.find(([a]) => a === display.action) || [display.action, display.action])[1])}：</b>${esc(r.summary || '')}
      ${Array.isArray(r.points) && r.points.length ? `<ul>${r.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      ${r.alternative ? `<div class="notice" style="margin-top:6px"><b>替代题目：</b>${esc(r.alternative.title)}<br><b>研究问题：</b>${esc(r.alternative.research_question)}<br><b>创新点：</b>${esc(r.alternative.innovation)}</div>` : ''}
      ${Array.isArray(r.basisEvidence) && r.basisEvidence.length ? `<div class="small" style="margin-top:6px"><b>依据证据：</b>${r.basisEvidence.map((e) => `“${esc(String(e.quote).slice(0, 120))}” — ${esc(e.location || '')}（已验证）`).join('；')}</div>` : ''}
      ${r.caveat ? `<div class="small muted" style="margin-top:6px">${esc(r.caveat)}</div>` : ''}
      ${r.evidencePolicy ? `<div class="small muted">${esc(r.evidencePolicy)}</div>` : ''}
    </div>`;
  }
  return `<div class="notice" style="margin-top:10px">
    <div class="row between"><b>缺口级受限追问</b><span class="small muted">已用 ${count}/3（重复查看不计数）</span></div>
    <div class="row" style="margin-top:6px">
      ${FOLLOWUP_ACTIONS.map(([action, label]) => `<button class="btn btn-sm ${state.followupLoading === `gap:${g.id}:${action}` ? 'followup-loading' : ''}" data-act="gapFollowup" data-id="${g.id}" data-action="${action}" ${state.followupLoading ? 'disabled' : ''}>${label}</button>`).join('')}
    </div>
    ${state.followupLoading?.startsWith(`gap:${g.id}:`) ? '<div class="small muted" style="margin-top:6px">正在生成缺口级追问，请稍候…</div>' : ''}
    ${resultHtml}
  </div>`;
}

function renderGapCard(g, top, selected, selectable) {
  const isSelected = selected.has(g.id);
  const low = g.confidence === 'low';
  const reviewMode = state.task.mode === 'review';
  const reviewed = (state.task.reviewedGapIds || []).includes(g.id);
  const first = g.evidence?.[0];
  return `<div class="gap-card ${isSelected ? 'selected' : ''}">
    <input type="checkbox" ${isSelected ? 'checked' : ''} ${low ? 'disabled title="低置信缺口不进入选题"' : ''} data-change="toggleGap" data-id="${g.id}">
    <div class="gap-body">
      <div class="row between">
        <div class="row">
          <span class="badge blue">${esc(g.typeLabel || g.type)}</span>
          <span class="badge ${g.claimType === 'fact' ? 'green' : 'purple'}">${claimLabel(g.claimType)}</span>
          <span class="badge ${g.confidence === 'high' ? 'green' : g.confidence === 'medium' ? 'amber' : 'red'}">置信度 ${confLabel(g.confidence)}</span>
          ${top ? '<span class="badge purple">Top3</span>' : ''}
          ${low ? '<span class="badge red">不进入选题</span>' : ''}
        </div>
        <span class="small muted">${(g.evidence || []).length} 条证据</span>
      </div>
      <h3>${esc(g.title)}</h3>
      <p>${esc(g.description)}</p>
      ${first ? `<div class="evidence-mini">“${esc(first.quote)}”
        <div class="src">— ${esc(paperTitle(first.paperId))} · ${esc(evidenceLocation(first))} · 已校验 ✓</div>
      </div>` : ''}
      <div class="row" style="margin-top:10px">
        <button class="btn btn-sm" data-act="openGapEvidence" data-id="${g.id}">查看全部证据与原文上下文</button>
        ${reviewMode ? `<button class="btn btn-sm ${reviewed ? '' : 'btn-primary'}" data-act="reviewGap" data-id="${g.id}">${reviewed ? '已确认 ✓' : '确认该缺口'}</button>` : ''}
        <span class="small muted">置信度依据：${esc(g.confidenceReason || '未提供')}</span>
      </div>
      ${renderGapFollowupBlock(g)}
    </div>
  </div>`;
}

function renderGapMatrix(gaps, papers) {
  if (!gaps.length) return '<div class="empty">当前没有可展示的缺口</div>';
  return `<div style="overflow:auto"><table class="matrix">
    <thead><tr><th style="min-width:220px">研究缺口</th>${papers.map((p) => `<th title="${esc(p.title)}">${esc(shortTitle(p.title, 16))}</th>`).join('')}<th>证据</th></tr></thead>
    <tbody>${gaps.map((g) => `<tr>
      <td><b>${esc(g.title)}</b><br><span class="small muted">${esc(g.typeLabel)} · 置信度 ${confLabel(g.confidence)}${g.confidence === 'low' ? ' · 不进入选题' : ''}</span></td>
      ${papers.map((p) => {
        const n = (g.evidence || []).filter((e) => e.paperId === p.id).length;
        return `<td class="cell ${n ? 'has' : ''}" data-act="openCellEvidence" data-gap="${g.id}" data-paper="${p.id}">${n ? `✓ ${n}` : '—'}</td>`;
      }).join('')}
      <td>${(g.evidence || []).length}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function renderAuditBlock() {
  const task = state.task;
  const papers = task.papers.filter((p) => p.parseStatus !== 'failed');
  const sources = {};
  for (const p of papers) sources[p.sourceType] = (sources[p.sourceType] || 0) + 1;
  const years = [...new Set(papers.map((p) => String(p.year || '').match(/\b(19|20)\d{2}\b/)?.[0]).filter(Boolean))].sort();
  const zh = papers.filter((p) => p.lang === 'zh').length;
  const calls = task.modelCalls || [];
  const tokensIn = calls.reduce((n, c) => n + Number(c.tokensIn || 0), 0);
  const tokensOut = calls.reduce((n, c) => n + Number(c.tokensOut || 0), 0);
  const cost = calls.reduce((n, c) => n + Number(c.costEstimate || 0), 0);
  const callDuration = calls.reduce((n, c) => n + Number(c.durationMs || 0), 0);
  const models = modelsUsedMap(calls);
  const callDetailLines = calls.map((c) => `${c.purpose || 'other'}${c.paperId ? `(${c.paperId})` : ''}: ${c.model || 'unknown'} · max_tokens ${c.maxTokens ?? '—'} · finish ${c.finishReason || '—'} · ${c.status || 'ok'}`);
  const tokenWarnings = [...new Set(calls.flatMap((c) => c.warnings || []))];
  const stats = task.gapStats || {};
  const estHigh = state.config?.mode === 'real'
    ? Number(state.config?.costEstimate?.high || 0) * Math.max(1, papers.length) / 5
    : 0;
  const overEstimate = estHigh > 0 && cost > estHigh;
  return `<div class="row between"><h3>审计信息</h3><span class="small muted">分析框架 GapTaxonomy v1.0 · 输入版本 v${task.inputVersion}</span></div>
    <div class="divider"></div>
    <div class="audit-grid">
      <div class="stat"><b style="font-size:14px">${Object.entries(sources).map(([k, v]) => `${sourceLabel(k)} ${v}`).join(' · ') || '—'}</b><span>文献来源构成</span></div>
      <div class="stat"><b style="font-size:14px">${years.join(' / ') || '未报告'}</b><span>年份覆盖</span></div>
      <div class="stat"><b style="font-size:14px">${zh} 中 / ${papers.length - zh} 英</b><span>语言构成</span></div>
      <div class="stat"><b style="font-size:14px">${esc(task.reportMeta?.model || state.config?.model || '—')}</b><span>模型</span></div>
      <div class="stat"><b style="font-size:14px">gaps-v0.2</b><span>提示词版本</span></div>
      <div class="stat"><b style="font-size:14px">${stats.checkedGaps ?? '—'} / ${task.gaps.length}</b><span>候选 / 通过缺口</span></div>
      <div class="stat"><b style="font-size:14px">${tokensIn} / ${tokensOut}</b><span>Token 输入/输出</span></div>
      <div class="stat"><b style="font-size:14px">¥${Number(cost).toFixed(4)}</b><span>费用估算（累计）</span></div>
    </div>
    <div class="small muted" style="margin-top:10px">输入哈希：${esc(task.reportMeta?.inputHash || '—（生成选题后记录）')} · 被拒绝未匹配证据：${stats.rejectedEvidence || 0} 条 · 被丢弃缺口：${stats.rejectedGaps || 0} 条 · 模型调用累计耗时：${(callDuration / 1000).toFixed(1)}s</div>
    <div class="small muted" style="margin-top:4px">各步骤实际模型：${esc(Object.entries(models).map(([k, v]) => `${k}: ${v.join('/')}`).join(' · ') || '—（Mock 模式无模型调用）')}</div>
    <div class="small muted" style="margin-top:4px">文献类型（启发式）：${esc(inputTypesLabel(task.analysisInfo?.inputTypes))}</div>
    <div class="small muted mono" style="margin-top:4px">调用明细：${callDetailLines.length ? callDetailLines.map(esc).join('<br>') : '—（Mock 无模型调用）'}</div>
    ${tokenWarnings.length ? `<div class="notice amber" style="margin-top:6px"><b>Token 自动扩容</b><br>${tokenWarnings.map(esc).join('<br>')}</div>` : ''}
    ${task.analysisInfo ? `<div class="small muted" style="margin-top:4px">分析输入哈希：<span class="mono">${esc(task.analysisInfo.inputHash)}</span> · 上一版：<span class="mono">${esc(task.analysisInfo.previousInputHash || '—')}</span> · 同输入重跑：${task.analysisInfo.sameInput ? '<b>是（结果可能有差异）</b>' : '否'}</div>` : ''}
    ${(task.analysisInfo?.warnings || []).length ? `<div class="notice amber" style="margin-top:8px"><b>上下文/截断警告</b><br>${task.analysisInfo.warnings.map(esc).join('<br>')}</div>` : ''}
    ${overEstimate ? `<div class="notice amber" style="margin-top:10px">实际费用估算 ¥${Number(cost).toFixed(4)} 高于本任务预估上限 ¥${estHigh.toFixed(2)}；原因可能是文本较长或重试。请留意后续任务成本。</div>` : ''}
    <div class="notice" style="margin-top:10px">审计视图只展示输入构成与运行记录，不提供覆盖度盲区结论（O9 为观察项，不实现）。</div>`;
}

function openGapEvidenceModal(gapId, paperId = null) {
  const g = gapById(gapId);
  if (!g) return;
  const evs = (g.evidence || []).filter((e) => !paperId || e.paperId === paperId);
  let body = evs.length ? evs.map((e) => {
    const p = paperById(e.paperId);
    return `<div class="card tight" style="margin-bottom:10px">
      <div class="row between"><span class="badge green">已验证 ✓</span><span class="small muted">${esc(p?.title || e.paperId)}</span></div>
      <div class="quote" style="margin-top:8px">“${esc(e.quote)}”</div>
      <div class="muted small" style="margin-top:6px">位置：${esc(evidenceLocation(e))} · 来源类型：${esc(e.sourceType || '')} · 校验方式：${esc(e.verificationMethod || '逐字匹配')}</div>
      ${e.context ? `<div class="pre" style="margin-top:8px">${esc(e.context)}</div>` : ''}
    </div>`;
  }).join('') : '<div class="notice">该缺口与所选文献之间没有直接证据（矩阵中的「—」）。</div>';
  const gf = state.task.gapFollowups?.[gapId] || { count: 0 };
  body += `<div class="card tight">
    <div class="row between"><h3>缺口级受限追问</h3><span class="small muted">已用 ${Number(gf.count || 0)}/3（重复查看不计数）</span></div>
    <p class="small muted" style="margin-top:4px">四个预设动作均绑定该缺口与已校验证据；结论需逐条核对原文。</p>
    <div class="row" style="margin-top:8px">
      ${FOLLOWUP_ACTIONS.map(([action, label]) => `<button class="btn btn-sm" data-act="gapFollowupModal" data-id="${gapId}" data-action="${action}">${label}</button>`).join('')}
    </div>
  </div>`;
  openModal(`缺口证据：${g.title}`, body, [{ label: '关闭' }], true);
}

function openGapFollowupResultModal(gapId, data) {
  const g = gapById(gapId);
  if (!g) return;
  const r = data.result || {};
  const label = (FOLLOWUP_ACTIONS.find(([a]) => a === data.action) || [data.action, data.action])[1];
  const body = `<div class="stack">
    <div class="notice ${data.cached ? 'blue' : 'green'}">${data.cached ? '已显示缓存结果（不重复计费/计数）' : '已生成缺口级追问结果'}：${esc(label)} · 已用 ${Number(data.count || 0)}/3</div>
    <div class="card tight"><div class="muted small">缺口</div><h3>${esc(g.title)}</h3>
      <div class="small muted">${esc(g.typeLabel || g.type)} · 置信度 ${confLabel(g.confidence)} · ${claimLabel(g.claimType)}</div></div>
    <div class="card tight"><h3>${esc(label)}</h3><p>${esc(r.summary || '')}</p>
      ${Array.isArray(r.points) && r.points.length ? `<ul>${r.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      ${r.alternative ? `<div class="notice"><b>替代题目：</b>${esc(r.alternative.title)}<br><b>研究问题：</b>${esc(r.alternative.research_question)}<br><b>创新点：</b>${esc(r.alternative.innovation)}</div>` : ''}
    </div>
    ${Array.isArray(r.basisEvidence) && r.basisEvidence.length ? `<div class="card tight"><h3>依据的已校验证据</h3>
      ${r.basisEvidence.map((e) => `<div class="quote" style="margin-top:8px">“${esc(e.quote)}”</div><div class="small muted">${esc(e.location || '')} · 已验证</div>`).join('')}
    </div>` : ''}
    <div class="notice amber">${esc(r.caveat || 'AI 推断，需核对原文。')}<br>${esc(r.evidencePolicy || '仅以该缺口已校验证据为依据。')}</div>
  </div>`;
  openModal('缺口级受限追问结果', body, [
    { label: '返回证据', run: () => { openGapEvidenceModal(gapId); return false; } },
    { label: '关闭' },
  ], true);
}

function openHistoryModal() {
  const history = state.task?.history || [];
  const body = history.length
    ? `<div class="stack">${history.map((h, i) => ({ h, i })).reverse().map(({ h, i }) => `<div class="notice">
        <div class="row between"><b>${esc(fmtDate(h.at))}</b><button class="btn btn-sm" data-act="viewHistoryEntry" data-index="${i}">查看旧结果</button></div>
        <span class="small">输入版本 v${h.inputVersion} · 缺口 ${h.gapCount} 条 · 选题 ${h.topicCount} 个 · 报告：${esc(h.reportKind || '未生成')}</span>
        <br><span class="small">原因：${esc(h.reason || '上游变更')}</span>
      </div>`).join('')}</div><p class="small muted" style="margin-top:8px">历史版本用于对比，不参与当前导出。</p>`
    : '<div class="notice">暂无历史版本。</div>';
  openModal('历史版本', body, [{ label: '关闭' }], true);
}

function viewHistoryEntry(index) {
  const h = state.task?.history?.[index];
  if (!h) return;
  const gaps = h.gaps || [];
  const topics = h.topics || [];
  const body = `<div class="stack">
    <div class="notice">输入版本 v${esc(h.inputVersion)} · ${esc(fmtDate(h.at))} · 原因：${esc(h.reason || '上游变更')}</div>
    <div><b>缺口（${gaps.length}）</b>
      ${gaps.length ? `<ul class="help-list">${gaps.map((g) => `<li>${esc(g.typeLabel || g.type)} · ${confLabel(g.confidence)} · ${esc(g.title)}</li>`).join('')}</ul>` : '<p class="muted small">该历史版本没有缺口。</p>'}
    </div>
    <div><b>候选选题（${topics.length}）</b>
      ${topics.length ? `<ul class="help-list">${topics.map((t) => `<li>${esc(t.title)}</li>`).join('')}</ul>` : '<p class="muted small">该历史版本没有选题。</p>'}
    </div>
    ${h.insufficient ? '<div class="notice amber">该历史版本包含《证据不足分析报告》，不含缺口结论。</div>' : ''}
    <div class="small muted">历史结果只读，不参与当前导出。</div>
  </div>`;
  openModal('历史版本明细', body, [{ label: '关闭' }], true);
}

async function startAnalysis() {
  if (!state.task) return;
  const data = await api(`/tasks/${state.task.id}/analyze`, { method: 'POST', body: {} });
  syncTask(data.task);
  ensurePolling();
  render();
  toast('已开始缺口分析；结果只会来自逐字可核验的证据。', 'success');
}

actions.startAnalysis = async () => {
  try {
    await startAnalysis();
  } catch (err) {
    handleError(err);
    if (err.code === 'KEY_MISSING') openSettings();
  }
};
actions.retryAnalysis = actions.startAnalysis;
actions.reanalyze = async () => {
  const ok = await askConfirm('重新分析', '将基于当前文献重新生成缺口；旧结果会保留在历史版本中。是否继续？', '重新分析');
  if (!ok) return;
  await actions.startAnalysis();
};
actions.viewInsufficientReport = () => go(7).catch(handleError);
actions.addMorePapers = () => go(2).catch(handleError);
actions.enableWebAndBack = async () => {
  if (!state.task.webEnabled) {
    const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { webEnabled: true } });
    syncTask(data.task);
  }
  await go(4);
};
actions.openHistory = () => openHistoryModal();
actions.viewHistoryEntry = (el) => viewHistoryEntry(Number(el.dataset.index));
actions.openGapEvidence = (el) => openGapEvidenceModal(el.dataset.id);
actions.openCellEvidence = (el) => {
  const g = gapById(el.dataset.gap);
  if (!g) return;
  const evs = (g.evidence || []).filter((e) => e.paperId === el.dataset.paper);
  if (!evs.length) { toast('该缺口与这篇文献之间没有证据（—）。', 'warn'); return; }
  openGapEvidenceModal(el.dataset.gap, el.dataset.paper);
};
actions.setGapView = (el) => { state.gapView = el.dataset.view; render(); };
actions.gapFilter = (el) => {
  state.gapFilter[el.dataset.key] = el.value;
  render();
};
actions.toggleGap = async (el) => {
  const ids = new Set(state.task.selectedGapIds || []);
  if (el.checked) {
    ids.add(el.dataset.id);
    if (ids.size > 5) {
      el.checked = false;
      toast('最多勾选 5 条缺口。', 'warn');
      return;
    }
  } else {
    ids.delete(el.dataset.id);
  }
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { selectedGapIds: [...ids] } });
  syncTask(data.task);
  render();
};
actions.reviewGap = async (el) => {
  const set = new Set(state.task.reviewedGapIds || []);
  if (set.has(el.dataset.id)) set.delete(el.dataset.id); else set.add(el.dataset.id);
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { reviewedGapIds: [...set] } });
  syncTask(data.task);
  render();
};

actions.reviewAllGaps = async () => {
  const ids = (state.task.gaps || []).map((g) => g.id);
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { reviewedGapIds: ids } });
  syncTask(data.task);
  render();
  toast('已确认全部缺口。', 'success');
};

actions.generateTopics = async () => {
  const task = state.task;
  if (task.mode === 'review') {
    const unreviewed = (task.gaps || []).filter((g) => !(task.reviewedGapIds || []).includes(g.id));
    if (unreviewed.length) { toast(`审阅模式仍有 ${unreviewed.length} 条缺口未确认，请先逐项确认。`, 'warn'); return; }
  }
  if (task.topics?.length && !task.stale?.topics) { await go(6); return; }
  const selected = (task.gaps || []).filter((g) => (task.selectedGapIds || []).includes(g.id) && gapSelectable(g));
  if (!selected.length) { toast('请至少勾选 1 条非低置信缺口。', 'warn'); return; }
  const data = await api(`/tasks/${task.id}/topics`, { method: 'POST', body: {} });
  syncTask(data.task);
  state.step = 6;
  saveStep();
  ensurePolling();
  render();
  toast('已开始生成候选选题。', 'success');
};

function renderS6() {
  const task = state.task;
  if (!task) return `<div class="card"><h2>尚未创建任务</h2><button class="btn btn-primary" data-act="home">返回第一步</button></div>`;
  const job = task.job;
  let badgeClass = 'amber';
  let badgeText = '待生成';
  if (job?.status === 'running' && job.kind === 'topics') { badgeClass = 'blue'; badgeText = '生成中'; }
  else if (!(task.gaps || []).length) { badgeClass = 'amber'; badgeText = '证据不足'; }
  else if (task.topics?.length && !task.stale?.topics) { badgeClass = 'green'; badgeText = `${task.topics.length} 个候选选题`; }
  else if (task.topics?.length && task.stale?.topics) { badgeClass = 'red'; badgeText = '选题过期'; }
  const header = `<div class="row between" style="margin-bottom:14px">
    <div><h2 style="font-size:20px">6. 选题生成</h2><p class="muted small">基于已勾选缺口生成候选选题；每个选题必须关联缺口与支撑文献。低置信缺口不进入选题。</p></div>
    <span class="badge ${badgeClass}">${esc(badgeText)}</span>
  </div>`;
  if (job?.status === 'running' && job.kind === 'topics') {
    return header + renderJobProgress(job, '正在生成候选选题') + `<div class="row" style="margin-top:12px"><button class="btn" data-act="nav" data-step="5">返回缺口分析</button></div>`;
  }
  if (job?.kind === 'topics' && job.status === 'failed') {
    return header + `<div class="card" style="border-color:#fecaca">
      <span class="badge red">选题生成失败</span>
      <h3 style="margin-top:8px">${esc(job.error?.code || 'TOPIC_ERROR')}</h3>
      <p class="muted" style="margin-top:6px">${esc(job.error?.message || '模型服务暂时不可用。')}</p>
      <div class="row" style="margin-top:14px">
        <button class="btn btn-primary" data-act="regenerateTopics">重试</button>
        <button class="btn" data-act="nav" data-step="5">返回缺口分析</button>
        <button class="btn btn-ghost" data-act="settings">检查设置</button>
      </div>
    </div>`;
  }
  if (!(task.gaps || []).length) {
    return header + `<div class="card">
      <p class="muted">当前没有通过证据校验的缺口，无法生成候选选题。</p>
      <div class="notice blue" style="margin-top:10px">请查看《证据不足分析报告》：重合度矩阵、共通主题、覆盖观察与补充方向；或补充文献后重新分析。</div>
      <div class="row" style="margin-top:14px">
        <button class="btn btn-primary" data-act="viewInsufficientReport">查看证据不足报告</button>
        <button class="btn" data-act="nav" data-step="5">返回缺口分析</button>
        <button class="btn" data-act="addMorePapers">补充文献</button>
      </div>
    </div>`;
  }
  if (task.stale?.gaps) {
    return header + `<div class="notice amber">文献或解析结果已变更，缺口结果已过期；请返回第 5 步重新分析。</div>
      <button class="btn" style="margin-top:12px" data-act="nav" data-step="5">返回缺口分析</button>`;
  }
  const selected = (task.gaps || []).filter((g) => (task.selectedGapIds || []).includes(g.id) && gapSelectable(g));
  if (!selected.length) {
    return header + `<div class="card"><p class="muted">尚未选择可用缺口。请返回第 5 步勾选 1–5 条非低置信缺口。</p>
      <button class="btn btn-primary" style="margin-top:14px" data-act="nav" data-step="5">返回缺口分析</button></div>`;
  }
  if (!(task.topics || []).length || task.stale?.topics) {
    return header + `<div class="card">
      ${task.topics?.length && task.stale?.topics ? '<div class="notice amber" style="margin-bottom:12px">缺口勾选或文献已变更，已有选题标记为过期；重新生成后才能导出。</div>' : ''}
      <p class="muted">已选 ${selected.length} 条缺口；将生成 ${selected.length >= 2 ? '3–5' : '1–3'} 个候选选题（含研究问题、创新点、可行性、风险与支撑文献）。</p>
      <div class="divider"></div>
      <div class="stack">${selected.map((g) => `<div class="notice green"><b>${esc(g.typeLabel)}</b> · ${esc(g.title)} <span class="small muted">（${g.evidence.length} 条证据）</span></div>`).join('')}</div>
      <div class="row" style="margin-top:14px">
        <button class="btn" data-act="nav" data-step="5">返回缺口</button>
        <button class="btn btn-primary" data-act="regenerateTopics">生成候选选题</button>
      </div>
    </div>`;
  }
  const included = new Set(task.includedTopicIds || []);
  const reviewedTopics = new Set(task.reviewedTopicIds || []);
  const unreviewedTopics = task.topics.filter((t) => !reviewedTopics.has(t.id));
  const includedUnreviewed = [...included].filter((id) => !reviewedTopics.has(id));
  return header + `
    ${selected.length === 1 ? '<div class="notice amber" style="margin-bottom:12px">证据基础较窄：仅基于 1 条缺口生成选题；建议补充文献或再勾选 1–2 条缺口。</div>' : ''}
    ${task.mode === 'review' ? `<div class="notice ${includedUnreviewed.length ? 'amber' : 'green'}" style="margin-bottom:12px">
      <b>审阅模式</b>：已确认 ${task.topics.length - unreviewedTopics.length}/${task.topics.length} 个候选选题；纳入报告的未确认选题 ${includedUnreviewed.length} 个。生成报告前需确认所有纳入选题。
      <div class="row" style="margin-top:8px"><button class="btn btn-sm" data-act="reviewAllTopics">全部确认选题</button></div>
    </div>` : ''}
    <div class="row between" style="margin-bottom:10px">
      <span class="small muted">基于 ${selected.length} 条缺口生成 ${task.topics.length} 个候选选题；均标注为 AI 候选建议。</span>
      <span class="badge">纳入报告 ${included.size}/${task.topics.length}</span>
    </div>
    <div class="stack">${task.topics.map((t) => renderTopicCard(t, included)).join('')}</div>
    <div class="row" style="margin-top:16px">
      <button class="btn" data-act="nav" data-step="5">返回缺口</button>
      <button class="btn" data-act="regenerateTopics">重新生成选题</button>
      <span class="spacer"></span>
      <button class="btn btn-primary" data-act="buildReport">生成报告</button>
    </div>`;
}

function renderTopicCard(t, included) {
  const f = state.task.followups?.[t.id] || { count: 0, results: {} };
  const count = Number(f.count || 0);
  const gapTitles = (t.gapIds || []).map((id) => gapById(id)?.title).filter(Boolean);
  const support = (t.supportPaperIds || []).map((id) => paperTitle(id));
  let display = null;
  if (state.lastFollowup?.targetType === 'topic' && state.lastFollowup.topicId === t.id) display = state.lastFollowup;
  else {
    const entries = Object.entries(f.results || {});
    if (entries.length) display = { targetType: 'topic', topicId: t.id, action: entries[entries.length - 1][0], result: entries[entries.length - 1][1] };
  }
  const actionLabels = { evidence: '展开证据', angle: '换角度', feasibility: '评估可行性', regenerate: '再生成' };
  let resultHtml = '';
  if (display?.result) {
    const r = display.result;
    const loadingKey = `topic:${t.id}:${display.action}`;
    resultHtml = `<div class="followup">
      <b>${esc(actionLabels[display.action] || display.action)}：</b>${esc(r.summary || '')}
      ${Array.isArray(r.points) && r.points.length ? `<ul>${r.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      ${r.alternative ? `<div class="notice" style="margin-top:6px"><b>替代题目：</b>${esc(r.alternative.title)}<br><b>研究问题：</b>${esc(r.alternative.research_question)}<br><b>创新点：</b>${esc(r.alternative.innovation)}</div>` : ''}
      ${r.caveat ? `<div class="small muted" style="margin-top:6px">${esc(r.caveat)}</div>` : ''}
      ${state.followupLoading === loadingKey ? '<div class="small muted">生成中…</div>' : ''}
    </div>`;
  }
  const reviewed = (state.task.reviewedTopicIds || []).includes(t.id);
  return `<div class="card">
    <div class="row between">
      <label class="checkbox-row small"><input type="checkbox" ${included.has(t.id) ? 'checked' : ''} data-change="toggleIncludeTopic" data-id="${t.id}"> 纳入报告</label>
      <div class="row">
        ${state.task.mode === 'review' ? `<button class="btn btn-sm ${reviewed ? '' : 'btn-primary'}" data-act="reviewTopic" data-id="${t.id}">${reviewed ? '已确认 ✓' : '确认该选题'}</button>` : ''}
        <span class="badge purple">${claimLabel(t.claimType || 'inference')} · 候选选题</span>
      </div>
    </div>
    <h3 style="margin-top:8px">${esc(t.title)}</h3>
    <div class="topic-grid">
      <div><b>研究问题</b><p>${esc(t.researchQuestion)}</p></div>
      <div><b>创新点</b><p>${esc(t.innovation)}</p></div>
      <div><b>可行性</b><div class="feas">
        <span class="badge">数据：${esc(t.feasibility?.data || '待评估')}</span>
        <span class="badge">方法：${esc(t.feasibility?.method || '待评估')}</span>
        <span class="badge">周期：${esc(t.feasibility?.duration || '待评估')}</span>
      </div></div>
      <div><b>主要风险</b><p>${esc(t.risks)}</p></div>
    </div>
    <div class="notice"><b>支撑缺口：</b>${gapTitles.map(esc).join('；') || '—'} · <b>支撑文献：</b>${support.map(esc).join('；') || '—'}</div>
    <div class="row" style="margin-top:10px">
      ${Object.entries(actionLabels).map(([action, label]) => `<button class="btn btn-sm ${state.followupLoading === `topic:${t.id}:${action}` ? 'followup-loading' : ''}" data-act="followup" data-id="${t.id}" data-action="${action}" ${state.followupLoading ? 'disabled' : ''}>${label}</button>`).join('')}
      <span class="small muted">受限追问 ${count}/3（重复查看已生成结果不计数）</span>
    </div>
    ${state.followupLoading?.startsWith(`topic:${t.id}:`) ? '<div class="small muted">正在生成追问回答，请稍候…</div>' : ''}
    ${resultHtml}
  </div>`;
}

actions.regenerateTopics = async () => {
  if (state.task.mode === 'review') {
    const unreviewed = (state.task.gaps || []).filter((g) => !(state.task.reviewedGapIds || []).includes(g.id));
    if (unreviewed.length) { toast(`审阅模式仍有 ${unreviewed.length} 条缺口未确认，请先在第 5 步逐项确认。`, 'warn'); return; }
  }
  if (state.task.topics?.length) {
    const ok = await askConfirm('重新生成选题', '将基于当前勾选的缺口重新生成；旧选题保留在历史版本中。是否继续？', '重新生成');
    if (!ok) return;
  }
  const selected = (state.task.gaps || []).filter((g) => (state.task.selectedGapIds || []).includes(g.id) && gapSelectable(g));
  if (!selected.length) { toast('请至少勾选 1 条非低置信缺口。', 'warn'); return; }
  const data = await api(`/tasks/${state.task.id}/topics`, { method: 'POST', body: {} });
  syncTask(data.task);
  ensurePolling();
  render();
  toast('已开始生成候选选题。', 'success');
};

actions.toggleIncludeTopic = async (el) => {
  const set = new Set(state.task.includedTopicIds || []);
  if (el.checked) set.add(el.dataset.id); else set.delete(el.dataset.id);
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { includedTopicIds: [...set] } });
  syncTask(data.task);
  render();
};

actions.reviewTopic = async (el) => {
  const set = new Set(state.task.reviewedTopicIds || []);
  if (set.has(el.dataset.id)) set.delete(el.dataset.id); else set.add(el.dataset.id);
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { reviewedTopicIds: [...set] } });
  syncTask(data.task);
  render();
};

actions.reviewAllTopics = async () => {
  const ids = (state.task.topics || []).map((t) => t.id);
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { reviewedTopicIds: ids } });
  syncTask(data.task);
  render();
  toast('已确认全部候选选题。', 'success');
};

actions.followup = async (el) => {
  const topicId = el.dataset.id;
  const action = el.dataset.action;
  const key = `topic:${topicId}:${action}`;
  if (state.followupLoading) return;
  state.followupLoading = key;
  render();
  try {
    const data = await api(`/tasks/${state.task.id}/followup`, { method: 'POST', body: { topicId, action } });
    state.lastFollowup = { targetType: 'topic', topicId, action, result: data.result, cached: data.cached };
    await refreshTask();
    toast(data.cached ? '已显示缓存的追问结果（不重复计费/计数）。' : `已生成「${el.textContent.trim()}」结果。`, 'success');
  } finally {
    state.followupLoading = '';
    render();
  }
};

async function requestGapFollowup(gapId, action) {
  const data = await api(`/tasks/${state.task.id}/followup`, { method: 'POST', body: { gapId, action } });
  state.lastFollowup = { targetType: 'gap', targetId: gapId, gapId, action, result: data.result, cached: data.cached };
  await refreshTask();
  return data;
}

actions.gapFollowup = async (el) => {
  const gapId = el.dataset.id;
  const action = el.dataset.action;
  const key = `gap:${gapId}:${action}`;
  if (state.followupLoading) return;
  state.followupLoading = key;
  render();
  try {
    const data = await requestGapFollowup(gapId, action);
    toast(data.cached ? '已显示缓存的缺口追问结果（不重复计费/计数）。' : `已生成缺口级「${el.textContent.trim()}」结果。`, 'success');
  } finally {
    state.followupLoading = '';
    render();
  }
};

actions.gapFollowupModal = async (el) => {
  const gapId = el.dataset.id;
  const action = el.dataset.action;
  const key = `gap:${gapId}:${action}`;
  if (state.followupLoading) return;
  state.followupLoading = key;
  toast('正在生成缺口级追问，请稍候…');
  try {
    const data = await requestGapFollowup(gapId, action);
    openGapFollowupResultModal(gapId, data);
  } finally {
    state.followupLoading = '';
    render();
  }
};

actions.buildReport = async () => {
  if (!(state.task.includedTopicIds || []).length) { toast('请至少勾选 1 个选题纳入报告。', 'warn'); return; }
  if (state.task.mode === 'review') {
    const unreviewedGaps = (state.task.gaps || []).filter((g) => !(state.task.reviewedGapIds || []).includes(g.id));
    if (unreviewedGaps.length) { toast(`审阅模式仍有 ${unreviewedGaps.length} 条缺口未确认。`, 'warn'); return; }
    const unreviewedTopics = (state.task.includedTopicIds || []).filter((id) => !(state.task.reviewedTopicIds || []).includes(id));
    if (unreviewedTopics.length) { toast(`审阅模式仍有 ${unreviewedTopics.length} 个纳入报告的选题未确认。`, 'warn'); return; }
  }
  await go(7);
};

function renderReportActions(report) {
  const task = state.task;
  return `<div class="row between no-print" style="margin-bottom:14px">
    <div><h2 style="font-size:20px">7. 审阅与导出</h2><p class="muted small">${report.kind === 'insufficient' ? '证据不足分析报告：描述性统计与检索建议，不含缺口结论。' : '报告含缺口、选题、证据附录与审计信息；导出内容与页面一致。'}</p></div>
    <div class="row">
      <button class="btn" data-act="backReport">返回${report.kind === 'insufficient' ? '缺口分析' : '选题'}</button>
      <button class="btn" data-act="copyReport">复制报告</button>
      <button class="btn" data-act="downloadReport">下载 Markdown</button>
      <button class="btn" data-act="printReport">导出 PDF（打印）</button>
      <button class="btn btn-primary" data-act="completeTask" ${task.completed ? 'disabled' : ''}>${task.completed ? '已完成 ✓' : '完成任务'}</button>
      <button class="btn btn-ghost" data-act="newTask">开始新任务</button>
    </div>
  </div>
  ${task.completed ? '<div class="notice green no-print" style="margin-bottom:12px">任务已完成并保存在本地。可复制/下载报告，或开始新任务。</div>' : ''}`;
}

function renderS7() {
  const task = state.task;
  if (!task) return `<div class="card"><h2>尚未创建任务</h2><button class="btn btn-primary" data-act="home">返回第一步</button></div>`;
  if (state.reportLoading) return `<div class="card"><h2>7. 审阅与导出</h2><p class="muted" style="margin-top:8px">正在生成报告…</p><div class="progress" style="margin-top:14px"><span style="width:60%"></span></div></div>`;
  if (state.reportError) {
    return `<div class="card" style="border-color:#fecaca"><span class="badge red">报告不可用</span>
      <h3 style="margin-top:8px">${esc(state.reportError)}</h3>
      <p class="muted small" style="margin-top:6px">如上游结果已变更，请返回相应步骤重新分析或重新生成选题。</p>
      <div class="row" style="margin-top:14px">
        <button class="btn btn-primary" data-act="retryReport">重试</button>
        <button class="btn" data-act="backReport">返回</button>
      </div></div>`;
  }
  if (!state.report) {
    return `<div class="card"><h2>7. 审阅与导出</h2><p class="muted" style="margin-top:8px">报告尚未加载。</p>
      <div class="row" style="margin-top:14px"><button class="btn btn-primary" data-act="retryReport">生成/加载报告</button><button class="btn" data-act="backReport">返回</button></div></div>`;
  }
  const report = state.report;
  return renderReportActions(report) + (report.kind === 'insufficient' ? renderInsufficientReport(report) : renderNormalReport(report));
}

function refCitation(p) {
  const author = p.authors && p.authors !== '未报告' ? p.authors : '作者未报告';
  const year = p.year && p.year !== '未报告' ? p.year : '年份未报告';
  const venue = p.venue && p.venue !== '未报告' ? p.venue : '来源未报告';
  const trimEndPeriod = (text) => String(text).replace(/[.。]+$/, '');
  let s = `${trimEndPeriod(author)}. ${trimEndPeriod(p.title)}. ${venue}, ${year}.`;
  if (p.doi) s += ` DOI: ${p.doi}`;
  else if (p.arxivId) s += ` arXiv: ${p.arxivId} (https://arxiv.org/abs/${p.arxivId})`;
  return s;
}

function renderNormalReport(r) {
  const paperTitleById = (id) => r.refs.find((p) => p.id === id)?.title || id;
  return `<div id="report-print" class="card report">
    <div class="row between">
      <div><h1>研究缺口与选题报告</h1><p class="muted small">${esc(r.task.field)} · ${esc(r.task.goal)} · ${r.task.mode === 'fast' ? '快速模式' : '审阅模式'}</p></div>
      <div class="small muted" style="text-align:right">生成时间：${esc(fmtDate(r.createdAt))}<br>产品标识：MVP-R1 · ${esc(r.audit.mode || '')}</div>
    </div>
    <div class="disclaimer" style="margin-top:14px">${esc(r.disclaimer)}</div>
    ${r.audit.analysis?.sameInput ? `<div class="notice amber" style="margin-top:10px"><b>同输入重跑</b>：本次分析 inputHash 与上一版相同（上一版 ${esc(String(r.audit.analysis.previousInputHash || '—').slice(0, 16))}…），模型输出可能有差异；请逐条核对证据。</div>` : ''}
    <h2>一、速读摘要</h2>
    <p class="muted small">纳入 ${r.audit.paperCount} 篇文献；识别 ${r.gaps.length} 条研究缺口；生成 ${r.topics.length} 个候选选题。</p>
    <div class="grid3" style="margin-top:10px">
      ${r.gaps.slice(0, 3).map((g, i) => `<div class="stat"><b style="font-size:14px">Top${i + 1} · ${esc(g.typeLabel)}</b><span>${esc(g.description || g.title)}</span></div>`).join('')}
    </div>
    <div class="stack" style="margin-top:10px">
      ${r.topics.map((t, i) => `<div class="notice"><b>选题 ${i + 1}：</b>${esc(t.title)}</div>`).join('')}
    </div>
    <h2>二、研究缺口清单</h2>
    <table>
      <thead><tr><th>编号</th><th>类型</th><th>缺口</th><th>置信度</th><th>性质</th><th>证据</th></tr></thead>
      <tbody>${r.gaps.map((g, i) => `<tr>
        <td>G-${String(i + 1).padStart(2, '0')}</td><td>${esc(g.typeLabel)}</td>
        <td>${esc(g.title)}<br><span class="muted small">${esc(g.description)}</span></td>
        <td>${confLabel(g.confidence)}<br><span class="muted small">${esc(g.confidenceReason)}</span></td>
        <td>${claimLabel(g.claimType)}</td>
        <td>${g.evidence.length} 条</td></tr>`).join('')}</tbody>
    </table>
    <h2>三、候选选题</h2>
    ${r.topics.map((t, i) => `<div style="margin-bottom:14px">
      <h3>选题 ${i + 1}：${esc(t.title)}</h3>
      <p><b>研究问题：</b>${esc(t.researchQuestion)}</p>
      <p><b>创新点：</b>${esc(t.innovation)}</p>
      <p><b>可行性：</b>数据 ${esc(t.feasibility?.data || '待评估')}；方法 ${esc(t.feasibility?.method || '待评估')}；周期 ${esc(t.feasibility?.duration || '待评估')}</p>
      <p><b>主要风险：</b>${esc(t.risks)}</p>
      <p><b>支撑缺口：</b>${(t.gapIds || []).map((id) => r.gaps.find((g) => g.id === id)?.title).filter(Boolean).map(esc).join('；') || '—'}</p>
      <p><b>支撑文献：</b>${(t.supportPaperIds || []).map((id) => esc(paperTitleById(id))).join('；') || '—'}</p>
      <p><b>性质：</b>${claimLabel(t.claimType || 'inference')}（AI 生成的候选选题，需人工判断与导师讨论）。</p>
    </div>`).join('')}
    <h2>四、证据附录</h2>
    <table>
      <thead><tr><th>缺口</th><th>证据原文（逐字）</th><th>文献</th><th>位置</th><th>校验</th></tr></thead>
      <tbody>${r.gaps.flatMap((g) => g.evidence.map((e) => `<tr>
        <td>${esc(g.title)}</td><td>“${esc(e.quote)}”</td><td>${esc(paperTitleById(e.paperId))}</td>
        <td>${esc(e.location || evidenceLocation(e))}</td><td>已验证 ✓</td></tr>`)).join('')}</tbody>
    </table>
    <h2>五、审计信息</h2>
    ${renderReportAuditTable({ ...r.audit, createdAt: r.createdAt })}
    <h2>六、参考文献</h2>
    <ol>${r.refs.map((p) => `<li>${esc(refCitation(p))}</li>`).join('')}</ol>
    <div class="disclaimer">免责声明：${esc(r.disclaimer)}</div>
  </div>`;
}

function renderReportAuditTable(audit) {
  return `<table>
    <tr><th>纳入文献</th><td>${audit.paperCount} 篇</td></tr>
    <tr><th>来源构成</th><td>${esc(audit.sources)}</td></tr>
    <tr><th>文献类型（启发式）</th><td>${esc(inputTypesLabel(audit.inputTypes))}</td></tr>
    <tr><th>年份覆盖</th><td>${esc(audit.years)}</td></tr>
    <tr><th>语言构成</th><td>${esc(audit.languages)}</td></tr>
    <tr><th>分析框架</th><td>${esc(audit.framework)}</td></tr>
    <tr><th>模型 / 提示词</th><td>${esc(audit.model)} / ${esc(audit.prompt)}</td></tr>
    <tr><th>各步骤实际模型</th><td class="mono">${esc(JSON.stringify(audit.modelsUsed || {}))}</td></tr>
    ${renderCallDetailsRow(audit)}
    <tr><th>运行模式 / 输入版本</th><td>${esc(audit.mode || '')} / v${esc(audit.inputVersion ?? '—')}</td></tr>
    <tr><th>参数</th><td class="mono">${esc(JSON.stringify(audit.params || {}))}</td></tr>
    ${audit.reviewMode ? `<tr><th>审阅确认</th><td>缺口 ${audit.reviewedGaps} 条；纳入报告选题 ${audit.reviewedTopics} 个</td></tr>` : ''}
    <tr><th>选题性质</th><td>AI 推断 ${audit.topicClaimTypes?.inference ?? '—'} 个</td></tr>
    <tr><th>通过证据校验</th><td>${audit.verifiedGaps} 条缺口 / ${audit.verifiedEvidence || 0} 条证据（候选 ${audit.checkedGaps} 条）</td></tr>
    <tr><th>Token / 费用 / 耗时</th><td>${audit.tokensIn} / ${audit.tokensOut} · ¥${Number(audit.costEstimate || 0).toFixed(4)} · ${((audit.durationMs || 0) / 1000).toFixed(1)}s</td></tr>
    ${audit.analysis ? `<tr><th>同输入重跑</th><td>${audit.analysis.sameInput ? '<b>是（结果可能有差异）</b>' : '否'} · 本次 ${esc(String(audit.analysis.inputHash || '').slice(0, 16))}… · 上一版 ${esc(String(audit.analysis.previousInputHash || '—').slice(0, 16))}…</td></tr>` : ''}
    <tr><th>上下文/截断警告</th><td>${(audit.warnings || []).length ? esc(audit.warnings.join('；')) : '无'}${(audit.omittedPapers || audit.extractionTruncatedPapers) ? `；未纳入 ${audit.omittedPapers || 0} 篇；超窗口 ${audit.extractionTruncatedPapers || 0} 篇` : ''}</td></tr>
    <tr><th>输入哈希</th><td class="mono">${esc(audit.inputHash)}</td></tr>
    <tr><th>生成时间</th><td>${esc(fmtDate(audit.createdAt || ''))}</td></tr>
  </table>`;
}

function renderInsufficientReport(r) {
  const titleById = (id) => r.papers.find((p) => p.id === id)?.title || id;
  return `<div id="report-print" class="card report">
    <div class="row between">
      <div><h1>证据不足分析报告</h1><p class="muted small">${esc(r.task.field)} · ${esc(r.task.goal)} · ${r.task.mode === 'fast' ? '快速模式' : '审阅模式'}</p></div>
      <div class="small muted" style="text-align:right">生成时间：${esc(fmtDate(r.createdAt))}<br>产品标识：MVP-R1</div>
    </div>
    <div class="disclaimer" style="margin-top:14px"><b>本报告不含经验证的研究缺口结论。</b>以下内容是文献重合度、共通主题、输入覆盖观察与检索建议；所有内容均为「非缺口结论/待验证」，用于指导补充文献，不能直接作为开题依据。</div>
    ${r.audit.analysis?.sameInput ? `<div class="notice amber" style="margin-top:10px"><b>同输入重跑</b>：本次分析 inputHash 与上一版相同，模型输出可能有差异；请以证据与补充方向逐条核对。</div>` : ''}
    <h2>一、为什么没有缺口结论</h2>
    <p>${esc(r.reason)}</p>
    <div class="grid3" style="margin-top:10px">
      <div class="stat"><b>${r.audit.paperCount}</b><span>纳入文献</span></div>
      <div class="stat"><b>${r.topPairs.length}</b><span>Top 重合对</span></div>
      <div class="stat"><b>${r.directions.length}</b><span>建议补充方向</span></div>
    </div>
    <div class="notice amber" style="margin-top:10px">统计：通过证据校验的缺口 0 条（候选 ${r.audit.checkedGaps} 条）。以上为「非缺口结论/待验证」。</div>
    <h2>二、文献重合度（非缺口结论/待验证）</h2>
    <p class="muted small">重合度基于题目、摘要、方法与结论的文本相似度；仅用于判断文献重叠，不代表质量或创新性。</p>
    <div style="overflow:auto;margin-top:10px">
      <table><thead><tr><th>文献</th>${r.papers.map((_, i) => `<th>P${i + 1}</th>`).join('')}</tr></thead>
      <tbody>${r.matrix.map((row, i) => `<tr><th>P${i + 1} · ${esc(shortTitle(r.papers[i]?.title, 20))}</th>${row.map((v, j) => `<td>${i === j ? '—' : `${v}%`}</td>`).join('')}</tr>`).join('')}</tbody></table>
    </div>
    <div class="stack" style="margin-top:10px">
      ${r.topPairs.map((p, i) => `<div class="notice"><b>Top${i + 1} · ${p.score}%</b>：${esc(shortTitle(p.left, 26))} ↔ ${esc(shortTitle(p.right, 26))}（待验证）</div>`).join('')}
    </div>
    <h2>三、共通主题（非缺口结论/待验证）</h2>
    ${r.themes.map((t) => `<div class="card tight" style="margin-bottom:10px">
      <div class="row between"><b>${esc(t.name)}</b><span class="badge">${t.paperIds.length} 篇 · 待验证</span></div>
      <p class="muted small" style="margin-top:6px">文献：${t.paperIds.map((id) => esc(shortTitle(titleById(id), 26))).join('；')}</p>
      <div class="feas">${t.elements.map((e) => `<span class="badge">${esc(e)}</span>`).join('')}</div>
      <p class="small" style="margin-top:6px">${esc(t.note)}</p>
    </div>`).join('')}
    <h2>四、输入覆盖观察（非缺口结论/待验证）</h2>
    <table><thead><tr><th>维度</th><th>当前输入</th><th>说明</th></tr></thead>
      <tbody>${r.coverage.map((c) => `<tr><td>${esc(c.label)}</td><td>${esc(c.value)}</td><td>${esc(c.note)}</td></tr>`).join('')}</tbody></table>
    <h2>五、建议补充的论文方向（非缺口结论/待验证）</h2>
    <p class="muted small">以下为检索建议，不是研究缺口结论；补充文献后重新运行分析，再由逐字证据决定是否成立。</p>
    <table><thead><tr><th>优先级</th><th>方向</th><th>检索式示例</th><th>期望论文类型</th><th>为什么</th><th>标注</th></tr></thead>
      <tbody>${r.directions.map((d) => `<tr><td>${esc(d.priority)}</td><td>${esc(d.direction)}</td><td><code>${esc(d.query)}</code></td><td>${esc(d.expected)}</td><td>${esc(d.why)}</td><td>待验证/非缺口结论</td></tr>`).join('')}</tbody></table>
    <h2>六、审计信息</h2>
    <table>
      <tr><th>纳入文献</th><td>${r.audit.paperCount} 篇</td></tr>
      <tr><th>通过证据校验的缺口</th><td>${r.audit.verifiedGaps} 条（候选 ${r.audit.checkedGaps} 条；被拒证据 ${r.audit.rejectedEvidence} 条；被拒缺口 ${r.audit.rejectedGaps} 条）</td></tr>
      <tr><th>来源构成</th><td>${esc(r.audit.sources)}</td></tr>
      <tr><th>文献类型（启发式）</th><td>${esc(inputTypesLabel(r.audit.inputTypes))}</td></tr>
      <tr><th>年份覆盖</th><td>${esc(r.audit.years)}</td></tr>
      <tr><th>语言构成</th><td>${esc(r.audit.languages)}</td></tr>
      <tr><th>分析框架</th><td>${esc(r.audit.framework)}</td></tr>
      <tr><th>模型 / 提示词</th><td>${esc(r.audit.model)} / ${esc(r.audit.prompt)}</td></tr>
      <tr><th>各步骤实际模型</th><td class="mono">${esc(JSON.stringify(r.audit.modelsUsed || {}))}</td></tr>
      ${renderCallDetailsRow(r.audit)}
      <tr><th>Token / 费用 / 耗时</th><td>${r.audit.tokensIn ?? 0} / ${r.audit.tokensOut ?? 0} · ¥${Number(r.audit.costEstimate || 0).toFixed(4)} · ${((r.audit.durationMs || 0) / 1000).toFixed(1)}s</td></tr>
      ${r.audit.analysis ? `<tr><th>同输入重跑</th><td>${r.audit.analysis.sameInput ? '<b>是（结果可能有差异）</b>' : '否'} · 本次 ${esc(String(r.audit.analysis.inputHash || '').slice(0, 16))}… · 上一版 ${esc(String(r.audit.analysis.previousInputHash || '—').slice(0, 16))}…</td></tr>` : ''}
      <tr><th>上下文/截断警告</th><td>${(r.audit.warnings || []).length ? esc(r.audit.warnings.join('；')) : '无'}${(r.audit.omittedPapers || r.audit.extractionTruncatedPapers) ? `；未纳入 ${r.audit.omittedPapers || 0} 篇；超窗口 ${r.audit.extractionTruncatedPapers || 0} 篇` : ''}</td></tr>
      <tr><th>输入版本 / 参数</th><td>v${esc(r.audit.inputVersion ?? '—')} / ${esc(JSON.stringify(r.audit.params || {}))}</td></tr>
      <tr><th>输入哈希</th><td class="mono">${esc(r.audit.inputHash)}</td></tr>
    </table>
    <h2>七、参考文献</h2>
    <ol>${r.papers.map((p) => `<li>${esc(refCitation(p))}</li>`).join('')}</ol>
    <div class="disclaimer">免责声明：${esc(r.disclaimer)}</div>
  </div>`;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

actions.copyReport = async () => {
  if (!state.reportMarkdown) { toast('报告文本尚未加载，请重试。', 'warn'); return; }
  const ok = await copyText(state.reportMarkdown);
  toast(ok ? '报告已复制到剪贴板。' : '复制失败，请使用「下载 Markdown」或手动选择文本。', ok ? 'success' : 'danger');
};

actions.downloadReport = async () => {
  if (!state.task?.id) return;
  try {
    const { markdown } = await api(`/tasks/${state.task.id}/report.md`);
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = 'research-report.md';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    toast('Markdown 已开始下载。', 'success');
  } catch (err) {
    handleError(err);
  }
};

actions.printReport = () => {
  toast('已打开打印对话框；选择「另存为 PDF」即可导出。');
  setTimeout(() => window.print(), 250);
};

actions.completeTask = async () => {
  const data = await api(`/tasks/${state.task.id}`, { method: 'PATCH', body: { status: 'completed' } });
  syncTask(data.task);
  render();
  toast('任务已完成并保存在本地。', 'success');
};

actions.newTask = async () => {
  const ok = await askConfirm('开始新任务', '当前任务仍保留在浏览器本地存储；界面将切换到新任务。是否继续？', '开始新任务');
  if (!ok) return;
  state.task = null;
  state.report = null;
  state.reportMarkdown = '';
  state.reportError = '';
  state.step = 1;
  state.gapView = 'cards';
  state.gapFilter = { type: 'all', conf: 'all' };
  state.webSelected = new Set();
  state.batchDraft = '';
  state.lastFollowup = null;
  state.followupLoading = '';
  state.searchError = '';
  state.searchQuery = '';
  state.reportLoading = false;
  state.upload = { active: false, percent: 0, name: '' };
  lsRemove(TASK_KEY);
  lsRemove(STEP_KEY);
  saveStep();
  stopPolling();
  render();
};

actions.backReport = async () => {
  const kind = state.report?.kind;
  if (kind === 'insufficient') await go(5);
  else await go(6);
};

actions.retryReport = async () => {
  await loadReport();
  if (state.reportError) toast(state.reportError, 'danger');
};

const FALLBACK_PROVIDER_PRESETS = [
  { id: 'mimo', label: 'MiMo（小米）', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', model: 'mimo-v2.6-pro', fastModel: 'mimo-v2.6-flash' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', fastModel: 'deepseek-flash' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', fastModel: 'gpt-4o-mini' },
  { id: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', fastModel: 'claude-haiku-4-5' },
  { id: 'custom', label: 'Custom (OpenAI-compatible)', baseUrl: '', model: '', fastModel: '' },
];

function providerPresets(config = {}) {
  const byId = new Map(FALLBACK_PROVIDER_PRESETS.map((p) => [p.id, p]));
  for (const p of Array.isArray(config.providers) ? config.providers : []) {
    if (p?.id) byId.set(p.id, { ...byId.get(p.id), ...p });
  }
  if (config.provider?.id && !byId.has(config.provider.id)) {
    byId.set(config.provider.id, {
      id: config.provider.id,
      label: config.provider.label || config.provider.id,
      baseUrl: config.baseUrl || '',
      model: config.model || '',
      fastModel: config.fastModel || '',
    });
  }
  return [...byId.values()];
}

function providerOptionsHtml(config, selectedId) {
  const providers = providerPresets(config);
  if (!providers.length) return '<option value="" disabled selected>provider 未加载，请重启服务</option>';
  return providers.map((p) => `<option value="${esc(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${esc(p.label || p.id)}</option>`).join('');
}

function providerSummaryHtml(config) {
  const provider = config.provider || {};
  const providerId = provider.id || '';
  const mode = config.mode || 'unconfigured';
  const modeText = mode === 'mock' ? 'Mock 演示模式（确定性示例数据，零 API 成本）'
    : mode === 'real' ? `真实模式（${provider.label || '模型服务'} · ${config.model || '—'}；轻量抽取 ${config.fastModel || '—'}）`
      : '未配置（请填写你自己的模型 API Key 后启用）';
  const keyText = config.keyConfigured
    ? `已启用（掩码 ${config.keyMasked || '****'}） · 来自当前浏览器会话 sessionStorage`
    : '未配置';
  return `<div class="notice ${mode === 'unconfigured' ? 'red' : mode === 'mock' ? 'amber' : 'blue'}">
    <b>当前运行模式与 provider</b><br>
    运行模式：${esc(modeText)}<br>
    Provider：${esc(provider.label || '模型服务')}${providerId ? `（${esc(providerId)}）` : ''}<br>
    Base URL：${esc(config.baseUrl || '（未设置）')}<br>
    主模型：${esc(config.model || '—')}；轻量抽取：${esc(config.fastModel || '—')}<br>
    JSON mode：${config.jsonMode ? '开启' : '关闭'}${providerId === 'anthropic' ? '（Anthropic 原生不使用）' : ''}<br>
    Key：${esc(keyText)}
  </div>`;
}

function renderKeyConfigForm(prefix, config) {
  const providerId = config.provider?.id || '';
  const anthropic = providerId === 'anthropic';
  const saveAction = prefix === 'firstRun' ? 'saveKeyWelcome' : 'saveKeySettings';
  const keyPlaceholder = config.keyConfigured
    ? '输入新 Key 以替换本会话 Key'
    : '输入你自己的模型 API Key（仅本浏览器会话）';
  return `<div class="stack" style="gap:10px">
    <div><label class="label" for="${prefix}Provider">模型服务 provider</label>
      <select id="${prefix}Provider" data-change="providerPreset">${providerOptionsHtml(config, providerId)}</select></div>
    <div><label class="label" for="${prefix}BaseUrl">Base URL</label>
      <input type="text" id="${prefix}BaseUrl" value="${esc(config.baseUrl || '')}" autocomplete="off" spellcheck="false" placeholder="https://..."></div>
    <div class="grid2" style="gap:10px">
      <div><label class="label" for="${prefix}Model">主模型</label>
        <input type="text" id="${prefix}Model" value="${esc(config.model || '')}" autocomplete="off" spellcheck="false" placeholder="模型 ID"></div>
      <div><label class="label" for="${prefix}FastModel">轻量抽取模型</label>
        <input type="text" id="${prefix}FastModel" value="${esc(config.fastModel || '')}" autocomplete="off" spellcheck="false" placeholder="模型 ID"></div>
    </div>
    <div>
      <label class="checkbox-row small"><input type="checkbox" id="${prefix}JsonMode" ${config.jsonMode === false ? '' : 'checked'} ${anthropic ? 'disabled' : ''}> JSON mode（response_format）</label>
      <div class="hint" id="${prefix}JsonModeHint">${anthropic ? 'Anthropic 原生协议不使用 JSON mode（由协议保证结构化输出）。' : 'OpenAI 兼容端点默认发送 response_format: json_object；不支持时可关闭。'}</div>
    </div>
    <div>
      <label class="label" for="${prefix}KeyInput">API Key</label>
      <input type="password" id="${prefix}KeyInput" autocomplete="new-password" spellcheck="false" placeholder="${keyPlaceholder}">
      <div class="row" style="margin-top:8px">
        <button class="btn btn-sm btn-primary" data-act="${saveAction}">启用并测试</button>
        <span class="small muted" id="${prefix}KeyMsg"></span>
      </div>
    </div>
  </div>`;
}

function applyProviderPreset(prefix, providerId) {
  const config = state.config || {};
  const preset = providerPresets(config).find((p) => p.id === providerId);
  if (!preset) return;
  const baseUrl = document.getElementById(`${prefix}BaseUrl`);
  const model = document.getElementById(`${prefix}Model`);
  const fastModel = document.getElementById(`${prefix}FastModel`);
  const jsonMode = document.getElementById(`${prefix}JsonMode`);
  const hint = document.getElementById(`${prefix}JsonModeHint`);
  if (baseUrl) baseUrl.value = preset.baseUrl || '';
  if (model) model.value = preset.model || '';
  if (fastModel) fastModel.value = preset.fastModel || '';
  const anthropic = providerId === 'anthropic';
  if (jsonMode) {
    jsonMode.disabled = anthropic;
    jsonMode.checked = !anthropic;
  }
  if (hint) hint.textContent = anthropic ? 'Anthropic 原生协议不使用 JSON mode（由协议保证结构化输出）。' : 'OpenAI 兼容端点默认发送 response_format: json_object；不支持时可关闭。';
}

function openSettings() {
  const config = state.config || {};
  const provider = config.provider || {};
  const keyIntro = 'Key 仅保存在当前浏览器 sessionStorage，关闭标签页即清除；由浏览器直连模型服务使用，不写入任务数据、导出件或报告。保存前会调用模型服务 <code>/models</code> 测试连通性；响应与审计均不包含 Key 明文。';
  const keyBadge = `<span class="badge">${config.keySource === 'session' ? 'Key: 当前浏览器会话' : 'Key: 未配置'}</span>`;
  const body = `<div class="stack">
    ${providerSummaryHtml(config)}
    <div class="card tight">
      <h3>模型与 API Key（仅当前浏览器会话）</h3>
      <p class="muted small" style="margin-top:4px">${keyIntro}</p>
      ${renderKeyConfigForm('settings', config)}
      <div class="row" style="margin-top:8px"><button class="btn btn-sm btn-ghost" data-act="clearSessionKey">清除本会话 Key</button></div>
      <div class="small muted" style="margin-top:6px">当前模型 ${esc(config.model || '—')}；轻量抽取 ${esc(config.fastModel || '—')}；可在上方表单覆盖。Token 预算：gaps/topics ${esc(config.maxTokens?.pro ?? 24000)}，追问 ${esc(config.maxTokens?.followup ?? 12000)}，抽取 ${esc(config.maxTokens?.extract ?? 4000)}，自动扩容上限 ${esc(config.maxTokens?.cap ?? 65536)}。不要将 Key 写入代码、截图或聊天记录。</div>
      <div class="row" style="margin-top:8px">
        <span class="badge">${config.mode === 'mock' ? 'Mock 演示模式（?mock=1）' : config.mode === 'real' ? `${esc(provider.label || '模型服务')} 真实调用` : '未就绪'}</span>
        ${keyBadge}
      </div>
    </div>
    <div class="card tight">
      <h3>费用与耗时</h3>
      <p class="muted small" style="margin-top:4px">${esc(config.costEstimate?.note || '')}</p>
      <p class="small" style="margin-top:4px">输入单价 ¥${config.pricing?.inputPerMillion ?? '—'}/百万 token；输出单价 ¥${config.pricing?.outputPerMillion ?? '—'}/百万 token（按配置估算）。</p>
      <div class="small muted">实际 token 与费用估算会记录在任务审计视图与报告中。</div>
    </div>
    <div class="card tight">
      <h3>本地数据</h3>
      <p class="muted small" style="margin-top:4px">任务、文献与结果保存在本浏览器（IndexedDB）；不建账号、不上传云存储。<b>清除全部本地数据</b>会删除任务、上传文件、结果与历史，不删除当前会话的 API Key。</p>
      <div class="row" style="margin-top:8px">
        <button class="btn btn-sm" data-act="startWelcome">重新查看新手引导</button>
        <button class="btn btn-sm" data-act="privacy">隐私与数据说明</button>
        <button class="btn btn-sm" data-act="exportBackup">导出备份</button>
        <button class="btn btn-sm" data-act="importBackup">导入备份</button>
        <button class="btn btn-sm btn-danger" data-act="clearData">清除全部本地数据</button>
      </div>
    </div>
    <div class="card tight">
      <h3>关于</h3>
      <p class="muted small" style="margin-top:4px">研究缺口与选题工作台 · MVP-R1 · app v${esc(config.appVersion || '0.1.0')} · 依据 04-PRD v0.7 与 07-开发计划 v0.6。<br>本工具仅辅助研究选题，不代写论文正文。</p>
    </div>
  </div>`;
  openModal('设置', body, [{ label: '关闭' }], true);
}

function openHelp() {
  const body = `<div class="stack">
    <div class="notice blue">七步向导：任务创建 → 文献导入 → 解析确认 → 联网补充（可选）→ 缺口分析 → 选题生成 → 审阅导出。</div>
    <div><b>流程说明</b><ol class="help-list">
      <li>S1 新建任务：填写方向（可选）、选择目标与快速/审阅模式；Mock 模式可选异常场景。</li>
      <li>S2 导入 2–10 篇文献：PDF / DOI / 粘贴摘要，可混合；单篇 ≤30MB，总 ≤200MB。</li>
      <li>S3 解析确认：查看字段与置信度；失败项可重新解析、替换或剔除；编辑后下游结果过期。</li>
      <li>S4 联网补充：默认关闭；开启后检索 OpenAlex / Crossref，勾选后才纳入。</li>
      <li>S5 缺口分析：六类缺口、事实/推断、置信度；Top3、矩阵、证据面板与审计。</li>
      <li>S6 选题生成：勾选 1–5 条非低置信缺口，生成 3–5 个（单缺口 1–3 个）候选选题；可受限追问。</li>
      <li>S7 审阅导出：复制、Markdown、PDF（浏览器打印）、完成任务。</li>
    </ol></div>
    <div class="notice green"><b>证据红线</b><br>每条缺口至少 1 条逐字可核验证据；证据必须属于本次任务；校验失败会重试一次，仍失败则丢弃证据/缺口；低置信缺口不进入选题。</div>
    <div class="notice amber"><b>证据不足分支</b><br>0 条缺口通过校验时输出《证据不足分析报告》，含重合度矩阵、共通主题、输入覆盖观察与 ≥3 条补充方向；全部为「非缺口结论/待验证」。</div>
    <div class="notice"><b>Mock 模式</b><br>在页面地址后加 <code>?mock=1</code> 启用，使用确定性规则与示例数据，不调用外部模型服务；用于流程与异常验收，不代表真实分析。</div>
  </div>`;
  openModal('使用说明', body, [{ label: '关闭' }], true);
}

function openPrivacy() {
  const config = state.config || {};
  const provider = config.provider || {};
  const providerLabel = provider.label || '模型服务';
  const providerTarget = config.baseUrl ? `${providerLabel} 模型服务（${config.baseUrl}）` : `${providerLabel} 模型服务`;
  const body = `<div class="stack">
    <div class="notice blue"><b>本地优先</b><br>无需账号。任务、文献文件、页级文本、缺口、选题与报告保存在本浏览器（IndexedDB）；可随时清除。</div>
    <div class="notice amber"><b>会发送给模型服务的内容</b><br>真实模式下，为完成解析/缺口/选题，文献题目、摘要与相关文本片段会发送给 ${esc(providerTarget)}。本产品不向其他第三方持久化数据；模型服务商的留存政策不受本产品控制，请勿导入敏感或未授权材料。</div>
    <div class="notice"><b>Key</b><br>你的 API Key 仅保存在当前浏览器 sessionStorage；由浏览器直连模型服务，不写入任务数据、导出件、报告或任何服务器。关闭标签页后浏览器会清除该 Key。</div>
    <div class="notice"><b>联网补充</b><br>仅在用户开启并点击检索后，向 OpenAlex / Crossref 发送检索关键词；不发送文献全文或 Key。</div>
    <div class="notice"><b>清除数据</b><br>设置 → 清除全部本地数据（二次确认）会删除任务、上传文件、结果与历史。</div>
    <div class="notice green"><b>证据边界</b><br>报告为 AI 辅助材料，不构成学术结论，不代写正文；引用与证据须逐条核对原文。</div>
  </div>`;
  openModal('隐私与数据说明', body, [{ label: '关闭' }], true);
}

actions.settings = () => openSettings();
actions.help = () => openHelp();
actions.privacy = () => openPrivacy();
actions.providerPreset = (el) => applyProviderPreset(keyFormPrefix(el.id), el.value);
actions.saveKeySettings = async () => {
  const data = await saveApiKey('settingsKeyInput', 'settingsKeyMsg');
  if (data) openSettings();
};
actions.saveKeyWelcome = async () => {
  const data = await saveApiKey('firstRunKeyInput', 'firstRunKeyMsg');
  if (data) openWelcome(1);
};
actions.clearSessionKey = async () => {
  clearSessionLlm();
  try {
    await refreshConfig();
  } catch { /* keep the previous view; the key is still cleared locally */ }
  openSettings();
  toast('已清除本会话 Key；关闭标签页后浏览器也会自动清除。', 'success');
};

actions.clearData = async () => {
  const first = await askConfirm(
    '清除全部本地数据',
    '将删除全部任务、上传文件、解析结果、缺口、选题、报告与历史，且不可撤销。当前会话的 API Key 不会被删除。是否继续？',
    '继续',
    true,
  );
  if (!first) return;
  const word = await askText('二次确认', '请输入「清除全部」以确认删除全部本地任务数据。', '清除全部');
  if (word !== '清除全部') {
    if (word != null) toast('确认文字不匹配，已取消。', 'warn');
    return;
  }
  await api('/clear', { method: 'POST', body: { confirm: 'DELETE_ALL_LOCAL_DATA' } });
  state.task = null;
  state.report = null;
  state.reportMarkdown = '';
  state.reportError = '';
  state.step = 1;
  state.importTab = 'pdf';
  state.importError = null;
  state.batchDraft = '';
  state.webSelected = new Set();
  state.lastFollowup = null;
  state.followupLoading = '';
  state.searchError = '';
  state.searchQuery = '';
  state.reportLoading = false;
  state.upload = { active: false, percent: 0, name: '' };
  state.gapView = 'cards';
  state.gapFilter = { type: 'all', conf: 'all' };
  lsRemove(TASK_KEY);
  lsRemove(STEP_KEY);
  stopPolling();
  render();
  toast('已清除全部本地任务数据。', 'success');
};

actions.exportBackup = async () => {
  try {
    const data = await exportBackup();
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = `rgw-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    toast('备份已开始下载。', 'success');
  } catch (err) {
    handleError(err);
  }
};

actions.importBackup = async () => {
  const file = await new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const picked = input.files && input.files[0] ? input.files[0] : null;
      input.remove();
      resolve(picked);
    });
    document.body.appendChild(input);
    input.click();
  });
  if (!file) return;
  let obj;
  try {
    obj = JSON.parse(await file.text());
  } catch {
    toast('导入失败（INVALID_BACKUP）：备份文件不是有效的 JSON。', 'danger');
    return;
  }
  try {
    const res = await importBackup(obj);
    if (state.task?.id) await refreshTask().catch(() => {});
    render();
    toast(`备份导入成功：任务 ${res.importedTasks} 个、文件 ${res.importedFiles} 个。`, 'success');
  } catch (err) {
    toast(`导入失败（${err.code || 'INVALID_BACKUP'}）：${err.message || '备份数据格式不正确，无法导入。'}`, 'danger');
  }
};

function markWelcomeSeen() {
  lsSet(WELCOME_KEY, '1');
}

function openWelcome(step = 0) {
  const config = state.config || {};
  let body = '';
  let modalActions = [];
  if (step === 0) {
    body = `<div class="stack">
      <div class="notice blue"><b>欢迎使用研究缺口与选题工作台（MVP-R1）。</b>七步向导会带你走完：导入文献 → 解析确认 → 缺口 → 选题 → 报告。</div>
      <div class="notice amber"><b>证据优先</b>：每条缺口都必须有逐字原文证据；没有证据的结论不会输出。</div>
      <div class="notice"><b>本地单机</b>：无需账号；任务保存在本浏览器（IndexedDB）；可一键清除。</div>
    </div>`;
    modalActions = [
      { label: '跳过', run: () => { markWelcomeSeen(); } },
      { label: '下一步', kind: 'primary', run: () => { openWelcome(1); return false; } },
    ];
  } else if (step === 1) {
    const mode = config.mode || 'unconfigured';
    const provider = config.provider || {};
    const providerLabel = provider.label || '模型服务';
    body = `<div class="stack">
      ${providerSummaryHtml(config)}
      <div class="notice"><b>当前运行模式</b><br>${esc(mode === 'mock' ? 'Mock 演示模式：零 API 成本，结果为确定性示例数据。' : mode === 'real' ? `真实模式：${providerLabel} · ${config.model}；轻量抽取 ${config.fastModel}。` : '未填写模型 API Key，分析不可用。')}</div>
      <div class="notice blue"><b>启用你自己的 Key</b><br>Key 仅保存在当前浏览器 sessionStorage，关闭标签页即清除；由浏览器直连模型服务使用，不写入任务数据、导出件或报告。保存前会调用模型服务 <code>/models</code> 做最小连通测试。</div>
      ${renderKeyConfigForm('firstRun', config)}
      <div class="notice amber">未填写 Key 时只能导入/查看文献，无法进行模型分析；可在页面地址后加 <code>?mock=1</code> 体验完整流程（Mock 结果不代表真实分析）。</div>
    </div>`;
    modalActions = [
      { label: '上一步', run: () => { openWelcome(0); return false; } },
      { label: '下一步', kind: 'primary', run: () => { openWelcome(2); return false; } },
    ];
  } else {
    body = `<div class="stack">
      <div class="notice green"><b>准备好了。</b>建议先点「载入示例项目（3 篇）」体验完整链路；也可以导入自己的文献。</div>
      <div class="notice">首个任务建议：Mock 模式（?mock=1）→ 载入示例项目 → 缺口分析 → 选题 → 报告导出。异常路径可在 S1 选择「证据不足」「模型错误」「单缺口」场景。</div>
      <div class="small muted">术语提示：「研究缺口」是文献中未被回答、未被充分研究或结论冲突的问题；本工具只输出有逐字证据的缺口。</div>
    </div>`;
    modalActions = [
      { label: '上一步', run: () => { openWelcome(1); return false; } },
      { label: '完成', run: () => { markWelcomeSeen(); } },
      {
        label: '载入示例项目',
        kind: 'primary',
        run: () => {
          markWelcomeSeen();
          setTimeout(() => { createNewTask(true).catch(handleError); }, 0);
        },
      },
    ];
  }
  openModal(`新手引导（${step + 1}/3）`, body, modalActions, true);
}

actions.startWelcome = () => openWelcome(0);

// T-48：页面内后台任务未完成时拦截关闭/刷新，避免任务被静默中断。
window.addEventListener('beforeunload', (event) => {
  if (runningJobs.size > 0) {
    event.preventDefault();
    event.returnValue = '';
  }
});

boot()
  .then(() => {
    if (state.step === 7) loadReport().catch(handleError);
    if (state.step === 3) maybeStartParse().catch(handleError);
  })
  .catch((err) => {
    state.fatal = err?.message || '启动失败。';
    render();
  });






