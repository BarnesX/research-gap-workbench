// Multi-provider LLM client (DeepSeek/OpenAI-compatible + Anthropic native) with JSON validation,
// bounded retries and redacted errors. DeepSeek remains the default provider.
import { AppError } from './store.js';
import { currentLlmConfig, isPublicMode } from './context.js';
import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_MODEL = 'deepseek-v4-pro';
const DEFAULT_FAST_MODEL = 'deepseek-flash';
const DEFAULT_PRO_MAX_TOKENS = 24000;
const DEFAULT_FOLLOWUP_MAX_TOKENS = 12000;
const DEFAULT_EXTRACT_MAX_TOKENS = 4000;
const DEFAULT_MAX_TOKENS_CAP = 65536;
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const PROVIDER_PRESETS = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com',
    model: DEFAULT_MODEL,
    fastModel: DEFAULT_FAST_MODEL,
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    fastModel: 'gpt-4o-mini',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-5',
    fastModel: 'claude-haiku-4-5',
  },
  custom: {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    protocol: 'openai',
    baseUrl: '',
    model: '',
    fastModel: '',
  },
};

const PRICE_PRESETS = {
  deepseek: { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 8 },
};

function envInt(name, fallback, min = 1, max = 65536) {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, Math.floor(n));
}

function envTrim(name) {
  return String(process.env[name] || '').trim();
}

function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  return !/^(0|false|no|off)$/i.test(String(raw).trim());
}

function normalizeProviderId(raw = process.env.LLM_PROVIDER) {
  const id = String(raw || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, id) ? id : 'deepseek';
}

function presetFor(id) {
  return PROVIDER_PRESETS[normalizeProviderId(id)];
}

function trimBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

const endpointCheckCache = new Map();
const ENDPOINT_CHECK_TTL_MS = 5 * 60 * 1000;

function privateEndpointOverride() {
  return /^(1|true|yes)$/i.test(String(process.env.PUBLIC_ALLOW_PRIVATE_LLM || '').trim());
}

function isPrivateAddress(address) {
  const value = String(address || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(value)) {
    const [a, b] = value.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51)
      || (a === 203 && b === 0)
      || a >= 224;
  }
  if (net.isIPv6(value)) {
    if (value === '::' || value === '::1') return true;
    if (/^f[cd]/.test(value)) return true;
    if (/^fe[89ab]/.test(value)) return true;
    if (/^ff/.test(value)) return true;
    if (value.startsWith('2001:db8:')) return true;
    if (value.startsWith('::ffff:')) return isPrivateAddress(value.slice(7));
  }
  return false;
}

// Public mode refuses to send a visitor's key to loopback/private/link-local
// endpoints (SSRF / metadata protection). Self-hosted tests can opt out with
// PUBLIC_ALLOW_PRIVATE_LLM=1; this is never enabled by render.yaml.
export async function assertEndpointAllowed(baseUrl) {
  if (!isPublicMode() || privateEndpointOverride()) return;
  let url;
  try {
    url = new URL(String(baseUrl || '').trim());
  } catch {
    throw new AppError(400, 'BASE_URL_REQUIRED', 'Base URL 格式无效。');
  }
  if (url.protocol !== 'https:') {
    throw new AppError(400, 'BASE_URL_NOT_PUBLIC', '公共模式仅允许 https 模型端点；请使用服务商的 https 地址。');
  }
  const cacheKey = url.href;
  const cachedAt = endpointCheckCache.get(cacheKey);
  if (cachedAt && Date.now() - cachedAt < ENDPOINT_CHECK_TTL_MS) return;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new AppError(400, 'BASE_URL_NOT_PUBLIC', '公共模式不允许使用本机或内网模型端点。');
  }
  let addresses = [];
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      const results = await Promise.race([
        dns.lookup(host, { all: true, verbatim: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('DNS_TIMEOUT')), 5000)),
      ]);
      addresses = results.map((item) => item.address);
    } catch {
      throw new AppError(400, 'BASE_URL_UNRESOLVED', '无法解析模型服务域名，请检查 Base URL。');
    }
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    throw new AppError(400, 'BASE_URL_NOT_PUBLIC', '公共模式不允许使用本机、内网或链路本地模型端点。');
  }
  endpointCheckCache.set(cacheKey, Date.now());
}

