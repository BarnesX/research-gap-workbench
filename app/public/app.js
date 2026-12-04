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

function llmHeadersFor(config, apiKey) {
  if (!config || !apiKey) return {};
  const headers = { 'X-LLM-Key': apiKey };
  if (config.provider) headers['X-LLM-Provider'] = config.provider;
  if (config.baseUrl) headers['X-LLM-Base-Url'] = config.baseUrl;
  if (config.model) headers['X-LLM-Model'] = config.model;
  if (config.fastModel) headers['X-LLM-Fast-Model'] = config.fastModel;
  if (typeof config.jsonMode === 'boolean') headers['X-LLM-Json-Mode'] = config.jsonMode ? 'true' : 'false';
  return headers;
}

function llmHeaders() {
  const config = getSessionLlm();
  return config ? llmHeadersFor(config, config.apiKey) : {};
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

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const opts = { method, headers: { Accept: 'application/json', ...llmHeaders(), ...headers } };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`/api${path}`, opts);
  } catch (err) {
    throw new ApiError(`无法连接本地服务：${err.message}`, { code: 'NETWORK' });
  }
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (!res.ok) {
    throw new ApiError(data.error?.message || `请求失败（HTTP ${res.status}）`, {
      code: data.error?.code || `HTTP_${res.status}`,
      status: res.status,
      details: data.error?.details || null,
    });
  }
  return data;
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
    // Public mode sends the key only in X-LLM-* headers; the JSON body carries
    // provider/model fields but never the key. Local mode keeps the body form.
    const publicMode = state.config?.publicMode === true;
    const body = form ? { ...form } : {};
    if (!publicMode) body.apiKey = apiKey;
    const headers = publicMode ? llmHeadersFor({ ...(form || {}), apiKey }, apiKey) : {};
    const data = await api('/config/key', { method: 'POST', body, headers });
    if (data.publicMode) {
      setSessionLlm({
        provider: form?.provider || data.provider?.id || '',
        baseUrl: data.baseUrl || form?.baseUrl || '',
        model: data.model || form?.model || '',
        fastModel: data.fastModel || form?.fastModel || form?.model || '',
        jsonMode: typeof data.jsonMode === 'boolean' ? data.jsonMode : Boolean(form?.jsonMode),
        apiKey,
      });
    }
    if (input) input.value = '';
    try {
      await refreshConfig();
    } catch {
      state.config = {
        ...(state.config || {}),
        publicMode: data.publicMode === true || state.config?.publicMode === true,
        mode: data.mode,
        model: data.model,
        fastModel: data.fastModel,
        provider: data.provider || state.config?.provider,
        baseUrl: data.baseUrl,
        jsonMode: data.jsonMode,
        keyConfigured: true,
        keyMasked: data.keyMasked,
        keySource: data.keySource || (data.publicMode ? 'session' : 'file'),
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
    const res = await fetch(`/api/tasks/${state.task.id}/report.md`, { headers: { Accept: 'text/markdown', ...llmHeaders() } });
    if (!res.ok) {
      let msg = `导出文件读取失败（HTTP ${res.status}）`;
      try { const j = await res.json(); msg = j.error?.message || msg; } catch { /* ignore */ }
      throw new ApiError(msg, { status: res.status });
    }
    state.reportMarkdown = await res.text();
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
    banner.textContent = '正在连接本地服务…';
  } else if (config.mode === 'mock') {
    banner.className = 'mode-banner mock';
    banner.textContent = 'Mock 演示模式：结果为确定性示例数据，不代表对所选文献的真实分析；不调用外部模型。';
  } else if (config.mode === 'real') {
    banner.className = 'mode-banner real';
    const providerLabel = config.provider?.label || '模型服务';
    banner.textContent = config.publicMode
      ? `真实模式：${providerLabel} · ${config.model}；轻量抽取 ${config.fastModel || '—'}；Key：仅当前浏览器会话（服务端不落盘）`
      : `真实模式：${providerLabel} · ${config.model}；轻量抽取 ${config.fastModel || '—'}；Key 状态：${config.keyMasked || '已配置（掩码）'}`;
  } else {
    banner.className = 'mode-banner error';
    banner.textContent = config.publicMode
      ? '未配置你自己的模型 API Key：可以导入/查看文献，但解析与缺口分析不可用。请点击「设置」，填写仅保存在当前浏览器 sessionStorage 的 Key（关闭标签页即清除，服务端不落盘）。'
      : '未配置模型服务 API Key，且未启用 Mock：可以导入/查看文献，但解析与缺口分析不可用。请在 .env.local 配置 LLM_API_KEY，或使用 MVP_MOCK=1 启动。';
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
    ? `<div class="notice amber no-print" style="margin-bottom:14px"><b>存储降级</b>：任务暂存于本地服务进程内存，尚未写入磁盘；<b>重启服务会丢失</b>。请导出报告并检查 data/ 目录权限或磁盘空间。后续写入成功后会自动恢复持久化。</div>`
    : '';
  app.innerHTML = storageWarn + html;
}

async function boot() {
  try {
    localStorage.setItem('gapfinder.probe', '1');
    localStorage.removeItem('gapfinder.probe');
  } catch {
    setTimeout(() => toast('浏览器本地存储不可用：任务仍由本地服务保存，但刷新后可能无法自动恢复当前任务。', 'warn'), 600);
  }
  try {
    const [config, health] = await Promise.all([api('/config'), api('/health')]);
    state.config = config;
    state.health = health;
  } catch (err) {
    state.fatal = `${err.message}。请确认本地服务已启动（start.ps1）。`;
    render();
    return;
  }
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
  toast('API Key 不可复制，请重新输入或使用环境变量。', 'warn');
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
  const publicMode = config.publicMode === true;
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
      <span class="small muted">${publicMode ? '新建任务不会删除当前任务数据；如需清理请使用「设置 → 清除本会话数据」。' : '新建任务不会删除当前任务数据；如需清理请使用「设置 → 清除全部本地数据」。'}</span>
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
          <label class="label" for="mockScenario">Mock 演示场景（仅启动时 MVP_MOCK=1 可用）</label>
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
        <div class="notice"><b>${publicMode ? '临时会话' : '本地优先'}</b><br>${publicMode ? '任务与结果临时保存在服务端本次浏览器会话目录；闲置 24 小时或服务重启后清空，请及时导出报告。' : '任务与结果保存在本机 data/ 目录；不上传云存储，不建账号。'}</div>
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
    const ok = await askConfirm('开始新任务', '当前任务仍保留在本地 data/ 目录，但界面将切换到新任务。是否继续？', '开始新任务');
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

function uploadPdfXhr(file, force = false, taskId = state.task.id) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/tasks/${taskId}/papers/pdf${force ? '?force=1' : ''}`);
    for (const [name, value] of Object.entries(llmHeaders())) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      state.upload.percent = Math.round((e.loaded / e.total) * 100);
      const pct = document.getElementById('uploadPercent');
      const bar = document.getElementById('uploadBar');
      if (pct) pct.textContent = `${state.upload.percent}%`;
      if (bar) bar.style.width = `${state.upload.percent}%`;
    };
    xhr.onerror = () => reject(new ApiError('上传请求失败（网络或服务中断）。', { code: 'UPLOAD_NETWORK' }));
    xhr.onload = () => {
      let data = {};
      try { data = xhr.responseText ? JSON.parse(xhr.responseText) : {}; } catch { data = {}; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(data.error?.message || `上传失败（HTTP ${xhr.status}）`, {
        code: data.error?.code || `HTTP_${xhr.status}`,
        status: xhr.status,
        details: data.error?.details || null,
      }));
    };
    const fd = new FormData();
    fd.append('file', file, file.name);
    xhr.send(fd);
  });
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
        data = await uploadPdfXhr(file, false, taskId);
      } catch (err) {
        if (err.code === 'DUPLICATE_FILE' && err.details?.confirmable) {
          const ok = await askConfirm('重复文件', `「${file.name}」与已有文献重复：${err.details.title || ''}。仍要添加吗？`, '仍然添加');
          if (!ok) continue;
          data = await uploadPdfXhr(file, true, taskId);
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
    <div class="notice" style="margin-top:14px">当前步骤：<b>${esc(job.step || '处理中')}</b> · 已用时 ${elapsed}s${eta ? ` · 预计剩余约 ${eta}s` : ''}。页面可继续操作，后台任务由本地服务执行。</div>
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
        ${config.mode === 'unconfigured' ? '<div class="notice red">未配置模型服务 API Key，分析不可用。请在 .env.local 配置 LLM_API_KEY，或使用 MVP_MOCK=1 重启。</div>' : ''}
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
    const res = await fetch(`/api/tasks/${state.task.id}/report.md`, {
      headers: { Accept: 'text/markdown', ...llmHeaders() },
    });
    if (!res.ok) {
      let message = `下载失败（HTTP ${res.status}）`;
      try { const j = await res.json(); message = j.error?.message || message; } catch { /* ignore */ }
      throw new ApiError(message, { status: res.status });
    }
    const blob = await res.blob();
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
  const ok = await askConfirm('开始新任务', '当前任务仍保留在本地 data/ 目录；界面将切换到新任务。是否继续？', '开始新任务');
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
  const publicMode = config.publicMode === true;
  const mode = config.mode || 'unconfigured';
  const modeText = mode === 'mock' ? 'Mock 演示模式（确定性示例数据，零 API 成本）'
    : mode === 'real' ? `真实模式（${provider.label || '模型服务'} · ${config.model || '—'}；轻量抽取 ${config.fastModel || '—'}）`
      : publicMode ? '未配置（请填写你自己的模型 API Key 后启用）' : '未配置（不可进行模型分析）';
  const keySource = config.keySource;
  const keyText = config.keyConfigured
    ? (publicMode
      ? `已启用（掩码 ${config.keyMasked || '****'}） · 来自当前浏览器会话 sessionStorage`
      : `已配置（掩码 ${config.keyMasked || '****'}）${keySource === 'env' ? ' · 来自环境变量' : keySource === 'file' ? ' · 来自 .env.local' : ''}`)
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
  const publicMode = config.publicMode === true;
  const anthropic = providerId === 'anthropic';
  const saveAction = prefix === 'firstRun' ? 'saveKeyWelcome' : 'saveKeySettings';
  const keyPlaceholder = config.keyConfigured
    ? (publicMode ? '输入新 Key 以替换本会话 Key' : '输入新 Key 以覆盖 .env.local 中的旧 Key')
    : (publicMode ? '输入你自己的模型 API Key（仅本浏览器会话）' : '输入模型服务 API Key');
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
        <button class="btn btn-sm btn-primary" data-act="${saveAction}">${publicMode ? '启用并测试' : '保存并测试'}</button>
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
  const publicMode = config.publicMode === true;
  const envKey = !publicMode && config.keySource === 'env';
  const keyIntro = publicMode
    ? 'Key 仅保存在当前浏览器 sessionStorage，关闭标签页即清除；每次请求通过请求头发给服务端，仅在内存中使用，服务端不写入 .env.local、data 或日志。保存前会调用模型服务 <code>/models</code> 测试连通性；日志与响应均不包含 Key。'
    : '一次只生效一套配置；保存后写入项目根目录 <code>.env.local</code>。前端只在输入时短暂持有 Key，提交后不保存、不回显明文。保存前会调用模型服务 <code>/models</code> 测试连通性；日志与响应均不包含 Key。';
  const keyBadge = publicMode
    ? `<span class="badge">${config.keySource === 'session' ? 'Key: 当前浏览器会话' : 'Key: 未配置'}</span>`
    : `<span class="badge">${envKey ? 'Key: 环境变量' : config.keySource === 'file' ? 'Key: .env.local' : 'Key: 未配置'}</span>`;
  const body = `<div class="stack">
    ${providerSummaryHtml(config)}
    <div class="card tight">
      <h3>模型与 API Key（${publicMode ? '仅当前浏览器会话' : '仅本地'}）</h3>
      <p class="muted small" style="margin-top:4px">${keyIntro}</p>
      ${envKey ? '<div class="notice blue">当前 Key 来自环境变量（LLM_API_KEY 优先，兼容 DEEPSEEK_API_KEY / ANTHROPIC_AUTH_TOKEN）。如需更换，请修改环境变量并重启服务。</div>' : renderKeyConfigForm('settings', config)}
      ${publicMode ? '<div class="row" style="margin-top:8px"><button class="btn btn-sm btn-ghost" data-act="clearSessionKey">清除本会话 Key</button></div>' : `<div class="pre mono" style="margin-top:8px">LLM_PROVIDER=${esc(provider.id || '')}
LLM_BASE_URL=${esc(config.baseUrl || '')}
LLM_API_KEY=sk-...
LLM_MODEL=${esc(config.model || '')}
LLM_FAST_MODEL=${esc(config.fastModel || '')}
LLM_JSON_MODE=${config.jsonMode ? '1' : '0'}</div>`}
      <div class="small muted" style="margin-top:6px">当前模型 ${esc(config.model || '—')}；轻量抽取 ${esc(config.fastModel || '—')}；可用 LLM_MODEL / LLM_FAST_MODEL 覆盖。Token 预算：gaps/topics ${esc(config.maxTokens?.pro ?? 24000)}，追问 ${esc(config.maxTokens?.followup ?? 12000)}，抽取 ${esc(config.maxTokens?.extract ?? 4000)}，自动扩容上限 ${esc(config.maxTokens?.cap ?? 65536)}。不要将 Key 写入代码、截图或聊天记录。</div>
      <div class="row" style="margin-top:8px">
        <span class="badge">${config.mode === 'mock' ? 'MVP_MOCK=1' : config.mode === 'real' ? `${esc(provider.label || '模型服务')} 真实调用` : '未就绪'}</span>
        ${keyBadge}
        ${publicMode ? '' : '<span class="badge">端口 3000–3010 自动回退</span><span class="badge">仅 127.0.0.1</span>'}
      </div>
    </div>
    <div class="card tight">
      <h3>费用与耗时</h3>
      <p class="muted small" style="margin-top:4px">${esc(config.costEstimate?.note || '')}</p>
      <p class="small" style="margin-top:4px">输入单价 ¥${config.pricing?.inputPerMillion ?? '—'}/百万 token；输出单价 ¥${config.pricing?.outputPerMillion ?? '—'}/百万 token（按配置估算）。</p>
      <div class="small muted">实际 token 与费用估算会记录在任务审计视图与报告中。</div>
    </div>
    <div class="card tight">
      <h3>${publicMode ? '本会话数据' : '本地数据'}</h3>
      <p class="muted small" style="margin-top:4px">${publicMode
        ? '任务、上传文件与结果临时保存在服务端本次浏览器会话目录；闲置 24 小时或服务重启后清空，请及时导出报告。清除只影响当前会话，不影响其他访问者。'
        : '任务、文献与结果保存在本机 data/ 目录；不建账号、不上传云存储。<b>清除全部本地数据</b>会删除任务、上传文件、结果与历史，不删除 .env.local 中的 Key。'}</p>
      <div class="row" style="margin-top:8px">
        <button class="btn btn-sm" data-act="startWelcome">重新查看新手引导</button>
        <button class="btn btn-sm" data-act="privacy">隐私与数据说明</button>
        <button class="btn btn-sm btn-danger" data-act="clearData">${publicMode ? '清除本会话数据' : '清除全部本地数据'}</button>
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
    <div class="notice"><b>Mock 模式</b><br>MVP_MOCK=1 时使用确定性规则与示例数据，不调用外部模型服务；用于流程与异常验收，不代表真实分析。</div>
  </div>`;
  openModal('使用说明', body, [{ label: '关闭' }], true);
}

function openPrivacy() {
  const config = state.config || {};
  const provider = config.provider || {};
  const publicMode = config.publicMode === true;
  const providerLabel = provider.label || '模型服务';
  const providerTarget = config.baseUrl ? `${providerLabel} 模型服务（${config.baseUrl}）` : `${providerLabel} 模型服务`;
  const body = publicMode ? `<div class="stack">
    <div class="notice blue"><b>公共试用</b><br>无需账号。任务、文献文件、页级文本、缺口、选题与报告临时保存在服务端本次浏览器会话目录；闲置 24 小时或服务重启后清空，请及时导出报告。</div>
    <div class="notice amber"><b>会发送给模型服务的内容</b><br>真实模式下，为完成解析/缺口/选题，文献题目、摘要与相关文本片段会发送给 ${esc(providerTarget)}。本产品不向其他第三方持久化数据；模型服务商的留存政策不受本产品控制，请勿导入敏感或未授权材料。</div>
    <div class="notice"><b>Key</b><br>你的 API Key 仅保存在当前浏览器 sessionStorage；每次请求通过请求头发送，服务端仅在请求与后台任务内存中使用，不写入 .env.local、data、日志或报告，也不使用服务器预置 Key。关闭标签页后浏览器会清除该 Key。</div>
    <div class="notice"><b>联网补充</b><br>仅在用户开启并点击检索后，向 OpenAlex / Crossref 发送检索关键词；不发送文献全文或 Key。</div>
    <div class="notice"><b>清除数据</b><br>设置 → 清除本会话数据（二次确认）仅删除当前会话的任务、上传文件、结果与历史，不影响其他访问者。</div>
    <div class="notice green"><b>证据边界</b><br>报告为 AI 辅助材料，不构成学术结论，不代写正文；引用与证据须逐条核对原文。</div>
  </div>` : `<div class="stack">
    <div class="notice blue"><b>本地优先</b><br>任务、文献文件、页级文本、缺口、选题与报告保存在本机 data/ 目录；不建账号、不上传云存储。</div>
    <div class="notice amber"><b>会发送给模型服务的内容</b><br>真实模式下，为完成解析/缺口/选题，文献题目、摘要与相关文本片段会发送给 ${esc(providerTarget)}。本产品不向其他第三方持久化数据；模型服务商的留存政策不受本产品控制，请勿导入敏感或未授权材料。</div>
    <div class="notice"><b>Key</b><br>API Key 仅保存在 .env.local 或环境变量中；前端只显示「已配置/掩码」，不会回显明文；日志脱敏。</div>
    <div class="notice"><b>联网补充</b><br>仅在用户开启并点击检索后，向 OpenAlex / Crossref 发送检索关键词；不发送文献全文或 Key。</div>
    <div class="notice"><b>清除数据</b><br>设置 → 清除全部本地数据（二次确认）会删除任务、上传文件、结果与历史；不删除 .env.local。</div>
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
  const publicMode = state.config?.publicMode === true;
  const first = await askConfirm(
    publicMode ? '清除本会话数据' : '清除全部本地数据',
    publicMode
      ? '将删除本次浏览器会话的全部任务、上传文件、解析结果、缺口、选题、报告与历史，且不可撤销；不影响其他访问者。是否继续？'
      : '将删除全部任务、上传文件、解析结果、缺口、选题、报告与历史，且不可撤销。.env.local 中的 API Key 不会被删除。是否继续？',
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
  toast(publicMode ? '已清除本次会话的任务数据。' : '已清除全部本地任务数据。', 'success');
};

function markWelcomeSeen() {
  lsSet(WELCOME_KEY, '1');
}

function openWelcome(step = 0) {
  const config = state.config || {};
  const publicMode = config.publicMode === true;
  let body = '';
  let modalActions = [];
  if (step === 0) {
    body = `<div class="stack">
      <div class="notice blue"><b>欢迎使用研究缺口与选题工作台（MVP-R1）。</b>七步向导会带你走完：导入文献 → 解析确认 → 缺口 → 选题 → 报告。</div>
      <div class="notice amber"><b>证据优先</b>：每条缺口都必须有逐字原文证据；没有证据的结论不会输出。</div>
      <div class="notice"><b>${publicMode ? '公共试用' : '本地单机'}</b>：${publicMode ? '无需账号；任务临时保存在服务端本次浏览器会话目录，闲置 24 小时或服务重启后清空。' : '仅绑定 127.0.0.1；任务保存在本机；可一键清除。'}</div>
    </div>`;
    modalActions = [
      { label: '跳过', run: () => { markWelcomeSeen(); } },
      { label: '下一步', kind: 'primary', run: () => { openWelcome(1); return false; } },
    ];
  } else if (step === 1) {
    const mode = config.mode || 'unconfigured';
    const provider = config.provider || {};
    const providerLabel = provider.label || '模型服务';
    const envKey = !publicMode && config.keySource === 'env';
    body = `<div class="stack">
      ${providerSummaryHtml(config)}
      <div class="notice"><b>当前运行模式</b><br>${esc(mode === 'mock' ? 'Mock 演示模式：零 API 成本，结果为确定性示例数据。' : mode === 'real' ? `真实模式：${providerLabel} · ${config.model}；轻量抽取 ${config.fastModel}。` : publicMode ? '未填写你自己的模型 API Key，分析不可用。' : '未配置模型服务 Key，分析不可用。')}</div>
      ${envKey ? '<div class="notice blue">Key 已从环境变量读取。如需更换，请修改环境变量后重启服务。</div>' : (publicMode ? `
        <div class="notice blue"><b>启用你自己的 Key</b><br>Key 仅保存在当前浏览器 sessionStorage，关闭标签页即清除；每次请求通过请求头发给服务端，仅在内存中使用，服务端不写入 .env.local、data 或日志。保存前会调用模型服务 <code>/models</code> 做最小连通测试。</div>
        ${renderKeyConfigForm('firstRun', config)}
      ` : `
        <div class="notice blue"><b>配置并测试 Key（可选）</b><br>一次只生效一套配置；保存后写入 .env.local。Key 仅发送到本机服务，由服务调用当前模型服务 <code>/models</code> 做最小连通测试；成功后切换为真实模式。前端不保存、不回显明文。</div>
        ${renderKeyConfigForm('firstRun', config)}
      `)}
      <div class="notice amber">${publicMode ? '公共模式不使用服务器端预置 Key；未填写 Key 时只能导入/查看文献，无法进行模型分析。' : '没有 Key 时，可设置 MVP_MOCK=1（或运行 <code>start.ps1 -Mock</code>）体验完整流程；Mock 结果不代表真实分析。'}</div>
    </div>`;
    modalActions = [
      { label: '上一步', run: () => { openWelcome(0); return false; } },
      { label: '下一步', kind: 'primary', run: () => { openWelcome(2); return false; } },
    ];
  } else {
    body = publicMode ? `<div class="stack">
      <div class="notice green"><b>准备好了。</b>导入你自己的文献，解析后分析缺口与候选选题。</div>
      <div class="notice">任务与上传文件临时保存在本次浏览器会话目录；闲置 24 小时或服务重启后清空，请及时导出报告。</div>
      <div class="small muted">术语提示：「研究缺口」是文献中未被回答、未被充分研究或结论冲突的问题；本工具只输出有逐字证据的缺口。</div>
    </div>` : `<div class="stack">
      <div class="notice green"><b>准备好了。</b>建议先点「载入示例项目（3 篇）」体验完整链路；也可以导入自己的文献。</div>
      <div class="notice">首个任务建议：Mock 模式 → 载入示例项目 → 缺口分析 → 选题 → 报告导出。异常路径可在 S1 选择「证据不足」「模型错误」「单缺口」场景。</div>
      <div class="small muted">术语提示：「研究缺口」是文献中未被回答、未被充分研究或结论冲突的问题；本工具只输出有逐字证据的缺口。</div>
    </div>`;
    modalActions = publicMode ? [
      { label: '上一步', run: () => { openWelcome(1); return false; } },
      { label: '完成', kind: 'primary', run: () => { markWelcomeSeen(); } },
    ] : [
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

boot()
  .then(() => {
    if (state.step === 7) loadReport().catch(handleError);
    if (state.step === 3) maybeStartParse().catch(handleError);
  })
  .catch((err) => {
    state.fatal = err?.message || '启动失败。';
    render();
  });






