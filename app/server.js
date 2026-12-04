// MVP-R1 local server: 127.0.0.1 only, built-in http, static frontend, local JSON data.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  AppError, ROOT_DIR, PUBLIC_DIR, ensureDirs, createTaskObject, saveTask, loadTask,
  deleteTask, savePaperText, loadPaperText, savePdf, readPdf, deletePaperFiles, clearAll,
  markInterruptedJobs, withTaskLock, assertId, newId, nowIso, sanitizeText, sanitizeFileName,
  sha256, audit, pushError, bumpInputVersion, ensureSessionDirs, cleanupSessions,
} from './lib/store.js';
import { isPublicMode, runWithContext, currentSessionId, currentLlmConfig } from './lib/context.js';
import { extractPdf, PdfError } from './lib/pdf.js';
import {
  createEvidenceIndex, verifyEvidence, evidenceLocationLabel, paperTextFromPlain,
} from './lib/evidence.js';
import {
  callJson, llmMode, getModel, getFastModel, getKey, maskKey, isMockEnv, pricing, redact, verifyKey, keySource,
  getTokenBudgets, getProviderInfo, listProviderPresets, assertEndpointAllowed,
} from './lib/llm.js';
import {
  buildExtractMessages, buildGapMessages, buildGapRepairMessages, buildTopicsMessages,
  buildFollowupMessages, validateExtraction, validateGaps, validateTopics, validateFollowup,
  PROMPT_VERSIONS, GAP_TYPES, EXTRACT_MAX_CHARS, extractInputChars, normalizeGapClaim,
} from './lib/prompts.js';
import * as mock from './lib/mock.js';
import { buildInsufficientReport } from './lib/insufficient.js';
import { buildNormalReport, renderReportMarkdown, computeInputHash, computeAnalysisHash, classifyInputTypes } from './lib/report.js';
import {
  parseLocator, getDoiMetadata, getArxivMetadata, searchSupplement, clearSearchCache,
} from './lib/search.js';

const APP_VERSION = '1.2.0';
const PUBLIC_MODE = isPublicMode();
const SESSION_COOKIE = 'rgw_sid';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_JOBS_PER_SESSION = 3;
const SESSION_ID_RE = /^[a-f0-9]{48}$/;
const COOKIE_SECURE = !/^(0|false|no|off)$/i.test(String(process.env.COOKIE_SECURE ?? '1').trim());
const PRODUCT_ID = 'MVP-R1';
const SERVICE_ID = 'research-gap-workbench';
const MIN_PAPERS = 2;
const MAX_PAPERS = 10;
const MAX_PAPER_BYTES = 30 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_MULTIPART_BYTES = 33 * 1024 * 1024;
const MATERIALS_MAX_CHARS = 200000;
const JOB_HARD_TIMEOUT_MS = 10 * 60 * 1000;
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const ENV_KEYS = new Set([
  'LLM_PROVIDER', 'LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'LLM_FAST_MODEL', 'LLM_JSON_MODE',
  'LLM_PRICE_IN_PER_M', 'LLM_PRICE_OUT_PER_M', 'LLM_API_VERSION',
  'DEEPSEEK_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'DEEPSEEK_MODEL', 'DEEPSEEK_FAST_MODEL', 'MVP_MOCK',
  'DEEPSEEK_MAX_TOKENS', 'DEEPSEEK_FOLLOWUP_MAX_TOKENS', 'DEEPSEEK_EXTRACT_MAX_TOKENS', 'DEEPSEEK_MAX_TOKENS_CAP',
  'PDF_MIN_CHARS', 'PDF_TIMEOUT_MS', 'DEEPSEEK_PRICE_IN_PER_M', 'DEEPSEEK_PRICE_OUT_PER_M',
]);
const KEY_ENV_NAMES = ['LLM_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
const PROVIDER_IDS = ['deepseek', 'openai', 'anthropic', 'custom'];
const ESTIMATE_TOKENS = { inLow: 60000, inHigh: 300000, outLow: 8000, outHigh: 45000 };
const MANAGED_ENV_KEY_RE = /^(?:LLM_[A-Z0-9_]+|DEEPSEEK_API_KEY|DEEPSEEK_MODEL|DEEPSEEK_FAST_MODEL|DEEPSEEK_PRICE_IN_PER_M|DEEPSEEK_PRICE_OUT_PER_M|ANTHROPIC_AUTH_TOKEN)$/;
const runningJobs = new Map();
const sessions = new Map();
const rateBuckets = new Map();
let serverPort = 0;

async function loadEnvLocal() {
  const file = path.join(ROOT_DIR, '.env.local');
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const keyOrigins = new Map();
  for (const name of KEY_ENV_NAMES) {
    if (String(process.env[name] || '').trim()) keyOrigins.set(name, 'env');
  }
  for (const line of raw.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || !ENV_KEYS.has(m[1])) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    const existing = process.env[m[1]];
    if (existing == null || existing === '') {
      process.env[m[1]] = value;
      if (KEY_ENV_NAMES.includes(m[1]) && value.trim()) keyOrigins.set(m[1], 'file');
    }
  }
  // Mark the source of the Key that llm.js actually resolves (LLM_API_KEY first).
  const effectiveKeyName = KEY_ENV_NAMES.find((name) => String(process.env[name] || '').trim());
  if (effectiveKeyName) process.env.GAPFINDER_KEY_SOURCE = keyOrigins.get(effectiveKeyName) || 'env';
}
if (!PUBLIC_MODE) {
  try {
    await loadEnvLocal();
  } catch (err) {
    console.error(`[startup] 读取 .env.local 失败：${err.message}`);
    process.exit(1);
  }
}

function log(level, message, meta = {}) {
  const stamp = new Date().toISOString();
  const extra = Object.keys(meta).length ? ` ${redact(JSON.stringify(meta))}` : '';
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(`[${stamp}] ${level.toUpperCase()} ${redact(message)}${extra}`);
}

function currentProviderLabel() {
  return getProviderInfo().label;
}

