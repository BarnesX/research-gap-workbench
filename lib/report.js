// Deterministic report models (normal and insufficient) and Markdown rendering.
import { AppError } from './store.js';
import { evidenceLocationLabel } from './evidence.js';
import { PROMPT_VERSIONS } from './prompts.js';

const DISCLAIMER = '本报告由 AI 辅助生成，仅供研究选题参考，不代写论文正文；所有缺口结论须回到原文证据核对。AI 推断已单独标注。';
const SOURCE_LABELS = { pdf: 'PDF', doi: 'DOI/链接', paste: '手动粘贴', web: '联网补充', demo: '示例文献' };
const INPUT_TYPE_LABELS = {
  preprint: '预印本',
  conference: '会议论文',
  thesis: '学位论文',
  'journal/unknown': '期刊/其他',
};
const INPUT_TYPE_ORDER = ['preprint', 'conference', 'thesis', 'journal/unknown'];

/**
 * Heuristic-only input type audit. Does not change any evidence or gap conclusion.
 */
export function classifyInputTypes(papers = []) {
  const counts = Object.fromEntries(INPUT_TYPE_ORDER.map((type) => [type, 0]));
  for (const p of papers) {
    const blob = [p.title, p.venue, p.arxivId, p.doi, p.sourceType].filter(Boolean).join(' ');
    let type = 'journal/unknown';
    if (/thesis|dissertation|学位论文|硕士论文|博士论文/i.test(blob)) type = 'thesis';
    else if (/conference|proceedings|workshop|symposium|congress|会议|研讨会|论文集|\bCHI\b|\bCSCW\b|\bUIST\b|\bNEURIPS\b|\bNIPS\b|\bICML\b|\bACL\b|\bEMNLP\b|\bAAAI\b|\bIJCAI\b|\bSIGIR\b|\bKDD\b|\bWSDM\b|\bRECSYS\b|\bLAK\b|\bAIED\b|\bEDM\b/i.test(blob)) type = 'conference';
    else if (p.arxivId || /arxiv|preprint|bioarxiv|medrxiv|ssrn|research square/i.test(blob)) type = 'preprint';
    counts[type] += 1;
  }
  return {
    heuristic: true,
    note: '按题名、来源字段与 arXiv 编号启发式分类，仅用于审计描述，不改变证据结论。',
    total: papers.length,
    counts: INPUT_TYPE_ORDER.map((type) => ({ type, label: INPUT_TYPE_LABELS[type], count: counts[type] })),
  };
}

function inputTypesText(inputTypes) {
  if (!inputTypes?.counts?.length) return '未分类（启发式）';
  return `${inputTypes.counts.map((c) => `${c.label || c.type} ${c.count}`).join(' · ')}（启发式，不改变证据结论）`;
}

export async function computeAnalysisHash(task) {
  return computeInputHash({ ...task, selectedGapIds: [], includedTopicIds: [] }, []);
}

export function modelSummary(calls = []) {
  const map = {};
  for (const c of calls) {
    if (!c?.model || c.model === 'mock') continue;
    const purpose = c.purpose || 'other';
    if (!map[purpose]) map[purpose] = [];
    if (!map[purpose].includes(c.model)) map[purpose].push(c.model);
  }
  return map;
}

