// Deterministic Mock mode. It never invents metadata for a user PDF: mock gaps are
// derived only from verbatim sentences already present in the supplied text.
import { createEvidenceIndex, verifyEvidence } from './evidence.js';

function demoId(seed) {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `p_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const DEMO_PAPERS = [
  {
    seed: 'p1',
    title: 'Generative AI in Academic Writing: A Systematic Review',
    authors: 'Smith, J., & Lee, M.',
    year: '2023',
    venue: 'Review of Educational Research',
    lang: 'en',
    abstract: 'A systematic review of 78 studies on generative AI in academic writing. Existing studies remain fragmented across disciplines and lack a unified theoretical framework to explain how AI assistance shapes academic writing capability.',
    fields: {
      researchQuestion: 'How do generative AI tools affect academic writing outcomes and critical thinking?',
      method: 'Systematic review of 78 studies',
      conclusion: 'AI improves fluency and speed, but effects on critical thinking are mixed and discipline-dependent.',
      limitation: 'Fragmented across disciplines; lacks a unified theoretical framework; mostly short-term studies.',
    },
    pages: [
      { page: 1, text: 'Generative AI in Academic Writing: A Systematic Review\n\nAbstract\n\nA systematic review of 78 studies on generative AI in academic writing. Existing studies remain fragmented across disciplines and lack a unified theoretical framework to explain how AI assistance shapes academic writing capability.' },
      { page: 2, text: 'Most studies rely on cross-sectional surveys and short-term interventions, with little longitudinal tracking of writing ability. Findings on critical thinking remain mixed: some studies report gains, others report over-reliance.' },
      { page: 3, text: 'AI improves fluency and speed, but effects on critical thinking are mixed and discipline-dependent. Future research should examine how writing process data can be shared across studies.' },
    ],
  },
  {
    seed: 'p2',
    title: '生成式人工智能对研究生学术写作能力的影响',
    authors: '王蕾、陈明',
    year: '2024',
    venue: '《学位与研究生教育》',
    lang: 'zh',
    abstract: '采用准实验与问卷结合的方法，考察生成式 AI 对研究生写作能力的影响。现有研究多为单学科、短期观察。',
    fields: {
      researchQuestion: '生成式 AI 对研究生学术写作能力的影响机制是什么？',
      method: '准实验 + 问卷（N=326）',
      conclusion: 'AI 提升语言表达效率，但过度依赖可能削弱论证深度；AI 组论证深度显著低于对照组。',
      limitation: '单校样本、横断面设计，缺少纵向追踪；非英语母语语境数据不足。',
    },
    pages: [
      { page: 1, text: '生成式人工智能对研究生学术写作能力的影响\n\n摘要\n\n采用准实验与问卷结合的方法，考察生成式 AI 对研究生写作能力的影响。现有研究多为单学科、短期观察，尚缺乏跨学科的理论整合。' },
      { page: 2, text: '多数研究采用横断面问卷或单次准实验，缺少对写作能力变化的纵向追踪。' },
      { page: 3, text: '非英语母语研究生的写作过程数据仍然不足，中文语境下的实证研究尤为稀缺。本研究发现 AI 组论证深度显著低于对照组。' },
    ],
  },
  {
    seed: 'p3',
    title: 'Large Language Models for Literature Review Support: A Field Study',
    authors: 'Chen, R., Park, S., & Ito, K.',
    year: '2024',
    venue: 'CHI 2024',
    lang: 'en',
    abstract: 'A field study of LLM-assisted literature review in two graduate programs. LLMs reduce search time but rarely support synthesis or gap identification on their own.',
    fields: {
      researchQuestion: 'How do graduate students integrate LLMs into literature review work?',
      method: 'Field study with 24 graduate students over 8 weeks',
      conclusion: 'LLMs reduce search time but rarely support synthesis or gap identification on their own.',
      limitation: 'Small sample; no process-level log analysis; single institution.',
    },
    pages: [
      { page: 1, text: 'Large Language Models for Literature Review Support: A Field Study\n\nAbstract\n\nA field study of LLM-assisted literature review in two graduate programs. LLMs reduce search time but rarely support synthesis or gap identification on their own.' },
      { page: 2, text: 'We collected chat logs and revision histories, but few studies share such process data.' },
      { page: 3, text: 'Instructors lack actionable guidelines for integrating AI tools into thesis supervision. There is no agreed evaluation standard for AI-assisted research training.' },
    ],
  },
];

export function demoPaperSeeds() {
  return DEMO_PAPERS.map((d) => {
    const text = {
      sourceType: 'demo',
      pages: d.pages,
      sections: [],
      text: d.pages.map((p) => p.text).join('\n'),
    };
    return {
      paper: {
        id: demoId(d.seed),
        sourceType: 'demo',
        name: '',
        size: 0,
        doi: '',
        arxivId: '',
        title: d.title,
        authors: d.authors,
        year: d.year,
        venue: d.venue,
        abstract: d.abstract,
        lang: d.lang,
        parseStatus: 'parsed',
        fail: null,
        confidence: 'high',
        fields: { ...d.fields },
        fieldConfidence: { researchQuestion: 'high', method: 'high', conclusion: 'high', limitation: 'high' },
        fieldQuotes: [],
        confirmed: true,
        isDemo: true,
        mock: true,
        origin: 'demo',
        anomalies: [],
        textStats: { chars: text.text.length, pages: d.pages.length },
        addedAt: new Date().toISOString(),
      },
      text,
    };
  });
}

function allText(textModel) {
  if (Array.isArray(textModel.pages) && textModel.pages.length) {
    return textModel.pages.map((p) => p.text).join('\n');
  }
  if (Array.isArray(textModel.sections) && textModel.sections.length) {
    return textModel.sections.map((s) => s.text).join('\n');
  }
  return String(textModel.text || '');
}

function sentences(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  const parts = flat.match(/[^。！？!?.;；]+[。！？!?.;；]?/g) || [];
  return parts.map((s) => s.trim()).filter((s) => s.length >= 12 && s.length <= 520);
}

function firstMatching(sentencesList, re) {
  return sentencesList.find((s) => re.test(s)) || '';
}

export function mockExtract(paper, textModel) {
  const text = allText(textModel);
  const list = sentences(text);
  const rq = firstMatching(list, /\?|？|研究问题|旨在|探讨|考察|examine|investigat|research question|aim/i);
  const method = firstMatching(list, /method|sample|survey|experiment|interview|review|N\s*=|采用|方法|样本|问卷|实验|访谈|综述|准实验/i);
  const conclusion = firstMatching(list, /conclude|finding|show|suggest|indicate|发现|表明|结论|结果显示|显著/i);
  const limitation = firstMatching(list, /limitation|future research|future stud|lack|rarely|understud|scarce|little longitudinal|insufficient|不足|局限|缺乏|尚缺|有待|稀缺|较少|横断面|非英语母语/i);
  const fields = {
    researchQuestion: rq || '未报告',
    method: method || '未报告',
    conclusion: conclusion || '未报告',
    limitation: limitation || '未报告',
  };
  const found = Object.values(fields).filter((v) => v !== '未报告').length;
  const confidence = found >= 4 ? 'high' : found >= 2 ? 'medium' : 'low';
  let abstract = paper.abstract || '';
  if (!abstract && paper.sourceType === 'pdf') {
    abstract = text.replace(/\s+/g, ' ').trim().slice(0, 600);
  }
  return {
    title: paper.title || '未报告',
    authors: paper.authors || '未报告',
    year: paper.year || '未报告',
    venue: paper.venue || '未报告',
    abstract: abstract || '未报告',
    research_question: fields.researchQuestion,
    method: fields.method,
    conclusion: fields.conclusion,
    limitation: fields.limitation,
    confidence,
    quotes: [],
  };
}

const TYPE_RULES = [
  {
    type: 'theory', label: '理论缺口',
    re: /theor|framework|conceptual|construct|理论|框架|构念/,
  },
  {
    type: 'method', label: '方法缺口',
    re: /longitudinal|cross-sectional|one-shot|sample|method|design|survey|experiment|纵向|横断面|样本|方法|设计|追踪|准实验/,
  },
  {
    type: 'context', label: '情境缺口',
    re: /Chinese|non-English|EFL|WEIRD|context|culture|中文|语境|本土|非英语|文化/,
  },
  {
    type: 'data', label: '数据缺口',
    re: /dataset|data|logs|process data|共享数据|数据|日志|过程数据/,
  },
  {
    type: 'conflict', label: '结论冲突',
    re: /conflict|contrary|mixed|inconsistent|over-reliance|相反|冲突|矛盾|不一致|显著低于|混合/,
  },
  {
    type: 'practice', label: '实践空白',
    re: /guideline|policy|supervision|practice|instructor|standard|规范|政策|导师|实践|标准/,
  },
];

const CUE_RE = /limitation|future research|future stud|lack|rarely|understud|scarce|little longitudinal|insufficient|fragmented|no agreed|不足|局限|缺乏|尚缺|有待|稀缺|较少|横断面|非英语母语|few studies/i;

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** Derive mock gaps from verbatim sentences present in the papers' own text. */
export function mockGaps({ items, scenario = 'normal' }) {
  if (scenario === 'insufficient') {
    return { gaps: [], stats: { checkedGaps: 0, rejectedEvidence: 0, rejectedGaps: 0, reason: 'Mock 场景：模拟 0 条缺口。' } };
  }
  const candidates = [];
  const seen = new Set();
  for (const { paper, textModel } of items) {
    if (!textModel) continue;
    const index = createEvidenceIndex(textModel);
    for (const sentence of sentences(allText(textModel))) {
      if (!CUE_RE.test(sentence)) continue;
      const key = `${paper.id}:${sentence.slice(0, 80)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rule = TYPE_RULES.find((r) => r.re.test(sentence)) || TYPE_RULES[1];
      const located = verifyEvidence(index, sentence);
      if (!located.verified) continue;
      candidates.push({ paper, rule, sentence, located });
    }
  }
  const groups = new Map();
  for (const c of candidates) {
    if (!groups.has(c.rule.type)) groups.set(c.rule.type, []);
    groups.get(c.rule.type).push(c);
  }
  const gaps = [];
  for (const rule of TYPE_RULES) {
    const list = groups.get(rule.type);
    if (!list || !list.length) continue;
    const picked = [];
    const usedPapers = new Set();
    for (const c of list) {
      if (picked.length >= 2) break;
      if (usedPapers.has(c.paper.id) && list.some((x) => !usedPapers.has(x.paper.id))) continue;
      picked.push(c);
      usedPapers.add(c.paper.id);
    }
    const distinctPapers = new Set(picked.map((p) => p.paper.id));
    const isPractice = rule.type === 'practice';
    const confidence = isPractice ? 'low' : distinctPapers.size >= 2 ? 'high' : 'medium';
    const claimType = isPractice ? 'inference' : 'fact';
    const quoteSummary = truncate(picked[0].sentence, 70);
    gaps.push({
      type: rule.type,
      typeLabel: rule.label,
      title: `${rule.label}：${quoteSummary}`,
      description: `作者原文指出：${picked.map((p) => p.sentence).join('；')} 该表述可作为${rule.label}的线索，是否成立仍需结合更多文献核对。`,
      claimType,
      confidence,
      confidenceReason: isPractice
        ? '基于局限表述的推断，作者未直接将其作为研究缺口陈述。'
        : `${distinctPapers.size} 篇文献的原文明确陈述该空白，证据逐字可核验。`,
      evidence: picked.map((p) => ({
        paperId: p.paper.id,
        quote: p.located.quote,
        sourceType: p.located.sourceType,
        page: p.located.page,
        endPage: p.located.endPage,
        paragraph: p.located.paragraph,
        section: p.located.section,
        charStart: p.located.charStart,
        charEnd: p.located.charEnd,
        context: p.located.context,
        verified: true,
        verificationMethod: p.located.verificationMethod,
      })),
    });
  }
  let result = gaps;
  let checkedGaps = gaps.length;
  let mockReason = '';
  if (scenario === 'forged_quote' || scenario === 'evidence_fail') {
    const target = items[0]?.paper;
    if (target) {
      result = [{
        type: 'method',
        typeLabel: '方法缺口',
        title: '伪造引文缺口（应被证据校验丢弃）',
        description: 'Mock 注入：该缺口只包含一条原文中不存在的伪造引文，用于验证证据校验与“无证据不输出”规则。',
        claimType: 'inference',
        confidence: 'high',
        confidenceReason: 'Mock 注入的伪造证据，预期被逐字校验拒绝。',
        evidence: [{
          paperId: target.id,
          quote: '这段引文在原文中不存在：FORGED-QUOTE-DO-NOT-ACCEPT。',
          page: 1,
          paragraph: 1,
          verified: false,
        }],
      }, ...gaps];
      checkedGaps = gaps.length + 1;
      mockReason = 'Mock 场景：注入 1 条原文不存在的 quote，预期证据校验丢弃该证据并丢弃缺口。';
    }
  }
  if (scenario === 'single_gap') {
    result = gaps.filter((g) => g.confidence !== 'low').slice(0, 1);
  }
  return {
    gaps: result,
    stats: {
      checkedGaps,
      rejectedEvidence: 0,
      rejectedGaps: Math.max(0, gaps.length - result.length),
      reason: scenario === 'single_gap' ? 'Mock 场景：仅保留 1 条可选题缺口。' : mockReason,
    },
  };
}

