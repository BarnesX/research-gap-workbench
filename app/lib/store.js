// Local task/file store for MVP-R1. All data stays under data/ (or DATA_DIR).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { currentSessionId, runWithContext, isPublicMode } from './context.js';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(LIB_DIR, '..', '..');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'app', 'public');
export const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

const SESSION_ID_RE = /^[a-f0-9]{48}$/;
const ID_RE = /^[a-z]{1,3}_[a-f0-9]{24}$/;

function currentSessionDir() {
  if (!isPublicMode()) return null;
  const sid = String(currentSessionId() || '');
  if (!SESSION_ID_RE.test(sid)) return null;
  return path.join(SESSIONS_DIR, sid);
}

export function tasksDir() {
  const sessionDir = currentSessionDir();
  return sessionDir ? path.join(sessionDir, 'tasks') : path.join(DATA_DIR, 'tasks');
}

export function uploadsDir() {
  const sessionDir = currentSessionDir();
  return sessionDir ? path.join(sessionDir, 'uploads') : path.join(DATA_DIR, 'uploads');
}

export class AppError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

export function assertId(id, prefixes = ['t', 'p', 'g', 'tp', 'e']) {
  if (!ID_RE.test(String(id || '')) || !prefixes.includes(String(id).split('_')[0])) {
    throw new AppError(400, 'INVALID_ID', '无效的标识符。');
  }
  return id;
}

export function safeChild(base, ...parts) {
  for (const part of parts) {
    const s = String(part);
    if (!s || s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0')) {
      throw new AppError(400, 'INVALID_PATH', '无效的文件路径。');
    }
  }
  const resolvedBase = path.resolve(base);
  const target = path.resolve(resolvedBase, ...parts.map(String));
  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    throw new AppError(400, 'INVALID_PATH', '无效的文件路径。');
  }
  return target;
}

export function sanitizeText(value, max = 4000) {
  if (value == null) return '';
  return String(value)
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, max);
}

export function sanitizeFileName(name) {
  const base = String(name || 'document.pdf').split(/[\\/]/).pop() || 'document.pdf';
  return base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').slice(0, 180) || 'document.pdf';
}

export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function ensureDirs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(tasksDir(), { recursive: true });
  await fs.mkdir(uploadsDir(), { recursive: true });
}

const locks = new Map();
const memoryTasks = new Map();
let storageFailOnceUsed = false;

function isStorageFailure(err) {
  return err instanceof AppError && (err.status === 507 || err.code === 'STORAGE_ERROR');
}

function memoryCopy(task) {
  return JSON.parse(JSON.stringify(task));
}

function memoryKey(taskId) {
  if (!isPublicMode()) return taskId;
  return `${currentSessionId() || 'local'}:${taskId}`;
}

function currentMemoryPrefix() {
  return `${currentSessionId() || 'local'}:`;
}

export function withTaskLock(taskId, fn) {
  assertId(taskId, ['t']);
  const previous = locks.get(taskId) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const chained = previous.catch(() => {}).then(() => gate);
  locks.set(taskId, chained);
  return previous.catch(() => {}).then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(taskId) === chained) locks.delete(taskId);
    }
  });
}

function taskPath(taskId) {
  assertId(taskId, ['t']);
  return safeChild(tasksDir(), `${taskId}.json`);
}

export function createTaskObject({ field = '', goal = '开题', mode = 'fast', mockScenario = 'normal' } = {}) {
  const at = nowIso();
  return {
    id: newId('t'),
    field: sanitizeText(field, 200),
    goal: ['开题', '综述', '选题探索'].includes(goal) ? goal : '开题',
    mode: mode === 'review' ? 'review' : 'fast',
    status: 'draft',
    inputVersion: 1,
    createdAt: at,
    updatedAt: at,
    completed: false,
    webEnabled: false,
    mockScenario: ['normal', 'single_gap', 'insufficient', 'error', 'forged_quote', 'evidence_fail'].includes(mockScenario)
      ? mockScenario
      : 'normal',
    papers: [],
    gaps: [],
    gapsInputVersion: null,
    gapStats: { checkedGaps: 0, rejectedEvidence: 0, rejectedGaps: 0 },
    analysisInfo: null,
    selectedGapIds: [],
    reviewedGapIds: [],
    topics: [],
    topicsInputVersion: null,
    includedTopicIds: [],
    reviewedTopicIds: [],
    followups: {},
    gapFollowups: {},
    reportMeta: null,
    insufficient: null,
    supplement: null,
    history: [],
    job: null,
    modelCalls: [],
    audit: [],
    errors: [],
  };
}

