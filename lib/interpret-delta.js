/**
 * interpret-delta.js — 迭代自述的「改动量阈值」判据（确定性，零外部依赖）。
 *
 * 场景：一份代码/工作区已经有过一次完整自述（基线 `.interpret.md` + `.slices.json`），
 * 后来又做了修改，执行 AI 再次写自述时，需要决定这次产物是：
 *   - `full`：完全生成一份新的完整基线自述（覆盖旧基线，压实补丁链）；
 *   - `patch`：单开一个补丁文件（`<名>.interpret.patch-NN.md`），不动基线。
 *
 * 判据（满足任一即 `full`，否则 `patch`）：
 *   1. 核心代码增改 > 100 行（按 diff 增改行数，含删含增；排除测试/文档/锁文件/生成文件）；
 *   2. 旧快照锚点失效率 > 20%（基线里的 `文件#符号` 与已核验 `file:line` 在新代码里失效的比例）；
 *   3. 命中语义骨架（执行 AI 可在自述草稿里声明 `<!-- ai-history: semantic-major -->`，
 *      该声明**只能升级为 full、不能降级为 patch**）；
 *   4. 补丁累计 ≥ 3 个（压实为一份新的完整基线）。
 *   另：补丁是相对当前基线的增量；只要本次落成新完整基线（无论因哪条触发），
 *   旧补丁就已被新基线覆盖，一律清掉，避免与新基线混链或被重复计数。
 *   5. 既有基线存在但旁挂 slices 缺失/损坏，或缺少任务前指纹（保守重建完整基线）。
 *
 * 纯函数 + 只读文件系统；写盘仍由调用方走 finalizeFileInterpretation。
 * 核心层唯一事实来源，DSH 与 WorkBuddy 共用同一份判据。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { extractSymbols, isCodeFile } from './code-importance.js';
import { prepareFileInterpretation } from './file-interpret.js';

export const DEFAULT_DELTA_THRESHOLDS = Object.freeze({
  maxCoreChangedLines: 100,
  maxAnchorStaleRate: 0.2,
  maxPatchesBeforeCompact: 3,
});

/** 执行 AI 在自述草稿里声明「命中语义骨架」的标记（只升级、不降级）。 */
export const SEMANTIC_MAJOR_MARKER = '<!-- ai-history: semantic-major -->';

const IGNORED_DIRS = new Set([
  '.git', '.svn', '.hg', 'node_modules', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.cache', '__pycache__', '.venv', 'venv', '.idea', '.vscode',
  '.workbuddy-ai', '.kilo',
]);
const DOC_EXTS = new Set(['.md', '.mdx', '.rst', '.txt', '.adoc', '.org']);
const LOCK_NAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json',
  'cargo.lock', 'poetry.lock', 'gemfile.lock', 'composer.lock', 'go.sum',
  'bun.lockb', 'deno.lock', 'pdm.lock', 'uv.lock',
]);
const TEST_SEG_RE = /(^|\/)(test|tests|__tests__|spec|e2e)(\/|$)/i;
const TEST_FILE_RE = /(?:\.(?:test|spec)\.[^.]+$)|(^test_)|(_test\.)|^test\.[^.]+$/i;
const GENERATED_NAME_RE = /\.interpret\.|\.(?:slices|error)\.txt$|\.slices\.json$|\.min\.js$|\.min\.css$|\.map$/i;
const MAX_FINGERPRINT_FILES = 1000;
const MAX_FINGERPRINT_BYTES = 2 * 1024 * 1024;