function keyMissingMessage(action) {
  if (PUBLIC_MODE) {
    return `请在设置中填写你自己的模型 API Key（仅保存在当前浏览器会话），无法${action}。`;
  }
  return `未配置模型服务 API Key（当前 provider：${currentProviderLabel()}），无法${action}。请配置 .env.local 或使用 MVP_MOCK=1。`;
}

function parseJsonModeInput(value) {
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return null;
}

function hasControlChars(value) {
  return /[\u0000-\u001F\u007F]/.test(String(value == null ? '' : value));
}

function resolveConfiguredBaseUrl(raw, preset, providerId) {
  const explicit = raw == null ? '' : String(raw).trim();
  const envFallback = PUBLIC_MODE ? '' : String(process.env.LLM_BASE_URL || '').trim();
  const resolved = explicit || preset.baseUrl || envFallback;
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
      note: PUBLIC_MODE
        ? '当前模型服务的价格未配置，无法预估费用；实际费用以你的模型服务商账单为准。'
        : '当前模型服务的价格未配置，无法预估费用；请设置 LLM_PRICE_IN_PER_M / LLM_PRICE_OUT_PER_M。',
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

function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  const data = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function sendError(res, err, reqId) {
  const status = err instanceof AppError ? err.status : 500;
  const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
  const message = err instanceof AppError ? err.message : '服务内部错误；请重试或查看本地控制台。';
  if (!(err instanceof AppError)) log('error', `unhandled: ${err?.stack || err}`, { reqId });
  const error = {
    code,
    message: redact(message),
    details: err instanceof AppError ? err.details || null : null,
    requestId: reqId,
  };
  if (err instanceof AppError && Number.isFinite(err.retryAfter)) error.retryAfter = err.retryAfter;
  sendJson(res, status, { error });
}

function hostHeaderName(rawValue) {
  const raw = String(rawValue || '').toLowerCase();
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : raw;
  }
  return raw.split(':')[0];
}

function checkHost(req) {
  const hostname = hostHeaderName(req.headers.host);
  if (PUBLIC_MODE) {
    const required = String(process.env.PUBLIC_HOST || '').trim();
    if (!required) return;
    if (hostname !== hostHeaderName(required)) {
      throw new AppError(403, 'HOST_NOT_ALLOWED', '请求主机名不被允许。');
    }
    return;
  }
  if (!['127.0.0.1', 'localhost'].includes(hostname)) {
    throw new AppError(403, 'HOST_NOT_ALLOWED', '仅允许通过 127.0.0.1 或 localhost 访问。');
  }
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  if (PUBLIC_MODE) {
    let u;
    try { u = new URL(origin); } catch { throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源无效。'); }
    if (String(u.host).toLowerCase() !== String(req.headers.host || '').toLowerCase()) {
      throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源与当前站点不一致，已拒绝。');
    }
    return;
  }
  let u;
  try { u = new URL(origin); } catch { throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源无效。'); }
  const hostname = u.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost'].includes(hostname)) {
    throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源不是本机地址，已拒绝。');
  }
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (String(port) !== String(serverPort)) {
    throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源端口与本地服务不一致，已拒绝。');
  }
}

function parseCookieHeader(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    out[name] = part.slice(idx + 1).trim();
  }
  return out;
}

