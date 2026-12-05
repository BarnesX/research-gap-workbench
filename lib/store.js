// 浏览器存储层（T-45 / CR-04）：IndexedDB 替代旧 app/lib/store.js 的 data/ 落盘。
// 任务对象 schema、错误码、限额语义与旧 app/lib/store.js 保持一致。
//
// 多标签并发契约（PRD T-14 / E-23）：
// - saveTask / deleteTask 经 navigator.locks.request(`rgw-task-<taskId>`) 串行化；
//   等锁超时抛 { code: 'TASK_LOCKED' }。
// - task.version 为乐观版本号：saveTask 校验写入者持有的版本与库内一致，不一致抛
//   { code: 'TASK_CONFLICT' }；写入成功后递增（task.version 原地更新）。
// - 本文件持有的任务锁对「同文档嵌套写」重入安全：withTaskLock 段内再调 saveTask
//   会复用已持有段，不会自锁（旧 server.js 的 withTaskLock(id, () => { load; save }) 模式可直接移植）。
//   同文档并发段（非嵌套）会并行进入写路径，正确性由乐观版本号兜底（冲突抛 TASK_CONFLICT）。
// - 任何需要「整任务独占」的编排（如作业占用）请使用 withTaskLock，不要直接用同名
//   navigator.locks.request 包裹 loadTask->saveTask（会自锁直至 TASK_LOCKED）。

const DB_NAME = 'rgw';
const DB_VERSION = 1;
const TASKS_STORE = 'tasks';
const FILES_STORE = 'files';
const TASK_LOCK_PREFIX = 'rgw-task-';
const TASK_LOCK_TIMEOUT_MS = 10000;

const ID_RE = /^[a-z]{1,3}_[a-f0-9]{24}$/;

let dbPromise = null;
const activeSections = new Map(); // 锁名 -> 本文档已持有段数
const localQueues = new Map(); // 锁名 -> 无 Web Locks 时的本地串行链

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

export function newId(prefix = 't') {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
  return `${prefix}_${hex}`;
}

export async function sha256Hex(input) {
  let bytes;
  if (typeof input === 'string') bytes = new TextEncoder().encode(input);
  else if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  else bytes = new Uint8Array(0);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i += 1) hex += out[i].toString(16).padStart(2, '0');
  return hex;
}

function assertId(id, prefixes = ['t', 'p', 'g', 'tp', 'e']) {
  if (!ID_RE.test(String(id || '')) || !prefixes.includes(String(id).split('_')[0])) {
    throw new AppError(400, 'INVALID_ID', '无效的标识符。');
  }
  return id;
}

// 与旧 store.js:76-84 sanitizeText 等价：去 NUL 与控制字符、CRLF 归一、trim、截断。
function sanitizeText(value, max = 4000) {
  if (value == null) return '';
  const src = String(value);
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const code = src.charCodeAt(i);
    if (code === 0) continue; // NUL
    if (code >= 1 && code <= 8) continue;
    if (code === 0x0b || code === 0x0c) continue;
    if (code >= 0x0e && code <= 0x1f) continue;
    if (code === 0x7f) continue;
    out += src[i];
  }
  const lf = String.fromCharCode(10);
  const cr = String.fromCharCode(13);
  out = out.split(cr + lf).join(lf).split(cr).join(lf);
  return out.trim().slice(0, max);
}

function storageError(err) {
  return new AppError(507, 'STORAGE_ERROR', '本地存储写入失败，未能持久化。', {
    cause: err?.code || err?.name || 'ERROR',
    hint: '请检查浏览器存储空间与隐私模式；可先导出备份，再在设置中清除本地数据后重试。',
  });
}