function storageError(err) {
  return new AppError(507, 'STORAGE_ERROR', '本地存储写入失败，未能持久化。', {
    cause: err?.code || 'ERROR',
    hint: '请检查磁盘空间与 data/ 目录权限；可先导出报告，再在设置中清除本地数据后重试。',
  });
}

export async function saveTask(task) {
  assertId(task.id, ['t']);
  if (task.deletedByClear) {
    throw new AppError(499, 'JOB_CANCELLED', '任务已被清除，停止写入。');
  }
  task.updatedAt = nowIso();
  const target = taskPath(task.id);
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    if (process.env.MVP_STORAGE_FAIL_ONCE === '1' && !storageFailOnceUsed) {
      storageFailOnceUsed = true;
      throw storageError({ code: 'SIMULATED_WRITE_FAILURE' });
    }
    task.storageDegraded = false;
    delete task.storageError;
    await fs.writeFile(tmp, JSON.stringify(task, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.rename(tmp, target);
    } catch {
      await fs.rm(target, { force: true });
      await fs.rename(tmp, target);
    }
    memoryTasks.delete(memoryKey(task.id));
    return task;
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    const failure = err instanceof AppError ? err : storageError(err);
    if (isStorageFailure(failure) && failure.code !== 'JOB_CANCELLED') {
      task.storageDegraded = true;
      task.storageError = { code: failure.code, message: failure.message, at: nowIso() };
      memoryTasks.set(memoryKey(task.id), memoryCopy(task));
      return task;
    }
    throw failure;
  }
}

