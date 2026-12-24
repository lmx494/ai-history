/**
 * citation-verify.js — interpret 文档的确定性引文核验与锚点解析。
 *
 * 目的（对应「深度代码解读」的反幻觉要求）：
 *   1. 抽出 interpret 文档里所有 `file:line` / `file:line-line` 形式的引用，
 *      逐条核对「文件确实存在」「行号在范围内」，不通过的标记 [未核验]；
 *   2. 支持 `file#symbol` 锚点：把锚点解析成当前行号写回文档，使引用抗代码漂移；
 *   3. 输出结构化结果，供旁挂 slices.json 使用。
 *
 * 引用抽取策略（重要）：不靠单一正则枚举「看起来像路径」的字符串——那样会漏掉
 * 无扩展名路径、带空格路径、点目录，也会把普通文本里的 `a.com:80` 当成引用。
 * 改为以**快照文件清单**为白名单，在文档里按每个已知相对路径做定位匹配，
 * 再处理「模型写了清单以外的路径」这一类（用宽松正则兜底，标记为 unverified）。
 */

const CITATION_FALLBACK_RE = /(?<![A-Za-z0-9_./\\-])([A-Za-z0-9_./\\-]+):(\d+)(?:\s*[-–~]\s*(\d+))?/gu;
const ANCHOR_FALLBACK_RE = /(?<![A-Za-z0-9_./\\-])([A-Za-z0-9_./\\-]+)#([A-Za-z_$][\w$]*)/gu;

function normPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//u, '');
}

/**
 * 匹配用的路径形态：保留 `./` 前缀（模型可能原样写 `./lib/a.js`），
 * 只统一斜杠方向；比较时用 normPath。
 */
function matchPath(p) {
  return String(p || '').trim().replace(/\\/g, '/');
}