function resolveBaseUrl(id, override = '') {
  const explicit = override == null ? '' : String(override).trim();
  const fromEnv = envTrim('LLM_BASE_URL');
  const preset = presetFor(id);
  return trimBaseUrl(explicit || fromEnv || preset.baseUrl);
}

function resolveModel(id, fast = false, override = '') {
  const preset = presetFor(id);
  const explicit = String(override || '').trim();
  const fromEnv = envTrim(fast ? 'LLM_FAST_MODEL' : 'LLM_MODEL');
  const fromLegacyEnv = envTrim(fast ? 'DEEPSEEK_FAST_MODEL' : 'DEEPSEEK_MODEL');
  const value = explicit || fromEnv || fromLegacyEnv || (fast ? preset.fastModel : preset.model);
  return String(value || '').trim().slice(0, 120);
}

function resolveProviderExplicit(id, baseUrlOverride = '') {
  const providerId = normalizeProviderId(id);
  const preset = PROVIDER_PRESETS[providerId];
  return {
    id: providerId,
    label: preset.label,
    protocol: preset.protocol,
    baseUrl: resolveBaseUrl(providerId, baseUrlOverride),
    model: resolveModel(providerId, false),
    fastModel: resolveModel(providerId, true),
    // Anthropic native never uses response_format; jsonMode reports the effective behavior.
    jsonMode: preset.protocol === 'anthropic' ? false : envBool('LLM_JSON_MODE', true),
  };
}

function resolveProvider(id, baseUrlOverride = '') {
  const ctx = currentLlmConfig();
  if (ctx || isPublicMode()) {
    const providerId = ctx?.provider ? normalizeProviderId(ctx.provider) : normalizeProviderId('deepseek');
    const preset = PROVIDER_PRESETS[providerId];
    const fallbackModel = String(preset.model || '').trim().slice(0, 120);
    const model = String((ctx?.model || preset.model || '')).trim().slice(0, 120) || fallbackModel;
    const fastModel = String((ctx?.fastModel || ctx?.model || preset.fastModel || '')).trim().slice(0, 120)
      || model
      || String(preset.fastModel || '').trim().slice(0, 120);
    return {
      id: providerId,
      label: preset.label,
      protocol: preset.protocol,
      baseUrl: trimBaseUrl(ctx?.baseUrl || preset.baseUrl),
      model,
      fastModel,
      jsonMode: preset.protocol === 'anthropic' ? false : (ctx ? Boolean(ctx.jsonMode) : true),
    };
  }
  return resolveProviderExplicit(id, baseUrlOverride);
}

function anthropicVersion() {
  return envTrim('LLM_API_VERSION').slice(0, 64) || DEFAULT_ANTHROPIC_VERSION;
}

export function getTokenBudgets() {
  const pro = envInt('DEEPSEEK_MAX_TOKENS', DEFAULT_PRO_MAX_TOKENS);
  const followup = envInt('DEEPSEEK_FOLLOWUP_MAX_TOKENS', DEFAULT_FOLLOWUP_MAX_TOKENS);
  const extract = envInt('DEEPSEEK_EXTRACT_MAX_TOKENS', DEFAULT_EXTRACT_MAX_TOKENS);
  const cap = Math.max(pro, followup, extract, envInt('DEEPSEEK_MAX_TOKENS_CAP', DEFAULT_MAX_TOKENS_CAP));
  return { pro, followup, extract, cap: Math.min(65536, cap) };
}

export function nextMaxTokens(current, cap = getTokenBudgets().cap) {
  const value = Math.max(1, Number(current) || 1);
  if (value >= cap) return cap;
  return Math.min(cap, value * 2);
}

export function isMockEnv() {
  return /^(1|true|yes)$/i.test(String(process.env.MVP_MOCK || ''));
}

export function getKey() {
  const contextKey = String(currentLlmConfig()?.apiKey || '').trim();
  if (contextKey) return contextKey;
  if (isPublicMode()) return '';
  return [
    process.env.LLM_API_KEY,
    process.env.DEEPSEEK_API_KEY,
    process.env.ANTHROPIC_AUTH_TOKEN,
  ]
    .map((value) => String(value == null ? '' : value).trim())
    .find(Boolean) || '';
}

export function getModel() {
  return resolveProvider().model;
}

export function getFastModel() {
  return resolveProvider().fastModel;
}

