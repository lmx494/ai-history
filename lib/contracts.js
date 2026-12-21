/**
 * contracts.js — ai-history 自带的契约校验（零依赖，不 import @lmx-ecosystem/contracts）。
 *
 * 设计取舍：
 *   - 插件靠数据格式连接，不靠代码互相依赖。本文件是 HistoryOutput /
 *     KnowledgeCardDraft 两份数据契约在本插件侧的落地校验，与
 *     @lmx-ecosystem/contracts 的规范保持一致；规范变更时需手动同步。
 *   - 校验逻辑逐字复制自 contracts/src/{validate,stages,slots}.js，
 *     保持 fail-closed 行为完全一致（占位词拒绝、human_reviewed=false、
 *     status='candidate'、origin 枚举等铁律）。
 *   - 槽位注册不走这里：index.js 只向 workflowBus.register() 传一个
 *     普通清单对象，清单合法性由 workflow-engine 侧的 contracts 校验。
 */

export const PLACEHOLDER_RE =
  /^(tbd|todo|n\/a|none|待定|待确认|略|同上|暂无|\.\.\.|-+)$|\[待说明书\]|\[待确认\]|\[tbd\]/i;

/** @param {unknown} value */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
export function hasPlaceholder(value) {
  return typeof value === 'string' && PLACEHOLDER_RE.test(value.trim());
}

/**
 * 校验必填非空字符串并写入 errors；返回 trim 后的字符串。
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {number} minLen
 * @param {string[]} errors
 * @param {{ forbidPlaceholder?: boolean, prefix?: string }} [options]
 */
export function checkNonEmptyString(obj, key, minLen, errors, options = {}) {
  const prefix = options.prefix ? `${options.prefix}.` : '';
  const raw = obj[key];
  if (typeof raw !== 'string') {
    errors.push(`${prefix}${key} 必须是字符串`);
    return '';
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLen) {
    errors.push(`${prefix}${key} 长度不能少于 ${minLen} 个字符`);
  }
  if (options.forbidPlaceholder !== false && PLACEHOLDER_RE.test(trimmed)) {
    errors.push(`${prefix}${key} 不能为占位词（如 TBD/待定/略）`);
  }
  return trimmed;
}

/**
 * 校验有限数字（显式拒绝 NaN / Infinity / 非 number）。
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {string[]} errors
 * @param {{ min?: number, max?: number, exclusiveMin?: number, integer?: boolean, prefix?: string }} [options]
 * @returns {number | undefined}
 */
export function checkFiniteNumber(obj, key, errors, options = {}) {
  const p = options.prefix ? `${options.prefix}.` : '';
  const raw = obj[key];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    errors.push(`${p}${key} 必须是有限数字（不允许 NaN/Infinity）`);
    return undefined;
  }
  if (options.integer && !Number.isInteger(raw)) {
    errors.push(`${p}${key} 必须是整数`);
  }
  if (options.exclusiveMin !== undefined && !(raw > options.exclusiveMin)) {
    errors.push(`${p}${key} 必须大于 ${options.exclusiveMin}`);
  }
  if (options.min !== undefined && raw < options.min) {
    errors.push(`${p}${key} 不能小于 ${options.min}`);
  }
  if (options.max !== undefined && raw > options.max) {
    errors.push(`${p}${key} 不能大于 ${options.max}`);
  }
  return raw;
}

/**
 * 校验字符串枚举。
 * @template {string} T
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {readonly T[]} allowed
 * @param {string[]} errors
 * @param {string} [prefix]
 * @returns {T | undefined}
 */
export function checkEnum(obj, key, allowed, errors, prefix = '') {
  const p = prefix ? `${prefix}.` : '';
  const raw = obj[key];
  if (typeof raw !== 'string' || !allowed.includes(/** @type {T} */ (raw))) {
    errors.push(`${p}${key} 必须是 [${allowed.join(' | ')}] 之一`);
    return undefined;
  }
  return /** @type {T} */ (raw);
}

/**
 * 校验字符串数组（fail-closed：拒绝非字符串元素和空串，不做静默过滤）。
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {number} minItems
 * @param {string[]} errors
 * @param {{ forbidPlaceholder?: boolean, allowEmptyStrings?: boolean, prefix?: string }} [options]
 * @returns {string[]}
 */