function shortGap(g) {
  return truncate(g.title.replace(/^[^：:]+[：:]/, '').trim() || g.description, 28);
}

export function mockTopics({ gaps, papers }) {
  const usable = gaps.filter((g) => g.confidence !== 'low');
  if (!usable.length) return { topics: [] };
  const min = usable.length >= 2 ? 3 : 1;
  const max = usable.length >= 2 ? 5 : 3;
  const target = Math.min(max, Math.max(min, usable.length === 1 ? 2 : usable.length));
  const paperMap = new Map(papers.map((p) => [p.id, p]));
  const templates = [
    { suffix: '机制与边界条件研究', design: '混合方法（文本分析 + 小样本访谈）', duration: '8–12 个月' },
    { suffix: '多情境比较研究', design: '比较案例 + 准实验', duration: '6–10 个月' },
    { suffix: '可检验假设与测量改进', design: '量表开发 + 验证性分析', duration: '6–9 个月' },
    { suffix: '重复验证与证据一致性分析', design: '重复研究 + 元分析', duration: '4–8 个月' },
    { suffix: '面向实践规范的探索性研究', design: '德尔菲 + 政策文本分析', duration: '6–9 个月' },
  ];
  const topics = [];
  for (let i = 0; i < target; i += 1) {
    const g1 = usable[i % usable.length];
    const g2 = usable.length > 1 ? usable[(i + 1) % usable.length] : null;
    const gapIds = g2 && g2.id !== g1.id ? [g1.id, g2.id] : [g1.id];
    const support = [...new Set(gapIds.flatMap((id) => (gaps.find((g) => g.id === id)?.evidence || []).map((e) => e.paperId)))]
      .filter((id) => paperMap.has(id)).slice(0, 4);
    const t = templates[i % templates.length];
    const title = `${t.suffix}：${shortGap(g1)}（路径 ${i + 1}）`;
    topics.push({
      title: truncate(title, 120),
      researchQuestion: `在哪些条件与机制下，${shortGap(g1)}？如何用可核验的证据检验这一判断？`,
      innovation: '把文献中的局限表述转化为可检验的研究问题，并明确证据边界与替代解释。',
      feasibility: {
        data: support.length >= 2 ? '中：已有 2 篇以上文献可作对照，仍需补充样本与数据' : '中低：证据基础较窄，需先补充文献',
        method: `中：${t.design}`,
        duration: t.duration,
      },
      risks: '证据基础可能较窄；样本与测量效度；文献更新导致结论变化；Mock 演示需按真实文献复核。',
      gapIds,
      supportPaperIds: support,
    });
  }
  return { topics };
}

