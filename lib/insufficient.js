// Descriptive report for 0 verified gaps. Never turns observations into gap conclusions.
import { modelSummary, classifyInputTypes } from './report.js';

const STOP_EN = new Set(('the a an and or but if then than that this these those of in on at to for from by with without into over under about across after before between among during through is are was were be been being has have had do does did not no can may might could should would will its their our your his her they them we you it as such also more most less least very much many few all both each other others only same so because while when where what which who whom whose how why there here their ours').split(' '));
const STOP_ZH = new Set(['研究', '文献', '方法', '结果', '分析', '我们', '他们', '以及', '一个', '可以', '通过', '进行', '本文', '作者', '问题', '相关', '不同', '影响', '使用', '表明', '发现', '指出', '存在', '具有', '没有', '这些', '那些', '其中', '对于', '由于', '因此', '但是', '并且', '或者', '如果', '已经', '目前', '当前', '主要', '基于', '一种', '方面', '情况', '过程', '内容', '方式', '研究方', '究方法']);

function tokenize(text) {
  const s = String(text || '').normalize('NFKC').toLowerCase();
  const set = new Set();
  for (const m of s.matchAll(/[a-z][a-z-]{2,}/g)) {
    const w = m[0].replace(/-$/, '');
    if (!STOP_EN.has(w) && !/^\d+$/.test(w)) set.add(w);
  }
  for (const chunk of s.match(/[一-鿿]+/g) || []) {
    for (let i = 0; i < chunk.length - 1; i += 1) {
      const bg = chunk.slice(i, i + 2);
      if (!STOP_ZH.has(bg)) set.add(bg);
    }
  }
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function profile(paper) {
  const f = paper.fields || {};
  return {
    title: tokenize(paper.title),
    abstract: tokenize(paper.abstract),
    method: tokenize(f.method || ''),
    conclusion: tokenize(f.conclusion || ''),
  };
}

function similarity(a, b) {
  if (!a || !b) return 0;
  const score = (3 * jaccard(a.title, b.title) + 2 * jaccard(a.abstract, b.abstract)
    + jaccard(a.method, b.method) + jaccard(a.conclusion, b.conclusion)) / 7;
  return Math.max(0, Math.min(100, Math.round(score * 1000) / 10));
}

export function computeOverlap(papers) {
  const profiles = papers.map(profile);
  const matrix = papers.map((_, i) => papers.map((__, j) => {
    if (i === j) return 100;
    const a = profiles[i];
    const b = profiles[j];
    if (String(papers[i].title || '').trim().toLowerCase() === String(papers[j].title || '').trim().toLowerCase()) return 100;
    return similarity(a, b);
  }));
  const pairs = [];
  for (let i = 0; i < papers.length; i += 1) {
    for (let j = i + 1; j < papers.length; j += 1) {
      pairs.push({ i, j, score: matrix[i][j], left: papers[i].title, right: papers[j].title });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
  return { matrix, topPairs: pairs.slice(0, 3) };
}

const THEME_RULES = [
  { name: 'AI 辅助写作的效果与证据', re: /generative ai|large language|llm|人工智能|生成式|大模型/i, elements: ['学术写作', '生成式 AI', '效果评估'] },
  { name: '工具使用与研究工作流', re: /workflow|tool|assistant|literature review|工作流|工具|文献综述/i, elements: ['研究工作流', '工具使用', '文献综述'] },
  { name: '信任、规范与导师视角', re: /trust|integrity|policy|guideline|supervis|instructor|信任|诚信|规范|政策|导师|制度/i, elements: ['信任校准', '导师规范', '学术诚信'] },
  { name: '方法设计与纵向证据', re: /longitudinal|method|design|survey|experiment|纵向|横断面|方法|设计|问卷|实验/i, elements: ['研究设计', '纵向证据', '测量方式'] },
  { name: '过程数据与可复现性', re: /data|dataset|logs|process|replication|数据|日志|过程|复现/i, elements: ['过程数据', '数据集', '可复现性'] },
];

function paperBlob(p) {
  const f = p.fields || {};
  return [p.title, p.abstract, f.researchQuestion, f.method, f.conclusion, f.limitation].filter(Boolean).join(' ');
}

export function buildThemes(papers) {
  const themes = [];
  for (const rule of THEME_RULES) {
    const ids = papers.filter((p) => rule.re.test(paperBlob(p))).map((p) => p.id);
    if (ids.length >= 2) {
      themes.push({
        name: rule.name,
        paperIds: ids,
        elements: rule.elements,
        note: `${ids.length} 篇文献共享该主题；这是描述性共性，不代表研究缺口，需人工验证。`,
      });
    }
    if (themes.length >= 4) break;
  }
  if (themes.length < 2) {
    const tokenSets = papers.map((p) => ({ id: p.id, tokens: tokenize(paperBlob(p)) }));
    const df = new Map();
    for (const { tokens } of tokenSets) for (const t of tokens) df.set(t, (df.get(t) || 0) + 1);
    const shared = [...df.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
    for (const [term] of shared) {
      const ids = tokenSets.filter((x) => x.tokens.has(term)).map((x) => x.id);
      if (ids.length >= 2 && !themes.some((t) => t.name.includes(term))) {
        themes.push({
          name: `共享术语「${term}」`,
          paperIds: ids,
          elements: shared.map(([t]) => t).slice(0, 3),
          note: `${ids.length} 篇文献共享该术语；仅为描述性统计，不代表研究缺口。`,
        });
      }
      if (themes.length >= 4) break;
    }
  }
  if (!themes.length) {
    themes.push({
      name: '输入文献主题分散',
      paperIds: papers.map((p) => p.id),
      elements: ['未检出稳定共享术语'],
      note: '未检出稳定的共享主题；该观察不代表研究缺口，建议补充文献后再判断。',
    });
  }
  return themes;
}

function detectDesigns(papers) {
  const rules = [
    ['系统综述/综述', /systematic review|scoping review|literature review|综述|元分析|meta-analysis/i],
    ['纵向追踪', /longitudinal|panel|追踪|纵向/i],
    ['横断面/问卷', /cross-sectional|survey|questionnaire|横断面|问卷/i],
    ['实验/准实验', /experiment|quasi-experiment|randomi[sz]ed|实验|准实验/i],
    ['访谈/质性', /interview|qualitative|focus group|访谈|质性/i],
    ['现场研究', /field study|ethnograph|现场研究|田野/i],
    ['基准/评测', /benchmark|evaluation|基准|评测/i],
  ];
  const counts = {};
  for (const p of papers) {
    const blob = paperBlob(p);
    for (const [label, re] of rules) {
      if (re.test(blob)) counts[label] = (counts[label] || 0) + 1;
    }
  }
  return Object.entries(counts).map(([k, v]) => `${k} ${v} 篇`);
}

export function buildCoverage(papers) {
  const sourceLabels = { pdf: 'PDF', doi: 'DOI/链接', paste: '粘贴', web: '联网补充', demo: '示例' };
  const counts = {};
  for (const p of papers) counts[p.sourceType] = (counts[p.sourceType] || 0) + 1;
  const years = papers.map((p) => String(p.year || '').match(/\b(19|20)\d{2}\b/)?.[0]).filter(Boolean).sort();
  const zh = papers.filter((p) => p.lang === 'zh').length;
  const designs = detectDesigns(papers);
  const withAbstract = papers.filter((p) => String(p.abstract || '').trim().length >= 50).length;
  return [
    { label: '研究设计', value: designs.length ? designs.join(' · ') : '未检出可归类的研究设计', note: '基于摘要/方法字段的关键词统计，不代表质量或缺口结论。' },
    { label: '语言/语境', value: `${zh} 中 / ${papers.length - zh} 英`, note: '描述性统计；语言分布不均不等于研究缺口。' },
    { label: '年份覆盖', value: years.length ? `${years[0]}–${years[years.length - 1]}（${years.length} 个年份）` : '未报告', note: '时间跨度有限，不能据此判断趋势。' },
    { label: '来源构成', value: Object.entries(counts).map(([k, v]) => `${sourceLabels[k] || k} ${v}`).join(' · '), note: '来源类型影响可比性；需人工核对。' },
    { label: '摘要可用性', value: `${withAbstract}/${papers.length} 篇有可用摘要`, note: '摘要缺失会限制缺口判断，建议补充全文或摘要。' },
  ];
}

function cleanQueryPart(s) {
  return String(s || '').replace(/["“”\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function buildDirections({ task, papers, themes }) {
  const topic = cleanQueryPart(task.field || (themes[0] && themes[0].name.replace(/^共享术语「|」$/g, '')) || 'research topic');
  const blob = papers.map(paperBlob).join(' ');
  const has = (re) => re.test(blob);
  const pool = [];
  if (!has(/longitudinal|panel|追踪|纵向/i)) {
    pool.push({ direction: '纵向追踪研究', priority: '高', query: `"longitudinal" AND "${topic}" AND ("writing" OR "learning")`, expected: '12 个月以上追踪、过程日志或面板数据', why: '当前文献以横断面/一次性研究为主，缺少时间维度证据。' });
  }
  const zh = papers.filter((p) => p.lang === 'zh').length;
  if (zh < papers.length / 2) {
    pool.push({ direction: '非英语母语 / 中文语境', priority: '高', query: `"Chinese" AND "graduate students" AND "${topic}"`, expected: '中文语境实证、访谈或准实验', why: '当前中文语境文献偏少，跨语境可比性不足。' });
  }
  if (!has(/process data|revision|logs|dataset|replication|过程数据|日志|数据集|复现/i)) {
    pool.push({ direction: '写作/研究过程数据', priority: '中', query: `"process data" AND ("revision logs" OR "dataset") AND "${topic}"`, expected: '日志/版本轨迹、可共享数据集', why: '当前缺少过程级数据与可复现材料。' });
  }
  if (!has(/guideline|policy|supervis|instructor|规范|政策|导师|制度/i)) {
    pool.push({ direction: '导师与制度视角', priority: '中', query: `"supervisor" AND "policy" AND "${topic}"`, expected: '访谈/政策分析/德尔菲研究', why: '当前缺少导师规范与制度层面的实证。' });
  }
  if (!has(/mixed|conflict|inconsistent|冲突|矛盾|不一致/i)) {
    pool.push({ direction: '结论一致性与重复研究', priority: '中', query: `"replication" AND "measurement" AND "${topic}"`, expected: '重复实验/测量一致性研究', why: '现有结论缺少可比测量与重复验证。' });
  }
  pool.push({ direction: '系统综述 / 范围综述', priority: '中', query: `"systematic review" AND "${topic}"`, expected: '系统综述、范围综述或元分析', why: '用综述整合分散证据，再判断缺口是否存在。' });
  const dedup = [];
  const seen = new Set();
  for (const d of pool) {
    if (seen.has(d.direction)) continue;
    seen.add(d.direction);
    dedup.push({ ...d, status: '待验证' });
    if (dedup.length >= 5) break;
  }
  while (dedup.length < 3) {
    dedup.push({ direction: `补充方向 ${dedup.length + 1}`, priority: '中', query: `"${topic}" AND "research gap"`, expected: '与当前输入不同的研究设计或语境', why: '当前输入不足以判断缺口，需要扩大检索范围。', status: '待验证' });
  }
  return dedup;
}

export function buildInsufficientReport({ task, papers, gapStats = {}, model = '', promptVersion = '', inputHash = '' }) {
  const usable = papers.filter((p) => p.parseStatus !== 'failed');
  const { matrix, topPairs } = computeOverlap(usable);
  const themes = buildThemes(usable);
  const coverage = buildCoverage(usable);
  const directions = buildDirections({ task, papers: usable, themes });
  const checked = Number(gapStats.checkedGaps || 0);
  const reason = gapStats.reason
    || (checked > 0
      ? `本轮共生成 ${checked} 条候选缺口，0 条通过逐字证据校验，系统按证据红线拒绝输出缺口结论。`
      : '本轮未产出可逐字核验的候选缺口；按证据红线不输出缺口结论。');
  const sourceLabels = { pdf: 'PDF', doi: 'DOI/链接', paste: '粘贴', web: '联网补充', demo: '示例' };
  const counts = {};
  for (const p of usable) counts[p.sourceType] = (counts[p.sourceType] || 0) + 1;
  const years = usable.map((p) => String(p.year || '').match(/\b(19|20)\d{2}\b/)?.[0]).filter(Boolean).sort();
  const zh = usable.filter((p) => p.lang === 'zh').length;
  const calls = task.modelCalls || [];
  const tokensIn = calls.reduce((n, c) => n + Number(c.tokensIn || 0), 0);
  const tokensOut = calls.reduce((n, c) => n + Number(c.tokensOut || 0), 0);
  const costEstimate = Number(calls.reduce((n, c) => n + Number(c.costEstimate || 0), 0).toFixed(6));
  const durationMs = calls.reduce((n, c) => n + Number(c.durationMs || 0), 0);
  const analysis = task.analysisInfo || null;
  const warnings = analysis?.warnings || [];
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
  return {
    kind: 'insufficient',
    id: `ir_${Date.now().toString(36)}`,
    createdAt: new Date().toISOString(),
    nonConclusion: true,
    task: { field: task.field || '未填写', goal: task.goal, mode: task.mode },
    papers: usable.map((p) => ({
      id: p.id, title: p.title, authors: p.authors, year: p.year, venue: p.venue,
      doi: p.doi, arxivId: p.arxivId, sourceType: p.sourceType, lang: p.lang,
    })),
    matrix,
    topPairs,
    themes,
    coverage,
    directions,
    reason,
    audit: {
      paperCount: usable.length,
      sources: Object.entries(counts).map(([k, v]) => `${sourceLabels[k] || k} ${v}`).join(' · '),
      sourceTypes: { ...counts },
      inputTypes: classifyInputTypes(usable),
      years: years.length ? `${years[0]}–${years[years.length - 1]}` : '未报告',
      languages: `${zh} 中 / ${usable.length - zh} 英`,
      framework: 'GapTaxonomy v1.0',
      model: model || 'mock',
      prompt: promptVersion || 'insufficient-report-v0.1',
      params: { descriptiveOnly: true, minDirections: 3 },
      inputVersion: task.inputVersion,
      inputHash,
      verifiedGaps: 0,
      checkedGaps: checked,
      rejectedEvidence: Number(gapStats.rejectedEvidence || 0),
      rejectedGaps: Number(gapStats.rejectedGaps || 0),
      tokensIn,
      tokensOut,
      costEstimate,
      durationMs,
      modelsUsed: modelSummary(calls),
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
    },
    disclaimer: '本报告为描述性分析与检索建议，不构成研究缺口、选题或学术结论；所有方向均标注「非缺口结论/待验证」，请补充文献后重新分析，并逐条核对原文。',
  };
}