export function checkStringArray(obj, key, minItems, errors, options = {}) {
  const p = options.prefix ? `${options.prefix}.` : '';
  const raw = obj[key];
  if (!Array.isArray(raw)) {
    errors.push(`${p}${key} 必须是字符串数组`);
    return [];
  }
  /** @type {string[]} */
  const items = [];
  for (let i = 0; i < raw.length; i++) {
    const el = raw[i];
    if (typeof el !== 'string') {
      errors.push(`${p}${key}[${i}] 必须是字符串`);
      continue;
    }
    const trimmed = el.trim();
    if (!options.allowEmptyStrings && !trimmed) {
      errors.push(`${p}${key}[${i}] 不能为空字符串`);
      continue;
    }
    if (options.forbidPlaceholder !== false && PLACEHOLDER_RE.test(trimmed)) {
      errors.push(`${p}${key}[${i}] 包含非法占位词 "${trimmed}"`);
      continue;
    }
    items.push(trimmed);
  }
  if (items.length < minItems) {
    errors.push(`${p}${key} 至少需要 ${minItems} 项有效字符串`);
  }
  return items;
}

/**
 * 清洗为可安全 JSON 往返的无损格式：
 * - 对象里的 undefined 键剥除，数组里的 undefined 转 null；
 * - NaN / Infinity 转 null；
 * - Date 转 ISO 字符串；BigInt 转十进制字符串；
 * - 检测循环引用并显式报错（防止栈溢出）。
 * @template T
 * @param {T} value
 * @param {WeakSet<object>} [seen]
 * @returns {T}
 */
export function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return /** @type {T} */ (null);
  if (typeof value === 'bigint') return /** @type {T} */ (value.toString());
  if (typeof value === 'number') {
    return /** @type {T} */ (Number.isFinite(value) ? value : null);
  }
  if (typeof value !== 'object') return value;
  if (value instanceof Date) {
    return /** @type {T} */ (Number.isNaN(value.getTime()) ? null : value.toISOString());
  }
  if (seen.has(value)) {
    throw new Error('ERR_CIRCULAR_JSON: 检测到循环引用，无法序列化为无损 JSON');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return /** @type {T} */ (
        value.map((item) => (item === undefined ? null : toLosslessJson(item, seen)))
      );
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = toLosslessJson(v, seen);
    }
    return /** @type {T} */ (out);
  } finally {
    seen.delete(value);
  }
}

/**
 * @template T
 * @param {T} value
 * @returns {{ ok: true, value: T }}
 */
export function okResult(value) {
  return { ok: true, value };
}

/**
 * @param {string[]} errors
 * @returns {{ ok: false, errors: string[] }}
 */
export function failResult(errors) {
  return { ok: false, errors };
}

// ---------------------------------------------------------------------------
// 以下契约定义逐字对应 @lmx-ecosystem/contracts/src/stages.js 与 slots.js 中
// ai-history 用到的部分（知识卡草稿、候选载荷、HistoryOutput、守卫 sink）。
// ---------------------------------------------------------------------------

const KNOWLEDGE_TYPES = /** @type {const} */ (['mistake', 'fact', 'skill', 'pref']);
const SAFE_KEY_RE = /^[A-Za-z0-9._-]{1,80}$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * 校验通过后的数据形态（供 JSDoc import('./contracts.js').X 引用）。
 * @typedef {ReturnType<typeof validateKnowledgeCardDraft> extends { ok: true, value: infer V } ? V : never} KnowledgeCardDraft
 * @typedef {ReturnType<typeof validateHistoryOutput> extends { ok: true, value: infer V } ? V : never} HistoryOutput
 */

/**
 * 契约 4b：校验并锁定知识卡草稿（AI 永不直接入正式库）。
 * @param {unknown} raw
 */
export function validateKnowledgeCardDraft(raw) {
  if (!isPlainObject(raw)) {
    return failResult(['KnowledgeCardDraft 必须是普通对象']);
  }
  /** @type {string[]} */
  const errors = [];
  const type = checkEnum(raw, 'type', KNOWLEDGE_TYPES, errors);
  const title = checkNonEmptyString(raw, 'title', 2, errors);
  const content = checkNonEmptyString(raw, 'content', 4, errors);
  const evidence = checkNonEmptyString(raw, 'evidence', 2, errors);
  const source = checkNonEmptyString(raw, 'source', 2, errors);
  const origin = checkEnum(raw, 'origin', /** @type {const} */ (['ai_review', 'engine_judge', 'ai_history']), errors);

  if (raw.human_reviewed !== false) {
    errors.push('铁律违规：AI 起草的知识卡 human_reviewed 必须强制为 false');
  }
  if (raw.status !== 'candidate') {
    errors.push('铁律违规：AI 起草的知识卡 status 必须为 "candidate"，不得直接入正式库');
  }

  if (errors.length || !type || !origin) return failResult(errors);
  return okResult({
    ...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
    type,
    ...(raw.scope === 'global' || raw.scope === 'domain' ? { scope: raw.scope } : {}),
    ...(typeof raw.domain === 'string' && raw.domain ? { domain: raw.domain } : {}),
    ...(typeof raw.partId === 'string' && raw.partId ? { partId: raw.partId } : {}),
    priority: raw.priority === 'high' ? /** @type {const} */ ('high') : /** @type {const} */ ('normal'),
    title,
    content,
    evidence,
    source,
    origin,
    ...(typeof raw.reviewId === 'string' && raw.reviewId ? { reviewId: raw.reviewId } : {}),
    ...(typeof raw.findingId === 'string' && raw.findingId ? { findingId: raw.findingId } : {}),
    human_reviewed: /** @type {const} */ (false),
    status: /** @type {const} */ ('candidate'),
  });
}

