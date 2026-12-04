// Developer smoke harness (not an acceptance report). Run with: npm test
// Requires no network and no API key; starts the server with MVP_MOCK=1 on a temp data dir.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextMaxTokens } from './lib/llm.js';
import { buildExtractMessages, normalizeGapClaim, validateGaps } from './lib/prompts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = await fs.mkdtemp(path.join(os.tmpdir(), 'gapfinder-smoke-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let child = null;
let base = '';
let dirty = false;
const softMessages = [];

// Soft assertions: record a failure but allow the remaining smoke cases to run.
const assert = {
  equal(actual, expected, message = '') {
    if (!Object.is(actual, expected)) {
      dirty = true;
      softMessages.push(`${message || 'equal failed'}（期望 ${String(expected)}，实际 ${String(actual)}）`);
    }
  },
  ok(value, message = '') {
    if (!value) {
      dirty = true;
      softMessages.push(message || 'ok failed');
    }
  },
};

function pass(name, detail = '') {
  if (dirty) {
    const messages = softMessages.splice(0);
    dirty = false;
    fail(name, new Error(messages.join('；')));
    return;
  }
  results.push({ ok: true, name, detail });
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name, err) {
  results.push({ ok: false, name, detail: err?.message || String(err) });
  console.error(`FAIL  ${name} — ${err?.message || err}`);
  process.exitCode = 1;
}