function ensurePublicSession(req, res) {
  const cookies = parseCookieHeader(req.headers.cookie);
  let sid = cookies[SESSION_COOKIE];
  if (!SESSION_ID_RE.test(String(sid || ''))) {
    sid = crypto.randomBytes(24).toString('hex');
  }
  const now = Date.now();
  const existing = sessions.get(sid);
  if (existing) {
    existing.lastSeenAt = now;
  } else {
    sessions.set(sid, { createdAt: now, lastSeenAt: now });
  }
  // Refresh the cookie on every non-health request so Max-Age tracks activity,
  // not the first visit (idle TTL = 24h).
  const attrs = [
    `${SESSION_COOKIE}=${sid}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (COOKIE_SECURE) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
  return sid;
}

function clientIp(req) {
  if (PUBLIC_MODE) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return String(req.socket?.remoteAddress || '');
}

async function parseLlmHeaders(req) {
  const headers = req.headers || {};
  const rawApiKey = String(headers['x-llm-key'] || '');
  const apiKey = rawApiKey.trim();
  if (!apiKey) return null;
  const invalid = (reason) => new AppError(400, 'INVALID_LLM_HEADER', `模型请求头无效：${reason}`);
  if (apiKey.length < 8 || apiKey.length > 500 || /\s/.test(rawApiKey)) {
    throw invalid('API Key 需为 8–500 个字符且不含空白字符。');
  }
  const provider = String(headers['x-llm-provider'] || '').trim().toLowerCase();
  if (!PROVIDER_IDS.includes(provider)) {
    throw invalid('provider 仅支持 deepseek / openai / anthropic / custom。');
  }
  const model = String(headers['x-llm-model'] || '').trim().slice(0, 120);
  if (!model) throw invalid('model 不能为空。');
  let fastModel = String(headers['x-llm-fast-model'] || '').trim().slice(0, 120);
  if (!fastModel) fastModel = model;
  const preset = listProviderPresets().find((p) => p.id === provider);
  const baseUrl = String(headers['x-llm-base-url'] || '').trim() || preset?.baseUrl || '';
  if (!baseUrl) throw invalid('baseUrl 必须是 http/https 地址。');
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw invalid('baseUrl 必须是 http/https 地址。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('baseUrl 必须是 http/https 地址。');
  }
  if (parsed.username || parsed.password) {
    throw invalid('baseUrl 不得包含用户名或密码。');
  }
  let jsonMode = true;
  const rawJsonMode = String(headers['x-llm-json-mode'] ?? '').trim();
  if (rawJsonMode) {
    jsonMode = parseJsonModeInput(rawJsonMode);
    if (jsonMode == null) throw invalid('jsonMode 仅支持 true/false 或 1/0。');
  }
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  await assertEndpointAllowed(normalizedBaseUrl);
  return {
    provider,
    baseUrl: normalizedBaseUrl,
    apiKey,
    model,
    fastModel,
    jsonMode,
  };
}

const RATE_WINDOW_MS = 60 * 1000;

function rateLimitHit(ip, kind, limit) {
  const now = Date.now();
  const key = `${ip}|${kind}`;
  let bucket = rateBuckets.get(key);
  if (!bucket) {
    bucket = [];
    rateBuckets.set(key, bucket);
  }
  while (bucket.length && bucket[0] <= now - RATE_WINDOW_MS) bucket.shift();
  if (bucket.length >= limit) {
    const retryAfter = Math.max(1, Math.ceil((bucket[0] + RATE_WINDOW_MS - now) / 1000));
    const err = new AppError(429, 'RATE_LIMITED', `请求过于频繁，请 ${retryAfter} 秒后重试。`, { retryAfter });
    err.retryAfter = retryAfter;
    throw err;
  }
  bucket.push(now);
}

function enforceRateLimits(ip, method, pathname) {
  rateLimitHit(ip, 'api', 120);
  if (method !== 'POST') return;
  if (pathname === '/api/config/key'
    || /^\/api\/tasks\/[^/]+\/(parse|analyze|topics|followup|supplement\/search)$/.test(pathname)) {
    rateLimitHit(ip, 'llm', 20);
  }
  if (/^\/api\/tasks\/[^/]+\/papers\/pdf$/.test(pathname)) {
    rateLimitHit(ip, 'upload', 30);
  }
}

function cleanupRateBuckets() {
  const cutoff = Date.now() - RATE_WINDOW_MS;
  for (const [key, bucket] of rateBuckets) {
    while (bucket.length && bucket[0] <= cutoff) bucket.shift();
    if (!bucket.length) rateBuckets.delete(key);
  }
}

async function readJsonBody(req) {
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!type.includes('application/json')) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求必须使用 application/json。');
  }
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BYTES) tooLarge = true;
    else chunks.push(chunk);
  }
  if (tooLarge) throw new AppError(413, 'BODY_TOO_LARGE', '请求体超过 2MB 限制。');
  if (!total) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', '请求体不是合法 JSON。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError(400, 'INVALID_JSON', '请求体顶层必须是 JSON 对象。');
  }
  return parsed;
}

function parseMultipart(buffer, boundary) {
  const marker = Buffer.from(`--${boundary}`);
  const separator = Buffer.from(`\r\n--${boundary}`);
  const start = buffer.indexOf(marker);
  if (start < 0) throw new AppError(400, 'INVALID_MULTIPART', 'multipart 请求缺少边界。');
  const parts = [];
  let cursor = start + marker.length;
  while (cursor < buffer.length) {
    if (buffer[cursor] === 45 && buffer[cursor + 1] === 45) break;
    if (buffer[cursor] === 13 && buffer[cursor + 1] === 10) cursor += 2;
    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), cursor);
    if (headerEnd < 0) break;
    // Browser multipart headers are sent as UTF-8 bytes; decode the header block once.
    // Do not re-decode filename as latin1 -> utf8, which corrupts Chinese file names.
    const headers = buffer.slice(cursor, headerEnd).toString('utf8');
    const next = buffer.indexOf(separator, headerEnd + 4);
    const end = next < 0 ? buffer.length : next;
    const data = buffer.slice(headerEnd + 4, end);
    const name = headers.match(/name="([^"]*)"/i)?.[1] || '';
    const filename = headers.match(/filename="([^"]*)"/i)?.[1] || '';
    const contentType = headers.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim() || '';
    if (filename) {
      parts.push({ name, filename, contentType, data });
    }
    if (next < 0) break;
    cursor = next + separator.length;
  }
  return parts;
}

async function readMultipart(req) {
  const type = String(req.headers['content-type'] || '');
  const boundary = type.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!type.toLowerCase().includes('multipart/form-data') || !boundary) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 multipart/form-data 上传 PDF。');
  }
  const declared = Number(req.headers['content-length'] || 0);
  if (declared && declared > MAX_MULTIPART_BYTES) {
    throw new AppError(413, 'FILE_TOO_LARGE', '上传请求超过大小限制（单篇 ≤30MB）。');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_MULTIPART_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', '上传请求超过大小限制（单篇 ≤30MB）。');
    chunks.push(chunk);
  }
  return parseMultipart(Buffer.concat(chunks), boundary[1] || boundary[2]);
}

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

// Only trust PDF-embedded metadata when it survives placeholder/shape checks
// and the title actually appears on page 1 (whitespace/punctuation/case-insensitive).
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

const STATIC_MAP = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/styles.css', 'styles.css'],
]);

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new AppError(405, 'METHOD_NOT_ALLOWED', '静态资源仅支持 GET。');
  }
  if (pathname === '/favicon.ico') {
    res.writeHead(204, SECURITY_HEADERS);
    res.end();
    return;
  }
  const file = STATIC_MAP.get(pathname);
  if (!file) throw new AppError(404, 'NOT_FOUND', '页面不存在。');
  let data;
  try {
    data = await fs.readFile(path.join(PUBLIC_DIR, file));
  } catch {
    throw new AppError(404, 'NOT_FOUND', '页面不存在。');
  }
  const type = file.endsWith('.html') ? 'text/html; charset=utf-8'
    : file.endsWith('.css') ? 'text/css; charset=utf-8'
      : 'text/javascript; charset=utf-8';
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  };
  if (file.endsWith('.html')) headers['Content-Security-Policy'] = CSP;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : data);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createTaskHandler(req, res) {
  const body = await readJsonBody(req);
  const field = sanitizeText(cleanHtml(body.field), 200);
  if (body.goal != null && !['开题', '综述', '选题探索'].includes(body.goal)) {
    throw new AppError(400, 'INVALID_GOAL', '分析目标只能是 开题 / 综述 / 选题探索。');
  }
  if (body.mode != null && !['fast', 'review'].includes(body.mode)) {
    throw new AppError(400, 'INVALID_MODE', '模式只能是 fast 或 review。');
  }
  const wantedScenario = body.mockScenario;
  if (wantedScenario && wantedScenario !== 'normal' && !isMockEnv()) {
    throw new AppError(400, 'MOCK_ONLY', '模拟场景仅在 MVP_MOCK=1 时可用。');
  }
  const task = createTaskObject({
    field,
    goal: body.goal || '开题',
    mode: body.mode || 'fast',
    mockScenario: isMockEnv() ? wantedScenario || 'normal' : 'normal',
  });
  if (body.demo === true) {
    const seeds = mock.demoPaperSeeds();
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
  sendJson(res, 201, { task: publicTask(task) });
}

async function getTaskHandler(req, res, taskId) {
  const task = await loadTask(taskId);
  sendJson(res, 200, { task: publicTask(task) });
}

async function patchTaskHandler(req, res, taskId) {
  const body = await readJsonBody(req);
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
        task.reportMeta.inputHash = computeInputHash(task, ids);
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
  sendJson(res, 200, { task: result });
}

async function deleteTaskHandler(req, res, taskId) {
  const result = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    await deleteTask(taskId);
    return { ok: true, deletedTask: taskId };
  });
  sendJson(res, 200, result);
}

async function cancelJobHandler(req, res, taskId) {
  const task = await loadTask(taskId);
  const token = runningJobs.get(taskId);
  if (!token || task.job?.status !== 'running') {
    throw new AppError(409, 'NO_ACTIVE_JOB', '当前没有正在运行的后台任务。');
  }
  token.cancelled = true;
  token.controller.abort();
  audit(task, 'job_cancel_requested', task.job.kind);
  sendJson(res, 202, { cancelRequested: true, jobKind: task.job.kind });
}

async function clearAllHandler(req, res) {
  const body = await readJsonBody(req);
  if (body.confirm !== 'DELETE_ALL_LOCAL_DATA') {
    throw new AppError(400, 'CONFIRM_REQUIRED', '需要二次确认：confirm 必须为 DELETE_ALL_LOCAL_DATA。');
  }
  const sid = currentSessionId();
  const tokens = PUBLIC_MODE
    ? [...runningJobs.values()].filter((token) => token.sessionId === sid)
    : [...runningJobs.values()];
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
  log('warn', 'all local task data cleared', { deletedTasks: result.deletedTasks });
  sendJson(res, 200, { ok: true, ...result });
}

async function persistKeyToEnvFile(config) {
  const envPath = path.join(ROOT_DIR, '.env.local');
  let raw = '';
  try {
    raw = await fs.readFile(envPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw new AppError(507, 'STORAGE_ERROR', '无法读取 .env.local，Key 未保存。', { cause: err.code });
  }
  // Single effective configuration: drop managed keys, keep every other user line.
  const lines = raw.replace(/^﻿/, '').split(/\r?\n/)
    .filter((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
      return !m || !MANAGED_ENV_KEY_RE.test(m[1]);
    });
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const apiVersion = (raw.match(/^\s*LLM_API_VERSION\s*=\s*(.*)$/m) || [])[1]?.trim();
  if (apiVersion && !/[\r\n]/.test(apiVersion)) lines.push(`LLM_API_VERSION=${apiVersion}`);
  lines.push(`LLM_PROVIDER=${config.provider}`);
  lines.push(`LLM_BASE_URL=${config.baseUrl}`);
  lines.push(`LLM_API_KEY=${config.apiKey}`);
  lines.push(`LLM_MODEL=${config.model}`);
  lines.push(`LLM_FAST_MODEL=${config.fastModel}`);
  lines.push(`LLM_JSON_MODE=${config.jsonMode ? '1' : '0'}`);
  if (String(config.priceIn || '').trim()) lines.push(`LLM_PRICE_IN_PER_M=${String(config.priceIn).trim()}`);
  if (String(config.priceOut || '').trim()) lines.push(`LLM_PRICE_OUT_PER_M=${String(config.priceOut).trim()}`);
  const content = `${lines.join('\n')}\n`;
  const tmp = path.join(ROOT_DIR, `.env.local.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, envPath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new AppError(507, 'STORAGE_ERROR', '写入 .env.local 失败，Key 未保存。', { cause: err.code || 'WRITE_FAILED' });
  }
}