function basename(p) {
  const s = normPath(p);
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * 判断 fallback 抽到的路径 file 是否其实是某个已知路径的「后缀片段」。
 * 兜底正则的字符集不含空格，所以带空格的路径 `docs/my notes.md` 会被只匹配到
 * `notes.md`；这时必须交给白名单扫描，否则同一个引用会被记两次。
 * @param {string} file 兜底匹配到的路径
 * @param {string[]} knownPaths 已知相对路径
 */
function isSuffixFragment(file, knownPaths) {
  const f = file.toLowerCase();
  return knownPaths.some((p) => {
    const k = p.toLowerCase();
    if (k === f) return true;
    if (k.endsWith(`/${f}`)) return true;
    // 路径含空格时分隔符不是「/」：已知路径以该片段结尾、且前一个字符是路径分隔符或空格
    const i = k.lastIndexOf(f);
    if (i <= 0) return false;
    const sep = k[i - 1];
    return sep === '/' || sep === ' ' || sep === '\\';
  });
}

/**
 * 建立快照文件索引：相对路径 → { lines, lineCount, totalLines, symbols }
 *
 * lineCount   = 快照里**可见**的行数（文件可能被预算截断）
 * totalLines  = 文件**原始**总行数（行号边界核验必须用它，否则被截断文件的
 *               合法后续行会被误判成越界）
 * @param {{relative: string, content: string, symbols?: {symbol: string, line: number}[], totalLines?: number}[]} files
 */
export function buildSnapshotIndex(files = []) {
  const entries = [];
  for (const f of files) {
    const lines = String(f.content || '').split(/\r?\n/u);
    entries.push({
      rel: normPath(f.relative),
      raw: matchPath(f.relative),
      base: basename(f.relative).toLowerCase(),
      lineCount: lines.length,
      totalLines: Number.isFinite(f.totalLines) && f.totalLines > 0 ? f.totalLines : lines.length,
      lines,
      symbols: f.symbols || [],
    });
  }
  return entries;
}

function findEntry(fileRef, entries) {
  const target = normPath(fileRef).toLowerCase();
  if (!target) return null;
  for (const e of entries) {
    if (e.rel.toLowerCase() === target) return e;
  }
  for (const e of entries) {
    if (e.rel.toLowerCase().endsWith(`/${target}`)) return e;
  }
  const base = basename(target).toLowerCase();
  const matches = entries.filter((e) => e.base === base);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * 用快照文件清单做白名单扫描：在文档里找出「已知文件路径 + 行号」的引用。
 *
 * 相比正则枚举，这个方式天然覆盖：
 *   - 无扩展名路径（Makefile、Dockerfile）
 *   - 带空格路径（docs/my notes.md）
 *   - 带连字符路径（src/my-utils.js）
 *   - 点目录（./lib/a.js、.config/settings.yaml）
 *   - 目录前缀形式（lib/index.js 对应实际 lib/a/index.js 之类由 findEntry 兜底）
 *
 * @param {string} doc
 * @param {ReturnType<typeof buildSnapshotIndex>} entries
 * @returns {{file: string, start: number, end: number, index: number, length: number}[]}
 */
export function extractCitationsFromSnapshot(doc, entries = []) {
  const text = String(doc || '');
  const found = [];
  const seen = new Set();
  // 同一份相对路径可能有多种书写形态（./lib/a.js 与 lib/a.js），都要能匹配上；
  // 长路径优先，避免 "lib/a.js" 抢在 "lib/a.jsx" 前面匹配。
  const variants = new Map(); // 匹配用路径 → 规范化后的文件标识
  for (const e of entries) {
    for (const v of new Set([e.raw, e.rel])) {
      if (!v) continue;
      variants.set(v, e.rel);
    }
  }
  const paths = [...variants.keys()].sort((a, b) => b.length - a.length);
  for (const pathVariant of paths) {
    const rel = variants.get(pathVariant);
    const re = new RegExp(
      `(?<![A-Za-z0-9_./\\\\-])${escapeRe(pathVariant)}:(\\d+)(?:\\s*[-–~]\\s*(\\d+))?`,
      'gu',
    );
    for (const m of text.matchAll(re)) {
      const key = `${m.index}:${rel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const start = Number.parseInt(m[1], 10);
      const end = m[2] ? Number.parseInt(m[2], 10) : start;
      found.push({
        file: rel,
        start,
        end: Number.isFinite(end) && end >= start ? end : start,
        index: m.index,
        length: m[0].length,
      });
    }
  }
  found.sort((a, b) => a.index - b.index);
  return found;
}

/**
 * 判断 pos 是否落在同一行的某对行内反引号之间。
 * @param {string} text
 * @param {number} pos
 * @returns {boolean}
 */
function isInsideInlineCode(text, pos) {
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
  const nl = text.indexOf('\n', pos);
  const lineEnd = nl === -1 ? text.length : nl;
  let open = -1;
  for (let i = lineStart; i < lineEnd; i++) {
    if (text[i] !== '`') continue;
    if (i > 0 && text[i - 1] === '\\') continue;
    if (open === -1) {
      open = i;
    } else {
      if (pos > open && pos < i) return true;
      open = -1;
    }
  }
  return false;
}

/**
 * 抽取文档中的 file:line 引用。
 * 优先用快照清单白名单扫描；清单里没有的路径再用宽松正则兜底（会被判为 unverified）。
 * @param {string} doc
 * @param {ReturnType<typeof buildSnapshotIndex>} [entries]
 * @returns {{file: string, start: number, end: number, index: number, length: number}[]}
 */
export function extractCitations(doc, entries = []) {
  const text = String(doc || '');
  const known = extractCitationsFromSnapshot(text, entries);

  const out = [...known];
  // 已被白名单命中的「引用文本本体」区间（不含前置分隔符）
  const knownTexts = new Set(known.map((c) => text.slice(c.index, c.index + c.length)));
  // 已知路径集合：用于识别「兜底正则只吃掉了路径后缀」的情况
  // （例如已知路径 `docs/my notes.md`，兜底可能只匹配到 `notes.md`）
  const knownPaths = entries.map((e) => e.rel);
  // 兜底：宽松正则找出「清单里没有的」引用形态。
  for (const m of text.matchAll(CITATION_FALLBACK_RE)) {
    const file = normPath(m[1]);
    if (!file || !/\.[A-Za-z0-9_]+$/u.test(file)) continue; // 无扩展名交给白名单扫描
    // 若该路径是某个已知路径的后缀（带空格/点目录路径被截断匹配），交给白名单扫描
    if (isSuffixFragment(file, knownPaths)) continue;
    const start = Number.parseInt(m[2], 10);
    if (!Number.isFinite(start)) continue;
    const end = m[3] ? Number.parseInt(m[3], 10) : start;
    // m[0] 可能含前置分隔符，引用本体从 m[0].length - (m[1].length + 行号部分) 处开始；
    // 这里直接用「文件:行号」的规范化文本与白名单命中做比对，避免重复计数。
    const fallbackText = `${file}:${start}${end !== start ? `-${end}` : ''}`;
    if (knownTexts.has(fallbackText)) continue;
    const bodyIndex = text.indexOf(fallbackText, m.index);
    if (bodyIndex < 0) continue;
    // 反引号内的行内代码字面量（如模型举例「避免把普通文本里的 `a.com:80` 当引用」）
    // 不是文件引用——否则既误标 [未核验]，又会把标记硬塞进反引号里破坏字面量。
    // 白名单（快照里真实存在的文件）在 extractCitationsFromSnapshot 中已经检查过，不受此限。
    if (isInsideInlineCode(text, bodyIndex)) continue;
    out.push({
      file,
      start,
      end: Number.isFinite(end) && end >= start ? end : start,
      index: bodyIndex,
      length: fallbackText.length,
    });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

/**
 * 抽取文档中的 file#symbol 锚点（白名单扫描 + 宽松兜底）。
 * @param {string} doc
 * @param {ReturnType<typeof buildSnapshotIndex>} [entries]
 * @returns {{file: string, symbol: string, index: number, length: number}[]}
 */
export function extractAnchors(doc, entries = []) {
  const text = String(doc || '');
  const out = [];
  const seen = new Set();
  const knownTexts = new Set();
  const knownPaths = entries.map((e) => e.rel);
  // 与引用抽取一致：同一路径的多种书写形态都要能匹配
  const variants = new Map();
  for (const e of entries) {
    for (const v of new Set([e.raw, e.rel])) {
      if (!v) continue;
      variants.set(v, e.rel);
    }
  }
  const paths = [...variants.keys()].sort((a, b) => b.length - a.length);
  for (const pathVariant of paths) {
    const rel = variants.get(pathVariant);
    const re = new RegExp(
      `(?<![A-Za-z0-9_./\\\\-])${escapeRe(pathVariant)}#([A-Za-z_$][\\w$]*)(?:@(\\d+))?`,
      'gu',
    );
    for (const m of text.matchAll(re)) {
      const key = `${m.index}:${rel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // 模型可能照抄符号索引里的 `文件#符号@行号` 格式：把可选的 `@数字` 一起吞进替换区间，
      // 由本地索引的真实行号覆盖，既不会拼出 `@423@999`，也不盲信模型自带的行号。
      const bare = `${pathVariant}#${m[1]}`;
      const body = m[2] ? `${bare}@${m[2]}` : bare;
      knownTexts.add(bare);
      knownTexts.add(body);
      out.push({ file: rel, symbol: m[1], index: m.index, length: body.length });
    }
  }
  // 兜底：清单外的路径（会被记为 unresolved，而不是伪造行号）
  for (const m of text.matchAll(ANCHOR_FALLBACK_RE)) {
    const file = normPath(m[1]);
    if (!file || !/\.[A-Za-z0-9_]+$/u.test(file)) continue;
    if (isSuffixFragment(file, knownPaths)) continue;
    const body = `${file}#${m[2]}`;
    if (knownTexts.has(body)) continue;
    const bodyIndex = text.indexOf(body, m.index);
    if (bodyIndex < 0) continue;
    out.push({ file, symbol: m[2], index: bodyIndex, length: body.length });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

/**
 * 把 `file#symbol` 锚点替换成 `file#symbol@行号`（行号由本地符号索引解析）。
 * 解析不到符号的锚点原样保留（并记入 unresolved）。
 * @param {string} doc
 * @param {ReturnType<typeof buildSnapshotIndex>} entries
 * @returns {{ text: string, resolved: {file: string, symbol: string, line: number}[], unresolved: {file: string, symbol: string, reason: string}[] }}
 */
export function resolveAnchors(doc, entries) {
  const anchors = extractAnchors(doc, entries);
  const resolved = [];
  const unresolved = [];
  if (!anchors.length) return { text: String(doc || ''), resolved, unresolved };

  // 从后往前替换，避免索引偏移
  const ordered = [...anchors].sort((a, b) => b.index - a.index);
  let text = String(doc || '');
  for (const a of ordered) {
    const entry = findEntry(a.file, entries);
    let line = 0;
    let reason = '文件不在已读取范围内';
    if (entry) {
      const hit = entry.symbols.find((s) => s.symbol === a.symbol);
      if (hit) {
        line = hit.line;
        reason = '';
      } else {
        reason = '符号索引中没有该符号（可能未抽到或模型杜撰）';
      }
    }
    if (line) {
      resolved.push({ file: a.file, symbol: a.symbol, line });
      const replacement = `${a.file}#${a.symbol}@${line}`;
      text = text.slice(0, a.index) + replacement + text.slice(a.index + a.length);
    } else {
      unresolved.push({ file: a.file, symbol: a.symbol, reason });
    }
  }
  return { text, resolved, unresolved };
}

/**
 * 机械核验文档中的 file:line 引用：
 *   - 文件不在快照内 → 未核验（可能是模型编造的文件）
 *   - 行号超出**原始文件总行数** → 未核验
 *   - 行号在原始文件内、但落在因预算截断而不可见的区间 → 单独记为 unverifiable-visible，
 *     标 [不可见]，不误报为越界或文件不存在
 *   - 否则核验通过
 * @param {string} doc
 * @param {ReturnType<typeof buildSnapshotIndex>} entries
 * @returns {{ verified: number, unverified: number, citations: object[] }}
 */
export function verifyCitations(doc, entries) {
  const citations = extractCitations(doc, entries);
  let verified = 0;
  const details = [];
  for (const c of citations) {
    const entry = findEntry(c.file, entries);
    let status = 'verified';
    let note = '';
    if (!entry) {
      status = 'unverified';
      note = '引用的文件不在已读取范围内';
    } else if (c.start < 1) {
      status = 'unverified';
      note = `行号(${c.start})不是正整数`;
    } else {
      // 边界核验用原始文件行数（totalLines），不是快照里可见的行数
      const totalLines = entry.totalLines ?? entry.lineCount;
      if (c.end > totalLines) {
        status = 'unverified';
        note = `行号(${c.start}${c.end !== c.start ? `-${c.end}` : ''})超出文件总行数(${totalLines})`;
      } else if (c.end > entry.lineCount) {
        // 行号在文件内，但超出可见区间（文件被预算截断）
        status = 'unverifiable';
        note = `行号(${c.start}${c.end !== c.start ? `-${c.end}` : ''})在文件内但超出可见范围(可见 ${entry.lineCount} 行)`;
      } else {
        verified++;
      }
    }
    details.push({ ...c, status, note });
  }
  return {
    verified,
    unverified: details.filter((d) => d.status === 'unverified').length,
    unverifiable: details.filter((d) => d.status === 'unverifiable').length,
    citations: details,
  };
}

/**
 * 对生成文档做一次完整的「锚点解析 + 引文核验」：
 *   1. 把 file#symbol 解析成 file#symbol@行号；
 *   2. 对所有 file:line 引用逐条核验；
 *   3. 在未通过核验的引用后追加 [未核验]（超出可见范围的追加 [不可见]）；
 *   4. 返回可用于 slices.json 的结构化结果。
 * @param {string} doc
 * @param {{relative: string, content: string, symbols?: object[], totalLines?: number}[]} files
 * @returns {{ text: string, stats: object }}
 */
export function verifyDocumentCitations(doc, files) {
  const entries = buildSnapshotIndex(files);
  const { text: anchored, resolved, unresolved } = resolveAnchors(doc, entries);
  const { verified, unverified, unverifiable, citations } = verifyCitations(anchored, entries);

  // 给未通过的引用打标记（从后往前，避免偏移）
  let text = anchored;
  const bad = citations
    .filter((c) => c.status === 'unverified' || c.status === 'unverifiable')
    .sort((a, b) => b.index - a.index);
  for (const c of bad) {
    const end = c.index + c.length;
    const expected = `${c.file}:${c.start}${c.end !== c.start ? `-${c.end}` : ''}`;
    if (text.slice(c.index, end) !== expected) {
      // 位置因锚点替换而偏移，放弃精确打标（统计仍然有效）
      continue;
    }
    const tag = c.status === 'unverifiable' ? ' [不可见]' : ' [未核验]';
    text = `${text.slice(0, end)}${tag}${text.slice(end)}`;
  }

  return {
    text,
    stats: {
      verified,
      unverified,
      unverifiable,
      anchorsResolved: resolved.length,
      anchorsUnresolved: unresolved.length,
      citations: citations.map((c) => ({
        file: c.file,
        line: c.start,
        endLine: c.end,
        status: c.status,
        note: c.note || undefined,
      })),
      anchors: resolved.map((r) => ({ file: r.file, symbol: r.symbol, line: r.line })),
      unresolvedAnchors: unresolved.map((u) => ({
        file: u.file,
        symbol: u.symbol,
        reason: u.reason || undefined,
      })),
    },
  };
}
