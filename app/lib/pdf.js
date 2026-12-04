// Page-level PDF text extraction via pdfjs-dist. No OCR and no fabricated text:
// if the library is unavailable or the text layer is absent, a precise failure is returned.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function defaultMinChars() {
  return Number(process.env.PDF_MIN_CHARS || 500);
}

function defaultTimeoutMs() {
  return Number(process.env.PDF_TIMEOUT_MS || 30000);
}

export class PdfError extends Error {
  constructor(fail) {
    super(fail.reason || fail.title);
    this.name = 'PdfError';
    this.fail = fail;
  }
}

function failure(code, stage, title, reason, detail, suggestion, retryable = true) {
  return { code, stage, title, reason, detail, suggestion, retryable };
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('PDF_TIMEOUT');
      err.code = 'PDF_TIMEOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function pageTextFromContent(content) {
  let text = '';
  for (const item of content.items || []) {
    if (!item || typeof item.str !== 'string') continue;
    const str = item.str;
    if (text && str) {
      const prev = text[text.length - 1];
      const first = str[0];
      const needsSpace = !/\s$/.test(text)
        && /[A-Za-z0-9.,;:!?)]$/.test(prev)
        && /^[A-Za-z0-9("']/.test(first);
      if (needsSpace) text += ' ';
    }
    text += str;
    if (item.hasEOL) text += '\n';
  }
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function loadPdfJs() {
  const errors = [];
  for (const specifier of ['pdfjs-dist/legacy/build/pdf.mjs', 'pdfjs-dist/build/pdf.mjs']) {
    try {
      return await import(specifier);
    } catch (err) {
      errors.push(`${specifier}: ${err.code || err.message}`);
    }
  }
  throw new PdfError(failure(
    'PDF_LIB_MISSING',
    '解析器加载',
    'PDF 解析库不可用',
    '未能加载 pdfjs-dist，因此无法提取 PDF 页级文本。系统不会伪造解析结果。',
    errors.join('；').slice(0, 500),
    '请在项目根目录运行 npm install 后重启服务；或改用「粘贴题目+摘要」。',
    true,
  ));
}

export async function extractPdf(buffer, options = {}) {
  const minChars = Number(options.minChars || defaultMinChars());
  const timeoutMs = Number(options.timeoutMs || defaultTimeoutMs());
  if (!buffer || !buffer.length) {
    throw new PdfError(failure('EMPTY_FILE', '文件校验', '文件为空', '上传的文件为 0 字节，无法解析。', '文件大小为 0。', '请重新选择有效的 PDF 文件。', true));
  }
  const head = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1');
  if (!head.includes('%PDF-')) {
    throw new PdfError(failure('NOT_PDF', '文件校验', '不是有效的 PDF 文件', '文件头缺少 PDF 标识，可能扩展名被伪装或文件已损坏。', `文件大小 ${(buffer.length / 1024).toFixed(1)} KB；未在前 1024 字节发现 %PDF-。`, '请确认文件来源，改用文本型 PDF 或粘贴摘要。', false));
  }

  let pdfjs;
  let cMapUrl;
  let standardFontDataUrl;
  try {
    pdfjs = await loadPdfJs();
    try {
      const require = createRequire(import.meta.url);
      const workerPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
      if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
        pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
      }
      const pkgDir = path.resolve(path.dirname(workerPath), '..', '..');
      cMapUrl = path.join(pkgDir, 'cmaps') + path.sep;
      standardFontDataUrl = path.join(pkgDir, 'standard_fonts') + path.sep;
    } catch { /* Node builds can use the fake worker fallback */ }
  } catch (err) {
    if (err instanceof PdfError) throw err;
    throw new PdfError(failure('PDF_LIB_MISSING', '解析器加载', 'PDF 解析库不可用', '加载 pdfjs-dist 时发生异常。', String(err.message || err).slice(0, 500), '运行 npm install 后重试。', true));
  }

  let loadingTask;
  let doc;
  const overallStarted = Date.now();
  try {
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
      cMapPacked: true,
      ...(cMapUrl ? { cMapUrl } : {}),
      ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    });
    doc = await withTimeout(loadingTask.promise, timeoutMs);
  } catch (err) {
    const name = err?.name || '';
    const msg = String(err?.message || err);
    if (name === 'PasswordException' || /password/i.test(msg)) {
      throw new PdfError(failure('ENCRYPTED', '解密', 'PDF 已加密', '该 PDF 需要密码才能打开，当前版本无法解析加密文件。', msg.slice(0, 300), '请使用未加密版本，或改用粘贴题目+摘要。', false));
    }
    if (err?.code === 'PDF_TIMEOUT') {
      throw new PdfError(failure('TIMEOUT', '文本提取', 'PDF 解析超时', `解析超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成。`, '可能文件过大、结构异常或解析器负载过高。', '可重新解析重试；仍失败请更换文件或粘贴摘要。', true));
    }
    if (/worker|GlobalWorkerOptions|fake worker/i.test(msg)) {
      throw new PdfError(failure('PDF_WORKER_ERROR', '解析器初始化', 'PDF 解析 Worker 初始化失败', 'pdfjs-dist 已加载，但 Worker 初始化失败，未进行文本提取。', msg.slice(0, 300), '请运行 npm install 后重启服务；若仍失败，请改用粘贴题目+摘要。', true));
    }
    throw new PdfError(failure('CORRUPT', '文本提取', 'PDF 文件损坏或格式异常', 'PDF 解析器无法读取该文件结构。', msg.slice(0, 300), '请更换有效的文本型 PDF，或粘贴题目+摘要。', true));
  }

  try {
    const pageCount = doc.numPages || 0;
    if (!pageCount) {
      throw new PdfError(failure('CORRUPT', '文本提取', 'PDF 没有可读取的页面', '解析器读取到的页面数为 0。', '页面数 0。', '请更换文件。', false));
    }
    const pages = [];
    for (let pageNo = 1; pageNo <= pageCount; pageNo += 1) {
      let page;
      const remaining = timeoutMs - (Date.now() - overallStarted);
      if (remaining <= 0) {
        throw new PdfError(failure('TIMEOUT', '文本提取', 'PDF 解析超时', `整篇解析超过 ${Math.round(timeoutMs / 1000)} 秒，已停止在第 ${pageNo} 页。`, '页数过多或解析器负载过高。', '可重新解析重试，或更换页数较少的文件。', true));
      }
      try {
        page = await withTimeout(doc.getPage(pageNo), remaining);
        const remainingAfterPage = timeoutMs - (Date.now() - overallStarted);
        if (remainingAfterPage <= 0) {
          const timeoutErr = new Error('PDF_TIMEOUT');
          timeoutErr.code = 'PDF_TIMEOUT';
          throw timeoutErr;
        }
        const content = await withTimeout(page.getTextContent({ normalizeWhitespace: true }), remainingAfterPage);
        pages.push({ page: pageNo, text: pageTextFromContent(content) });
      } catch (err) {
        if (err?.code === 'PDF_TIMEOUT') {
          throw new PdfError(failure('TIMEOUT', '文本提取', 'PDF 解析超时', `读取第 ${pageNo} 页时超过 ${Math.round(timeoutMs / 1000)} 秒总时限。`, '页级读取超时。', '可重新解析重试；仍失败请更换文件。', true));
        }
        throw new PdfError(failure('CORRUPT', '文本提取', 'PDF 页面读取失败', `第 ${pageNo} 页无法读取文本。`, String(err?.message || err).slice(0, 300), '请更换文件或粘贴摘要。', true));
      }
    }
    let metadata = {};
    try {
      const remainForMeta = Math.min(5000, timeoutMs - (Date.now() - overallStarted));
      if (remainForMeta > 0) {
        const meta = await withTimeout(doc.getMetadata(), remainForMeta);
        const info = meta?.info || {};
        metadata = {
          title: typeof info.Title === 'string' ? info.Title.trim().slice(0, 300) : '',
          author: typeof info.Author === 'string' ? info.Author.trim().slice(0, 300) : '',
        };
      }
    } catch { /* metadata is optional */ }

    const charCount = pages.reduce((n, p) => n + p.text.length, 0);
    if (charCount < minChars) {
      throw new PdfError(failure(
        'NO_TEXT_LAYER',
        '文本层检测',
        '未检测到可提取文本层',
        '该 PDF 可能是扫描件或图片型 PDF，当前版本不支持 OCR。',
        `共 ${pageCount} 页，提取到 ${charCount} 个字符（阈值 ${minChars} 字符/篇）。`,
        '请换用文本型 PDF 后重新上传；或点击「重新解析」重试；若仍失败，请剔除该文献。',
        true,
      ));
    }
    return { pages, pageCount, charCount, metadata, warnings: [] };
  } finally {
    try { await doc?.destroy(); } catch { /* ignore */ }
    try { await loadingTask?.destroy(); } catch { /* ignore */ }
  }
}
