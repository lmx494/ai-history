/**
 * history.js — ai-history 核心逻辑（纯逻辑，模型调用通过 deps.chat 注入，零网络）。
 *
 * 职责：
 *   1. buildHistoryPrompt(bundle)：把 HistoryRunBundle 拼成受限提示词，明确只准基于 run 证据/审查 findings 总结；
 *   2. parseHistoryOutput(raw, runId)：解析模型输出，统一走契约 validateHistoryOutput()，校验 runId 一致；
 *   3. generateHistoryArtifact(bundle, deps)：校验 bundle → 调 deps.chat → 解析 → 反编造溯源检查；
 *      任何解析/校验失败 fail-closed（抛错，不返回半成品）。
 *   4. createCandidatePushService(innerSink)：可选的候选写回服务，经 createGuardedMemorySink 逐条校验+去重。
 *
 * 铁律：
 *   - 只产草稿：知识卡 human_reviewed 永远 false、status 永远 'candidate'、origin 永远 'ai_history'；
 *     HistoryOutput 外层 humanReviewed 永远 false；
 *   - historyMd 是 AI 自述的分步实录：只基于 bundle 内容，供人学习与复核，禁止编造；
 *   - 不直接写正式记忆库、不自动修改 pack；
 *   - 占位来源（TBD/待定等）不进入提示词，也不能成为候选来源。
 */

import {
  validateHistoryOutput,
  validateKnowledgeCardDraft,
  toMemoryDomainCandidatePayload,
  createGuardedMemorySink,
  hasPlaceholder,
  isPlainObject,
} from './contracts.js';

const KNOWLEDGE_TYPES = ['mistake', 'fact', 'skill', 'pref'];
const GENERIC_SOURCES = new Set(['manual', 'migrated', 'unknown', 'auto']);
const MAX_EVIDENCE_CHARS = 2000;
const MAX_FINDING_CHARS = 800;

function isNonEmptyString(v, min = 1) {
  return typeof v === 'string' && v.trim().length >= min;
}

function isPlaceholderString(v) {
  return typeof v === 'string' && hasPlaceholder(v);
}