async function configureKeyHandler(req, res) {
  const body = await readJsonBody(req);
  if (!PUBLIC_MODE && keySource() === 'env') {
    throw new AppError(409, 'ENV_KEY_PRESENT', '当前 Key 来自环境变量；请修改环境变量后重启服务，而不是写入 .env.local。');
  }
  // Public mode reads the key from the request-scoped X-LLM-Key header; body.apiKey
  // remains accepted for compatibility, but the web client never puts the key there.
  const apiKey = String((PUBLIC_MODE ? currentLlmConfig()?.apiKey : '') || body.apiKey || '').trim();
  if (!apiKey) throw new AppError(400, 'KEY_INVALID_FORMAT', 'API Key 不能为空。');

  const presets = listProviderPresets();
  const current = getProviderInfo();
  const requestedProvider = body.provider == null || body.provider === ''
    ? current.id
    : String(body.provider).trim().toLowerCase();
  if (!PROVIDER_IDS.includes(requestedProvider)) {
    throw new AppError(400, 'INVALID_PROVIDER', 'provider 仅支持 deepseek / openai / anthropic / custom。');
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
    jsonMode = requestedProvider === current.id ? current.jsonMode : true;
  }

  const verified = await verifyKey({ provider: requestedProvider, baseUrl, apiKey, model });
  if (PUBLIC_MODE) {
    log('info', 'session model service key verified', {
      provider: requestedProvider, keySource: 'session',
    });
    sendJson(res, 200, {
      ok: true,
      publicMode: true,
      keyConfigured: true,
      keySource: 'session',
      keyMasked: maskKey(apiKey),
      mode: 'real',
      model,
      fastModel,
      provider: { id: requestedProvider, label: preset.label },
      baseUrl,
      jsonMode,
      availableModels: (verified.models || []).slice(0, 20),
      message: 'Key 已在本次浏览器会话启用并通过连通测试；仅保存在浏览器 sessionStorage，服务端不落盘。',
    });
    return;
  }
  const priceInRaw = String(process.env.LLM_PRICE_IN_PER_M || process.env.DEEPSEEK_PRICE_IN_PER_M || '').trim();
  const priceOutRaw = String(process.env.LLM_PRICE_OUT_PER_M || process.env.DEEPSEEK_PRICE_OUT_PER_M || '').trim();
  const priceIn = hasControlChars(priceInRaw) ? '' : priceInRaw;
  const priceOut = hasControlChars(priceOutRaw) ? '' : priceOutRaw;
  await persistKeyToEnvFile({
    provider: requestedProvider,
    baseUrl,
    apiKey,
    model,
    fastModel,
    jsonMode,
    priceIn,
    priceOut,
  });
  process.env.LLM_PROVIDER = requestedProvider;
  process.env.LLM_BASE_URL = baseUrl;
  process.env.LLM_API_KEY = apiKey;
  process.env.LLM_MODEL = model;
  process.env.LLM_FAST_MODEL = fastModel;
  process.env.LLM_JSON_MODE = jsonMode ? '1' : '0';
  if (priceIn) process.env.LLM_PRICE_IN_PER_M = priceIn;
  if (priceOut) process.env.LLM_PRICE_OUT_PER_M = priceOut;
  process.env.GAPFINDER_KEY_SOURCE = 'file';
  process.env.MVP_MOCK = '0';
  log('info', 'model service key configured and connectivity verified', {
    provider: requestedProvider, keySource: 'file',
  });
  sendJson(res, 200, {
    ok: true,
    keyConfigured: true,
    keyMasked: maskKey(apiKey),
    keySource: 'file',
    mode: llmMode(),
    model,
    fastModel,
    provider: { id: requestedProvider, label: preset.label },
    baseUrl,
    jsonMode,
    availableModels: (verified.models || []).slice(0, 20),
    message: `Key 已保存并通过 ${preset.label} 连通测试；已切换为真实模式。`,
  });
}