// ---------------------------------------------------------------------------
// IndexedDB 基础设施
// ---------------------------------------------------------------------------

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txToPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function initStore() {
  if (dbPromise) return dbPromise;
  const idb = globalThis.indexedDB;
  if (!idb) {
    return Promise.reject(storageError({ code: 'NO_INDEXEDDB' }));
  }
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = idb.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(storageError(err));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TASKS_STORE)) {
        db.createObjectStore(TASKS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(FILES_STORE)) {
        const files = db.createObjectStore(FILES_STORE, { keyPath: 'key' });
        files.createIndex('byTask', 'taskId', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch { /* ignore */ }
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(storageError(req.error));
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(storageError({ code: 'IDB_OPEN_BLOCKED' }));
    };
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

async function getRecord(db, storeName, key) {
  const tx = db.transaction(storeName, 'readonly');
  return reqToPromise(tx.objectStore(storeName).get(key));
}

async function putRecord(db, storeName, value) {
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  await txToPromise(tx);
}

// ---------------------------------------------------------------------------
// 任务锁（navigator.locks 串行化 + 同文档嵌套重入）
// ---------------------------------------------------------------------------

async function runExclusive(name, fn, opts) {
  const locks = globalThis.navigator && globalThis.navigator.locks;
  if (locks && typeof locks.request === 'function') {
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : TASK_LOCK_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await locks.request(name, { signal: controller.signal }, () => fn());
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        throw new AppError(423, 'TASK_LOCKED', '任务正被其他标签页占用，本次写入未执行。', {
          hint: '请稍后重试，或关闭占用该任务的其他标签页。',
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  // 无 Web Locks 的旧浏览器：退化为本文档内 FIFO 串行链。
  const previous = localQueues.get(name) || Promise.resolve();
  const run = previous.then(() => fn(), () => fn());
  const tail = run.then(() => {}, () => {});
  localQueues.set(name, tail);
  tail.then(() => {
    if (localQueues.get(name) === tail) localQueues.delete(name);
  });
  return run;
}

export async function withTaskLock(taskId, fn, opts = {}) {
  assertId(taskId, ['t']);
  const name = TASK_LOCK_PREFIX + taskId;
  if ((activeSections.get(name) || 0) > 0) {
    // 同文档嵌套写：复用已持有段，避免 Web Locks 自锁。
    return fn();
  }
  activeSections.set(name, 1);
  try {
    return await runExclusive(name, fn, opts);
  } finally {
    activeSections.delete(name);
  }
}

// ---------------------------------------------------------------------------
// 任务对象
// ---------------------------------------------------------------------------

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

function taskMeta(task) {
  return {
    id: task.id,
    field: task.field,
    goal: task.goal,
    mode: task.mode,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completed: task.completed,
    webEnabled: task.webEnabled,
    mockScenario: task.mockScenario,
    version: Number.isInteger(task.version) ? task.version : null,
    paperCount: Array.isArray(task.papers) ? task.papers.length : 0,
    gapCount: Array.isArray(task.gaps) ? task.gaps.length : 0,
    topicCount: Array.isArray(task.topics) ? task.topics.length : 0,
  };
}

// ---------------------------------------------------------------------------
// 任务读写
// ---------------------------------------------------------------------------

export async function saveTask(task) {
  assertId(task && task.id, ['t']);
  if (task.deletedByClear) {
    throw new AppError(499, 'JOB_CANCELLED', '任务已被清除，停止写入。');
  }
  task.updatedAt = nowIso();
  return withTaskLock(task.id, async () => {
    const db = await initStore();
    const stored = await getRecord(db, TASKS_STORE, task.id);
    if (stored) {
      const storedVersion = Number.isInteger(stored.version) ? stored.version : 0;
      const incoming = Number.isInteger(task.version) ? task.version : storedVersion;
      if (incoming !== storedVersion) {
        throw new AppError(409, 'TASK_CONFLICT', '任务已在其他标签页或窗口被修改，本次写入未保存。', {
          hint: '请重新加载该任务后重试。',
        });
      }
      task.version = storedVersion + 1;
    } else {
      task.version = 1;
    }
    await putRecord(db, TASKS_STORE, task);
    return task;
  });
}

export async function loadTask(taskId) {
  assertId(taskId, ['t']);
  const db = await initStore();
  const record = await getRecord(db, TASKS_STORE, taskId);
  if (!record) {
    throw new AppError(404, 'TASK_NOT_FOUND', '任务不存在或已被删除。');
  }
  return record;
}

export async function deleteTask(taskId) {
  assertId(taskId, ['t']);
  await withTaskLock(taskId, async () => {
    const db = await initStore();
    const tx = db.transaction([TASKS_STORE, FILES_STORE], 'readwrite');
    tx.objectStore(TASKS_STORE).delete(taskId);
    const files = tx.objectStore(FILES_STORE);
    const request = files.index('byTask').openCursor(IDBKeyRange.only(taskId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
    await txToPromise(tx);
  });
}

export async function listTasks() {
  const db = await initStore();
  const tx = db.transaction(TASKS_STORE, 'readonly');
  const rows = await reqToPromise(tx.objectStore(TASKS_STORE).getAll());
  return (rows || []).map(taskMeta);
}

// ---------------------------------------------------------------------------
// 文献文件（PDF 与文本）
// ---------------------------------------------------------------------------

function fileKey(taskId, paperId, kind) {
  return `${taskId}|${paperId}|${kind}`;
}

async function toBlob(bytes) {
  if (typeof Blob !== 'undefined' && bytes instanceof Blob) return bytes;
  return new Blob([bytes]);
}

export async function savePdf(taskId, paperId, bytes) {
  assertId(taskId, ['t']);
  assertId(paperId, ['p']);
  const blob = await toBlob(bytes);
  const key = fileKey(taskId, paperId, 'pdf');
  const db = await initStore();
  await putRecord(db, FILES_STORE, {
    key,
    taskId,
    paperId,
    kind: 'pdf',
    blob,
    size: blob.size,
    updatedAt: nowIso(),
  });
  return key;
}

export async function readPdf(taskId, paperId) {
  assertId(taskId, ['t']);
  assertId(paperId, ['p']);
  const db = await initStore();
  const record = await getRecord(db, FILES_STORE, fileKey(taskId, paperId, 'pdf'));
  if (!record || !record.blob) return null;
  return new Uint8Array(await record.blob.arrayBuffer());
}

export async function savePaperText(taskId, paperId, textObj) {
  assertId(taskId, ['t']);
  assertId(paperId, ['p']);
  const key = fileKey(taskId, paperId, 'text');
  const db = await initStore();
  await putRecord(db, FILES_STORE, {
    key,
    taskId,
    paperId,
    kind: 'text',
    text: textObj,
    updatedAt: nowIso(),
  });
}

export async function readPaperText(taskId, paperId) {
  assertId(taskId, ['t']);
  assertId(paperId, ['p']);
  const db = await initStore();
  const record = await getRecord(db, FILES_STORE, fileKey(taskId, paperId, 'text'));
  return record ? record.text : null;
}

export async function deletePaperFiles(taskId, paperId) {
  assertId(taskId, ['t']);
  assertId(paperId, ['p']);
  const db = await initStore();
  const tx = db.transaction(FILES_STORE, 'readwrite');
  tx.objectStore(FILES_STORE).delete(fileKey(taskId, paperId, 'pdf'));
  tx.objectStore(FILES_STORE).delete(fileKey(taskId, paperId, 'text'));
  await txToPromise(tx);
}

// ---------------------------------------------------------------------------
// 清除与备份
// ---------------------------------------------------------------------------

export async function clearAll() {
  const db = await initStore();
  const keysTx = db.transaction(TASKS_STORE, 'readonly');
  const keys = await reqToPromise(keysTx.objectStore(TASKS_STORE).getAllKeys());
  const deleted = (keys || []).length;
  const tx = db.transaction([TASKS_STORE, FILES_STORE], 'readwrite');
  tx.objectStore(TASKS_STORE).clear();
  tx.objectStore(FILES_STORE).clear();
  await txToPromise(tx);
  return { deletedTasks: deleted };
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export async function exportBackup() {
  const db = await initStore();
  const tasksTx = db.transaction(TASKS_STORE, 'readonly');
  const tasks = await reqToPromise(tasksTx.objectStore(TASKS_STORE).getAll());
  const filesTx = db.transaction(FILES_STORE, 'readonly');
  const rows = await reqToPromise(filesTx.objectStore(FILES_STORE).getAll());
  const files = [];
  for (const row of rows || []) {
    if (row.kind === 'pdf') {
      const bytes = new Uint8Array(await row.blob.arrayBuffer());
      files.push({
        taskId: row.taskId,
        paperId: row.paperId,
        kind: 'pdf',
        size: bytes.length,
        data: bytesToBase64(bytes),
      });
    } else {
      files.push({
        taskId: row.taskId,
        paperId: row.paperId,
        kind: 'text',
        text: row.text,
      });
    }
  }
  return {
    format: 'rgw-backup',
    version: 1,
    exportedAt: nowIso(),
    tasks: tasks || [],
    files,
  };
}

export async function importBackup(obj) {
  const tasks = obj && obj.tasks;
  const files = (obj && obj.files) || [];
  if (!obj || !Array.isArray(tasks) || !Array.isArray(files)) {
    throw new AppError(400, 'INVALID_BACKUP', '备份数据格式不正确，无法导入。', {
      hint: '请选择本应用导出的备份文件。',
    });
  }
  const taskRecords = tasks.map((task) => {
    if (!task || typeof task !== 'object') {
      throw new AppError(400, 'INVALID_BACKUP', '备份数据格式不正确，无法导入。', {
        hint: '任务记录不是对象。',
      });
    }
    assertId(task.id, ['t']);
    return task;
  });
  const fileRecords = files.map((file) => {
    if (!file || typeof file !== 'object') {
      throw new AppError(400, 'INVALID_BACKUP', '备份数据格式不正确，无法导入。', {
        hint: '文件记录不是对象。',
      });
    }
    assertId(file.taskId, ['t']);
    assertId(file.paperId, ['p']);
    if (file.kind === 'pdf') {
      let bytes;
      try {
        bytes = base64ToBytes(String(file.data || ''));
      } catch {
        throw new AppError(400, 'INVALID_BACKUP', '备份数据格式不正确，无法导入。', {
          hint: 'PDF 内容不是有效的 Base64 数据。',
        });
      }
      const blob = new Blob([bytes]);
      return {
        key: fileKey(file.taskId, file.paperId, 'pdf'),
        taskId: file.taskId,
        paperId: file.paperId,
        kind: 'pdf',
        blob,
        size: blob.size,
        updatedAt: nowIso(),
      };
    }
    if (file.kind === 'text') {
      return {
        key: fileKey(file.taskId, file.paperId, 'text'),
        taskId: file.taskId,
        paperId: file.paperId,
        kind: 'text',
        text: file.text,
        updatedAt: nowIso(),
      };
    }
    throw new AppError(400, 'INVALID_BACKUP', '备份数据格式不正确，无法导入。', {
      hint: '存在未知的文件类型。',
    });
  });
  const db = await initStore();
  const tx = db.transaction([TASKS_STORE, FILES_STORE], 'readwrite');
  const taskStore = tx.objectStore(TASKS_STORE);
  const fileStore = tx.objectStore(FILES_STORE);
  for (const record of taskRecords) taskStore.put(record);
  for (const record of fileRecords) fileStore.put(record);
  await txToPromise(tx);
  return { importedTasks: taskRecords.length, importedFiles: fileRecords.length };
}

// ---------------------------------------------------------------------------
// 中断任务恢复（旧 recoverInterruptedJobs 对等语义）
// ---------------------------------------------------------------------------

export async function recoverInterruptedJobs() {
  let recovered = 0;
  for (const meta of await listTasks()) {
    let task;
    try {
      task = await loadTask(meta.id);
    } catch {
      continue;
    }
    if (task.job && task.job.status === 'running') {
      task.job.status = 'failed';
      task.job.finishedAt = nowIso();
      task.job.error = {
        code: 'INTERRUPTED',
        message: '页面刷新或关闭，后台任务已中断；已完成的结果仍保留，可重试。',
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