function truncate(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…[截断 ${s.length - max} 字符]`;
}

/**
 * 校验 HistoryRunBundle 基本结构，返回规范化副本；不合法直接抛错（fail-closed）。
 * @param {unknown} bundle
 */
export function validateHistoryRunBundle(bundle) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(bundle)) {
    throw new Error('ERR_HISTORY_INVALID_BUNDLE: HistoryRunBundle 必须是普通对象');
  }
  if (!isNonEmptyString(bundle.runId, 2)) errors.push('bundle.runId 必须是非空字符串（至少 2 字符）');
  if (!isNonEmptyString(bundle.goal, 2)) errors.push('bundle.goal 必须是非空字符串（至少 2 字符）');

  if (!isPlainObject(bundle.checkpoint)) {
    errors.push('bundle.checkpoint 必须是对象');
  } else {
    if (!isNonEmptyString(bundle.checkpoint.runId, 2)) errors.push('bundle.checkpoint.runId 必须是非空字符串');
    if (!isNonEmptyString(bundle.checkpoint.goal, 2)) errors.push('bundle.checkpoint.goal 必须是非空字符串');
    // checkpoint 是同一 run 的快照：runId 必须一致，防止把别的 run 的证据混进本次学习
    if (
      isNonEmptyString(bundle.runId, 2) &&
      isNonEmptyString(bundle.checkpoint.runId, 2) &&
      bundle.checkpoint.runId.trim() !== bundle.runId.trim()
    ) {
      errors.push(`bundle.checkpoint.runId "${bundle.checkpoint.runId}" 与 bundle.runId "${bundle.runId}" 不一致`);
    }
  }

  if (bundle.whiteboxDecisionsSummary !== undefined) {
    if (!Array.isArray(bundle.whiteboxDecisionsSummary)) {
      errors.push('bundle.whiteboxDecisionsSummary 若提供必须是字符串数组');
    } else if (bundle.whiteboxDecisionsSummary.some((x) => typeof x !== 'string')) {
      errors.push('bundle.whiteboxDecisionsSummary 元素必须是字符串');
    }
  }

  if (!Array.isArray(bundle.stepResults)) {
    errors.push('bundle.stepResults 必须是数组');
  } else {
    bundle.stepResults.forEach((s, i) => {
      if (!isPlainObject(s)) errors.push(`bundle.stepResults[${i}] 必须是对象`);
      else if (!isNonEmptyString(s.stepId, 1)) errors.push(`bundle.stepResults[${i}].stepId 必须是非空字符串`);
    });
  }

  if (!Array.isArray(bundle.reviewVerdicts)) {
    errors.push('bundle.reviewVerdicts 必须是数组');
  } else if (bundle.reviewVerdicts.some((v) => !isPlainObject(v))) {
    errors.push('bundle.reviewVerdicts 元素必须是对象');
  }

  if (!Array.isArray(bundle.retrievedEvidence)) {
    errors.push('bundle.retrievedEvidence 必须是数组');
  } else if (bundle.retrievedEvidence.some((e) => !isPlainObject(e))) {
    errors.push('bundle.retrievedEvidence 元素必须是对象');
  }

  if (errors.length) {
    throw new Error(`ERR_HISTORY_INVALID_BUNDLE: ${errors.join('; ')}`);
  }
  return bundle;
}

/**
 * 判断一条 RetrievedEvidence 是否可作为知识卡来源：
 * title/content/source 均非空且非占位词，source 不是 generic 词，且不是 session_search 伪来源。
 */
export function isUsableEvidence(e) {
  if (!isPlainObject(e)) return false;
  const title = typeof e.title === 'string' ? e.title.trim() : '';
  const content = typeof e.content === 'string' ? e.content.trim() : '';
  const source = typeof e.source === 'string' ? e.source.trim() : '';
  if (!title || !content || !source) return false;
  if (isPlaceholderString(title) || isPlaceholderString(content) || isPlaceholderString(source)) return false;
  if (GENERIC_SOURCES.has(source.toLowerCase())) return false;
  if (/^session[-_ ]?search(?::|$)/i.test(source)) return false;
  return true;
}

/** 提取可用于知识卡溯源的 evidence 列表（丢弃占位/无来源项，但不因此让整个 run 失败）。 */
export function collectUsableEvidence(bundle) {
  const list = Array.isArray(bundle?.retrievedEvidence) ? bundle.retrievedEvidence : [];
  return list.filter(isUsableEvidence);
}

/**
 * 生成审查 finding 的可引用 source：reviewId / findingId 均需非空且非占位。
 * 提示词展示、来源索引、可用 finding 判定共用此函数，三处口径必须一致。
 */
function reviewFindingRef(v, f) {
  const reviewId = typeof v?.reviewId === 'string' ? v.reviewId.trim() : '';
  const findingId = typeof f?.id === 'string' ? f.id.trim() : '';
  if (!reviewId || !findingId || isPlaceholderString(reviewId) || isPlaceholderString(findingId)) return null;
  return { reviewId, findingId, source: `review:${reviewId}#${findingId}` };
}

/** 提取可溯源的审查 findings（非空非占位 msg，且 reviewId / finding id 可用于引用）。 */
export function collectReviewFindings(bundle) {
  const verdicts = Array.isArray(bundle?.reviewVerdicts) ? bundle.reviewVerdicts : [];
  /** @type {Array<Record<string, unknown>>} */
  const out = [];
  verdicts.forEach((v, vi) => {
    if (!isPlainObject(v) || !Array.isArray(v.findings)) return;
    v.findings.forEach((f, fi) => {
      if (!isPlainObject(f)) return;
      const msg = typeof f.msg === 'string' ? f.msg.trim() : '';
      if (!msg || isPlaceholderString(msg)) return;
      const ref = reviewFindingRef(v, f);
      if (!ref) return;
      out.push({
        ...f,
        reviewId: ref.reviewId,
        findingId: ref.findingId,
        source: ref.source,
        verdictIndex: vi,
        findingIndex: fi,
      });
    });
  });
  return out;
}