export function keySource() {
  if (String(currentLlmConfig()?.apiKey || '').trim()) return 'session';
  if (!getKey()) return null;
  return process.env.GAPFINDER_KEY_SOURCE === 'file' ? 'file' : 'env';
}

export function maskKey(key = getKey()) {
  if (!key) return '';
  return key.length > 8 ? `****${key.slice(-4)}` : '****';
}

export function llmMode() {
  if (isMockEnv()) return 'mock';
  return getKey() ? 'real' : 'unconfigured';
}

function parsePrice(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function priceFromEnv(primary, legacy) {
  const primaryValue = parsePrice(process.env[primary]);
  if (primaryValue != null) return primaryValue;
  return parsePrice(process.env[legacy]);
}

export function pricing() {
  if (isPublicMode()) {
    const ctx = currentLlmConfig();
    const inputPerMillion = parsePrice(ctx?.priceIn) ?? 0;
    const outputPerMillion = parsePrice(ctx?.priceOut) ?? 0;
    return {
      currency: 'CNY',
      inputPerMillion,
      outputPerMillion,
      configured: parsePrice(ctx?.priceIn) != null && parsePrice(ctx?.priceOut) != null,
    };
  }
  const preset = PRICE_PRESETS[normalizeProviderId()] || null;
  const envInput = priceFromEnv('LLM_PRICE_IN_PER_M', 'DEEPSEEK_PRICE_IN_PER_M');
  const envOutput = priceFromEnv('LLM_PRICE_OUT_PER_M', 'DEEPSEEK_PRICE_OUT_PER_M');
  const inputPerMillion = envInput ?? preset?.inputPerMillion ?? 0;
  const outputPerMillion = envOutput ?? preset?.outputPerMillion ?? 0;
  const configured = Boolean(preset) || (envInput != null && envOutput != null);
  return { currency: preset?.currency || 'CNY', inputPerMillion, outputPerMillion, configured };
}

export function estimateCost(tokensIn = 0, tokensOut = 0) {
  const p = pricing();
  return Number(((tokensIn / 1e6) * p.inputPerMillion + (tokensOut / 1e6) * p.outputPerMillion).toFixed(6));
}

export function getProviderInfo() {
  const provider = resolveProvider();
  const key = getKey();
  const currentPricing = pricing();
  return {
    id: provider.id,
    label: provider.label,
    baseUrl: provider.baseUrl,
    model: provider.model,
    fastModel: provider.fastModel,
    jsonMode: provider.jsonMode,
    pricing: currentPricing,
    pricingConfigured: currentPricing.configured,
    keyConfigured: Boolean(key),
    keyMasked: key ? maskKey(key) : '',
    keySource: keySource(),
  };
}

export function listProviderPresets() {
  return ['deepseek', 'openai', 'anthropic', 'custom'].map((id) => {
    const preset = PROVIDER_PRESETS[id];
    return {
      id: preset.id,
      label: preset.label,
      baseUrl: preset.baseUrl,
      model: preset.model,
      fastModel: preset.fastModel,
    };
  });
}

export function redact(text, extraSecrets = []) {
  let s = String(text == null ? '' : text);
  const extras = Array.isArray(extraSecrets) ? extraSecrets : [extraSecrets];
  const secrets = [
    currentLlmConfig()?.apiKey,
    process.env.LLM_API_KEY,
    process.env.DEEPSEEK_API_KEY,
    process.env.ANTHROPIC_AUTH_TOKEN,
    ...extras,
  ]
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

function extractJson(text) {
  let s = String(text || '').trim();
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('响应中没有 JSON 对象');
  const candidate = s.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch (err) {
    throw new Error(`JSON 解析失败：${err.message}`);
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
      throw new AppError(502, 'LLM_RESPONSE_TOO_LARGE', '模型响应超过大小限制。');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function openAiCompletionsUrl(baseUrl) {
  return `${trimBaseUrl(baseUrl)}/chat/completions`;
}

function anthropicMessagesUrl(baseUrl) {
  return `${trimBaseUrl(baseUrl)}/v1/messages`;
}

function openAiHeaders(key) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
    'User-Agent': 'ResearchGapWorkbench/0.1 (local desktop app)',
  };
}

function anthropicHeaders(key) {
  return {
    'Content-Type': 'application/json',
    'x-api-key': key,
    'anthropic-version': anthropicVersion(),
    'User-Agent': 'ResearchGapWorkbench/0.1 (local desktop app)',
  };
}

function buildOpenAiPayload({ model, messages, temperature, maxTokens, jsonMode }) {
  const payload = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };
  if (jsonMode) payload.response_format = { type: 'json_object' };
  return payload;
}

function buildAnthropicPayload({ model, messages, temperature, maxTokens }) {
  const systemParts = [];
  const converted = [];
  for (const message of messages || []) {
    if (!message) continue;
    const role = String(message.role || 'user');
    const content = typeof message.content === 'string' ? message.content : String(message.content == null ? '' : message.content);
    if (role === 'system') {
      if (content.trim()) systemParts.push(content);
      continue;
    }
    converted.push({ role: role === 'assistant' ? 'assistant' : 'user', content });
  }
  const payload = {
    model,
    messages: converted,
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };
  if (systemParts.length) payload.system = systemParts.join('\n\n');
  return payload;
}

function apiErrorMessage(raw, status) {
  let message = `HTTP ${status}`;
  try {
    const body = JSON.parse(raw);
    const error = body?.error;
    if (typeof error === 'string' && error.trim()) message = error;
    else if (typeof error?.message === 'string' && error.message.trim()) message = error.message;
    else if (typeof body?.message === 'string' && body.message.trim()) message = body.message;
  } catch { /* keep status */ }
  return message;
}

function isResponseFormatUnsupported(status, message) {
  if (status !== 400) return false;
  const text = String(message || '').toLowerCase();
  if (!text) return false;
  const mentionsJsonMode = text.includes('response_format')
    || text.includes('response format')
    || text.includes('json_object')
    || text.includes('json mode');
  if (!mentionsJsonMode) return false;
  return /(unsupported|not support|does not support|doesn't support|unknown|unrecognized|unexpected|invalid|not allowed|not permitted|extra field|additional propert|not available|不支持)/i.test(text);
}

function parseOpenAiResponse(body) {
  const choice = body?.choices?.[0] || {};
  const usage = body?.usage || {};
  return {
    content: choice?.message?.content,
    tokensIn: Number(usage.prompt_tokens || 0) || 0,
    tokensOut: Number(usage.completion_tokens || 0) || 0,
    finishReason: choice?.finish_reason || null,
    reasoningTokens: Number(
      usage.completion_tokens_details?.reasoning_tokens
      ?? usage.reasoning_tokens
      ?? 0,
    ) || 0,
  };
}

function parseAnthropicResponse(body) {
  const usage = body?.usage || {};
  let content = '';
  if (typeof body?.content === 'string') {
    content = body.content;
  } else if (Array.isArray(body?.content)) {
    content = body.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  const stopReason = body?.stop_reason || null;
  return {
    content,
    tokensIn: Number(usage.input_tokens || 0) || 0,
    tokensOut: Number(usage.output_tokens || 0) || 0,
    finishReason: stopReason === 'max_tokens' ? 'length' : stopReason,
    reasoningTokens: 0,
  };
}

/**
 * Call the configured provider once with up to 2 retries (3 attempts total).
 * Returns { data, meta }. Throws AppError on unrecoverable failure.
 */
export async function callJson({
  purpose,
  promptVersion,
  messages,
  validate,
  maxTokens = 0,
  temperature = 0.2,
  deadline = 0,
  signal = null,
  model: requestedModel = '',
}) {
  if (isMockEnv()) throw new AppError(500, 'MOCK_LLM_CALL', 'Mock 模式下不应调用真实模型。');
  const provider = resolveProvider();
  const { id: providerId, label, protocol, baseUrl, jsonMode: providerJsonMode } = provider;
  const key = getKey();
  if (!key) {
    throw new AppError(503, 'KEY_MISSING', `未配置 ${label} API Key。请设置环境变量 LLM_API_KEY（或 DEEPSEEK_API_KEY / ANTHROPIC_AUTH_TOKEN），或使用 MVP_MOCK=1。`, { envFile: '.env.local' });
  }
  if (!baseUrl) {
    throw new AppError(500, 'LLM_CONFIG_ERROR', `未配置 ${label} Base URL，请设置环境变量 LLM_BASE_URL。`, { envFile: '.env.local' });
  }
  await assertEndpointAllowed(baseUrl);
  const model = String(requestedModel || getModel()).trim().slice(0, 120) || getModel();
  const budgets = getTokenBudgets();
  const initialMaxTokens = Math.max(1, Math.floor(Number(maxTokens) || budgets.pro));
  let currentMaxTokens = initialMaxTokens;
  let tokenExpanded = false;
  let jsonModeUnsupported = false;
  let jsonModeFallback = false;
  const expansionWarnings = [];
  const started = Date.now();
  let attempts = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let lastError = null;
  let lastFinishReason = null;
  let lastReasoningTokens = 0;
  let lastAttemptMaxTokens = initialMaxTokens;
  const working = messages.map((m) => ({ ...m }));

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (signal?.aborted) throw new AppError(499, 'JOB_CANCELLED', '任务已取消。');
    const remaining = deadline ? deadline - Date.now() : 120000;
    if (remaining <= 500) throw new AppError(504, 'LLM_TIMEOUT', '任务超过 10 分钟硬超时，已停止模型调用。', { purpose });
    lastAttemptMaxTokens = currentMaxTokens;
    lastFinishReason = null;
    lastReasoningTokens = 0;
    const timeoutMs = Math.min(120000, remaining);
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    attempts += 1;
    try {
      const useJsonMode = providerJsonMode && !jsonModeUnsupported;
      const requestUrl = protocol === 'anthropic' ? anthropicMessagesUrl(baseUrl) : openAiCompletionsUrl(baseUrl);
      const requestHeaders = protocol === 'anthropic' ? anthropicHeaders(key) : openAiHeaders(key);
      const requestPayload = protocol === 'anthropic'
        ? buildAnthropicPayload({ model, messages: working, temperature, maxTokens: currentMaxTokens })
        : buildOpenAiPayload({ model, messages: working, temperature, maxTokens: currentMaxTokens, jsonMode: useJsonMode });

      let res = await fetch(requestUrl, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(requestPayload),
        signal: controller.signal,
      });
      let raw = await readLimited(res, MAX_RESPONSE_BYTES);

      if (!res.ok && protocol === 'openai' && useJsonMode) {
        const firstError = apiErrorMessage(raw, res.status);
        if (isResponseFormatUnsupported(res.status, firstError)) {
          jsonModeUnsupported = true;
          jsonModeFallback = true;
          const fallbackPayload = buildOpenAiPayload({
            model,
            messages: working,
            temperature,
            maxTokens: currentMaxTokens,
            jsonMode: false,
          });
          res = await fetch(requestUrl, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify(fallbackPayload),
            signal: controller.signal,
          });
          raw = await readLimited(res, MAX_RESPONSE_BYTES);
        }
      }

      if (!res.ok) {
        const apiMsg = apiErrorMessage(raw, res.status);
        const retryable = res.status === 429 || res.status >= 500;
        if (res.status === 401 || res.status === 403) {
          throw new AppError(503, 'KEY_INVALID', `${label} API Key 无效或无权限，请检查配置。`, { status: res.status });
        }
        if (res.status === 402) {
          throw new AppError(503, 'BALANCE_LOW', `${label} 账户余额不足，请充值后重试。`, { status: res.status });
        }
        const err = new AppError(502, 'LLM_HTTP_ERROR', `${label} 模型服务返回错误：${redact(apiMsg, [key])}`, { status: res.status, retryable, purpose });
        err.retryable = retryable;
        throw err;
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new AppError(502, 'LLM_BAD_RESPONSE', `${label} 模型服务返回了非 JSON 响应。`, { retryable: true });
      }
      const parsed = protocol === 'anthropic' ? parseAnthropicResponse(body) : parseOpenAiResponse(body);
      tokensIn += parsed.tokensIn;
      tokensOut += parsed.tokensOut;
      const finishReason = parsed.finishReason;
      const reasoningTokens = parsed.reasoningTokens;
      lastFinishReason = finishReason;
      lastReasoningTokens = reasoningTokens;
      const content = parsed.content;
      if (typeof content !== 'string' || !content.trim()) {
        const err = new AppError(
          502,
          finishReason === 'length' ? 'LLM_EMPTY_LENGTH' : 'LLM_EMPTY',
          finishReason === 'length'
            ? `${label} 模型输出为空且 finish_reason=length（reasoning_tokens=${reasoningTokens}，max_tokens=${currentMaxTokens}）。`
            : `${label} 模型返回了空内容。`,
          { retryable: true, finishReason, reasoningTokens, maxTokens: currentMaxTokens },
        );
        err.finishReason = finishReason;
        err.reasoningTokens = reasoningTokens;
        err.maxTokens = currentMaxTokens;
        throw err;
      }
      let data;
      try {
        data = extractJson(content);
      } catch (err) {
        const parseErr = new AppError(502, 'LLM_NOT_JSON', `${label} 模型输出不是合法 JSON：${err.message}`, {
          retryable: true, finishReason, reasoningTokens, maxTokens: currentMaxTokens,
        });
        parseErr.finishReason = finishReason;
        parseErr.reasoningTokens = reasoningTokens;
        parseErr.maxTokens = currentMaxTokens;
        throw parseErr;
      }
      try {
        if (validate) data = validate(data);
      } catch (err) {
        const schemaErr = new AppError(502, 'SCHEMA_INVALID', `${label} 模型输出未通过结构校验：${err.message}`, {
          retryable: true, finishReason, reasoningTokens, maxTokens: currentMaxTokens,
        });
        schemaErr.finishReason = finishReason;
        schemaErr.reasoningTokens = reasoningTokens;
        schemaErr.maxTokens = currentMaxTokens;
        throw schemaErr;
      }
      return {
        data,
        meta: {
          callId: `c_${Date.now().toString(36)}_${attempt}`,
          provider: providerId,
          purpose,
          promptVersion,
          model,
          maxTokens: currentMaxTokens,
          initialMaxTokens,
          tokenExpanded,
          jsonModeFallback,
          warnings: expansionWarnings,
          tokensIn,
          tokensOut,
          costEstimate: estimateCost(tokensIn, tokensOut),
          durationMs: Date.now() - started,
          status: 'ok',
          attempts,
          finishReason,
          reasoningTokens,
          at: new Date().toISOString(),
        },
      };
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw new AppError(499, 'JOB_CANCELLED', '任务已取消。');
      if (timedOut) {
        lastError = new AppError(504, 'LLM_TIMEOUT', `模型调用超过 ${Math.round(timeoutMs / 1000)} 秒未返回。`, { retryable: true });
      } else if (!(err instanceof AppError)) {
        lastError = new AppError(502, 'LLM_NETWORK', `模型请求失败：${redact(err.message, [key])}`, { retryable: true });
      }
      const finishReason = err?.finishReason || null;
      const reasoningTokens = Number(err?.reasoningTokens || 0);
      let expandedThisAttempt = false;
      if (finishReason === 'length' && attempt < 3) {
        const next = nextMaxTokens(currentMaxTokens, budgets.cap);
        if (next > currentMaxTokens) {
          const warning = `模型输出触发 token 预算自动扩容：finish_reason=length，reasoning_tokens=${reasoningTokens}，max_tokens ${currentMaxTokens}→${next}（上限 ${budgets.cap}）。`;
          expansionWarnings.push(warning);
          currentMaxTokens = next;
          tokenExpanded = true;
          expandedThisAttempt = true;
        }
      }
      const retryable = lastError.retryable !== false
        || ['LLM_NOT_JSON', 'SCHEMA_INVALID', 'LLM_EMPTY', 'LLM_EMPTY_LENGTH'].includes(lastError.code);
      if (!retryable || attempt >= 3) break;
      if (['KEY_INVALID', 'BALANCE_LOW', 'KEY_MISSING'].includes(lastError.code)) break;
      if (finishReason === 'length' && !expandedThisAttempt) break;
      working.push({
        role: 'user',
        content: finishReason === 'length'
          ? `上一次输出因 finish_reason=length 被截断（max_tokens 已提高到 ${currentMaxTokens}）。请直接输出最终合法 JSON，减少推理过程，不要解释，不要代码围栏。`
          : `上一次输出未通过校验：${redact(lastError.message)}。请仅输出符合要求的合法 JSON 对象，不要解释，不要代码围栏。`,
      });
      await delay(attempt === 1 ? 800 : 2400);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  const failureMeta = {
    callId: `c_fail_${Date.now().toString(36)}`,
    provider: providerId,
    purpose,
    promptVersion,
    model,
    maxTokens: lastAttemptMaxTokens,
    plannedMaxTokens: currentMaxTokens,
    initialMaxTokens,
    tokenExpanded,
    jsonModeFallback,
    warnings: expansionWarnings,
    tokensIn,
    tokensOut,
    costEstimate: estimateCost(tokensIn, tokensOut),
    durationMs: Date.now() - started,
    status: 'failed',
    attempts,
    errorCode: lastError?.code || 'LLM_ERROR',
    finishReason: lastFinishReason,
    reasoningTokens: lastReasoningTokens,
    at: new Date().toISOString(),
  };
  if (lastError instanceof AppError) {
    lastError.meta = failureMeta;
    throw lastError;
  }
  const finalError = new AppError(502, 'LLM_ERROR', redact(lastError?.message || '模型调用失败。', [key]), { attempts });
  finalError.meta = failureMeta;
  throw finalError;
}

/** Minimal key connectivity check; never returns or logs the key. */
export async function verifyKey(input) {
  const options = input && typeof input === 'object' && !Array.isArray(input) ? input : { apiKey: input };
  const provider = resolveProviderExplicit(
    options.provider || process.env.LLM_PROVIDER,
    Object.prototype.hasOwnProperty.call(options, 'baseUrl') ? options.baseUrl : '',
  );
  const hasExplicitKey = Object.prototype.hasOwnProperty.call(options, 'apiKey');
  const candidate = String((hasExplicitKey ? options.apiKey : getKey()) ?? '').trim();
  const label = provider.label;
  if (!candidate) throw new AppError(400, 'KEY_INVALID_FORMAT', 'API Key 不能为空。');
  if (candidate.length < 8 || candidate.length > 500 || /\s/.test(candidate)) {
    throw new AppError(400, 'KEY_INVALID_FORMAT', 'API Key 格式无效（需为 8–500 个字符且不含空白字符）。');
  }
  if (!provider.baseUrl) {
    throw new AppError(400, 'BASE_URL_REQUIRED', `未配置 ${label} Base URL，请设置环境变量 LLM_BASE_URL。`);
  }
  await assertEndpointAllowed(provider.baseUrl);
  const url = provider.protocol === 'anthropic'
    ? `${provider.baseUrl}/v1/models`
    : `${provider.baseUrl}/models`;
  const headers = provider.protocol === 'anthropic'
    ? {
      'x-api-key': candidate,
      'anthropic-version': anthropicVersion(),
      'User-Agent': 'ResearchGapWorkbench/0.2 (local desktop app)',
      Accept: 'application/json',
    }
    : {
      Authorization: `Bearer ${candidate}`,
      'User-Agent': 'ResearchGapWorkbench/0.2 (local desktop app)',
      Accept: 'application/json',
    };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    const raw = await readLimited(res, 1024 * 1024);
    if (res.status === 401 || res.status === 403 || res.status === 402) {
      throw new AppError(400, 'KEY_INVALID', `${label} API Key 无效、无权限或余额不足。`, { status: res.status });
    }
    if (res.status === 404) {
      throw new AppError(502, 'KEY_TEST_FAILED', `${label} 连通测试失败：模型列表接口返回 HTTP 404，请检查 Base URL 是否正确；Key 未保存。`, { status: 404 });
    }
    if (res.status === 429 || res.status >= 500) {
      throw new AppError(502, 'KEY_TEST_FAILED', `${label} 连通测试失败（HTTP ${res.status}）；Key 未保存。`, { status: res.status });
    }
    if (!res.ok) {
      throw new AppError(502, 'KEY_TEST_FAILED', `${label} 连通测试失败（HTTP ${res.status}）；Key 未保存。`, { status: res.status });
    }
    let models = [];
    try {
      const body = JSON.parse(raw);
      const list = Array.isArray(body) ? body : body?.data;
      models = Array.isArray(list) ? list.map((model) => model?.id).filter(Boolean) : [];
    } catch { /* models list is optional */ }
    return { ok: true, models };
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err.name === 'AbortError') throw new AppError(504, 'KEY_TEST_TIMEOUT', `${label} 连通测试超时（15 秒）；Key 未保存。`);
    throw new AppError(502, 'KEY_TEST_FAILED', `${label} 连通测试失败：${redact(err.message, [candidate])}；Key 未保存。`);
  } finally {
    clearTimeout(timer);
  }
}