/**
 * 把契约标准 KnowledgeCardDraft 转成 dsh-memory-domains/lib/store.js addCandidate() 可接收的载荷，
 * 保留 scope/origin/reviewId/findingId/partId 溯源标签避免在 store 中丢失。
 * @param {string} runId
 * @param {ReturnType<typeof validateKnowledgeCardDraft> extends { ok: true, value: infer V } ? V : never} rawDraft
 */
export function toMemoryDomainCandidatePayload(runId, rawDraft) {
  if (typeof runId !== 'string' || !SAFE_KEY_RE.test(runId) || runId.includes('..')) {
    throw new Error(`ERR_INVALID_RUN_ID: 非法 runId "${String(runId)}"`);
  }
  const checked = validateKnowledgeCardDraft(rawDraft);
  if (!checked.ok) {
    throw new Error(`ERR_INVALID_KNOWLEDGE_DRAFT: ${checked.errors.join('; ')}`);
  }
  const d = checked.value;
  const metaTag = [
    `origin=${d.origin}`,
    d.scope ? `scope=${d.scope}` : '',
    d.partId ? `part=${d.partId}` : '',
    d.reviewId ? `review=${d.reviewId}` : '',
    d.findingId ? `finding=${d.findingId}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    ...(d.id ? { id: d.id } : {}),
    type: d.type,
    ...(d.domain ? { domain: d.domain } : {}),
    priority: d.priority || 'normal',
    title: d.scope === 'global' ? `[建议全局] ${d.title}` : d.title,
    content: `[溯源元数据: ${metaTag}; human_reviewed=false]\n\n${d.content}`,
    evidence: d.evidence,
    source: d.source,
    status: /** @type {const} */ ('candidate'),
  };
}

/**
 * 契约 6：校验 ai-history 插件最终产出的整体说明、分步实录 historyMd、
 * 归一化知识卡草稿与 packDraft。
 * @param {unknown} raw
 */
export function validateHistoryOutput(raw) {
  if (!isPlainObject(raw)) {
    return failResult(['HistoryOutput 必须是普通对象']);
  }
  /** @type {string[]} */
  const errors = [];
  const runId = checkNonEmptyString(raw, 'runId', 2, errors);
  const overallGuideMd = checkNonEmptyString(raw, 'overallGuideMd', 10, errors);
  const historyMd = checkNonEmptyString(raw, 'historyMd', 20, errors);
  const summary = checkNonEmptyString(raw, 'summary', 4, errors);
  if (raw.humanReviewed !== false) {
    errors.push('铁律违规：ai-history 输出必须由人定稿，humanReviewed 必须为 false');
  }

  /** @type {Array<ReturnType<typeof validateKnowledgeCardDraft> extends { ok: true, value: infer V } ? V : never>} */
  const normalizedCandidates = [];
  if (!Array.isArray(raw.memoryCandidates)) {
    errors.push('memoryCandidates 必须是数组');
  } else {
    for (let i = 0; i < raw.memoryCandidates.length; i++) {
      const c = validateKnowledgeCardDraft(raw.memoryCandidates[i]);
      if (!c.ok) errors.push(`memoryCandidates[${i}]: ${c.errors.join('; ')}`);
      else normalizedCandidates.push(c.value);
    }
  }

  /** @type {{ packName: string, domains: string[], partsCount: number, catalogYamlDraft: string, manualDrafts: Array<{ partId: string, entriesMarkdown: string }> } | undefined} */
  let packDraft;
  if (raw.packDraft !== undefined) {
    if (!isPlainObject(raw.packDraft)) {
      errors.push('packDraft 必须是对象');
    } else {
      const pd = raw.packDraft;
      const packName = checkNonEmptyString(pd, 'packName', 1, errors, { prefix: 'packDraft' });
      const domains = checkStringArray(pd, 'domains', 1, errors, { prefix: 'packDraft' });
      const partsCount = checkFiniteNumber(pd, 'partsCount', errors, { min: 0, integer: true, prefix: 'packDraft' });
      const catalogYamlDraft = checkNonEmptyString(pd, 'catalogYamlDraft', 4, errors, { prefix: 'packDraft' });
      /** @type {Array<{ partId: string, entriesMarkdown: string }>} */
      const manualDrafts = [];
      if (!Array.isArray(pd.manualDrafts)) {
        errors.push('packDraft.manualDrafts 必须是数组');
      } else {
        for (let i = 0; i < pd.manualDrafts.length; i++) {
          const m = pd.manualDrafts[i];
          if (!isPlainObject(m)) {
            errors.push(`packDraft.manualDrafts[${i}] 必须是对象`);
            continue;
          }
          const partId = checkNonEmptyString(m, 'partId', 1, errors, { prefix: `packDraft.manualDrafts[${i}]` });
          const entriesMarkdown = checkNonEmptyString(m, 'entriesMarkdown', 2, errors, { prefix: `packDraft.manualDrafts[${i}]` });
          if (partId && entriesMarkdown) manualDrafts.push({ partId, entriesMarkdown });
        }
      }
      if (!errors.length && partsCount !== undefined) {
        packDraft = { packName, domains, partsCount, catalogYamlDraft, manualDrafts };
      }
    }
  }

  if (errors.length) return failResult(errors);
  return okResult({
    runId,
    overallGuideMd,
    historyMd,
    summary,
    memoryCandidates: normalizedCandidates,
    ...(packDraft ? { packDraft } : {}),
    humanReviewed: /** @type {const} */ (false),
  });
}

/**
 * 为 memorySink 包一层铁律守卫：
 * - runId 拒绝路径穿越（不能含 / \ ..）；
 * - 逐条强制 validateKnowledgeCardDraft（拦截任何 human_reviewed!==false 或非 candidate）；
 * - 跨调用与批内按 (origin, reviewId, findingId, title) 去重幂等。
 * @param {{ pushCandidates: (runId: string, drafts: unknown[]) => Promise<{ saved?: number } | undefined> }} sink
 */
export function createGuardedMemorySink(sink) {
  if (!sink || typeof sink.pushCandidates !== 'function') {
    throw new Error('ERR_INVALID_MEMORY_SINK: memorySink 必须实现 pushCandidates()');
  }
  /** @type {Map<string, Set<string>>} */
  const seenByRun = new Map();

  return {
    async pushCandidates(runId, drafts) {
      if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId) || runId.includes('..')) {
        throw new Error(`ERR_INVALID_RUN_ID: 非法 runId "${String(runId)}"`);
      }
      if (!Array.isArray(drafts)) {
        throw new Error('ERR_INVALID_DRAFTS: drafts 必须是数组');
      }
      let seen = seenByRun.get(runId);
      if (!seen) {
        seen = new Set();
        seenByRun.set(runId, seen);
      }

      /** @type {Array<ReturnType<typeof validateKnowledgeCardDraft> extends { ok: true, value: infer V } ? V : never>} */
      const valid = [];
      /** @type {string[]} */
      const newlySeen = [];
      let deduped = 0;
      try {
        for (let i = 0; i < drafts.length; i++) {
          const checked = validateKnowledgeCardDraft(drafts[i]);
          if (!checked.ok) {
            throw new Error(`ERR_CANDIDATE_REJECTED[${i}]: ${checked.errors.join('; ')}`);
          }
          const d = checked.value;
          const dedupKey = d.id
            ? `id:${d.id}`
            : `k:${d.origin}:${d.reviewId || ''}:${d.findingId || ''}:${d.title}`;
          if (seen.has(dedupKey)) {
            deduped++;
            continue;
          }
          seen.add(dedupKey);
          newlySeen.push(dedupKey);
          valid.push(d);
        }
      } catch (err) {
        for (const key of newlySeen) seen.delete(key);
        throw err;
      }
      if (!valid.length) return { saved: 0, deduped };
      let res;
      try {
        res = await sink.pushCandidates(runId, valid);
      } catch (err) {
        for (const key of newlySeen) seen.delete(key);
        throw err;
      }
      return { saved: res?.saved ?? valid.length, deduped };
    },
  };
}