function normRel(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\.\//u, '');
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** 是否计入「核心代码」增改行数。 */
export function isCoreCodeFile(rel) {
  const norm = normRel(rel);
  if (!norm) return false;
  const segs = norm.split('/');
  const base = segs[segs.length - 1];
  if (segs.some((s) => IGNORED_DIRS.has(s))) return false;
  if (GENERATED_NAME_RE.test(base)) return false;
  if (LOCK_NAMES.has(base.toLowerCase()) || base.endsWith('.lock')) return false;
  if (DOC_EXTS.has(path.extname(base).toLowerCase())) return false;
  if (TEST_SEG_RE.test(norm) || TEST_FILE_RE.test(base)) return false;
  return isCodeFile(base);
}

function hashLine(line) {
  return crypto.createHash('sha1').update(line).digest('hex').slice(0, 12);
}

/**
 * 抓取工作区核心代码的逐行指纹：{ 相对路径: [行指纹...] }。
 * 存行指纹而非源码本身，既避免把源码复制进核验产物，又能做精确的行级 diff。
 */
export function snapshotCoreFingerprint(workspace) {
  const root = path.resolve(workspace);
  const out = {};
  let count = 0;
  const walk = (dir, rel) => {
    if (count >= MAX_FINGERPRINT_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (count >= MAX_FINGERPRINT_FILES) return;
      const abs = path.join(dir, ent.name);
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        walk(abs, relPath);
      } else if (ent.isFile()) {
        if (!isCoreCodeFile(relPath)) continue;
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch {
          continue;
        }
        if (stat.size > MAX_FINGERPRINT_BYTES) continue;
        let text;
        try {
          text = fs.readFileSync(abs, 'utf8');
        } catch {
          continue;
        }
        out[relPath] = text.split(/\r?\n/u).map(hashLine);
        count++;
      }
    }
  };
  walk(root, '');
  return out;
}

/** 两个行序列之间「增 + 删」的行数：大文件用直方图兜底，避免 O(n*m) 爆掉。 */
function addedDeletedLines(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  if (n * m > 2_000_000) {
    const ca = new Map();
    const cb = new Map();
    for (const x of a) ca.set(x, (ca.get(x) || 0) + 1);
    for (const x of b) cb.set(x, (cb.get(x) || 0) + 1);
    let common = 0;
    for (const [k, v] of ca) common += Math.min(v, cb.get(k) || 0);
    return (n - common) + (m - common);
  }
  let prev = new Uint32Array(m + 1);
  let cur = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    cur[m] = 0;
    for (let j = m - 1; j >= 0; j--) {
      cur[j] = a[i] === b[j] ? prev[j + 1] + 1 : Math.max(prev[j], cur[j + 1]);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  const lcs = prev[0];
  return (n - lcs) + (m - lcs);
}

/**
 * 计算前后两份核心代码指纹的增改总行数（含删含增）。
 * @returns {{ total: number, perFile: {file: string, changed: number}[] }}
 */
export function countChangedCoreLines(before = {}, after = {}) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  let total = 0;
  const perFile = [];
  for (const rel of keys) {
    const changed = addedDeletedLines(before[rel] || [], after[rel] || []);
    if (changed > 0) {
      total += changed;
      perFile.push({ file: rel, changed });
    }
  }
  perFile.sort((a, b) => b.changed - a.changed);
  return { total, perFile };
}

/**
 * 计算旧快照锚点 / 已核验引文在新代码里的失效率。
 * @param {object | null} previousSlices 旧基线 `.slices.json`
 * @param {{relative: string, content: string, symbols?: object[], totalLines?: number}[]} currentFiles
 * @returns {{ total: number, stale: number, rate: number, details: object[] }}
 */
export function computeAnchorStaleness(previousSlices, currentFiles = []) {
  const index = new Map();
  for (const f of currentFiles) {
    const rel = normRel(f.relative);
    const symbols = f.symbols || extractSymbols(f.content || '');
    const totalLines = f.totalLines ?? String(f.content || '').split(/\r?\n/u).length;
    index.set(rel.toLowerCase(), {
      rel,
      symbols: new Set(symbols.map((s) => s.symbol)),
      totalLines,
    });
  }
  const find = (file) => {
    const norm = normRel(file).toLowerCase();
    if (index.has(norm)) return index.get(norm);
    return [...index.values()].find((e) => e.rel.toLowerCase().endsWith(`/${norm}`)) || null;
  };
  const details = [];
  for (const a of previousSlices?.anchors || []) {
    if (a.status && a.status !== 'resolved') continue;
    const entry = find(a.file);
    const ok = Boolean(entry && entry.symbols.has(a.symbol));
    details.push({ kind: 'anchor', file: a.file, symbol: a.symbol, stale: !ok });
  }
  for (const c of previousSlices?.citations || []) {
    if (c.status && c.status !== 'verified') continue;
    const entry = find(c.file);
    const ok = Boolean(entry && (c.endLine ?? c.line) <= entry.totalLines);
    details.push({ kind: 'citation', file: c.file, line: c.line, stale: !ok });
  }
  const total = details.length;
  const stale = details.filter((d) => d.stale).length;
  return { total, stale, rate: total ? stale / total : 0, details };
}