export async function loadTask(taskId) {
  const memKey = memoryKey(taskId);
  if (memoryTasks.has(memKey)) return memoryCopy(memoryTasks.get(memKey));
  const target = taskPath(taskId);
  let raw;
  try {
    raw = await fs.readFile(target, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new AppError(404, 'TASK_NOT_FOUND', '任务不存在或已被删除。');
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError(500, 'TASK_CORRUPT', '任务数据损坏，无法读取。');
  }
}

export async function deleteTask(taskId) {
  assertId(taskId, ['t']);
  memoryTasks.delete(memoryKey(taskId));
  await fs.rm(taskPath(taskId), { force: true });
  await fs.rm(safeChild(uploadsDir(), taskId), { recursive: true, force: true });
}

export async function listTaskIds() {
  let entries = [];
  try {
    entries = await fs.readdir(tasksDir());
  } catch {
    entries = [];
  }
  const ids = new Set(entries.filter((n) => n.endsWith('.json') && !n.includes('.tmp-')).map((n) => n.slice(0, -5)));
  if (isPublicMode()) {
    const prefix = currentMemoryPrefix();
    for (const key of memoryTasks.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
  } else {
    for (const id of memoryTasks.keys()) ids.add(id);
  }
  return [...ids];
}

async function paperDir(taskId) {
  assertId(taskId, ['t']);
  const dir = safeChild(uploadsDir(), taskId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function savePaperText(taskId, paperId, model) {
  assertId(paperId, ['p']);
  try {
    const dir = await paperDir(taskId);
    const target = safeChild(dir, `${paperId}.text.json`);
    await fs.writeFile(target, JSON.stringify(model), { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    throw err instanceof AppError ? err : storageError(err);
  }
}

export async function loadPaperText(taskId, paperId) {
  assertId(paperId, ['p']);
  const dir = safeChild(uploadsDir(), taskId);
  const target = safeChild(dir, `${paperId}.text.json`);
  try {
    return JSON.parse(await fs.readFile(target, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new AppError(500, 'TEXT_CORRUPT', '文献文本数据损坏，无法读取。');
  }
}

export async function savePdf(taskId, paperId, buffer) {
  assertId(paperId, ['p']);
  try {
    const dir = await paperDir(taskId);
    const target = safeChild(dir, `${paperId}.pdf`);
    await fs.writeFile(target, buffer, { mode: 0o600 });
    return target;
  } catch (err) {
    throw err instanceof AppError ? err : storageError(err);
  }
}

export async function readPdf(taskId, paperId) {
  assertId(paperId, ['p']);
  const dir = safeChild(uploadsDir(), taskId);
  const target = safeChild(dir, `${paperId}.pdf`);
  try {
    return await fs.readFile(target);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function deletePaperFiles(taskId, paperId) {
  assertId(taskId, ['t']);
  assertId(paperId, ['p']);
  const dir = safeChild(uploadsDir(), taskId);
  for (const ext of ['.pdf', '.text.json']) {
    await fs.rm(safeChild(dir, `${paperId}${ext}`), { force: true });
  }
}

export async function clearAll() {
  const tasks = tasksDir();
  const uploads = uploadsDir();
  const ids = await listTaskIds();
  if (isPublicMode()) {
    const prefix = currentMemoryPrefix();
    for (const key of [...memoryTasks.keys()]) {
      if (key.startsWith(prefix)) memoryTasks.delete(key);
    }
  } else {
    memoryTasks.clear();
  }
  let deleted = 0;
  for (const id of ids) {
    try {
      await fs.rm(safeChild(tasks, `${id}.json`), { force: true });
      deleted += 1;
    } catch { /* continue clearing other tasks */ }
  }
  try {
    for (const name of await fs.readdir(tasks)) {
      await fs.rm(safeChild(tasks, name), { recursive: true, force: true }).catch(() => {});
    }
  } catch { /* tasks dir may not exist */ }
  await fs.rm(uploads, { recursive: true, force: true }).catch(() => {});
  await ensureDirs();
  return { deletedTasks: deleted };
}

async function recoverInterruptedJobs() {
  let recovered = 0;
  for (const id of await listTaskIds()) {
    let task;
    try {
      task = await loadTask(id);
    } catch {
      continue;
    }
    if (task.job && task.job.status === 'running') {
      task.job.status = 'failed';
      task.job.finishedAt = nowIso();
      task.job.error = {
        code: 'INTERRUPTED',
        message: '本地服务重启，后台任务已中断；已完成的结果仍保留，可重试。',
        retryable: true,
      };
      task.status = task.job.prevStatus || 'partial';
      task.errors.push({
        errorId: newId('e'),
        step: task.job.kind,
        code: 'INTERRUPTED',
        message: task.job.error.message,
        retryable: true,
        createdAt: nowIso(),
      });
      await saveTask(task);
      recovered += 1;
    }
  }
  return recovered;
}

export async function markInterruptedJobs() {
  if (!isPublicMode()) return recoverInterruptedJobs();
  let recovered = 0;
  for (const sid of await listSessionIds()) {
    recovered += await runWithContext({ sessionId: sid, llm: null, ip: '' }, () => recoverInterruptedJobs());
  }
  return recovered;
}

export async function ensureSessionDirs(sid) {
  const value = String(sid || '');
  if (!SESSION_ID_RE.test(value)) {
    throw new AppError(400, 'INVALID_SESSION', '无效的会话标识。');
  }
  const base = path.join(SESSIONS_DIR, value);
  await fs.mkdir(path.join(base, 'tasks'), { recursive: true });
  await fs.mkdir(path.join(base, 'uploads'), { recursive: true });
  return base;
}

export async function listSessionIds() {
  let entries = [];
  try {
    entries = await fs.readdir(SESSIONS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && SESSION_ID_RE.test(entry.name))
    .map((entry) => entry.name);
}

export async function cleanupSessions(maxAgeMs, activeSids = []) {
  const active = new Set((Array.isArray(activeSids) ? activeSids : []).filter(Boolean));
  const removed = [];
  for (const sid of await listSessionIds()) {
    if (active.has(sid)) continue;
    const dir = path.join(SESSIONS_DIR, sid);
    try {
      const stat = await fs.stat(dir);
      if (Date.now() - stat.mtimeMs <= maxAgeMs) continue;
      await fs.rm(dir, { recursive: true, force: true });
      removed.push(sid);
    } catch { /* session may already be gone */ }
  }
  return removed;
}

export function audit(task, action, target = '') {
  task.audit.push({
    eventId: newId('e'),
    at: nowIso(),
    action: sanitizeText(action, 120),
    target: sanitizeText(target, 200),
  });
  if (task.audit.length > 200) task.audit = task.audit.slice(-200);
}

export function pushError(task, step, err) {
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

export function bumpInputVersion(task, reason) {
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