export function mockFollowup({ action, topic, gaps }) {
  const related = gaps.filter((g) => topic.gapIds.includes(g.id));
  const evidence = related.flatMap((g) => g.evidence);
  if (action === 'evidence') {
    return {
      summary: `本选题关联 ${related.length} 条缺口、${evidence.length} 条已校验证据。`,
      points: evidence.slice(0, 3).map((e) => `“${truncate(e.quote, 180)}” — ${e.paperId}`),
      caveat: '证据逐字可核验，但缺口是否成立仍需人工判断。',
    };
  }
  if (action === 'angle') {
    return {
      summary: '替代视角：从反向条件与边界情境重新审视该选题。',
      points: [
        '考察在何种条件下文献中的空白会消失或被其他因素解释。',
        '比较不同学科、语言与导师制度下的证据是否一致。',
        '优先补充反例文献，避免只挑选支持性证据。',
      ],
      caveat: 'AI 推断，需核对原文与导师意见。',
    };
  }
  if (action === 'feasibility') {
    return {
      summary: '可行性初步评估（演示）。',
      points: [
        `数据：${topic.feasibility.data}`,
        `方法：${topic.feasibility.method}`,
        `周期：${topic.feasibility.duration}`,
        '建议先做小样本预研与伦理审查确认。',
      ],
      caveat: 'AI 推断，需结合所在院校资源核实。',
    };
  }
  return {
    summary: '已生成一个替代选题（Mock 演示）。',
    alternative: {
      title: `反向条件与边界情境：${truncate(topic.title, 60)}`,
      research_question: `在哪些反向条件或边界情境下，${truncate(topic.researchQuestion, 100)} 的结论会失效？`,
      innovation: '以反例与边界条件为中心，检验原选题结论的稳健性。',
    },
    caveat: 'AI 推断，需核对原文与导师意见。',
  };
}