/** 草稿里是否含「命中语义骨架」声明（只能升级为 full，不能降级）。 */
export function hasSemanticMajorMarker(text) {
  return /ai-history:\s*semantic-major/u.test(String(text || ''));
}

/**
 * 纯决策函数：满足任一 full 条件即 `full`，否则 `patch`。
 * 注意：`semanticMajor` 只能把结果推向 full，没有任何「强制 patch」的入口。
 */
export function classifyInterpretDelta({
  hasBaseline = false,
  slicesUnreadable = false,
  beforeMissing = false,
  coreChangedLines = 0,
  anchorStaleRate = 0,
  anchorTotal = 0,
  anchorStale = 0,
  patchCount = 0,
  semanticMajor = false,
  thresholds = DEFAULT_DELTA_THRESHOLDS,
} = {}) {
  const t = { ...DEFAULT_DELTA_THRESHOLDS, ...(thresholds || {}) };
  const reasons = [];
  let mode = 'patch';
  if (!hasBaseline) {
    mode = 'full';
    reasons.push('无既有基线快照，生成完整自述');
  } else if (slicesUnreadable) {
    mode = 'full';
    reasons.push('既有基线缺少可读的旁挂 slices，无法度量锚点失效，保守重建完整基线');
  } else if (beforeMissing) {
    mode = 'full';
    reasons.push('缺少任务前代码快照，无法度量改动量，保守生成完整自述');
  } else if (coreChangedLines > t.maxCoreChangedLines) {
    mode = 'full';
    reasons.push(`核心代码增改 ${coreChangedLines} 行 > ${t.maxCoreChangedLines} 行`);
  } else if (anchorStaleRate > t.maxAnchorStaleRate) {
    mode = 'full';
    reasons.push(`旧快照锚点失效率 ${(anchorStaleRate * 100).toFixed(1)}% > ${(t.maxAnchorStaleRate * 100).toFixed(1)}%`);
  } else if (semanticMajor) {
    mode = 'full';
    reasons.push('执行 AI 声明命中语义骨架（升级为完整自述）');
  } else if (patchCount >= t.maxPatchesBeforeCompact) {
    mode = 'full';
    reasons.push(`补丁累计 ${patchCount} 个 ≥ ${t.maxPatchesBeforeCompact}，压实补丁链为完整自述`);
  } else {
    reasons.push(
      `核心代码增改 ${coreChangedLines} 行 ≤ ${t.maxCoreChangedLines}，` +
      `锚点失效 ${(anchorStaleRate * 100).toFixed(1)}%，补丁 ${patchCount} 个 < ${t.maxPatchesBeforeCompact}，单开补丁文件`,
    );
  }
  // 补丁是相对当前基线的增量：只要本次落成新完整基线，旧补丁就已被新基线覆盖，
  // 必须一并清掉（否则旧补丁会继续被 listPatchFiles 计数，下一次又触发压实，且与新基线混链）。
  const compact = mode === 'full' && patchCount > 0;
  if (mode === 'full' && patchCount > 0) {
    if (patchCount >= t.maxPatchesBeforeCompact) {
      if (!reasons.some((r) => r.startsWith('补丁累计'))) {
        reasons.push(`同时压实既有补丁链（补丁累计 ${patchCount} 个 ≥ ${t.maxPatchesBeforeCompact}）`);
      }
    } else {
      reasons.push(`同时合并并清掉 ${patchCount} 个旧补丁（新基线已覆盖其内容）`);
    }
  }
  return {
    mode,
    compact,
    coreChangedLines,
    anchorStaleRate,
    anchorTotal,
    anchorStale,
    patchCount,
    semanticMajor: Boolean(semanticMajor),
    reasons,
    thresholds: t,
  };
}