async function request(pathname, { method = 'GET', body, raw = false } = {}) {
  const opts = { method, headers: { Accept: raw ? 'text/markdown' : 'application/json' } };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${pathname}`, opts);
  const text = await res.text();
  let data = null;
  if (!raw) {
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  }
  return { status: res.status, data, text, headers: res.headers };
}

async function waitForJob(taskId, timeoutMs = 60000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const r = await request(`/api/tasks/${taskId}`);
    if (r.status !== 200) throw new Error(`读取任务失败：HTTP ${r.status}`);
    last = r.data.task;
    if (last.job && last.job.status !== 'running') return last;
    await sleep(250);
  }
  throw new Error(`等待后台任务超时${last?.job ? `（${last.job.step}）` : ''}`);
}

async function createDemo(mockScenario = 'normal') {
  const r = await request('/api/tasks', {
    method: 'POST',
    body: { field: 'Smoke test', goal: '开题', mode: 'fast', demo: true, mockScenario },
  });
  assert.equal(r.status, 201, `创建示例任务 HTTP ${r.status}`);
  assert.equal(r.data.task.papers.length, 3, '示例任务应有 3 篇文献');
  return r.data.task;
}

async function runAnalyze(taskId) {
  const r = await request(`/api/tasks/${taskId}/analyze`, { method: 'POST', body: {} });
  assert.equal(r.status, 202, `开始分析 HTTP ${r.status}: ${r.text}`);
  return waitForJob(taskId);
}

async function runTopics(taskId) {
  const r = await request(`/api/tasks/${taskId}/topics`, { method: 'POST', body: {} });
  assert.equal(r.status, 202, `开始选题 HTTP ${r.status}: ${r.text}`);
  return waitForJob(taskId);
}

function escapePdf(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function makeTextPdf() {
  const line = 'This text PDF is used only for the local smoke test of page-level extraction. ';
  const bodyText = line.repeat(14).trim();
  const chunks = [];
  for (let i = 0; i < bodyText.length; i += 78) chunks.push(bodyText.slice(i, i + 78));
  const content = `BT\n/F1 11 Tf\n40 760 Td\n14 TL\n${chunks.map((c) => `(${escapePdf(c)}) Tj\nT*`).join('\n')}\nET`;
  const objects = [
    null,
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 1; i < objects.length; i += 1) {
    offsets[i] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i += 1) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function uploadPdf(taskId, buffer, filename) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), filename);
  const res = await fetch(`${base}/api/tasks/${taskId}/papers/pdf`, { method: 'POST', body: form });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { status: res.status, data, text };
}

async function main() {
  child = spawn(process.execPath, ['app/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      MVP_MOCK: '1',
      PORT: '3097',
      DATA_DIR: TMP,
      DEEPSEEK_API_KEY: ' ',
      ANTHROPIC_AUTH_TOKEN: ' ',
      DEEPSEEK_MODEL: ' ',
      DEEPSEEK_FAST_MODEL: ' ',
      DEEPSEEK_MAX_TOKENS: ' ',
      DEEPSEEK_FOLLOWUP_MAX_TOKENS: ' ',
      DEEPSEEK_EXTRACT_MAX_TOKENS: ' ',
      DEEPSEEK_MAX_TOKENS_CAP: ' ',
      MVP_STORAGE_FAIL_ONCE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });

  const startedAt = Date.now();
  while (!base && Date.now() - startedAt < 45000) {
    if (child.exitCode !== null) throw new Error(`服务提前退出（${child.exitCode}）\n${output}`);
    const m = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\//);
    if (m) base = m[1];
    else await sleep(150);
  }
  if (!base) throw new Error(`服务未在 45 秒内启动\n${output}`);

  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.service, 'research-gap-workbench');
  assert.equal(health.data.mode, 'mock');
  pass('健康检查与 Mock 模式', base);

  const config = await request('/api/config');
  assert.equal(config.status, 200);
  assert.equal(config.data.mode, 'mock');
  assert.equal(config.data.limits.maxPapers, 10);
  assert.ok(config.data.provider?.id, '配置接口应返回 provider');
  assert.ok(config.data.model && config.data.fastModel, '配置接口应返回主模型与轻量模型');
  assert.ok(Array.isArray(config.data.providers) && config.data.providers.length >= 4, 'provider 预设应至少包含四种');
  assert.ok(config.data.maxTokens.pro >= 16000, 'Pro gaps/topics maxTokens 默认应 ≥16000');
  assert.ok(config.data.maxTokens.followup >= 12000, 'followup maxTokens 默认应 ≥12000');
  assert.ok(config.data.maxTokens.extract >= 4000, 'extract maxTokens 默认应 ≥4000');
  assert.ok(config.data.maxTokens.cap >= 65536, '自动扩容上限默认应 ≥65536');
  assert.equal(config.data.limits.extractMaxChars, 60000, '单篇抽取窗口应为 60000 字符');
  assert.equal(config.data.limits.materialsMaxChars, 200000, '缺口材料预算应为 200000 字符');
  assert.equal(nextMaxTokens(4000, 65536), 8000, 'finish_reason=length 应 ×2 扩容');
  assert.equal(nextMaxTokens(40000, 65536), 65536, 'token 扩容不得超过上限');
  assert.equal(nextMaxTokens(4000, 8000), 8000, '扩容上限为 8000 时应封顶');
  pass('配置接口（provider/模型 + token 预算/扩容函数 + 文本窗口）');

  const longPages = [
    { page: 1, text: `PAGE1-START ${'A'.repeat(30000)}` },
    { page: 2, text: `MIDDLE ${'B'.repeat(30000)}` },
    { page: 3, text: `${'C'.repeat(30000)} PAGE3-END` },
  ];
  const longExtract = buildExtractMessages({
    paper: { sourceType: 'pdf', title: '长文本', authors: '未报告' },
    paperText: { pages: longPages },
    maxChars: 60000,
  }).find((m) => m.role === 'user')?.content || '';
  assert.ok(longExtract.includes('PAGE1-START'), '超长文本抽取应保留开头');
  assert.ok(longExtract.includes('PAGE3-END'), '超长文本抽取应保留尾部（70%/30%）');
  assert.ok(longExtract.includes('截断'), '超长文本抽取应有明确截断标记');
  const shortExtract = buildExtractMessages({
    paper: { sourceType: 'paste', title: '短文本', authors: '未报告' },
    paperText: { text: 'short abstract text' },
    maxChars: 60000,
  }).find((m) => m.role === 'user')?.content || '';
  assert.ok(!shortExtract.includes('中间内容因长度限制被截断'), '短文本不应出现截断标记');
  pass('抽取提示词头尾保留（70%/30% + 截断标记）');

  const missingClaim = normalizeGapClaim(undefined, 'medium');
  assert.equal(missingClaim.claimType, 'inference', '缺失 claim_type 应默认 inference');
  assert.equal(missingClaim.confidence, 'low', '缺失 claim_type 的置信度应为 low');
  const invalidClaim = normalizeGapClaim('unknown', 'high');
  assert.equal(invalidClaim.claimType, 'inference', '非法 claim_type 应默认 inference');
  assert.equal(invalidClaim.confidence, 'low', '非法 claim_type 的置信度应为 low');
  const inferenceMedium = normalizeGapClaim('inference', 'medium');
  assert.equal(inferenceMedium.confidence, 'low', 'inference + medium 应降为 low');
  const inferenceHigh = normalizeGapClaim('inference', 'high');
  assert.equal(inferenceHigh.confidence, 'low', 'inference + high 应降为 low');
  const factMedium = normalizeGapClaim('fact', 'medium');
  assert.equal(factMedium.claimType, 'fact');
  assert.equal(factMedium.confidence, 'medium', 'fact + medium 应保持 medium');
  const validatedGap = validateGaps({
    gaps: [{
      type: 'theory',
      description: '这是用于校验的推断缺口描述',
      confidence: 'high',
      confidence_reason: '模型推断',
      evidence: [{ paper_id: 'p_test', quote: '12345678' }],
    }],
  }).gaps[0];
  assert.equal(validatedGap.claim_type, 'inference', 'validateGaps 缺失 claim_type 应归一化为 inference');
  assert.equal(validatedGap.confidence, 'low', 'validateGaps 推断缺口应降为 low');
  pass('B-11 缺口 claim_type/置信度归一化（缺失/非法→inference+low；fact 保留 medium）');

  const badKey = await request('/api/config/key', { method: 'POST', body: { apiKey: 'bad' } });
  assert.equal(badKey.status, 400, `无效 Key 应返回 4xx，实际 ${badKey.status}`);
  assert.equal(badKey.data.error.code, 'KEY_INVALID_FORMAT');
  const afterBadKey = await request('/api/config');
  assert.equal(afterBadKey.data.mode, 'mock', '无效 Key 不应切换模式');
  pass('Key 端点：无效 Key 4xx 且不写盘');

  for (const badBody of [null, [], 'raw']) {
    const badJson = await request('/api/tasks', { method: 'POST', body: badBody });
    assert.equal(badJson.status, 400, `顶层非对象 JSON 应 400，实际 ${badJson.status}`);
    assert.equal(badJson.data.error.code, 'INVALID_JSON');
  }
  pass('JSON 顶层必须为对象（null/数组/原始值 400）');

  const normal = await createDemo('normal');
  assert.equal(normal.storageDegraded, true, '首次模拟写盘失败应标记 storageDegraded');
  const normalAnalyzed = await runAnalyze(normal.id);
  assert.equal(normalAnalyzed.job.status, 'done', `分析任务状态 ${normalAnalyzed.job.status}`);
  assert.equal(normalAnalyzed.storageDegraded, false, '后续成功写盘应清除 storageDegraded');
  assert.ok(Array.isArray(normalAnalyzed.analysisInfo?.warnings), '分析结果应记录 warnings 数组');
  assert.ok(normalAnalyzed.analysisInfo?.inputTypes?.heuristic === true, 'S5 审计应包含文献类型（启发式）');
  assert.ok(normalAnalyzed.gaps.filter((g) => g.claimType === 'inference').every((g) => g.confidence === 'low'), '所有 inference 缺口置信度必须为 low');
  assert.ok(normalAnalyzed.gaps.length >= 2, `缺口数量 ${normalAnalyzed.gaps.length}`);
  for (const gap of normalAnalyzed.gaps) {
    assert.ok(gap.evidence.length >= 1, '每条缺口必须有证据');
    for (const ev of gap.evidence) {
      assert.equal(ev.verified, true, '证据必须 verified');
      assert.ok(String(ev.quote || '').length >= 8, '证据引文过短');
      assert.ok(ev.paperId, '证据必须绑定 paperId');
    }
    assert.ok(['high', 'medium', 'low'].includes(gap.confidence));
    assert.ok(['fact', 'inference'].includes(gap.claimType));
  }
  assert.ok(normalAnalyzed.gaps.some((g) => g.confidence === 'low'), 'Mock 正常场景应包含低置信缺口用于 UI 验证');
  pass('缺口分析 + 逐字证据校验', `${normalAnalyzed.gaps.length} 条缺口`);

  const normalRerun = await runAnalyze(normal.id);
  assert.equal(normalRerun.storageDegraded, false);
  assert.equal(normalRerun.analysisInfo.sameInput, true, '同输入重跑应标记 sameInput=true');
  assert.equal(normalRerun.analysisInfo.previousInputHash, normalAnalyzed.analysisInfo.inputHash, '应记录上一版 inputHash');
  pass('同输入重跑提示数据（D-05）');

  const gapForFollow = normalRerun.gaps[0];
  const gapEvidenceRes = await request(`/api/tasks/${normal.id}/followup`, {
    method: 'POST', body: { gapId: gapForFollow.id, action: 'evidence' },
  });
  assert.equal(gapEvidenceRes.status, 200, `缺口级追问 HTTP ${gapEvidenceRes.status}: ${gapEvidenceRes.text}`);
  assert.equal(gapEvidenceRes.data.targetType, 'gap');
  assert.equal(gapEvidenceRes.data.gapId, gapForFollow.id);
  assert.ok(Array.isArray(gapEvidenceRes.data.result.basisEvidence) && gapEvidenceRes.data.result.basisEvidence.length >= 1);
  assert.ok(gapEvidenceRes.data.result.basisEvidence.every((e) => e.verified));
  assert.equal(gapEvidenceRes.data.count, 1);
  const gapEvidenceCached = await request(`/api/tasks/${normal.id}/followup`, {
    method: 'POST', body: { gapId: gapForFollow.id, action: 'evidence' },
  });
  assert.equal(gapEvidenceCached.status, 200);
  assert.equal(gapEvidenceCached.data.cached, true);
  assert.equal(gapEvidenceCached.data.count, 1, '幂等动作不应重复计数');
  const gapAngle = await request(`/api/tasks/${normal.id}/followup`, {
    method: 'POST', body: { gapId: gapForFollow.id, action: 'angle' },
  });
  assert.equal(gapAngle.status, 200);
  assert.equal(gapAngle.data.count, 2);
  const gapFeas = await request(`/api/tasks/${normal.id}/followup`, {
    method: 'POST', body: { gapId: gapForFollow.id, action: 'feasibility' },
  });
  assert.equal(gapFeas.status, 200);
  assert.equal(gapFeas.data.count, 3);
  const gapLimit = await request(`/api/tasks/${normal.id}/followup`, {
    method: 'POST', body: { gapId: gapForFollow.id, action: 'regenerate' },
  });
  assert.equal(gapLimit.status, 429);
  assert.equal(gapLimit.data.error.code, 'FOLLOWUP_LIMIT');
  pass('缺口级受限追问（4 动作 / 绑定 / 幂等 / 限 3 次 / 证据依据）');

  const normalTopics = await runTopics(normal.id);
  assert.equal(normalTopics.job.status, 'done');
  assert.ok(normalTopics.topics.length >= 3 && normalTopics.topics.length <= 5, `选题数量 ${normalTopics.topics.length}`);
  for (const t of normalTopics.topics) {
    assert.ok(t.gapIds.length >= 1, '选题必须关联缺口');
    assert.ok(t.supportPaperIds.length >= 1, '选题必须关联支撑文献');
    assert.ok(t.researchQuestion && t.innovation && t.feasibility?.data && t.risks, '选题字段不完整');
    assert.equal(t.claimType, 'inference', 'Topic.claimType 应为 inference');
    assert.equal(t.status, 'candidate');
  }
  const titles = normalTopics.topics.map((t) => t.title);
  assert.equal(new Set(titles).size, titles.length, '选题标题必须唯一');
  const lowGapIds = new Set(normalAnalyzed.gaps.filter((g) => g.confidence === 'low').map((g) => g.id));
  assert.ok(normalTopics.topics.every((t) => (t.gapIds || []).every((id) => !lowGapIds.has(id))), '低置信缺口不应进入选题');
  pass('候选选题生成（含 claimType=inference；低置信缺口已过滤）', `${normalTopics.topics.length} 个`);

  const report = await request(`/api/tasks/${normal.id}/report`);
  assert.equal(report.status, 200, `报告 HTTP ${report.status}`);
  assert.equal(report.data.report.kind, 'normal');
  assert.ok(report.data.report.audit.inputHash, '报告必须有 input_hash');
  assert.ok(report.data.report.gaps.every((g) => g.evidence.every((e) => e.verified)));
  assert.equal(report.data.report.audit.topicClaimTypes.inference, report.data.report.topics.length);
  assert.ok(Array.isArray(report.data.report.audit.warnings), '报告审计应包含 warnings 数组');
  assert.ok(report.data.report.audit.modelsUsed && typeof report.data.report.audit.modelsUsed === 'object');
  assert.ok(Array.isArray(report.data.report.audit.callDetails), '报告审计应包含每次调用明细');
  assert.ok(Array.isArray(report.data.report.audit.tokenExpansionWarnings), '报告审计应包含 Token 扩容警告数组');
  assert.ok(report.data.report.audit.inputTypes?.heuristic === true, '报告审计应包含文献类型（启发式）');
  assert.ok(Array.isArray(report.data.report.audit.inputTypes?.counts), '文献类型应包含 counts 数组');
  assert.ok(report.data.report.audit.sourceTypes && typeof report.data.report.audit.sourceTypes === 'object', '报告审计应保留 sourceTypes');
  assert.equal(report.data.report.audit.analysis?.sameInput, true, '报告应记录同输入重跑');
  assert.ok(typeof report.data.report.audit.durationMs === 'number');
  const md = await request(`/api/tasks/${normal.id}/report.md`, { raw: true });
  assert.equal(md.status, 200);
  assert.ok(md.text.includes('研究缺口与选题报告'));
  assert.ok(md.text.includes('证据附录'));
  assert.ok(md.text.includes('免责声明'));
  assert.ok(md.text.includes('已验证'));
  assert.ok(md.text.includes('各步骤实际模型'));
  assert.ok(md.text.includes('同输入重跑：是'));
  assert.ok(md.text.includes('上下文/截断警告'));
  assert.ok(md.text.includes('AI 推断'));
  assert.ok(md.text.includes('max_tokens'));
  assert.ok(md.text.includes('文献类型（启发式）'), 'Markdown 审计应包含文献类型（启发式）');
  pass('报告 JSON + Markdown 导出（审计/warnings/模型/max_tokens/claimType/同输入/文献类型）');

  const forged = await createDemo('forged_quote');
  const forgedAnalyzed = await runAnalyze(forged.id);
  assert.equal(forgedAnalyzed.job.status, 'done');
  assert.ok(forgedAnalyzed.gaps.length >= 2, '伪造引文场景应保留正常缺口');
  assert.ok(forgedAnalyzed.gapStats.rejectedEvidence >= 1, '伪造引文应被证据校验拒绝');
  assert.ok(forgedAnalyzed.gapStats.rejectedGaps >= 1, '无剩余证据的缺口应被丢弃');
  assert.ok(forgedAnalyzed.gaps.every((g) => g.evidence.every((e) => e.verified)));
  assert.ok(!forgedAnalyzed.gaps.some((g) => String(g.title).includes('伪造引文')), '伪造缺口不得输出');
  assert.ok((forgedAnalyzed.analysisInfo?.warnings || []).some((w) => w.includes('伪造')), '应记录 Mock 伪造引文警告（analysisInfo）');
  assert.ok((forgedAnalyzed.job?.warnings || []).some((w) => w.includes('伪造')), '应记录 Mock 伪造引文警告（job.warnings）');
  assert.ok((forgedAnalyzed.audit || []).some((e) => e.action === 'mock_forged_quote_injected'), '应记录伪造引文审计事件');
  pass('Mock 伪造引文分支：证据丢弃、无证据缺口不输出（D-11）', `rejectedEvidence=${forgedAnalyzed.gapStats.rejectedEvidence}`);

  const arxivTask = (await request('/api/tasks', { method: 'POST', body: { field: 'arXiv 重复测试' } })).data.task;
  const arxivFirst = await request(`/api/tasks/${arxivTask.id}/papers/url`, {
    method: 'POST', body: { url: 'https://arxiv.org/abs/2402.14207' },
  });
  assert.equal(arxivFirst.status, 201, `arXiv 首次添加 HTTP ${arxivFirst.status}: ${arxivFirst.text}`);
  const arxivDup = await request(`/api/tasks/${arxivTask.id}/papers/url`, {
    method: 'POST', body: { url: 'https://arxiv.org/abs/2402.14207' },
  });
  assert.equal(arxivDup.status, 409);
  assert.equal(arxivDup.data.error.code, 'DUPLICATE_ARXIV');
  assert.equal(arxivDup.data.error.details.confirmable, true);
  assert.ok(arxivDup.data.error.details.title);
  const arxivForced = await request(`/api/tasks/${arxivTask.id}/papers/url`, {
    method: 'POST', body: { url: 'https://arxiv.org/abs/2402.14207', force: true },
  });
  assert.equal(arxivForced.status, 201, `arXiv 强制添加失败：${arxivForced.text}`);
  pass('重复 arXiv 返回 confirmable + 标题，可强制添加（D-08）');

  const insufficient = await createDemo('insufficient');
  const insuffAnalyzed = await runAnalyze(insufficient.id);
  assert.equal(insuffAnalyzed.job.status, 'done');
  assert.equal(insuffAnalyzed.gaps.length, 0);
  assert.ok(insuffAnalyzed.insufficient, '0 缺口应生成证据不足报告');
  const insuffReport = await request(`/api/tasks/${insufficient.id}/report`);
  assert.equal(insuffReport.status, 200);
  assert.equal(insuffReport.data.report.kind, 'insufficient');
  assert.ok(insuffReport.data.report.directions.length >= 3, '补充方向至少 3 条');
  assert.ok(insuffReport.data.report.matrix.length >= 2, '应包含重合度矩阵');
  assert.ok(insuffReport.data.report.themes.length >= 1, '应包含共通主题');
  assert.ok(insuffReport.data.report.topPairs.length >= 1, '应包含 Top 重合对');
  assert.equal(typeof insuffReport.data.report.audit.tokensIn, 'number', '证据不足报告应记录 tokens');
  assert.equal(typeof insuffReport.data.report.audit.durationMs, 'number', '证据不足报告应记录耗时');
  assert.ok(insuffReport.data.report.audit.modelsUsed && typeof insuffReport.data.report.audit.modelsUsed === 'object');
  assert.ok(Array.isArray(insuffReport.data.report.audit.callDetails), '证据不足报告应包含每次调用明细');
  assert.ok(Array.isArray(insuffReport.data.report.audit.tokenExpansionWarnings));
  assert.ok(insuffReport.data.report.audit.inputTypes?.heuristic === true, '证据不足报告应包含文献类型（启发式）');
  assert.ok(Array.isArray(insuffReport.data.report.audit.inputTypes?.counts));
  assert.ok(insuffReport.data.report.audit.sourceTypes && typeof insuffReport.data.report.audit.sourceTypes === 'object');
  assert.ok(Array.isArray(insuffReport.data.report.audit.warnings), '证据不足报告应记录 warnings');
  const insuffMd = await request(`/api/tasks/${insufficient.id}/report.md`, { raw: true });
  assert.equal(insuffMd.status, 200);
  assert.ok(insuffMd.text.includes('非缺口结论'));
  assert.ok(insuffMd.text.includes('待验证'));
  assert.ok(insuffMd.text.includes('建议补充的论文方向'));
  assert.ok(insuffMd.text.includes('Token'));
  assert.ok(insuffMd.text.includes('各步骤实际模型'));
  assert.ok(insuffMd.text.includes('上下文/截断警告'));
  assert.ok(insuffMd.text.includes('文献类型（启发式）'), '证据不足 Markdown 应包含文献类型（启发式）');
  pass('证据不足分析报告（AC-21 数据结构）', `${insuffReport.data.report.directions.length} 条方向`);

  const single = await createDemo('single_gap');
  const singleAnalyzed = await runAnalyze(single.id);
  assert.equal(singleAnalyzed.gaps.length, 1, `单缺口场景实际 ${singleAnalyzed.gaps.length} 条`);
  const singleTopics = await runTopics(single.id);
  assert.ok(singleTopics.topics.length >= 1 && singleTopics.topics.length <= 3, `单缺口选题数 ${singleTopics.topics.length}`);
  pass('单缺口降级分支（1–3 个选题）', `${singleTopics.topics.length} 个`);

  const errorTask = await createDemo('error');
  const errorStart = await request(`/api/tasks/${errorTask.id}/analyze`, { method: 'POST', body: {} });
  assert.equal(errorStart.status, 202, `错误场景启动 HTTP ${errorStart.status}`);
  const errorResult = await waitForJob(errorTask.id, 30000);
  assert.equal(errorResult.job.status, 'failed');
  assert.equal(errorResult.job.error.code, 'MODEL_ERROR');
  assert.equal(errorResult.gaps.length, 0);
  assert.ok(errorResult.modelCalls.some((c) => c.status === 'failed' && c.errorCode === 'MODEL_ERROR'), '失败模型调用应记录 status=failed');
  pass('模型错误分支可读提示 + 失败 ModelCall 记录', errorResult.job.error.message.slice(0, 60));

  const boundary = (await request('/api/tasks', { method: 'POST', body: { field: '边界测试' } })).data.task;
  const abstract = '这是用于输入边界测试的摘要文本。'.repeat(14);
  const one = await request(`/api/tasks/${boundary.id}/papers/paste`, {
    method: 'POST', body: { title: '边界测试文献 1', abstract },
  });
  assert.equal(one.status, 201);
  const oneAnalyze = await request(`/api/tasks/${boundary.id}/analyze`, { method: 'POST', body: {} });
  assert.equal(oneAnalyze.status, 400);
  assert.equal(oneAnalyze.data.error.code, 'MIN_PAPERS');
  for (let i = 2; i <= 10; i += 1) {
    const r = await request(`/api/tasks/${boundary.id}/papers/paste`, {
      method: 'POST', body: { title: `边界测试文献 ${i}`, abstract },
    });
    assert.equal(r.status, 201, `第 ${i} 篇添加失败：${r.text}`);
  }
  const eleventh = await request(`/api/tasks/${boundary.id}/papers/paste`, {
    method: 'POST', body: { title: '边界测试文献 11', abstract },
  });
  assert.equal(eleventh.status, 409);
  assert.equal(eleventh.data.error.code, 'LIMIT_REACHED');
  pass('0/1 篇阻止 + 第 11 篇拒绝');

  const badUrl = await request(`/api/tasks/${boundary.id}/papers/url`, {
    method: 'POST', body: { url: 'https://example.com/not-allowed' },
  });
  assert.equal(badUrl.status, 400);
  assert.ok(['URL_NOT_ALLOWED', 'INVALID_DOI', 'INVALID_URL'].includes(badUrl.data.error.code));
  const privateUrl = await request(`/api/tasks/${boundary.id}/papers/url`, {
    method: 'POST', body: { url: 'https://127.0.0.1/private' },
  });
  assert.equal(privateUrl.status, 400);
  pass('DOI/链接白名单与私网拦截');

  const big = await request('/api/tasks', { method: 'POST', body: { field: 'x'.repeat(2 * 1024 * 1024 + 512) } });
  assert.equal(big.status, 413);
  pass('请求体大小限制');

  const traversal = await fetch(`${base}/..%2fapp%2fserver.js`);
  assert.ok([400, 404].includes(traversal.status), `路径穿越响应 ${traversal.status}`);
  pass('静态路径穿越防护');

  const pdfTask = (await request('/api/tasks', { method: 'POST', body: { field: 'PDF 冒烟' } })).data.task;
  const fake = await uploadPdf(pdfTask.id, Buffer.from('not a pdf at all'), 'fake.pdf');
  assert.equal(fake.status, 400);
  assert.equal(fake.data.error.code, 'NOT_PDF');
  const valid = await uploadPdf(pdfTask.id, makeTextPdf(), 'smoke-text.pdf');
  assert.equal(valid.status, 201, `PDF 上传失败：${valid.text}`);
  const cnTask = (await request('/api/tasks', { method: 'POST', body: { field: '中文文件名 PDF' } })).data.task;
  const cnUpload = await uploadPdf(cnTask.id, makeTextPdf(), '中文论文.pdf');
  assert.equal(cnUpload.status, 201, `中文文件名 PDF 上传失败：${cnUpload.text}`);
  const cnPaper = cnUpload.data?.task?.papers?.[0] || {};
  assert.equal(cnPaper.name, '中文论文.pdf', '中文文件名应只解码一次，不能二次 latin1 解码');
  assert.equal(cnPaper.title, '中文论文', 'PDF 中文题名应保留中文');
  assert.ok(!String(cnPaper.name || '').includes('�') && !String(cnPaper.title || '').includes('�'), '中文文件名/题名不得含 U+FFFD 替换字符');
  pass('中文 PDF 文件名只解码一次（N-01）', cnPaper.name);
  const parseStart = await request(`/api/tasks/${pdfTask.id}/parse`, { method: 'POST', body: {} });
  assert.equal(parseStart.status, 202);
  const parsedTask = await waitForJob(pdfTask.id, 60000);
  const pdfPaper = parsedTask.papers[0];
  assert.ok(['parsed', 'failed'].includes(pdfPaper.parseStatus));
  if (pdfPaper.parseStatus === 'failed') {
    assert.ok(['PDF_LIB_MISSING', 'NO_TEXT_LAYER', 'PDF_TIMEOUT', 'PDF_WORKER_ERROR', 'CORRUPT', 'PDF_CORRUPT'].includes(pdfPaper.fail.code),
      `PDF 失败码不可读：${pdfPaper.fail.code}`);
    pass('PDF 页级解析失败原因（不伪造）', `${pdfPaper.fail.code}: ${pdfPaper.fail.title}`);
  } else {
    assert.ok(pdfPaper.textStats?.chars > 0, 'PDF 解析后应有字符数');
    pass('PDF 页级解析', `${pdfPaper.textStats.chars} 字符 / ${pdfPaper.textStats.pages} 页`);
  }

  const cleared = await request('/api/clear', { method: 'POST', body: { confirm: 'DELETE_ALL_LOCAL_DATA' } });
  assert.equal(cleared.status, 200);
  assert.ok(cleared.data.deletedTasks >= 1);
  const gone = await request(`/api/tasks/${normal.id}`);
  assert.equal(gone.status, 404);
  pass('清除全部本地数据', `${cleared.data.deletedTasks} 个任务`);

  if (dirty) {
    const messages = softMessages.splice(0);
    dirty = false;
    fail('未归组的冒烟断言', new Error(messages.join('；')));
  }
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} smoke checks passed.`);
}

try {
  await main();
} catch (err) {
  fail('smoke', err);
} finally {
  try { child?.kill(); } catch { /* ignore */ }
  await sleep(300);
  try { await fs.rm(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(process.exitCode === 1 ? 1 : 0);