async function handleApi(req, res, pathname) {
  const method = req.method || 'GET';
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api') throw new AppError(404, 'NOT_FOUND', '接口不存在。');

  if (parts.length === 2 && parts[1] === 'health' && method === 'GET') {
    const info = getProviderInfo();
    sendJson(res, 200, {
      ok: true,
      service: SERVICE_ID,
      product: PRODUCT_ID,
      version: APP_VERSION,
      appVersion: APP_VERSION,
      publicMode: PUBLIC_MODE,
      mode: llmMode(),
      model: getModel(),
      fastModel: getFastModel(),
      maxTokens: getTokenBudgets(),
      keyConfigured: Boolean(getKey()),
      keyMasked: maskKey(),
      mock: isMockEnv(),
      provider: { id: info.id, label: info.label },
      baseUrl: info.baseUrl,
      jsonMode: info.jsonMode,
      port: serverPort,
      uptimeSec: Math.round(process.uptime()),
    });
    return;
  }
  if (parts.length === 3 && parts[1] === 'config' && parts[2] === 'key') {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST /api/config/key。');
    await configureKeyHandler(req, res);
    return;
  }
  if (parts.length === 2 && parts[1] === 'config' && method === 'GET') {
    const mode = llmMode();
    const p = pricing();
    const info = getProviderInfo();
    const estimate = buildCostEstimate(mode, p);
    const shared = {
      service: SERVICE_ID,
      product: PRODUCT_ID,
      appVersion: APP_VERSION,
      mode,
      model: getModel(),
      fastModel: getFastModel(),
      maxTokens: getTokenBudgets(),
      keyConfigured: Boolean(getKey()),
      keyMasked: maskKey(),
      keySource: keySource(),
      mock: isMockEnv(),
      provider: { id: info.id, label: info.label },
      baseUrl: info.baseUrl,
      jsonMode: info.jsonMode,
      providers: listProviderPresets(),
      limits: {
        minPapers: MIN_PAPERS,
        maxPapers: MAX_PAPERS,
        maxPaperMB: 30,
        maxTotalMB: 200,
        maxPaperBytes: MAX_PAPER_BYTES,
        maxTotalBytes: MAX_TOTAL_BYTES,
        pasteTitleMin: 5,
        pasteAbstractMin: 100,
        pasteAbstractMax: 2000,
        extractMaxChars: EXTRACT_MAX_CHARS,
        materialsMaxChars: MATERIALS_MAX_CHARS,
      },
      web: { defaultEnabled: false, sources: ['OpenAlex', 'Crossref'] },
      pricing: p,
      costEstimate: estimate,
      disclaimer: '本工具仅辅助研究选题，不代写论文正文；所有缺口结论须回到原文证据核对。',
    };
    if (PUBLIC_MODE) {
      sendJson(res, 200, {
        ...shared,
        publicMode: true,
        sessionTtlHours: 24,
        envFile: null,
        privacy: '你的模型 API Key 仅保存在当前浏览器 sessionStorage，并随请求头发送到服务端，仅在处理请求与后台任务的内存中使用，不写入服务器 .env.local、data 或日志。任务、上传文件与结果保存在本次浏览器会话对应的服务端临时目录；闲置 24 小时或服务重启后清空。无需注册账号。模型服务商的留存政策不受本产品控制。',
      });
      return;
    }
    sendJson(res, 200, {
      ...shared,
      publicMode: false,
      envFile: '.env.local',
      privacy: `文献文本仅在本地与本机调用的模型服务 API（当前：${info.label}）之间传输；不写入第三方存储，不建账号；可一键清除全部本地数据。模型服务商的留存政策不受本产品控制。`,
    });
    return;
  }
  if (parts.length === 2 && parts[1] === 'clear' && method === 'POST') {
    await clearAllHandler(req, res);
    return;
  }
  if (parts[1] !== 'tasks') throw new AppError(404, 'NOT_FOUND', '接口不存在。');

  if (parts.length === 2) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST /api/tasks。');
    await createTaskHandler(req, res);
    return;
  }

  const taskId = assertId(parts[2], ['t']);
  if (parts.length === 3) {
    if (method === 'GET') { await getTaskHandler(req, res, taskId); return; }
    if (method === 'PATCH') { await patchTaskHandler(req, res, taskId); return; }
    if (method === 'DELETE') { await deleteTaskHandler(req, res, taskId); return; }
    throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的方法。');
  }

  const sub = parts[3];
  if (sub === 'jobs' && parts[4] === 'cancel' && parts.length === 5) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await cancelJobHandler(req, res, taskId);
    return;
  }
  if (sub === 'papers' && parts[4] === 'pdf' && parts.length === 5) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await uploadPdfHandler(req, res, taskId);
    return;
  }
  if (sub === 'papers' && parts[4] === 'url' && parts.length === 5) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await addUrlPaperHandler(req, res, taskId);
    return;
  }
  if (sub === 'papers' && parts[4] === 'paste' && parts.length === 5) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await addPastePaperHandler(req, res, taskId);
    return;
  }
  if (sub === 'papers' && parts.length === 5) {
    const paperId = assertId(parts[4], ['p']);
    if (method === 'PATCH') { await patchPaperHandler(req, res, taskId, paperId); return; }
    if (method === 'DELETE') { await deletePaperHandler(req, res, taskId, paperId); return; }
    throw new AppError(405, 'METHOD_NOT_ALLOWED', '不支持的方法。');
  }
  if (sub === 'parse' && parts.length === 4) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await parseHandler(req, res, taskId);
    return;
  }
  if (sub === 'supplement' && parts[4] === 'search' && parts.length === 5) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await supplementSearchHandler(req, res, taskId);
    return;
  }
  if (sub === 'supplement' && parts[4] === 'add' && parts.length === 5) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await supplementAddHandler(req, res, taskId);
    return;
  }
  if (sub === 'analyze' && parts.length === 4) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await analyzeHandler(req, res, taskId);
    return;
  }
  if (sub === 'topics' && parts.length === 4) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await topicsHandler(req, res, taskId);
    return;
  }
  if (sub === 'followup' && parts.length === 4) {
    if (method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST。');
    await followupHandler(req, res, taskId);
    return;
  }
  if (sub === 'report' && parts.length === 4) {
    if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET。');
    await reportHandler(req, res, taskId);
    return;
  }
  if (sub === 'report.md' && parts.length === 4) {
    if (method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET。');
    await reportMarkdownHandler(req, res, taskId);
    return;
  }
  throw new AppError(404, 'NOT_FOUND', '接口不存在。');
}

const server = http.createServer(async (req, res) => {
  const reqId = crypto.randomBytes(4).toString('hex');
  const started = Date.now();
  let pathname = '/';
  res.on('finish', () => {
    log('info', `${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`, { reqId });
  });
  try {
    checkHost(req);
    checkOrigin(req);
    const url = new URL(req.url, `http://127.0.0.1:${serverPort || 3000}`);
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new AppError(400, 'INVALID_PATH', '请求路径编码无效。');
    }
    if (pathname.includes('\0') || pathname.includes('\\')) {
      throw new AppError(400, 'INVALID_PATH', '无效的请求路径。');
    }
    const isHealthCheck = pathname === '/api/health';
    const sid = PUBLIC_MODE && !isHealthCheck ? ensurePublicSession(req, res) : null;
    const context = {
      sessionId: sid,
      ip: clientIp(req),
      llm: PUBLIC_MODE ? await parseLlmHeaders(req) : null,
    };
    if (pathname.startsWith('/api/') || pathname === '/api') {
      if (PUBLIC_MODE) enforceRateLimits(context.ip, req.method || 'GET', pathname);
      if (PUBLIC_MODE && sid) await ensureSessionDirs(sid);
      await runWithContext(context, () => handleApi(req, res, pathname));
      return;
    }
    await runWithContext(context, () => serveStatic(req, res, pathname));
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (err instanceof AppError) log('warn', `${err.code}: ${err.message}`, { reqId, path: pathname });
    sendError(res, err, reqId);
  }
});
server.requestTimeout = 180000;
server.headersTimeout = 30000;
server.keepAliveTimeout = 5000;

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