function normalizedText(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 允许被知识卡引用的来源索引（精确匹配 source）：
 *   - 可用证据的 source → 其 content/title 原文；
 *   - 审查 finding → `review:<reviewId>#<findingId>` → 该 finding 的 msg/hint 原文（与提示词展示口径一致）。
 * 同时返回 source 能证明的原文片段，用于独立校验 evidence 确实来自该来源。
 */
function buildSourceIndex(bundle) {
  /** @type {Map<string, string[]>} */
  const index = new Map();
  const add = (source, content) => {
    if (!isNonEmptyString(source, 2) || !isNonEmptyString(content, 2)) return;
    if (isPlaceholderString(source) || isPlaceholderString(content)) return;
    // key 与查找侧一样走 normalizedText（压缩内部空白），避免空白差异造成误判不可溯源
    const key = normalizedText(source);
    if (!key) return;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(normalizedText(content));
  };
  for (const e of collectUsableEvidence(bundle)) {
    add(e.source, e.content);
    add(e.source, e.title);
  }
  const verdicts = Array.isArray(bundle?.reviewVerdicts) ? bundle.reviewVerdicts : [];
  for (const v of verdicts) {
    if (!isPlainObject(v) || !Array.isArray(v.findings)) continue;
    for (const f of v.findings) {
      if (!isPlainObject(f)) continue;
      const ref = reviewFindingRef(v, f);
      if (!ref) continue;
      // 只登记提示词里实际展示给模型的字段（msg/hint）；f.evidence 未进 prompt，
      // 登记它只会让模型引用一段它从未见过的原文，口径不一致。
      add(ref.source, f.msg);
      add(ref.source, f.hint);
    }
  }
  return index;
}

/**
 * 拼装给模型的提示词：只允许基于 run 证据与审查 findings 总结，输出严格符合 HistoryOutput 的 JSON。
 * @param {object} bundle
 * @returns {string}
 */
export function buildHistoryPrompt(bundle) {
  validateHistoryRunBundle(bundle);
  const usableEvidence = collectUsableEvidence(bundle);
  const findings = collectReviewFindings(bundle);
  const hasKnowledgeSource = usableEvidence.length > 0 || findings.length > 0;

  const lines = [];
  lines.push('你是 ai-history（workflow-engine 的 history 槽位零件）。请对本轮 run 做最终整体说明、分步实录与知识沉淀草稿。');
  lines.push('');
  lines.push('## 铁律（违反即输出无效）');
  lines.push('1. 只允许基于下方「检索证据」和「审查 findings」总结，禁止编造来源、文件、行号或证据；没有来源的内容不要写。');
  lines.push('2. 只输出一个 JSON 对象（不要 markdown 解释、不要额外文本），字段严格符合 HistoryOutput：');
  lines.push('   {');
  lines.push(`     "runId": ${JSON.stringify(bundle.runId)},`);
  lines.push('     "overallGuideMd": "整体交付说明（Markdown，至少 10 个字符）",');
  lines.push('     "historyMd": "分步实录（完整 Markdown 文档，结构见铁律 9，至少 20 个字符）",');
  lines.push('     "summary": "一句话摘要（至少 4 个字符）",');
  lines.push('     "memoryCandidates": [');
  lines.push('       {');
  lines.push('         "type": "mistake | fact | skill | pref",');
  lines.push('         "scope": "domain | global（可选）",');
  lines.push('         "domain": "领域 slug（可选）",');
  lines.push('         "partId": "零件 id（可选）",');
  lines.push('         "priority": "high | normal（可选）",');
  lines.push('         "title": "标题",');
  lines.push('         "content": "内容（至少 4 个字符）",');
  lines.push('         "evidence": "证据引文（必须是该 source 对应原文的连续片段，至少 2 个字符）",');
  lines.push('         "source": "来源（必须原样抄自下方证据的 source 字段，或 review:<reviewId>#<findingId>）",');
  lines.push('         "origin": "ai_history",');
  lines.push('         "human_reviewed": false,');
  lines.push('         "status": "candidate",');
  lines.push('         "reviewId": "可选",');
  lines.push('         "findingId": "可选"');
  lines.push('       }');
  lines.push('     ],');
  lines.push('     "packDraft": { "packName": "...", "domains": ["..."], "partsCount": 0, "catalogYamlDraft": "...", "manualDrafts": [{ "partId": "...", "entriesMarkdown": "..." }] },');
  lines.push('     "humanReviewed": false');
  lines.push('   }');
  lines.push('3. 每张知识卡必须显式写 "human_reviewed": false、"status": "candidate"、"origin": "ai_history"，不得写成其他值。');
  lines.push('4. 外层 "humanReviewed" 必须为 false（这是给人工定稿的草稿，不是已审结论）。');
  lines.push('5. packDraft 为可选字段；若给出则必须含 packName/domains/partsCount(非负整数)/catalogYamlDraft/manualDrafts；不要自动修改任何 pack 文件。');
  lines.push('6. 占位来源（TBD、待定、待确认、略等）或无来源的条目一律不要写进 memoryCandidates。');
  lines.push('7. 若下方没有任何可用检索证据与审查 findings，memoryCandidates 必须是空数组 []，packDraft 可省略。');
  lines.push('8. 审查 finding 只有具备非空、非占位的 reviewId 与 id 时才可引用；source 必须原样使用提示词中该 finding 的 source= 值。');
  lines.push('9. historyMd 是一份独立的分步实录 markdown 文档，固定结构（作为 JSON 字符串值，文档内部用 \\n 换行）：');
  lines.push('   # Run 实录：<runId>');
  lines.push('   > 本文件由 ai-history 插件依据 run 轨迹起草，humanReviewed=false，未经人审定稿。');
  lines.push('   ## 一句话结论');
  lines.push('   ## 目标与已锁定决策');
  lines.push('   ## 分步实录（按 stepResults 顺序逐步写：这一步做了什么、交付了什么、遇到什么问题）');
  lines.push('   ## 审查结论（各 reviewId 的 verdict 与关键 findings）');
  lines.push('   ## 证据与来源（引用的证据/finding 及其 source）');
  lines.push('   ## 遗留问题与待确认');
  lines.push('   要求：只写 bundle 里有记录的内容；某步没有摘要/产物/错误就如实写"未记录"，禁止脑补过程；');
  lines.push('   读者有两个——想复盘这轮 run 的人，和要审查这份实录有没有写错的人，所以每个事实性论断都要能在上方证据/findings 里找到对应。');
  lines.push('');
  lines.push('## Run 信息');
  lines.push(`- runId: ${bundle.runId}`);
  lines.push(`- 目标: ${bundle.goal}`);
  lines.push(`- 白盒已锁定决策: ${Array.isArray(bundle.whiteboxDecisionsSummary) && bundle.whiteboxDecisionsSummary.length ? bundle.whiteboxDecisionsSummary.join('；') : '（无）'}`);
  const cp = bundle.checkpoint || {};
  lines.push(`- 已完成步骤: ${Array.isArray(cp.completedSteps) && cp.completedSteps.length ? cp.completedSteps.join(', ') : '（无）'}`);
  lines.push(`- 审查记录数: ${Array.isArray(cp.reviewIds) ? cp.reviewIds.length : 0}`);
  lines.push('');

  lines.push('## 步骤执行结果');
  if (!bundle.stepResults.length) {
    lines.push('（无）');
  } else {
    for (const s of bundle.stepResults) {
      const files = Array.isArray(s.deliverables)
        ? s.deliverables.map((d) => (isPlainObject(d) ? `${d.action || 'file'}:${d.path || '?'}` : '?')).join(', ')
        : '';
      lines.push(`- [${s.stepId}] ok=${s.ok === true} model=${s.model || '?'}`);
      if (s.summaryText) lines.push(`  摘要: ${truncate(s.summaryText, MAX_EVIDENCE_CHARS)}`);
      if (files) lines.push(`  交付文件: ${files}`);
      if (Array.isArray(s.undefinedClaims) && s.undefinedClaims.length) {
        lines.push(`  未定义声明: ${s.undefinedClaims.join('；')}`);
      }
      if (s.error) lines.push(`  错误: ${truncate(s.error, MAX_FINDING_CHARS)}`);
    }
  }
  lines.push('');

  lines.push('## 审查结论与 findings');
  if (!bundle.reviewVerdicts.length) {
    lines.push('（无）');
  } else {
    bundle.reviewVerdicts.forEach((v, vi) => {
      const rid = isNonEmptyString(v.reviewId, 1) ? v.reviewId : `(no-review-id-${vi})`;
      lines.push(`- reviewId=${rid} verdict=${v.verdict || '?'} pass=${v.pass === true ? 'true' : v.pass === false ? 'false' : 'null'} summary=${truncate(v.summary || '', 400)}`);
      const vf = Array.isArray(v.findings) ? v.findings : [];
      if (!vf.length) lines.push('  findings: （无）');
      for (const f of vf) {
        if (!isPlainObject(f)) continue;
        // 与 collectReviewFindings 同一口径：空 msg / 占位 msg 不进提示词（铁律 6）
        const fmsg = typeof f.msg === 'string' ? f.msg.trim() : '';
        if (!fmsg || isPlaceholderString(fmsg)) continue;
        const ref = reviewFindingRef(v, f);
        const sourceHint = ref
          ? ` source=${ref.source}`
          : ' source=（缺少有效 reviewId 或 finding id，不可引用）';
        lines.push(
          `  - [${f.id || '?'}]${sourceHint} severity=${f.severity || '?'} file=${f.file || '?'} line=${f.line || '?'} msg=${truncate(fmsg, MAX_FINDING_CHARS)}` +
            `${f.hint ? ` hint=${truncate(f.hint, 300)}` : ''}`,
        );
      }
    });
  }
  lines.push('');

  lines.push('## 检索证据');
  if (!usableEvidence.length) {
    lines.push('（没有带有效非占位来源的检索证据）');
  } else {
    for (const e of usableEvidence) {
      lines.push(`- id=${e.id || '?'} kind=${e.sourceKind || '?'} title=${e.title}`);
      lines.push(`  source=${e.source}`);
      lines.push(`  content=${truncate(e.content, MAX_EVIDENCE_CHARS)}`);
    }
  }
  lines.push('');
  if (!hasKnowledgeSource) {
    lines.push('注意：当前没有可用检索证据与审查 findings，memoryCandidates 必须为空数组 []。');
  }
  lines.push('请直接输出 JSON 对象。');
  return lines.join('\n');
}

/** 从模型原始输出中提取 JSON 值；失败抛 ERR_HISTORY_PARSE。严格模式：只接受完整 trim 后的纯 JSON，不剥围栏、不截取前后文本。 */
function extractJsonValue(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string') {
    throw new Error('ERR_HISTORY_PARSE: 模型输出必须是 JSON 字符串或对象');
  }
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('ERR_HISTORY_PARSE: 模型输出为空');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`ERR_HISTORY_PARSE: 模型输出不是合法 JSON（要求纯 JSON，不接受前后文本或围栏）: ${truncate(text, 200)}`);
  }
}