export function mockSearch() {
  return {
    query: 'mock',
    sources: ['OpenAlex', 'Crossref'],
    errors: [],
    results: [
      { id: 'cand_mock_1', title: 'AI Writing Assistants and Academic Integrity: A Scoping Review', authors: 'Nguyen, T., & Rossi, A.', year: '2025', venue: 'OpenAlex', source: 'OpenAlex', doi: '10.0000/mock.2025.001', url: '', abstract: 'Scoping review of institutional policies and integrity concerns. Existing studies rarely compare policies across disciplines, and few provide longitudinal evidence.', relevance: 0.92, canAdd: true, mock: true },
      { id: 'cand_mock_2', title: 'Longitudinal Effects of LLM Feedback on EFL Writing', authors: 'Kim, H., & Sato, Y.', year: '2024', venue: 'Crossref', source: 'Crossref', doi: '10.0000/mock.2024.002', url: '', abstract: 'A 12-month longitudinal study with EFL graduate students. The study tracks revision logs and finds mixed effects on argument depth over time.', relevance: 0.89, canAdd: true, mock: true },
      { id: 'cand_mock_3', title: 'Trust in AI Writing Support: A Meta-Analysis', authors: 'Brown, K., et al.', year: '2023', venue: 'OpenAlex', source: 'OpenAlex', doi: '10.0000/mock.2023.003', url: '', abstract: 'Meta-analysis of trust calibration studies in writing assistance. Most studies recruit native English speakers and omit supervisor perspectives.', relevance: 0.86, canAdd: true, mock: true },
      { id: 'cand_mock_4', title: '中文研究生使用生成式 AI 的质性研究', authors: '刘洋、赵敏', year: '2025', venue: 'OpenAlex', source: 'OpenAlex', doi: '10.0000/mock.2025.004', url: '', abstract: '访谈 18 名中文语境研究生，分析使用策略与伦理困惑。研究指出中文语境下的过程数据仍然稀缺，导师规范尚不明确。', relevance: 0.84, canAdd: true, mock: true },
      { id: 'cand_mock_5', title: 'Process Mining of AI-Assisted Writing', authors: 'Dvorak, P., et al.', year: '2024', venue: 'Crossref', source: 'Crossref', doi: '10.0000/mock.2024.005', url: '', abstract: 'Process mining of revision logs in AI-assisted writing. Few datasets are shared publicly, limiting replication and cross-study comparison.', relevance: 0.81, canAdd: true, mock: true },
      { id: 'cand_mock_6', title: 'Guidelines for Generative AI in Thesis Supervision', authors: 'Anderson, L., & Chen, W.', year: '2025', venue: 'OpenAlex', source: 'OpenAlex', doi: '10.0000/mock.2025.006', url: '', abstract: 'A Delphi study of supervision guidelines across disciplines. It finds no agreed evaluation standard for AI-assisted research training.', relevance: 0.78, canAdd: true, mock: true },
    ],
  };
}

export function mockDoiMetadata(doi) {
  return {
    title: `[Mock] DOI ${doi}`,
    authors: 'Mock, A.; Demo, B.',
    year: '2024',
    venue: 'Mock Metadata（演示，未联网抓取）',
    abstract: `Mock metadata record for DOI ${doi}. Existing studies remain fragmented across disciplines and lack a unified theoretical framework. Most studies rely on cross-sectional surveys, and few datasets are shared. Instructors lack actionable guidelines for integrating AI tools into thesis supervision.`,
    doi,
    url: `https://doi.org/${doi}`,
    mock: true,
  };
}

export function mockArxivMetadata(arxivId) {
  return {
    title: `[Mock] arXiv ${arxivId}: AI-Assisted Research Workflows`,
    authors: 'Mock, C.; Demo, D.',
    year: '2025',
    venue: 'arXiv（Mock 演示，未联网抓取）',
    abstract: `Mock metadata record for arXiv ${arxivId}. LLMs reduce search time but rarely support synthesis or gap identification on their own. Few studies share process data, and there is no agreed evaluation standard for AI-assisted research training.`,
    arxivId,
    url: `https://arxiv.org/abs/${arxivId}`,
    mock: true,
  };
}