async function uploadPdfHandler(req, res, taskId) {
  const parts = await readMultipart(req);
  if (parts.length > 1) throw new AppError(400, 'ONE_FILE_ONLY', '每次请上传 1 个 PDF。');
  const file = parts.find((p) => p.name === 'file' && p.filename);
  if (!file) throw new AppError(400, 'FILE_REQUIRED', '未收到 PDF 文件（字段名应为 file）。');
  if (!file.filename.toLowerCase().endsWith('.pdf')) {
    throw new AppError(415, 'PDF_ONLY', '仅支持 .pdf 文件；扩展名伪装或非 PDF 文件会被拒绝。');
  }
  if (file.contentType && !/pdf|octet-stream/i.test(file.contentType)) {
    throw new AppError(415, 'PDF_ONLY', '文件 MIME 类型不是 PDF。');
  }
  if (!file.data.length) throw new AppError(400, 'EMPTY_FILE', '上传的文件为 0 字节，无法解析。');
  if (file.data.length > MAX_PAPER_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', '单篇 PDF 不得超过 30MB。');
  const head = file.data.subarray(0, Math.min(file.data.length, 1024)).toString('latin1');
  if (!head.includes('%PDF-')) {
    throw new AppError(400, 'NOT_PDF', '文件头缺少 PDF 标识，可能是伪装文件或已损坏。');
  }
  const force = new URL(req.url, 'http://127.0.0.1').searchParams.get('force') === '1';
  const hash = sha256(file.data);
  const displayName = sanitizeFileName(file.filename);
  const created = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    assertNotBusy(task);
    if (task.papers.length >= MAX_PAPERS) {
      throw new AppError(409, 'LIMIT_REACHED', `最多 ${MAX_PAPERS} 篇文献（当前 ${task.papers.length} 篇）；请在文献清单中先剔除不需要的文件。`);
    }
    const total = task.papers.reduce((n, p) => n + Number(p.size || 0), 0);
    if (total + file.data.length > MAX_TOTAL_BYTES) {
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
      size: file.data.length,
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
    await savePdf(task.id, paper.id, file.data);
    task.papers.push(paper);
    registerPaperChange(task, 'pdf_added');
    audit(task, 'paper_added', `${paper.id}:pdf`);
    await saveTask(task);
    return { task: publicTask(task), paperId: paper.id };
  });
  sendJson(res, 201, created);
}