/**
 * 解析模型输出并做契约级校验：
 * - 统一调用 validateHistoryOutput()；
 * - 返回的 runId 必须与输入一致；
 * - 每张知识卡 origin 必须是 'ai_history'（其余铁律字段由契约校验保证）。
 * 失败抛错（fail-closed），不返回半成品。
 * @param {unknown} raw
 * @param {string} runId
 * @returns {import('@lmx-ecosystem/contracts').HistoryOutput}
 */
export function parseHistoryOutput(raw, runId) {
  if (!isNonEmptyString(runId, 2)) {
    throw new Error('ERR_HISTORY_INVALID_RUN_ID: 输入 runId 必须是非空字符串（至少 2 字符）');
  }
  const obj = extractJsonValue(raw);
  const checked = validateHistoryOutput(obj);
  if (!checked.ok) {
    throw new Error(`ERR_HISTORY_VALIDATION: ${checked.errors.join('; ')}`);
  }
  const output = checked.value;
  if (output.runId !== runId.trim()) {
    throw new Error(
      `ERR_HISTORY_RUNID_MISMATCH: 输出 runId "${output.runId}" 与输入 runId "${runId.trim()}" 不一致`,
    );
  }
  for (let i = 0; i < output.memoryCandidates.length; i++) {
    const c = output.memoryCandidates[i];
    if (c.origin !== 'ai_history') {
      throw new Error(
        `ERR_HISTORY_ORIGIN: memoryCandidates[${i}].origin 必须为 "ai_history"，实际为 "${String(c.origin)}"`,
      );
    }
  }
  return output;
}