export async function computeInputHash(task, includedTopicIds = []) {
  const canonical = {
    field: task.field || '',
    goal: task.goal || '',
    papers: task.papers
      .filter((p) => p.parseStatus !== 'failed')
      .map((p) => ({
        id: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        venue: p.venue,
        doi: p.doi || '',
        abstract: p.abstract || '',
        fields: p.fields || {},
      })),
    selectedGapIds: [...(task.selectedGapIds || [])].sort(),
    includedTopicIds: [...includedTopicIds].sort(),
    mode: task.mode,
  };
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function compactPaper(p) {
  return {
    id: p.id, title: p.title, authors: p.authors, year: p.year, venue: p.venue,
    doi: p.doi || '', arxivId: p.arxivId || '', sourceType: p.sourceType, lang: p.lang,
    abstract: String(p.abstract || '').slice(0, 600),
  };
}

function citation(p) {
  const author = p.authors && p.authors !== '未报告' ? p.authors : '作者未报告';
  const year = p.year && p.year !== '未报告' ? p.year : '年份未报告';
  const venue = p.venue && p.venue !== '未报告' ? p.venue : '来源未报告';
  const trimEndPeriod = (text) => String(text).replace(/[.。]+$/, '');
  let s = `${trimEndPeriod(author)}. ${trimEndPeriod(p.title)}. ${venue}, ${year}.`;
  if (p.doi) s += ` DOI: ${p.doi}`;
  else if (p.arxivId) s += ` arXiv: ${p.arxivId} (https://arxiv.org/abs/${p.arxivId})`;
  return s;
}

function mdCell(value) {
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function confidenceLabel(c) {
  return c === 'high' ? '高' : c === 'medium' ? '中' : '低';
}

function claimLabel(c) {
  return c === 'inference' ? 'AI 推断' : '事实';
}

export async function buildNormalReport(task, { includedTopicIds = [], inputHash = '' } = {}) {
  const gaps = (task.gaps || []).filter((g) => Array.isArray(g.evidence) && g.evidence.length
    && g.evidence.every((e) => e.verified));
  if (!gaps.length) throw new AppError(409, 'NO_VERIFIED_GAPS', '没有通过证据校验的缺口，无法生成缺口报告。');
  const included = new Set(includedTopicIds);
  const topics = (task.topics || []).filter((t) => included.has(t.id));
  if (!topics.length) throw new AppError(409, 'NO_TOPICS_INCLUDED', '请至少纳入 1 个候选选题后再生成报告。');
  const paperMap = new Map(task.papers.map((p) => [p.id, p]));
  const refIds = new Set();
  for (const g of gaps) for (const e of g.evidence) if (paperMap.has(e.paperId)) refIds.add(e.paperId);
  for (const t of topics) for (const id of t.supportPaperIds || []) if (paperMap.has(id)) refIds.add(id);
  const refs = [...refIds].map((id) => compactPaper(paperMap.get(id))).filter(Boolean);
  const meta = task.reportMeta || {};
  const calls = task.modelCalls || [];
  const tokensIn = calls.reduce((n, c) => n + Number(c.tokensIn || 0), 0);
  const tokensOut = calls.reduce((n, c) => n + Number(c.tokensOut || 0), 0);
  const cost = calls.reduce((n, c) => n + Number(c.costEstimate || 0), 0);
  const durationMs = calls.reduce((n, c) => n + Number(c.durationMs || 0), 0);
  const analysis = task.analysisInfo || null;
  const warnings = analysis?.warnings || [];
  const modelsUsed = modelSummary(calls);
  const callDetails = calls.map((c) => ({
    purpose: c.purpose || 'other',
    model: c.model || 'unknown',
    maxTokens: c.maxTokens ?? null,
    initialMaxTokens: c.initialMaxTokens ?? null,
    tokenExpanded: Boolean(c.tokenExpanded),
    finishReason: c.finishReason || null,
    reasoningTokens: Number(c.reasoningTokens || 0),
    status: c.status || 'ok',
    paperId: c.paperId || null,
  }));
  const tokenExpansionWarnings = [...new Set(calls.flatMap((c) => c.warnings || []))];
  const sourceCounts = {};
  const usable = task.papers.filter((p) => p.parseStatus !== 'failed');
  for (const p of usable) sourceCounts[p.sourceType] = (sourceCounts[p.sourceType] || 0) + 1;
  const years = usable.map((p) => String(p.year || '').match(/\b(19|20)\d{2}\b/)?.[0]).filter(Boolean).sort();
  const zh = usable.filter((p) => p.lang === 'zh').length;
  const verifiedEvidence = gaps.reduce((n, g) => n + g.evidence.length, 0);
  return {
    kind: 'normal',
    id: meta.reportId || `r_${Date.now().toString(36)}`,
    createdAt: meta.createdAt || new Date().toISOString(),
    task: { field: task.field || '未填写', goal: task.goal, mode: task.mode },
    gaps: gaps.map((g) => ({
      ...g,
      typeLabel: g.typeLabel || g.type,
      evidence: g.evidence.map((e) => ({ ...e, location: evidenceLocationLabel(e) })),
    })),
    topics,
    refs,
    audit: {
      paperCount: usable.length,
      sources: Object.entries(sourceCounts).map(([k, v]) => `${SOURCE_LABELS[k] || k} ${v}`).join(' · '),
      sourceTypes: { ...sourceCounts },
      inputTypes: classifyInputTypes(usable),
      years: years.length ? `${years[0]}–${years[years.length - 1]}` : '未报告',
      languages: `${zh} 中 / ${usable.length - zh} 英`,
      framework: 'GapTaxonomy v1.0',
      model: meta.model || 'mock',
      prompt: `${PROMPT_VERSIONS.gaps} / ${PROMPT_VERSIONS.topics}`,
      params: meta.params || { temperature: 0.2, maxTokens: 24000 },
      inputVersion: task.inputVersion,
      reviewMode: task.mode === 'review',
      reviewedGaps: (task.reviewedGapIds || []).length,
      reviewedTopics: (task.reviewedTopicIds || []).filter((id) => includedTopicIds.includes(id)).length,
      inputHash: inputHash || await computeInputHash(task, includedTopicIds),
      verifiedGaps: gaps.length,
      checkedGaps: Number(task.gapStats?.checkedGaps || gaps.length),
      verifiedEvidence,
      tokensIn,
      tokensOut,
      costEstimate: Number(cost.toFixed(6)),
      durationMs,
      modelsUsed,
      callDetails,
      tokenExpansionWarnings,
      warnings,
      omittedPapers: Number(analysis?.omittedPapers || 0),
      extractionTruncatedPapers: Number(analysis?.extractionTruncatedPapers || 0),
      analysis: analysis ? {
        inputHash: analysis.inputHash,
        previousInputHash: analysis.previousInputHash,
        sameInput: Boolean(analysis.sameInput),
        at: analysis.at,
      } : null,
      topicClaimTypes: {
        inference: topics.filter((t) => (t.claimType || 'inference') === 'inference').length,
      },
      mode: meta.mode || 'mock',
    },
    disclaimer: DISCLAIMER,
  };
}

export function renderNormalMarkdown(r) {
  const lines = [];
  const paperTitle = (id) => r.refs.find((p) => p.id === id)?.title || id;
  lines.push('# 研究缺口与选题报告');
  lines.push('');
  lines.push(`> 生成时间：${r.createdAt} ｜ 方向：${r.task.field} ｜ 目标：${r.task.goal} ｜ 模式：${r.task.mode === 'fast' ? '快速' : '审阅'}`);
  lines.push('> 产品标识：MVP-R1');
  lines.push('');
  lines.push(`> ${r.disclaimer}`);
  lines.push('');
  lines.push('## 一、速读摘要');
  lines.push('');
  lines.push(`纳入 ${r.audit.paperCount} 篇文献；识别 ${r.gaps.length} 条研究缺口；生成 ${r.topics.length} 个候选选题。`);
  lines.push('');
  r.gaps.slice(0, 3).forEach((g, i) => lines.push(`- Top${i + 1} [${g.typeLabel}] ${g.description || g.title}`));
  lines.push('');
  lines.push('候选选题（均为 AI 生成的候选建议，需人工验证）：');
  r.topics.forEach((t, i) => lines.push(`- 选题 ${i + 1}：${t.title}`));
  lines.push('');
  lines.push('## 二、研究缺口清单');
  lines.push('');
  r.gaps.forEach((g, i) => {
    lines.push(`### G-${String(i + 1).padStart(2, '0')} ${g.title}`);
    lines.push('');
    lines.push(`- 类型：${g.typeLabel} ｜ 置信度：${confidenceLabel(g.confidence)} ｜ 性质：${claimLabel(g.claimType)}`);
    lines.push(`- 描述：${g.description}`);
    lines.push(`- 置信度依据：${g.confidenceReason}`);
    for (const e of g.evidence) {
      lines.push(`- 证据：“${e.quote}” — ${paperTitle(e.paperId)}（${e.location}；已校验）`);
    }
    lines.push('');
  });
  lines.push('## 三、候选选题');
  lines.push('');
  r.topics.forEach((t, i) => {
    lines.push(`### 选题 ${i + 1}：${t.title}`);
    lines.push('');
    lines.push(`- 研究问题：${t.researchQuestion}`);
    lines.push(`- 创新点：${t.innovation}`);
    lines.push(`- 可行性：数据 ${t.feasibility?.data || '待评估'}；方法 ${t.feasibility?.method || '待评估'}；周期 ${t.feasibility?.duration || '待评估'}`);
    lines.push(`- 主要风险：${t.risks}`);
    const gapTitles = (t.gapIds || []).map((id) => r.gaps.find((g) => g.id === id)?.title).filter(Boolean);
    lines.push(`- 支撑缺口：${gapTitles.join('；') || '—'}`);
    lines.push(`- 支撑文献：${(t.supportPaperIds || []).map(paperTitle).join('；') || '—'}`);
    lines.push(`- 性质：${t.claimType === 'inference' ? 'AI 推断' : (t.claimType || 'AI 推断')}；AI 生成的候选选题，需人工判断与导师讨论。`);
    lines.push('');
  });
  lines.push('## 四、证据附录');
  lines.push('');
  lines.push('| 缺口 | 证据原文 | 文献 | 位置 | 校验 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const g of r.gaps) {
    for (const e of g.evidence) {
      lines.push(`| ${mdCell(g.title)} | “${mdCell(e.quote)}” | ${mdCell(paperTitle(e.paperId))} | ${mdCell(e.location)} | 已验证（${mdCell(e.verificationMethod || '逐字匹配')}） |`);
    }
  }
  lines.push('');
  lines.push('## 五、审计信息');
  lines.push('');
  lines.push(`- 纳入文献：${r.audit.paperCount} 篇`);
  lines.push(`- 来源构成：${r.audit.sources}`);
  lines.push(`- 文献类型（启发式）：${inputTypesText(r.audit.inputTypes)}`);
  lines.push(`- 年份覆盖：${r.audit.years}`);
  lines.push(`- 语言构成：${r.audit.languages}`);
  lines.push(`- 分析框架：${r.audit.framework}`);
  lines.push(`- 模型 / 提示词：${r.audit.model} / ${r.audit.prompt}`);
  lines.push(`- 各步骤实际模型：${JSON.stringify(r.audit.modelsUsed || {})}`);
  for (const c of r.audit.callDetails || []) {
    lines.push(`  - 调用 ${c.purpose}${c.paperId ? `（${c.paperId}）` : ''}：模型 ${c.model}；max_tokens ${c.maxTokens ?? '—'}；finish_reason ${c.finishReason || '—'}；reasoning ${c.reasoningTokens || 0}；状态 ${c.status}`);
  }
  if ((r.audit.tokenExpansionWarnings || []).length) {
    lines.push(`- Token 自动扩容警告：${r.audit.tokenExpansionWarnings.join('；')}`);
  }
  lines.push(`- 运行模式：${r.audit.mode}`);
  lines.push(`- 输入版本：v${r.audit.inputVersion ?? '—'}`);
  lines.push(`- 参数：${JSON.stringify(r.audit.params || {})}`);
  if (r.audit.reviewMode) lines.push(`- 审阅确认：缺口 ${r.audit.reviewedGaps}/${r.gaps.length} 条；纳入报告选题 ${r.audit.reviewedTopics}/${r.topics.length} 个`);
  lines.push(`- 选题性质：AI 推断 ${r.audit.topicClaimTypes?.inference ?? r.topics.length} 个`);
  lines.push(`- 通过证据校验的缺口：${r.audit.verifiedGaps} 条（候选 ${r.audit.checkedGaps} 条；证据 ${r.audit.verifiedEvidence} 条）`);
  lines.push(`- Token：输入 ${r.audit.tokensIn} / 输出 ${r.audit.tokensOut}；费用估算 ¥${r.audit.costEstimate}；模型调用累计耗时 ${((r.audit.durationMs || 0) / 1000).toFixed(1)}s`);
  if (r.audit.analysis) {
    lines.push(`- 分析输入哈希：${r.audit.analysis.inputHash}；上一版：${r.audit.analysis.previousInputHash || '—'}`);
    lines.push(r.audit.analysis.sameInput
      ? '- 同输入重跑：是。模型输出具有非确定性，结果可能有差异；请以证据逐条核对。'
      : '- 同输入重跑：否（输入与上一版不同或为首次分析）。');
  }
  if ((r.audit.warnings || []).length) {
    lines.push(`- 上下文/截断警告：${r.audit.warnings.join('；')}`);
    lines.push(`- 未纳入上下文文献：${r.audit.omittedPapers} 篇；超过抽取窗口：${r.audit.extractionTruncatedPapers} 篇`);
  } else {
    lines.push('- 上下文/截断警告：无');
  }
  lines.push(`- 输入哈希：${r.audit.inputHash}`);
  lines.push(`- 生成时间：${r.createdAt}`);
  lines.push('');
  lines.push('## 六、参考文献');
  lines.push('');
  r.refs.forEach((p, i) => lines.push(`${i + 1}. ${citation(p)}`));
  lines.push('');
  lines.push(`> 免责声明：${r.disclaimer}`);
  return lines.join('\n');
}

export function renderInsufficientMarkdown(r) {
  const lines = [];
  const paperTitle = (id) => r.papers.find((p) => p.id === id)?.title || id;
  lines.push('# 证据不足分析报告');
  lines.push('');
  lines.push(`> 生成时间：${r.createdAt} ｜ 方向：${r.task.field} ｜ 目标：${r.task.goal} ｜ 产品标识：MVP-R1`);
  lines.push('');
  lines.push('> **本报告不含经验证的研究缺口结论。** 以下内容是文献重合度、共通主题、输入覆盖观察与检索建议；所有内容均为「非缺口结论/待验证」，用于指导补充文献，不能直接作为开题依据。');
  lines.push('');
  lines.push('## 一、为什么没有缺口结论');
  lines.push('');
  lines.push(r.reason);
  lines.push('');
  lines.push('统计：纳入文献 ' + r.audit.paperCount + ' 篇；通过证据校验的缺口 0 条（候选 ' + r.audit.checkedGaps + ' 条）。以上为「非缺口结论/待验证」。');
  lines.push('');
  lines.push('## 二、文献重合度（非缺口结论/待验证）');
  lines.push('');
  lines.push('重合度基于题目、摘要、方法与结论的文本相似度计算，仅用于判断文献之间的重叠，不代表质量或创新性。');
  lines.push('');
  lines.push(`| 文献 | ${r.papers.map((_, i) => `P${i + 1}`).join(' | ')} |`);
  lines.push(`| --- | ${r.papers.map(() => '---').join(' | ')} |`);
  r.matrix.forEach((row, i) => {
    lines.push(`| P${i + 1} ${mdCell(r.papers[i].title)} | ${row.map((v, j) => (i === j ? '—' : `${v}%`)).join(' | ')} |`);
  });
  lines.push('');
  r.topPairs.forEach((p, i) => {
    lines.push(`- Top${i + 1}（${p.score}%）：${p.left} ↔ ${p.right}（待验证）`);
  });
  lines.push('');
  lines.push('## 三、共通主题（非缺口结论/待验证）');
  lines.push('');
  for (const t of r.themes) {
    lines.push(`### ${t.name}（${t.paperIds.length} 篇；待验证）`);
    lines.push('');
    lines.push(`- 文献：${t.paperIds.map(paperTitle).join('；')}`);
    lines.push(`- 共通要素：${t.elements.join('、')}`);
    lines.push(`- 说明：${t.note}`);
    lines.push('');
  }
  lines.push('## 四、输入覆盖观察（非缺口结论/待验证）');
  lines.push('');
  lines.push('| 维度 | 当前输入 | 说明 |');
  lines.push('| --- | --- | --- |');
  for (const c of r.coverage) lines.push(`| ${mdCell(c.label)} | ${mdCell(c.value)} | ${mdCell(c.note)} |`);
  lines.push('');
  lines.push('## 五、建议补充的论文方向（非缺口结论/待验证）');
  lines.push('');
  lines.push('以下为检索建议，不是研究缺口结论；补充文献后重新运行分析，再由逐字证据决定是否成立。');
  lines.push('');
  lines.push('| 优先级 | 方向 | 检索式示例 | 期望论文类型 | 为什么 | 标注 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const d of r.directions) {
    lines.push(`| ${mdCell(d.priority)} | ${mdCell(d.direction)} | \`${mdCell(d.query)}\` | ${mdCell(d.expected)} | ${mdCell(d.why)} | 待验证/非缺口结论 |`);
  }
  lines.push('');
  lines.push('## 六、审计信息');
  lines.push('');
  lines.push(`- 纳入文献：${r.audit.paperCount} 篇`);
  lines.push(`- 通过证据校验的缺口：${r.audit.verifiedGaps} 条（候选 ${r.audit.checkedGaps} 条；被拒证据 ${r.audit.rejectedEvidence} 条；被拒缺口 ${r.audit.rejectedGaps} 条）`);
  lines.push(`- 来源构成：${r.audit.sources}`);
  lines.push(`- 文献类型（启发式）：${inputTypesText(r.audit.inputTypes)}`);
  lines.push(`- 年份覆盖：${r.audit.years}`);
  lines.push(`- 语言构成：${r.audit.languages}`);
  lines.push(`- 分析框架：${r.audit.framework}`);
  lines.push(`- 模型 / 提示词：${r.audit.model} / ${r.audit.prompt}`);
  lines.push(`- 各步骤实际模型：${JSON.stringify(r.audit.modelsUsed || {})}`);
  for (const c of r.audit.callDetails || []) {
    lines.push(`  - 调用 ${c.purpose}${c.paperId ? `（${c.paperId}）` : ''}：模型 ${c.model}；max_tokens ${c.maxTokens ?? '—'}；finish_reason ${c.finishReason || '—'}；reasoning ${c.reasoningTokens || 0}；状态 ${c.status}`);
  }
  if ((r.audit.tokenExpansionWarnings || []).length) {
    lines.push(`- Token 自动扩容警告：${r.audit.tokenExpansionWarnings.join('；')}`);
  }
  lines.push(`- 输入版本：v${r.audit.inputVersion ?? '—'}；参数：${JSON.stringify(r.audit.params || {})}`);
  lines.push(`- Token：输入 ${r.audit.tokensIn ?? 0} / 输出 ${r.audit.tokensOut ?? 0}；费用估算 ¥${r.audit.costEstimate ?? 0}；模型调用累计耗时 ${((r.audit.durationMs || 0) / 1000).toFixed(1)}s`);
  if (r.audit.analysis) {
    lines.push(`- 分析输入哈希：${r.audit.analysis.inputHash}；上一版：${r.audit.analysis.previousInputHash || '—'}`);
    lines.push(r.audit.analysis.sameInput
      ? '- 同输入重跑：是。模型输出具有非确定性，结果可能有差异；请以证据逐条核对。'
      : '- 同输入重跑：否（输入与上一版不同或为首次分析）。');
  }
  if ((r.audit.warnings || []).length) {
    lines.push(`- 上下文/截断警告：${r.audit.warnings.join('；')}`);
    lines.push(`- 未纳入上下文文献：${r.audit.omittedPapers ?? 0} 篇；超过抽取窗口：${r.audit.extractionTruncatedPapers ?? 0} 篇`);
  } else {
    lines.push('- 上下文/截断警告：无');
  }
  lines.push(`- 输入哈希：${r.audit.inputHash}`);
  lines.push(`- 生成时间：${r.createdAt}`);
  lines.push('');
  lines.push('## 七、参考文献');
  lines.push('');
  r.papers.forEach((p, i) => lines.push(`${i + 1}. ${citation(p)}`));
  lines.push('');
  lines.push('> 免责声明：本报告为描述性分析与检索建议，不构成研究缺口、选题或学术结论；所有方向均为「非缺口结论/待验证」。');
  return lines.join('\n');
}

export function renderReportMarkdown(report) {
  return report.kind === 'insufficient'
    ? renderInsufficientMarkdown(report)
    : renderNormalMarkdown(report);
}

export { DISCLAIMER, SOURCE_LABELS, citation };