async function addUrlPaperHandler(req, res, taskId) {
  const body = await readJsonBody(req);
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
      ? (locator.kind === 'doi' ? mock.mockDoiMetadata(locator.doi) : mock.mockArxivMetadata(locator.arxivId))
      : (locator.kind === 'doi' ? await getDoiMetadata(locator.doi) : await getArxivMetadata(locator.arxivId));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'METADATA_FAILED', `元数据抓取失败：${err.message}`, { hint: '可改用粘贴题目+摘要。' });
  }
  const title = sanitizeText(cleanHtml(meta.title || ''), 300);
  if (!title) throw new AppError(502, 'METADATA_EMPTY', '未获取到题名；可改用粘贴题目+摘要。');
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
  sendJson(res, 201, created);
}

async function addPastePaperHandler(req, res, taskId) {
  const body = await readJsonBody(req);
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
  sendJson(res, 201, created);
}

async function patchPaperHandler(req, res, taskId, paperId) {
  const body = await readJsonBody(req);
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
  sendJson(res, 200, result);
}

async function deletePaperHandler(req, res, taskId, paperId) {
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
  sendJson(res, 200, result);
}

async function parseHandler(req, res, taskId) {
  const body = await readJsonBody(req);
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
  if (!response.started) { sendJson(res, 200, response); return; }
  sendJson(res, 202, response);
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
    return mock.mockExtract(paper, textModel);
  }
  const { data, meta } = await callJson({
    purpose: 'extract',
    promptVersion: PROMPT_VERSIONS.extract,
    messages: buildExtractMessages({ paper, paperText: textModel, maxChars: EXTRACT_MAX_CHARS }),
    validate: validateExtraction,
    maxTokens: getTokenBudgets().extract,
    deadline,
    signal: token.controller.signal,
    model: getFastModel(),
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
    let textModel = await loadPaperText(task.id, paper.id);
    if (paper.sourceType === 'pdf') {
      const buffer = await readPdf(task.id, paper.id);
      if (!buffer) {
        setPaperFailure(task, paper, 'PDF_FILE_MISSING', '文件读取', '找不到上传的 PDF 文件', '本地文件缺失或已被删除。', '任务上传目录中没有对应文件。', '请重新上传该 PDF，或剔除后改用粘贴摘要。', true);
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
        // Keep titleFromContent=false for metadata titles: they are provisional
        // and may still be corrected from the document text by applyExtraction.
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
        setPaperFailure(task, paper, 'MODEL_KEY_MISSING', '字段抽取', '未配置模型 Key', err.message, '', '在 .env.local 配置模型服务 API Key（LLM_API_KEY），或使用 MVP_MOCK=1。', true);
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

async function supplementSearchHandler(req, res, taskId) {
  const body = await readJsonBody(req);
  const query = sanitizeText(cleanHtml(body.query), 200);
  if (query.length < 2) throw new AppError(400, 'INVALID_QUERY', '检索关键词至少 2 个字符。');
  const task = await loadTask(taskId);
  assertNotBusy(task);
  if (!task.webEnabled) throw new AppError(400, 'WEB_DISABLED', '联网补充默认关闭；请先开启开关。');
  let data;
  try {
    data = isMockEnv() ? mock.mockSearch() : await searchSupplement(query);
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
  sendJson(res, 200, {
    task: saved,
    results: data.results || [],
    sources: data.sources || [],
    errors: data.errors || [],
    mock: isMockEnv(),
  });
}

async function supplementAddHandler(req, res, taskId) {
  const body = await readJsonBody(req);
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
  sendJson(res, 201, result);
}

async function analyzeHandler(req, res, taskId) {
  await readJsonBody(req);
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
  sendJson(res, 202, response);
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
    if (total + size > MATERIALS_MAX_CHARS) {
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
    let textModel = await loadPaperText(task.id, paper.id);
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
    const generated = mock.mockGaps({ items, scenario: task.mockScenario });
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
    const { data, meta } = await callJson({
      purpose: 'gaps',
      promptVersion: PROMPT_VERSIONS.gaps,
      messages: buildGapMessages({ task, materials }),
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
      const { data, meta } = await callJson({
        purpose: 'gaps_repair',
        promptVersion: PROMPT_VERSIONS.gaps,
        messages: buildGapRepairMessages({
          task,
          materials,
          previous: rawGaps,
          failedQuotes: cleaned.failedQuotes.map((f) => f.quote),
        }),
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
  const analysisHash = computeAnalysisHash(task);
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
      model: isMockEnv() ? 'mock' : getModel(),
      promptVersion: PROMPT_VERSIONS.insufficient,
      inputHash: computeInputHash(task, []),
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

async function topicsHandler(req, res, taskId) {
  await readJsonBody(req);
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
  sendJson(res, 202, response);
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
    rawTopics = mock.mockTopics({ gaps: selected, papers: task.papers }).topics;
    recordMockCall(task, 'topics', PROMPT_VERSIONS.topics);
  } else {
    const { data, meta } = await callJson({
      purpose: 'topics',
      promptVersion: PROMPT_VERSIONS.topics,
      messages: buildTopicsMessages({ task, gaps: selected, papers: task.papers }),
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
    model: isMockEnv() ? 'mock' : getModel(),
    mode: llmMode(),
    promptVersion: `${PROMPT_VERSIONS.gaps} / ${PROMPT_VERSIONS.topics}`,
    params: { temperature: 0.3, maxTokens: getTokenBudgets().pro, gaps: PROMPT_VERSIONS.gaps, topics: PROMPT_VERSIONS.topics },
    inputHash: computeInputHash(task, task.includedTopicIds),
  };
  task.followups = {};
  task.completed = false;
  task.status = 'topics_ready';
  task.job.summary = { topics: finalTopics.length, gapCount: selected.length };
  await saveTask(task);
}

async function followupHandler(req, res, taskId) {
  const body = await readJsonBody(req);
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
      followup = mock.mockFollowup({ action, topic, gaps: related });
    } else {
      if (llmMode() === 'unconfigured') throw new AppError(503, 'KEY_MISSING', keyMissingMessage('生成追问结果'));
      try {
        const { data, meta } = await callJson({
          purpose: `followup_${action}`,
          promptVersion: PROMPT_VERSIONS.followup,
          messages: buildFollowupMessages({ action, task, topic, gaps: related }),
          validate: (data) => validateFollowup(data, action),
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
  sendJson(res, 200, result);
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
        model: isMockEnv() ? 'mock' : getModel(),
        mode: llmMode(),
        promptVersion: `${PROMPT_VERSIONS.gaps} / ${PROMPT_VERSIONS.topics}`,
        params: { temperature: 0.3, maxTokens: getTokenBudgets().pro, gaps: PROMPT_VERSIONS.gaps, topics: PROMPT_VERSIONS.topics },
        inputHash: '',
      };
      await saveTask(task);
    }
    return buildNormalReport(task, {
      includedTopicIds: included,
      inputHash: computeInputHash(task, included),
    });
  }
  if (!task.insufficient) {
    task.insufficient = buildInsufficientReport({
      task,
      papers: task.papers.filter((p) => p.parseStatus !== 'failed'),
      gapStats: task.gapStats || {},
      model: isMockEnv() ? 'mock' : getModel(),
      promptVersion: PROMPT_VERSIONS.insufficient,
      inputHash: computeInputHash(task, []),
    });
    await saveTask(task);
  }
  return task.insufficient;
}

async function reportHandler(req, res, taskId) {
  const report = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    const built = await buildReportForTask(task);
    if (task.status !== 'completed') task.status = 'report_ready';
    audit(task, 'report_viewed', built.kind);
    await saveTask(task);
    return built;
  });
  sendJson(res, 200, { report });
}

async function reportMarkdownHandler(req, res, taskId) {
  const payload = await withTaskLock(taskId, async () => {
    const task = await loadTask(taskId);
    const built = await buildReportForTask(task);
    if (task.status !== 'completed') task.status = 'report_ready';
    audit(task, 'report_exported_md', built.kind);
    await saveTask(task);
    return built;
  });
  const markdown = renderReportMarkdown(payload);
  const data = Buffer.from(markdown, 'utf8');
  const filename = payload.kind === 'insufficient' ? '证据不足分析报告.md' : '研究缺口与选题报告.md';
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Length': data.length,
    'Content-Disposition': `attachment; filename="research-report.md"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

async function startJob(task, kind, steps, total, etaSeconds, worker) {
  const sessionId = currentSessionId();
  if (PUBLIC_MODE) {
    const activeForSession = [...runningJobs.values()].filter((token) => token.sessionId === sessionId).length;
    if (activeForSession >= MAX_JOBS_PER_SESSION) {
      throw new AppError(429, 'SESSION_JOB_LIMIT', `同一浏览器会话最多同时运行 ${MAX_JOBS_PER_SESSION} 个后台任务，请等待当前任务结束后再试。`);
    }
  }
  const token = {
    cancelled: false,
    deletedByClear: false,
    controller: new AbortController(),
    task,
    sessionId,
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
  // Created inside the request's AsyncLocalStorage context so the worker keeps
  // the same session-scoped storage paths and per-visitor model credentials.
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
      log('error', `failed to persist job ${job.id}: ${err.message}`, { taskId: task.id });
    }
  })();
  token.done = run;
  return job;
}

async function listenOn(port, host) {
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function startPublicMaintenance() {
  const sessionTimer = setInterval(() => {
    const now = Date.now();
    for (const [sid, meta] of sessions) {
      if (now - meta.lastSeenAt > SESSION_TTL_MS) sessions.delete(sid);
    }
    const activeSids = [...new Set([
      ...sessions.keys(),
      ...[...runningJobs.values()].map((token) => token.sessionId).filter(Boolean),
    ])];
    cleanupSessions(SESSION_TTL_MS, activeSids)
      .then((removed) => {
        if (removed.length) log('info', `expired sessions cleaned: ${removed.length}`);
      })
      .catch((err) => log('warn', `session cleanup failed: ${err?.message || err}`));
  }, 10 * 60 * 1000);
  sessionTimer.unref?.();
  const rateTimer = setInterval(cleanupRateBuckets, 5 * 60 * 1000);
  rateTimer.unref?.();
}

async function main() {
  await ensureDirs();
  const recovered = await markInterruptedJobs();
  const host = PUBLIC_MODE ? (process.env.HOST || '0.0.0.0') : '127.0.0.1';
  const candidates = [];
  const envPort = Number(process.env.PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) candidates.push(envPort);
  for (let p = 3000; p <= 3010; p += 1) if (!candidates.includes(p)) candidates.push(p);
  let lastError = null;
  for (const port of candidates) {
    try {
      await listenOn(port, host);
      serverPort = port;
      break;
    } catch (err) {
      lastError = err;
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') continue;
      throw err;
    }
  }
  if (!serverPort) {
    throw new Error(`端口 3000–3010 均无法监听（${lastError?.code || 'unknown'}）。请关闭占用端口的程序后重试。`);
  }
  log('info', `Research Gap Workbench ${PRODUCT_ID} listening on http://${host}:${serverPort}/`, {
    publicMode: PUBLIC_MODE,
    host,
    port: serverPort,
    mode: llmMode(),
    model: getModel(),
    mock: isMockEnv(),
    keyConfigured: Boolean(getKey()),
    recoveredJobs: recovered,
  });
  if (PUBLIC_MODE) {
    startPublicMaintenance();
    log('warn', '公共模式：访问者需在页面设置中填写自己的模型 API Key（仅保存在浏览器 sessionStorage）；服务器全局 LLM_API_KEY / DEEPSEEK_API_KEY / ANTHROPIC_AUTH_TOKEN 不会被使用。');
  } else if (llmMode() === 'unconfigured') {
    log('warn', `No API key configured for model provider "${currentProviderLabel()}". Set LLM_API_KEY in .env.local or start with MVP_MOCK=1.`);
  }
}

function shutdown(signal) {
  log('info', `received ${signal}; shutting down`);
  for (const token of runningJobs.values()) {
    token.cancelled = true;
    token.controller.abort();
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log('error', `unhandledRejection: ${err?.stack || err}`));
process.on('uncaughtException', (err) => {
  log('error', `uncaughtException: ${err?.stack || err}`);
  process.exit(1);
});

main().catch((err) => {
  log('error', `startup failed: ${err?.stack || err}`);
  process.exit(1);
});