/** 把 deps.chat 返回值归一化为文本；空则抛错。 */
function normalizeChatText(result) {
  if (typeof result === 'string') return result;
  if (isPlainObject(result)) {
    if (typeof result.content === 'string') return result.content;
    if (Array.isArray(result.content)) {
      return result.content
        .map((p) => (typeof p === 'string' ? p : isPlainObject(p) && typeof p.text === 'string' ? p.text : ''))
        .join('');
    }
    if (typeof result.text === 'string') return result.text;
    if (typeof result.output === 'string') return result.output;
    if (isPlainObject(result.message)) return normalizeChatText(result.message);
    // 宿主 chat 直接返回已解析对象（如 HistoryOutput 本体）时序列化回 JSON，
    // 交给 extractJsonValue/parseHistoryOutput 走同一条校验路径，而不是误判为空。
    return JSON.stringify(result);
  }
  return '';
}

/**
 * 生成 HistoryOutput：校验 bundle → deps.chat → 解析/契约校验 → 反编造溯源检查。
 * 任何失败抛错（fail-closed）。
 * @param {object} bundle
 * @param {{ chat: (prompt: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown, signal?: AbortSignal }} deps
 * @returns {Promise<import('@lmx-ecosystem/contracts').HistoryOutput>}
 */
export async function generateHistoryArtifact(bundle, deps = {}) {
  validateHistoryRunBundle(bundle);
  if (!deps || typeof deps.chat !== 'function') {
    throw new Error('ERR_HISTORY_NO_CHAT: 缺少 deps.chat（模型调用必须依赖注入，禁止硬编码网络）');
  }

  const prompt = buildHistoryPrompt(bundle);
  const rawResult = await deps.chat(prompt, {
    runId: bundle.runId,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  const text = normalizeChatText(rawResult);
  if (!text.trim()) {
    throw new Error('ERR_HISTORY_EMPTY_COMPLETION: 模型返回空内容');
  }

  const output = parseHistoryOutput(text, bundle.runId);

  const sourceIndex = buildSourceIndex(bundle);
  const hasKnowledgeSource = sourceIndex.size > 0;

  if (!hasKnowledgeSource && output.memoryCandidates.length > 0) {
    throw new Error(
      `ERR_HISTORY_NO_SOURCE_CANDIDATE: 当前 run 没有可用来源证据/审查 findings，禁止生成 ${output.memoryCandidates.length} 张候选卡`,
    );
  }

  for (let i = 0; i < output.memoryCandidates.length; i++) {
    const c = output.memoryCandidates[i];
    const source = typeof c.source === 'string' ? normalizedText(c.source) : '';
    const excerpts = sourceIndex.get(source);
    if (!excerpts) {
      throw new Error(
        `ERR_HISTORY_UNTRACEABLE_CANDIDATE: memoryCandidates[${i}]（${c.title}）的 source 不在可用证据或审查 findings 来源集合内（必须是证据 source 原值或 review:<reviewId>#<findingId>），拒绝编造来源`,
      );
    }
    const evidence = normalizedText(c.evidence);
    if (evidence.length < 2 || !excerpts.some((text) => text.includes(evidence))) {
      throw new Error(
        `ERR_HISTORY_UNTRACEABLE_CANDIDATE: memoryCandidates[${i}]（${c.title}）的 evidence 不是该 source 对应原文的片段，拒绝编造证据`,
      );
    }
  }

  return output;
}

/**
 * 可选的候选写回服务：把 KnowledgeCardDraft[] 转成 dsh-memory-domains 候选载荷后，
 * 经 createGuardedMemorySink 逐条校验（human_reviewed=false / status=candidate）与批内/跨调用去重。
 * @param {{ pushCandidates: (runId: string, payloads: Array<Record<string, unknown>>) => Promise<{ saved?: number }> | { saved?: number } }} innerSink
 */
export function createCandidatePushService(innerSink) {
  if (!innerSink || typeof innerSink.pushCandidates !== 'function') {
    throw new Error('ERR_INVALID_MEMORY_SINK: innerSink 必须实现 pushCandidates()');
  }
  const guarded = createGuardedMemorySink({
    async pushCandidates(runId, drafts) {
      const payloads = drafts.map((d) => toMemoryDomainCandidatePayload(runId, d));
      const res = await innerSink.pushCandidates(runId, payloads);
      return { saved: res?.saved ?? payloads.length };
    },
  });
  return guarded;
}

export { KNOWLEDGE_TYPES, validateKnowledgeCardDraft };