function readSlices(docPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(`${docPath}.slices.json`, 'utf8'));
    // 形状校验：损坏/截断/非对象一律当作不可读，交给判据保守重建完整基线
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.files)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 补丁文件路径：`<名>.interpret.md` → `<名>.interpret.patch-01.md`。 */
export function patchFilePath(baselinePath, index) {
  const dir = path.dirname(baselinePath);
  const stem = path.basename(baselinePath).replace(/\.interpret\.md$/iu, '');
  return path.join(dir, `${stem}.interpret.patch-${String(index).padStart(2, '0')}.md`);
}

/** 列出工作区里按序号排列的既有补丁文件。 */
export function listPatchFiles(baselinePath) {
  const dir = path.dirname(baselinePath);
  const stem = path.basename(baselinePath).replace(/\.interpret\.md$/iu, '');
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const re = new RegExp(`^${escapeRe(stem)}\\.interpret\\.patch-(\\d+)\\.md$`, 'iu');
  return entries
    .map((e) => ({ name: e, m: e.match(re) }))
    .filter((x) => x.m)
    .map((x) => ({ path: path.join(dir, x.name), index: Number.parseInt(x.m[1], 10) }))
    .sort((a, b) => a.index - b.index);
}

/**
 * 高层入口：基于工作区当前状态、任务前指纹与自述草稿，算出本次该写哪里、为什么。
 * @param {{ workspace: string, baselinePath: string, beforeFingerprint?: object|null, draftText?: string, semanticMajor?: boolean, thresholds?: object, currentSnapshot?: object|null }} args
 */
export function decideInterpretOutput({
  workspace,
  baselinePath,
  beforeFingerprint = null,
  draftText = '',
  semanticMajor,
  thresholds,
  currentSnapshot = null,
}) {
  const baselineExists = fs.existsSync(baselinePath);
  const previousSlices = baselineExists ? readSlices(baselinePath) : null;
  const hasBaseline = baselineExists || Boolean(previousSlices);
  const afterFingerprint = snapshotCoreFingerprint(workspace);
  const changed = countChangedCoreLines(beforeFingerprint || {}, afterFingerprint);
  // 调用方已备好当前工作区快照时直接复用，避免同一工作区在一次收尾里被完整遍历多次
  const snapshot = currentSnapshot || prepareFileInterpretation(workspace, undefined).snapshot;
  const staleness = previousSlices
    ? computeAnchorStaleness(previousSlices, snapshot.files)
    : { total: 0, stale: 0, rate: 0, details: [] };
  const patches = listPatchFiles(baselinePath);
  const sMajor = semanticMajor === undefined ? hasSemanticMajorMarker(draftText) : Boolean(semanticMajor);
  const decision = classifyInterpretDelta({
    hasBaseline,
    slicesUnreadable: hasBaseline && !previousSlices,
    beforeMissing: hasBaseline && beforeFingerprint == null,
    coreChangedLines: changed.total,
    anchorStaleRate: staleness.rate,
    anchorTotal: staleness.total,
    anchorStale: staleness.stale,
    patchCount: patches.length,
    semanticMajor: sMajor,
    thresholds,
  });
  const finalPath = decision.mode === 'full' ? baselinePath : patchFilePath(baselinePath, patches.length + 1);
  return {
    decision,
    finalPath,
    baselinePath,
    afterFingerprint,
    changed,
    staleness,
    patches,
    currentSnapshot: snapshot,
  };
}

/** 写入 slices 的 delta 元数据（不含逐条 staleness 明细，避免产物膨胀）。 */
export function deltaSlicesMeta(decision, afterFingerprint, finalPath) {
  return {
    delta: {
      mode: decision.mode,
      compact: decision.compact,
      coreChangedLines: decision.coreChangedLines,
      anchorStaleRate: decision.anchorStaleRate,
      anchorStale: decision.anchorStale,
      anchorTotal: decision.anchorTotal,
      patchCount: decision.patchCount,
      semanticMajor: decision.semanticMajor,
      reasons: decision.reasons,
      thresholds: decision.thresholds,
      finalPath,
      // 完整基线才携带核心代码指纹，作为下一次度量改动量的「任务前」基准
      coreFingerprint: decision.mode === 'full' ? afterFingerprint : null,
    },
  };
}
