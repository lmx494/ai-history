/**
 * file-interpret.js — /h <路径>：读取目标文件或目录，生成一份中文 Markdown interpret 文档。
 *
 * 约束：
 *   - 只读用户指定的路径，不修改源文件；interpret 文档写入：
 *     - 文件目标：同目录 `<target>.interpret.md`
 *     - 目录目标：目标目录内部 `<target>/<目录名>.interpret.md`
 *   - 调用模型只有 deps.chat 一个出口；未注入时由上层 fail-closed。
 *   - 内容超限时显式截断并在提示词里告知模型，禁止脑补未读取的内容。
 *
 * 「深度代码解读」相关的确定性能力（不依赖模型）：
 *   - 目录快照按重要性分配预算（lib/code-importance.js）：入口文件、被引用次数多、
 *     代码类优先，文档类降权；不再一刀切 8k 截断核心文件。
 *   - 锚点引用 `文件#符号` 本地解析回行号（lib/citation-verify.js）。
 *   - 文档里的 `file:line` 引用逐条机械核验，未通过的标 [未核验]。
 *   - 旁挂 `<输出>.slices.json`：锚点、核验结果、读取覆盖清单。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeChatText } from './history.js';
import { stripOuterQuotes } from './session-bundle.js';
import {
  allocateCharBudget,
  countIncomingReferences,
  extractSymbols,
  isCodeFile,
  isDocFile,
  isEntryName,
  scoreFiles,
} from './code-importance.js';
import { verifyDocumentCitations } from './citation-verify.js';

const MAX_SINGLE_CHARS = 120_000;
// 目录级预算：全部候选文件按重要性排序后**整体入选**，不再按固定文件数截断。
// 预算分配按「先保底、再按分数从高到低依次读全」：150k 字符能让一个常规仓库的
// 全部核心代码文件完整入选，文档/测试/运维脚本只拿保底开头，避免核心文件被截成半截。
const MAX_DIR_CHARS = 150_000;
// 单文件上限不再是「一刀切 8k」：核心文件优先吃满目录预算（见 allocateCharBudget），
// 这里只是防止单个超大文件独占全部预算的硬上限。
const MAX_PER_FILE_CHARS = 60_000;
const MIN_PER_FILE_CHARS = 1_200;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 400;
// 候选收集的硬安全上限（防超大目录把重要性统计拖垮）；树展示超 400 行只截断树字符串，
// 绝不连带停止收集候选（否则超出的文件既不进 selected 也不进 dropped，从覆盖账本里静默蒸发）。
const MAX_COLLECT_CANDIDATES = 1_000;
const MAX_DEPTH = 6;
// 候选文件总数保护：仅在候选数量超过该值时才淘汰，且**保底**保留入口文件与
// 高被引用核心文件（见 selectByImportance），淘汰项与原因全部记录进 coverage。
const MAX_CANDIDATE_FILES = 200;

const IGNORED_DIRS = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  '.workbuddy-ai',
  '.kilo',
]);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf',
  '.zip', '.7z', '.rar', '.gz', '.tar', '.bz2', '.xz',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.pyc', '.pyo', '.o', '.obj', '.lib',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.webm', '.wav', '.flac',
  '.sqlite', '.db', '.wasm',
]);

/**
 * 计算 interpret 文档输出路径：
 *   - 文件目标：同目录 `<file>.interpret.md`
 *   - 目录目标：目标目录内部 `<dir>/<dirName>.interpret.md`
 * @param {string} target
 * @param {'file' | 'directory'} kind
 */
export function interpretOutputPath(target, kind) {
  if (kind === 'directory') {
    const base = path.basename(target) || 'interpret';
    return path.join(target, `${base}.interpret.md`);
  }
  return `${target}.interpret.md`;
}

function isGeneratedArtifact(name) {
  return (
    name.endsWith('.interpret.md') ||
    name.endsWith('.interpret.draft.md') ||
    name.endsWith('.interpret.md.error.txt') ||
    name.endsWith('.interpret.md.slices.json') ||
    name.endsWith('.interpret.md.slices.json.error.txt') ||
    /\.interpret\.patch-\d+\.md(?:\.error\.txt|\.slices\.json)?$/u.test(name) ||
    name.endsWith('.解读.md') ||
    name.endsWith('.解读.md.error.txt') ||
    name.endsWith('.解读.md.slices.json')
  );
}

/**
 * 解析并校验 /h 的路径输入：去引号、展开 ~、相对路径按 cwd 解析为绝对路径。
 * @param {string} input
 * @param {string | undefined} cwd
 * @returns {{ target: string, kind: 'file' | 'directory', stat: import('node:fs').Stats }}
 */
export function resolveInputPath(input, cwd) {
  let raw = stripOuterQuotes(typeof input === 'string' ? input : '');
  if (!raw) {
    throw new Error('ERR_HISTORY_EMPTY_PATH: 缺少文件或目录路径（用法：/h <文件或目录路径>）');
  }
  if (raw === '~') {
    raw = os.homedir();
  } else if (/^~[\\/]/u.test(raw)) {
    raw = path.join(os.homedir(), raw.slice(2));
  }
  const base = typeof cwd === 'string' && cwd.trim().length > 0 ? path.resolve(cwd.trim()) : process.cwd();
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`ERR_HISTORY_PATH_NOT_FOUND: 路径不存在：${target}`);
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new Error(`ERR_HISTORY_PATH_UNSUPPORTED: 仅支持文件或目录：${target}`);
  }
  return { target, kind: stat.isDirectory() ? 'directory' : 'file', stat };
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function readTextFile(file) {
  const stat = fs.statSync(file);
  const length = Math.min(stat.size, MAX_READ_BYTES);
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  let bytes = 0;
  try {
    bytes = fs.readSync(fd, buf, 0, length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const slice = buf.subarray(0, bytes);
  if (looksBinary(slice)) return { binary: true, size: stat.size };
  // 原始总行数必须来自**完整文件**，而不是这里读到的前 MAX_READ_BYTES 字节：
  // 引文核验（citation-verify）用 totalLines 做行号边界判断，
  // 若文件超过读取上限，只统计了前半段，文件后半段的合法行号会被误判为越界。
  let totalLines = null;
  if (stat.size > bytes) {
    try {
      const full = fs.readFileSync(file, 'utf8');
      totalLines = full.split(/\r?\n/u).length;
    } catch {
      totalLines = null; // 读不到全文就退回可见行数（citation-verify 会标注为未核验）
    }
  }
  return {
    binary: false,
    size: stat.size,
    text: slice.toString('utf8'),
    truncated: stat.size > bytes,
    totalLines,
  };
}

function snapshotFile(target, stat) {
  if (BINARY_EXTS.has(path.extname(target).toLowerCase())) {
    throw new Error(`ERR_HISTORY_BINARY_PATH: 目标是二进制/非文本文件，无法解读：${target}`);
  }
  const read = readTextFile(target);
  if (read.binary) {
    throw new Error(`ERR_HISTORY_BINARY_PATH: 目标看起来是二进制文件，无法解读：${target}`);
  }
  let text = read.text;
  let truncated = read.truncated;
  // 原始总行数必须在**所有截断之前**统计：引文行号边界核验要用它，
  // 否则被截断文件的合法后续行会被误判为「超出文件总行数」。
  // read.totalLines 由 readTextFile 按完整文件统计；读不到全文时退回可见行数。
  const totalLines = read.totalLines ?? read.text.split(/\r?\n/u).length;
  if (text.length > MAX_SINGLE_CHARS) {
    text = text.slice(0, MAX_SINGLE_CHARS);
    truncated = true;
  }
  if (!text.trim()) {
    throw new Error(`ERR_HISTORY_EMPTY_PATH: 目标文件为空，无法解读：${target}`);
  }
  return {
    kind: 'file',
    target,
    displayName: path.basename(target),
    tree: '',
    files: [
      {
        relative: path.basename(target),
        content: text,
        truncated,
        size: stat.size,
        totalLines,
        score: 100,
        inDegree: 0,
        kind: isCodeFile(path.basename(target)) ? 'code' : isDocFile(path.basename(target)) ? 'doc' : 'config',
        symbols: extractSymbols(text),
      },
    ],
    totalChars: text.length,
    truncated,
  };
}

/**
 * 按重要性挑选参与解读的文件。
 *
 * 与旧实现的差别（旧实现是 `ranked.slice(0, MAX_DIR_FILES)`，固定 40 个硬砍）：
 *   - 候选数 ≤ MAX_CANDIDATE_FILES 时**全部入选**，不砍任何文件；
 *   - 超过上限时，才按「保底优先」淘汰：
 *       保底集合 = 全部入口文件 + 分数最高的核心文件（分数已综合入口/被引用次数/体量等维度）；
 *       其余按分数从低到高淘汰，逐项记录 skippedReason。
 *   - 每个被淘汰的候选都带 reason 写进 coverage，供人工复核。
 *
 * @param {{rel: string, abs: string, size: number}[]} ranked 已按分数降序排列
 * @param {Map<string, number>} scores
 * @param {Map<string, number>} incoming
 * @returns {{ selected: object[], dropped: {rel: string, score: number, inDegree: number, reason: string}[] }}
 */
function selectByImportance(ranked, scores, incoming) {
  if (ranked.length <= MAX_CANDIDATE_FILES) {
    return { selected: ranked, dropped: [] };
  }
  // 保底集合：全部入口文件 + 分数最高的若干核心文件。
  // 说明：这里的「核心文件」按综合分数选取，分数本身已包含被引用次数（inDegree）维度，
  // 不是纯粹按被引用次数排序；改动前请先看 code-importance.js 的打分口径。
  // 保底只保证「核心不因排序靠后被挤掉」，不豁免候选总数上限。
  const keep = new Set();
  for (const c of ranked) {
    if (isEntryName(path.basename(c.rel))) keep.add(c.rel);
  }
  const coreQuota = Math.max(10, Math.floor(MAX_CANDIDATE_FILES * 0.6));
  let coreCount = 0;
  for (const c of ranked) {
    if (coreCount >= coreQuota) break;
    coreCount++;
    keep.add(c.rel);
  }

  // 保底文件无条件保留（数量已知：keep.size）。
  // 剩下的名额按分数从高到低给非保底文件；名额用完后，其余按分数从低到高淘汰。
  // 保底集合本身若已超过上限，则只保留其中分数最高的那些。
  const dropped = [];
  const keepFiles = ranked.filter((c) => keep.has(c.rel));
  const restFiles = ranked.filter((c) => !keep.has(c.rel));
  const keepBudget = Math.min(keepFiles.length, MAX_CANDIDATE_FILES);
  const selected = [...keepFiles.slice(0, keepBudget)];
  // 保底集合自己就超限时：被挤掉的保底文件按「分数最低」淘汰并记录原因。
  for (const c of keepFiles.slice(keepBudget)) {
    dropped.push({
      rel: c.rel,
      score: scores.get(c.rel) || 0,
      inDegree: incoming.get(c.rel) || 0,
      reason: '候选文件数上限低于保底集合大小，按分数淘汰最次要文件',
    });
  }
  // 非保底文件：按分数从高到低补足剩余名额。
  const restBudget = MAX_CANDIDATE_FILES - selected.length;
  for (let i = 0; i < restFiles.length; i++) {
    const c = restFiles[i];
    if (i < restBudget) {
      selected.push(c);
      continue;
    }
    dropped.push({
      rel: c.rel,
      score: scores.get(c.rel) || 0,
      inDegree: incoming.get(c.rel) || 0,
      reason: '分数低于入选阈值，未进入候选文件数上限内的解读范围',
    });
  }
  selected.sort((a, b) => ranked.indexOf(a) - ranked.indexOf(b));
  // 按 rank 排序。ranked 本身是按分数**降序**排列的，所以 rank 越小 = 分数越高。
  // 注意不能用 ranked.indexOf({ rel: a.rel })——那是对新对象字面量
  // 取 indexOf，恒为 -1，比较器恒为 0，排序会整体失效。
  // 方向：rank 升序 = 分数降序，首位是**分数最高**的淘汰项（即最接近入选门槛、
  // 最该被人复核的那个），末位是最次要（分数最低）的淘汰项。
  // droppedByLimitNames 取前若干个时，展示的正是「最接近入选门槛」的淘汰项。
  const rankOf = new Map(ranked.map((c, i) => [c.rel, i]));
  dropped.sort((a, b) => (rankOf.get(a.rel) ?? 0) - (rankOf.get(b.rel) ?? 0));
  return { selected, dropped };
}

function snapshotDirectory(target, outputPath) {
  const excluded = new Set(
    [
      outputPath,
      outputPath ? `${outputPath}.error.txt` : null,
      outputPath ? `${outputPath}.slices.json` : null,
      outputPath ? `${outputPath}.slices.json.error.txt` : null,
    ]
      .filter(Boolean)
      .map((p) => path.resolve(p).toLowerCase()),
  );

  // 阶段一：遍历目录，收集候选文件与完整目录树（不再边走边丢弃文件）。
  // 关键改动：不再按字母序「读到 40 个就停」，而是先收集全部候选，
  // 再按重要性打分挑选，这样入口文件不会被 scripts/ 之后的文件名挤掉。
  const candidates = [];
  const treeLines = [];
  let skipped = 0;
  let treeTruncated = false;
  let collectOverflow = 0;
  const seenDirs = new Set();

  const pushTreeLine = (line) => {
    if (treeLines.length < MAX_TREE_ENTRIES) treeLines.push(line);
    else treeTruncated = true;
  };

  const collect = (dir, rel, depth) => {
    if (seenDirs.has(dir)) return;
    seenDirs.add(dir);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped++;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (excluded.has(path.resolve(abs).toLowerCase())) {
        skipped++;
        continue;
      }
      if (ent.isFile() && isGeneratedArtifact(ent.name)) {
        skipped++;
        continue;
      }
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) {
          skipped++;
          continue;
        }
        pushTreeLine(`${'  '.repeat(depth)}${ent.name}/`);
        if (depth < MAX_DEPTH) collect(abs, relPath, depth + 1);
      } else if (ent.isFile()) {
        if (BINARY_EXTS.has(path.extname(ent.name).toLowerCase())) {
          skipped++;
          continue;
        }
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch {
          skipped++;
          continue;
        }
        if (stat.size === 0 || stat.size > MAX_READ_BYTES) {
          skipped++;
          continue;
        }
        if (candidates.length < MAX_COLLECT_CANDIDATES) candidates.push({ rel: relPath, abs, size: stat.size });
        else collectOverflow++;
        pushTreeLine(`${'  '.repeat(depth)}${ent.name}`);
      }
    }
  };

  collect(target, '', 0);
  if (candidates.length === 0) {
    throw new Error(`ERR_HISTORY_NO_TEXT_FILES: 目录内没有可读取的文本文件：${target}`);
  }

  // 阶段二：重要性打分 —— 入口文件、被引用次数、代码/配置/文档类别、大小、深度。
  const relPaths = candidates.map((c) => c.rel);
  const incoming = countIncomingReferences(target, relPaths);
  const scores = scoreFiles(candidates, incoming);

  // 阶段三：按分数排序。**不再按固定文件数取前 N**——核心文件不会因为排在
  // 第 41 位而被丢掉。只有当候选数超过 MAX_CANDIDATE_FILES（防爆保护）时才淘汰，
  // 且淘汰前先保底留下入口文件与高被引用核心文件，淘汰项与原因全部记录。
  const ranked = [...candidates].sort((a, b) => {
    const d = (scores.get(b.rel) || 0) - (scores.get(a.rel) || 0);
    if (d !== 0) return d;
    return b.size - a.size;
  });
  const { selected, dropped } = selectByImportance(ranked, scores, incoming);

  // 阶段四：先拿到入选文件的真实字符长度，再按重要性分配字符预算。
  // 预读结果缓存复用（不二次读盘）；二进制文件 charLength 记 0，不在预算分配里占名额。
  const preRead = new Map();
  const budgetInputs = [];
  for (const c of selected) {
    const read = readTextFile(c.abs);
    preRead.set(c.rel, read);
    budgetInputs.push({ ...c, charLength: read.binary ? 0 : read.text.length });
  }
  const budgets = allocateCharBudget(budgetInputs, scores, MAX_DIR_CHARS, {
    maxPerFile: MAX_PER_FILE_CHARS,
    minPerFile: MIN_PER_FILE_CHARS,
  });

  const files = [];
  let totalChars = 0;
  const readFailures = [];
  for (const c of selected) {
    const budget = Math.min(budgets.get(c.rel) || 0, MAX_PER_FILE_CHARS);
    if (budget < MIN_PER_FILE_CHARS && totalChars >= MAX_DIR_CHARS) {
      skipped++;
      readFailures.push({ rel: c.rel, reason: '目录字符预算已用尽，未读取' });
      continue;
    }
    const read = preRead.get(c.rel) || readTextFile(c.abs);
    if (read.binary) {
      skipped++;
      readFailures.push({ rel: c.rel, reason: '二进制文件，未读取' });
      continue;
    }
    let text = read.text;
    let truncated = read.truncated;
    // 原始总行数（用于引文行号边界核验，不能用截断后的可见行数）
    // read.totalLines 由 readTextFile 按完整文件统计；读不到全文时退回可见行数。
    const totalLines = read.totalLines ?? read.text.split(/\r?\n/u).length;
    if (text.length > budget) {
      text = text.slice(0, budget);
      truncated = true;
    }
    totalChars += text.length;
    files.push({
      relative: c.rel,
      content: text,
      truncated,
      size: c.size,
      totalLines,
      score: scores.get(c.rel) || 0,
      inDegree: incoming.get(c.rel) || 0,
      kind: isCodeFile(path.basename(c.rel)) ? 'code' : isDocFile(path.basename(c.rel)) ? 'doc' : 'config',
      symbols: extractSymbols(text),
    });
  }

  if (files.length === 0) {
    throw new Error(`ERR_HISTORY_NO_TEXT_FILES: 目录内没有可读取的文本文件：${target}`);
  }

  const truncatedFiles = files.filter((f) => f.truncated);
  const selectedRels = new Set(files.map((f) => f.relative));
  // 完整候选清单（含分数、被引用次数、入选与否、淘汰原因）——不只保存实际读取的文件。
  const candidateRecords = ranked.map((c) => {
    const rel = c.rel;
    const read = files.find((f) => f.relative === rel);
    const dropReason = dropped.find((d) => d.rel === rel)?.reason
      || readFailures.find((f) => f.rel === rel)?.reason
      || null;
    return {
      file: rel,
      size: c.size,
      score: scores.get(rel) || 0,
      inDegree: incoming.get(rel) || 0,
      kind: isCodeFile(path.basename(rel)) ? 'code' : isDocFile(path.basename(rel)) ? 'doc' : 'config',
      selected: selectedRels.has(rel),
      skippedReason: selectedRels.has(rel) ? null : dropReason || '未参与解读',
    };
  });
  const coverage = {
    candidates: candidates.length,
    collectOverflow,
    selected: files.length,
    droppedByLimit: dropped.length,
    droppedByLimitNames: dropped.slice(0, 30).map((d) => d.rel),
    truncatedFiles: truncatedFiles.map((f) => ({
      file: f.relative,
      chars: f.content.length,
      size: f.size,
      totalLines: f.totalLines,
      visibleLines: f.content.split(/\r?\n/u).length,
    })),
    scores: Object.fromEntries(files.map((f) => [f.relative, f.score])),
    candidateList: candidateRecords,
  };

  return {
    kind: 'directory',
    target,
    displayName: path.basename(target) || target,
    tree: `${treeLines.join('\n')}${treeTruncated ? '\n…（目录树或文件列表已截断）' : ''}`,
    files,
    totalChars,
    truncated: treeTruncated || truncatedFiles.length > 0,
    skippedCount: skipped,
    coverage,
  };
}

function numberLines(text) {
  const lines = text.split(/\r?\n/u);
  const width = String(lines.length).length;
  return lines.map((line, i) => `${String(i + 1).padStart(width)} | ${line}`).join('\n');
}

/**
 * @param {ReturnType<typeof snapshotFile> | ReturnType<typeof snapshotDirectory>} snapshot
 * @returns {string}
 */
export function buildFileInterpretPrompt(snapshot) {
  const lines = [];
  lines.push('你是深度代码解读助手。请阅读下方给出的目标快照，用中文写一份“理解自述 + 主链路实现精读”文档。');
  lines.push('读者是一个使用 AI 的人：他不选择逐行读代码，也不信一份措辞漂亮、看起来面面俱到的说明书。他想通过你自己写出来的东西，在几分钟内判断：你（AI）到底有没有明白作者的目的，你脑子里它的实际运行图景跟作者想要的一不一样。');
  lines.push('所以这份文档的核心任务不是“显得权威”，而是**把你的理解坦白的外化出来、暴露出来**，让人能在大处看出你懂没懂。');
  lines.push('');
  lines.push('## 铁律（必须遵守）');
  lines.push('1. 只依据下方给出的目录树与文件内容做解读，禁止编造未出现的文件、函数、配置、依赖或行为；无法确定时明确写“从已读取内容无法确定”。');
  lines.push('2. 直接输出 Markdown 文档本身，不要 JSON、不要额外解释、不要用代码围栏包裹整篇文档。');
  lines.push(`3. 文档标题用 "# ${snapshot.displayName} interpret"，章节骨架固定为以下 6 节（标题文字保持一致，顺序不变）：`);
  lines.push('   - `## 1. 我理解的目的（AI 自述）`');
  lines.push('   - `## 2. 它实际跑起来是什么样（一次运行推演）`');
  lines.push('   - `## 3. 主链路总览与模块分工`');
  lines.push('   - `## 4. 逐步实现详解`（内部按执行步骤 / 处理阶段拆成 `### 步骤 1：…`、`### 步骤 2：…`，步骤 1 → 步骤 2 → … 构成端到端主链路（一定要逻辑贯通，主链路必须包含决定这个项目是好是坏的关键部分），全文核心主体、占最大篇幅。）');
  lines.push('   - `## 5. 我没把握 / 在猜的地方`');
  lines.push('   - `## 6. 补充参考（数据流、配置与使用边界）`');
  lines.push('4. 第 1、3、4、5 节必须写实、写透；第 2 节按规则 6 保持极简路线图；第 6 节按需精简合并模块职责地图、数据流与状态变化、配置依赖、使用方式和注意事项（总计不超过全文的 15%，不要喧宾夺主）。');
  lines.push('5. **第 1 节「我理解的目的」是你的理解自白，不是客套摘要**（300–600 字）：');
  lines.push('   - 用第一人称明确回答：我认为这份代码/工具存在的目的是什么、给谁用、解决的核心问题是什么；我认为作者最看重的取舍是什么（为了守住什么而牺牲了速度/简洁/灵活性）；');
  lines.push('   - 明确区分**代码里明确写着的**和**你推断的作者意图**：推断的部分直接写“我推测”或“我猜”，不许把猜测包装成代码事实；');
  lines.push('   - 阅读清爽度硬要求：正文只算汉字控制在 300–600 字；代码引用（`文件:行号`）每段最多在段末括号里集中放 1–2 处，严禁每句话中间都插代码路径把句子切碎。');
  lines.push('   - 禁止“本文旨在”“随着技术发展”这类空话套话。');
  lines.push('6. **第 2 节「一次运行推演」只是一条极简的运行路径概览（路线图），不是动态实录、不是微型手册，也不承担实现细节**（硬上限）：');
  lines.push('   - **只选一条最典型主路径**（一个具体命令或一次典型调用，带真实输入参数），从触发一路走到最终产出落盘/返回，**3–5 拍**；其他入口、次要链路、分支与边界一律留给第 3、4 节；');
  lines.push('   - 每拍只写**一句话**：「谁 → 做了什么 / 交给谁」，只交代路径上的关键交接（如触发 → 生成快照/提示词 → 调模型 → 核验落盘），**不展开**分支判断、数据结构、字段细节、失败/降级处理——这些全部由第 4 节逐个零件展开；');
  lines.push('   - **本节不写任何代码引用**：不写 `文件:行号`、也不写 `文件#符号`；所有代码定位与核验把手留给第 3、4、6 节，读者想核对具体实现直接去第 4 节；');
  lines.push('   - **路径不得跳步**：每拍提到的产物都要能看出是谁产出的，不得出现前文没交代、突然“拿到 X”；调用模型的一拍只需一句话写清“某一步拼出的 prompt / 指令 → 交给模型”，其构造细节（由哪个函数、基于哪些数据、包含哪几块）留给第 4 节展开；');
  lines.push('   - 篇幅硬指标：正文不超过 **600 字**。目标：让读者扫一眼就能看清整条链路是否串通、有没有漏掉或臆造关键环节。');
  lines.push('7. 「逐步实现详解」必须把代码还原成一连串处理步骤来讲，**每一步都要说清楚这一步是怎么实现的**。每个 `### 步骤` 固定用以下 5 个加粗列表项书写，**标签文字与加粗必须原样保留，不得缩写、不得省略、不得改成普通段落**：');
  lines.push('   - `- **代码定位**：`文件#符号`（`文件:行号区间`）`（格式见规则 9）；');
  lines.push('   - `- **输入与触发条件**：这一步什么时候发生、拿到什么数据/状态；');
  lines.push('   - `- **具体实现机制**：内部到底怎么做的——用到什么数据结构、走了哪些分支判断、做了什么转换/过滤/截断/计算/校验、各子步骤按什么先后顺序配合、涉及哪些异步或状态变更。要写到逻辑细节层面，不能只用一句“负责处理 XX”带过；');
  lines.push('   - `- **输出与去向**：这一步产出了什么结果、如何传递给下一步或被谁消费；');
  lines.push('   - `- **设计原因与边界异常**：为什么这样实现，以及失败、超限、空值、异常输入时怎么兜底。');
  lines.push('   - 凡是涉及**调用模型**或**拼接给模型的 prompt / steer 指令**的步骤，其「具体实现机制」必须写清：由哪个函数基于哪些数据拼成、大致包含哪几块（如写作规则、目标信息、读取覆盖情况、符号索引、带行号文件正文、自检清单等，按实际代码写），不能只写“拼提示词 / 拿到 prompt / 调模型”一句带过。');
  lines.push('8. **严禁写成“函数说明书”**：禁止按“函数 A（参数/返回值/功能）→ 函数 B → 函数 C”逐条罗列，禁止用函数名当章节标题把文档拆成一个个孤立的函数条目。函数只是实现步骤的手段：若同一步骤由多个函数配合完成，要按调用与数据流转顺序把它们串成一条连贯的步骤实现链来讲。');
  lines.push('9. **第 4 节每个 `### 步骤` 必须按“双轨定位”给代码把手**（强制格式，漏写即视为不合格）：');
  lines.push('   - **每个步骤正文第一行必须是一条独立的定位行**，格式固定为：`- **代码定位**：`文件#符号`（`文件:行号区间`）`——例如 `- **代码定位**：`lib/history.js#generateHistoryArtifact`（`lib/history.js:423-495`）`。先写符号锚点（防代码改动后行号漂移），紧跟同一函数的行号区间（方便读者当场跳转）。');
  lines.push('   - **定位行必须挂本步骤的主入口函数**：即该步骤被触发时第一个进入、主要承载「具体实现机制」所讲逻辑的那个函数（通常就是你「具体实现机制」里第一个展开描述的函数），区间覆盖它的完整实现体。只是被它调用的辅助/工具函数（如路径解析、去引号这类）**不算主入口**，不得拿它当步骤定位行。');
  lines.push('   - 符号锚点只写 `文件#符号`、**不要自带 `@行号`**（下方符号索引里 `@` 后的数字仅供你定位参考，本地脚本会统一解析成真实行号补上）；符号名必须来自下方「符号索引」，不得杜撰。');
  lines.push('   - **行号区间必须真的覆盖你所写符号/函数的实现体**，不得挂到相邻函数、调用方或前置步骤身上：若引用的是“调用某函数的地方”，请写成「调用 `foo`（`file:line`）」，不要把 `foo` 与调用处行号直接成对。');
  lines.push('   - 除定位行外，该步骤涉及的主入口之外的其它核心函数（含被它调用的辅助函数），在「具体实现机制」对应句末同样按「`文件#符号`（`文件:行号区间`）」成对标注；行号区间集中在要点末尾，不要每个变量名后面都挂行号。定位只为步骤讲解服务，不要为了凑数把没讲清楚的函数逐个列一遍。');
  lines.push('10. 讲「为什么这样设计」时必须基于实际代码推理；若依据只是文件头注释或文档，请显式写明「依据文件头注释」而不是写成代码事实。');
  lines.push('11. **第 5 节「我没把握 / 在猜的地方」必须列 3–5 条**你读代码时真实拿不准或信息不足的地方（如某分支存在的真实动机、未读全文件里是否另有约定、某命名背后的语义歧义、某默认值为何取这个数）。每条写清三点：**我不确定什么 + 代码里什么线索让我怀疑 + 如果我猜错了会影响主链路的哪一环**。不允许写“全部清楚、没有不确定”来交差；也不要把这一节写成泛泛的“代码可以优化性能”式建议。');
  lines.push('12. 这是供人判断你理解程度的自述与解读草稿，不是审查报告或权威证明；不要写“已审查通过”“理解已验证”等结论，也不要修改任何源文件。行号与符号锚点的作用是给读者提供跳转核对的把手，而不是替你的理解背书。');
  lines.push('');
  lines.push('## 目标信息');
  lines.push(`- 路径: ${snapshot.target}`);
  lines.push(`- 类型: ${snapshot.kind === 'directory' ? '目录' : '文件'}`);
  lines.push(`- 名称: ${snapshot.displayName}`);
  lines.push(`- 已读取文本文件数: ${snapshot.files.length}`);
  lines.push(`- 已读取字符数: ${snapshot.totalChars}`);
  if (snapshot.truncated) {
    lines.push('- 注意: 部分文件或目录列表已按上限截断，不得假设截断部分的内容；对被截断的文件必须写明「该文件只读取到前 N 行」。');
  }
  if (snapshot.kind === 'directory') {
    if (snapshot.coverage) {
      lines.push('');
      lines.push('## 读取覆盖情况');
      lines.push(`- 目录内候选文本文件: ${snapshot.coverage.candidates} 个`);
      lines.push(`- 实际参与解读: ${snapshot.coverage.selected} 个（按重要性挑选：入口文件、被引用次数多、体量大者优先；文档类降权；候选数未超上限时全部入选）`);
      if (snapshot.coverage.droppedByLimit > 0) {
        lines.push(`- 因候选数量上限未参与解读: ${snapshot.coverage.droppedByLimit} 个${snapshot.coverage.droppedByLimitNames?.length ? `（示例：${snapshot.coverage.droppedByLimitNames.join('、')}）` : ''}。若结论涉及这些文件，必须写「未读取，无法确认」。`);
      }
      if (snapshot.coverage.collectOverflow > 0) {
        lines.push(`- 因目录过大超出候选收集硬上限未进入候选清单: ${snapshot.coverage.collectOverflow} 个（上方入选/淘汰计数不含它们）。这些文件未读取，若结论涉及它们必须写「未读取，无法确认」，不得假设目录里只有上方列出的文件。`);
      }
      if (snapshot.coverage.truncatedFiles?.length) {
        lines.push(
          `- 内容被截断的文件: ${snapshot.coverage.truncatedFiles.map((t) => `${t.file}（可见 ${t.visibleLines} 行 / 原始共 ${t.totalLines} 行，${t.chars} 字符 / ${t.size} 字节）`).join('；')}`,
        );
      }
    }
    lines.push('');
    lines.push('## 目录树（仅列出参与解读的文本文件与目录）');
    lines.push(snapshot.tree || '（空）');
  }
  lines.push('');
  lines.push('## 符号索引（锚点引用只能用这里出现过的符号名；条目末尾 @行号 仅供定位参考，正文写锚点时只写 文件#符号）');
  const symbolLines = [];
  for (const f of snapshot.files) {
    if (!f.symbols || !f.symbols.length) continue;
    const list = f.symbols.slice(0, 60).map((s) => `${f.relative}#${s.symbol}@${s.line}`).join('、');
    symbolLines.push(`- ${list}`);
  }
  lines.push(symbolLines.length ? symbolLines.join('\n') : '（本次未提取到符号，请只使用行号引用）');
  lines.push('');
  lines.push('## 文件内容（左侧数字为行号）');
  for (const f of snapshot.files) {
    const vis = f.content.split(/\r?\n/u).length;
    const total = f.totalLines ?? vis;
    lines.push(`<<<FILE ${f.relative} size=${f.size} visibleLines=${vis} totalLines=${total}${f.truncated ? ' truncated=yes' : ''}>>>`);
    lines.push(numberLines(f.content));
    lines.push('<<<END FILE>>>');
    lines.push('');
  }
  lines.push('## 输出前自检（在脑中逐条确认，不要把自检清单写进文档）');
  lines.push('- 第 1 节：是否写清了我理解的目的、最容易被误解的一点，并区分了代码事实与“我推测”？');
  lines.push('- 第 2 节：是否是 3–5 拍的一句话路径概览、**没有写任何代码引用**、没有展开实现细节、正文不超过 600 字？');
  lines.push('- 第 2 节：每个“拿到 / 产出 X”是否都能看出 X 是谁产出的，没有前文未交代就凭空出现的中间产物？');
  lines.push('- 第 4 节：涉及调用模型或拼接 prompt / steer 指令的步骤，是否写清了构造函数、数据来源与主要组成（而不是只写“拿到 prompt”）？');
  lines.push('- 第 4 节：**每个 `### 步骤` 是否都有 `- **代码定位**：` 行，且同时包含 `文件#符号` 与 `文件:行号区间`？** 每一对的行号区间是否真的覆盖该符号的实现体？');
  lines.push('- 第 4 节：**每个步骤的定位行挂的是本步骤的主入口函数，而不是它调用的辅助函数？** 区间是否覆盖主入口的完整实现体？');
  lines.push('- 第 5 节：是否列了 3–5 条带代码线索和影响面的具体存疑点，而不是套话？');
  lines.push('');
  lines.push('请直接输出 Markdown interpret 文档。');
  return lines.join('\n');
}

function stripWrappingFence(text) {
  let s = text.replace(/^\uFEFF/u, '').trim();
  const fence = s.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/iu);
  if (fence) s = fence[1].trim();
  return s;
}

/**
 * 同步读取目标并准备解读提示词，不调用模型。
 * 命令处理器先用它做路径校验和快照，随后可把模型调用放到后台，避免阻塞 UI 输入框。
 * @param {string} inputPath /h 后的原始输入
 * @param {string | undefined} cwd
 * @returns {{ snapshot: object, prompt: string, outputPath: string }}
 */
export function prepareFileInterpretation(inputPath, cwd) {
  const resolved = resolveInputPath(inputPath, cwd);
  const outputPath = interpretOutputPath(resolved.target, resolved.kind);
  const snapshot =
    resolved.kind === 'directory'
      ? snapshotDirectory(resolved.target, outputPath)
      : snapshotFile(resolved.target, resolved.stat);
  return {
    snapshot,
    prompt: buildFileInterpretPrompt(snapshot),
    outputPath,
  };
}

/** 单段文本是否“看起来像路径”（不含空白；含分隔符/盘符/~/点开头/带扩展名）。 */
function looksLikePath(text) {
  if (!text || /\s/u.test(text)) return false;
  if (/[\\/]/u.test(text)) return true;
  if (text.startsWith('~')) return true;
  if (text.startsWith('.')) return true;
  if (/\.[A-Za-z0-9]{1,8}$/u.test(text)) return true;
  return false;
}

/**
 * 解析 /h 的输入，区分三种模式：
 *   - `{ mode: 'history' }`：输入为空 → 走当前会话 run 实录（旧行为）；
 *   - `{ mode: 'posthoc', path }`：输入就是一个路径（或看起来像路径却不存在）→ 事后解读
 *     （另一个 AI 读代码写理解文档）；
 *   - `{ mode: 'task', task }`：其余输入都当作任务 → 就在当前会话工作区里完成，
 *     由执行 AI 当场写下自述（执行者自述）。任务不需要额外路径：工作区就是会话 cwd，
 *     AI 自己在里面读写/新建文件。
 * 路径存在性用 resolveInputPath 校验；引号包裹的带空格路径也支持。
 * @param {string} rawInput
 * @param {string | undefined} cwd
 * @returns {{ mode: 'history' } | { mode: 'posthoc', path: string } | { mode: 'task', task: string }}
 */
export function parseInterpretInput(rawInput, cwd) {
  const raw = (typeof rawInput === 'string' ? rawInput : '').trim();
  if (!raw) return { mode: 'history' };

  // 1) 整段就是一个存在的路径 → 纯事后解读（/h <路径>）
  //    先试原样、再试去引号后的结果，兼容带空格路径与粘贴时带的单侧引号。
  const unquoted = stripOuterQuotes(raw).trim();
  if (!unquoted) return { mode: 'history' };
  const candidates = raw === unquoted ? [raw] : [unquoted, raw];
  for (const candidate of candidates) {
    try {
      resolveInputPath(candidate, cwd);
      return { mode: 'posthoc', path: candidate };
    } catch {
      /* 不是存在的路径 */
    }
  }

  // 2) 看起来像路径却不存在：仍走事后解读，让 prepareFileInterpretation 抛「路径不存在」，
  //    不把打错的路径当任务交给 AI。
  //    - 单段（无空白）且带路径特征（分隔符/盘符/~/点开头/扩展名）；
  //    - 或整段被引号包住且含路径分隔符/盘符（如 "C:\no such\path"）；
  //    含空白的普通文本（如「修复 src/foo.js 的 bug」「a.js 改一下」）是任务，不因提到路径被误判。
  const wrapped = raw.length >= 2 && /^(["']).*\1$/u.test(raw);
  if (wrapped && (/^[A-Za-z]:[\\/]/u.test(unquoted) || /[\\/]/u.test(unquoted))) {
    return { mode: 'posthoc', path: unquoted };
  }
  if (looksLikePath(unquoted)) {
    return { mode: 'posthoc', path: unquoted };
  }

  // 3) 其余都当作任务：就在当前会话工作区里完成（/h <任务>）
  return { mode: 'task', task: raw };
}

/**
 * 解析任务模式的工作区（会话当前 cwd）与自述输出路径，不读快照内容。
 * 任务不需要用户另给路径：工作区就是 AI 正在工作的那个文件夹（会话 cwd），自述写在
 * `<工作区>/<目录名>.interpret.md`（与 `/h <目录>` 事后解读同口径）。
 * 注意：这里校验的是「会话工作区」，不是解析用户输入路径——不要复用 resolveInputPath
 *（它的第一个参数是用户输入、第二个才是工作区 cwd），也不要静默回退 process.cwd()
 *（那是宿主进程自己的工作目录，不是用户工作区，会把文档写到无关位置）。
 * @param {string | undefined} cwd
 * @returns {{ workspace: string, outputPath: string, draftPath: string }}
 */
export function resolveTaskWorkspace(cwd) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    throw new Error(
      'ERR_HISTORY_TASK_CWD_MISSING: 任务模式需要当前会话已绑定工作区目录：请先打开/选择目录，或改用 /h <目录>',
    );
  }
  const workspace = path.resolve(cwd.trim());
  let stat;
  try {
    stat = fs.statSync(workspace);
  } catch {
    throw new Error(
      `ERR_HISTORY_TASK_WORKSPACE_NOT_FOUND: 当前会话工作区不存在：${workspace}（请先重新打开/选择该目录，或改用 /h <目录>）`,
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(`ERR_HISTORY_TASK_WORKSPACE_NOT_DIR: 任务模式需要目录作为当前工作区：${workspace}`);
  }
  const outputPath = interpretOutputPath(workspace, 'directory');
  return {
    workspace,
    outputPath,
    // 执行 AI 每次都把当场自述写到草稿路径，由插件按改动量阈值决定落成
    // 完整基线（outputPath）还是单开补丁文件（<名>.interpret.patch-NN.md）。
    draftPath: path.join(workspace, `${path.basename(workspace)}.interpret.draft.md`),
  };
}

/**
 * 构造 `/h <任务>` 任务模式注入当前会话执行 AI 的指令：
 * 先完成用户任务（在当前工作区真实读写/新建/修改文件），完成后由**执行者本人**当场把自述文档写进 outputPath。
 * 与 `/h <路径>` 的事后解读不同：这是执行 AI 的当场自述，才具备被对照审查的资格。
 * @param {{ workspace: string, outputPath: string, task: string, deltaMode?: boolean, baselinePath?: string }} a
 * @returns {string}
 */
export function buildTaskSelfReportInstruction(a) {
  const lines = [];
  lines.push('（插件指令：ai-history /h 任务模式）你既是本次任务的执行者，也是这份自述文档的作者。');
  lines.push('请严格按以下两步完成，不要只输出计划、不要请求确认：');
  lines.push('');
  lines.push(`第一步：完成用户任务：${a.task}`);
  lines.push(`当前工作区（目录）：${a.workspace}`);
  lines.push('直接用工具读写/修改/新建真实文件，把任务做完并自查结果；需要新文件就自己建，只改动任务相关的代码，不要覆盖无关文件。');
  lines.push('');
  lines.push('第二步：任务完成后，**立即用文件写入工具**把一份自述文档写到以下绝对路径（不要贴到聊天回复里，不要改路径）：');
  lines.push(a.outputPath);
  if (a.deltaMode) {
    lines.push('这是本次自述的草稿路径；插件会在你本轮结束后按改动量阈值核验并落成最终文档：改动大则生成一份新的完整基线自述，改动小则单开一个补丁文件，都不会把解释追加到原文件里。');
    if (a.baselinePath) {
      lines.push(`当前基线自述（供你对照、不要直接覆盖）：${a.baselinePath}`);
    }
    lines.push('若本次改动触及入口/函数签名/主链路调用顺序/核心业务规则或目的本身（哪怕只改几行），请在文档首行加上标记 `<!-- ai-history: semantic-major -->` 以声明命中语义骨架——该标记只会让文档升级为完整基线，不会降级为补丁；若只是小修小补则不要加。');
  }
  lines.push('这份文档必须由你（本次任务的执行者）当场写下，基于你刚才实际做的修改与读到的代码，不是事后旁观解读。文档固定 6 节（标题文字保持一致，顺序不变）：');
  lines.push(`- \`## 1. 我理解的目的（AI 自述）\`：第一人称写你在动手前对用户任务与当前工作区代码的理解——要解决什么问题、给谁用、作者最看重的取舍；显式区分代码里明确写着的与“我推测/我猜”的部分；点出最容易被误解的一点；只算汉字 300–600 字，代码引用集中在段末括号，禁空话套话。`);
  lines.push('- `## 2. 它实际跑起来是什么样（一次运行推演）`：只是一条极简的运行路径概览（路线图，不是细节实录）：结合你这次修改/实现后的最终代码，选一条最典型主路径、3–5 拍，每拍一句话「谁 → 做了什么 / 交给谁」，从触发走到最终产出；**本节不写任何代码引用**（不写 `文件:行号`、也不写 `文件#符号`），不展开分支/边界/字段细节（全部留给第 4 节）；**路径不得跳步**：每拍提到的产物都能看出是谁产出的，不得凭空“拿到 X”，调用模型的一拍只需写清“某一步拼出的 prompt / 指令 → 交给模型”；正文不超过 600 字。');
  lines.push('- `## 3. 主链路总览与模块分工`。');
  lines.push('- `## 4. 逐步实现详解`：内部按执行步骤拆 `### 步骤 1：…`、`### 步骤 2：…`；**每个步骤固定用 5 个加粗列表项书写，标签文字与加粗必须原样保留、不得缩写/省略/改普通段落**：');
  lines.push('  - `- **代码定位**：`文件#符号`（`文件:行号区间`）`（先写符号锚点，只写 `文件#符号`、不要自带 `@行号`，符号名用你实际定义/修改的顶层函数或类名，且必须是本步骤的主入口函数（该步骤第一个进入、主要承载这一步逻辑的函数），不要拿它调用的辅助函数当定位行；再写覆盖该符号实现体的行号区间，行号以任务完成后的最终文件为准；`文件` 一律写相对当前工作区的路径（如 `src/foo.js`）；若写的是调用处，必须写成「调用 `foo`（`file:line`）」，不要把 `foo` 与调用处行号直接成对）；');
  lines.push('  - `- **输入与触发条件**：…`');
  lines.push('  - `- **具体实现机制**：…`（写到数据结构、分支判断、转换/过滤/截断、子步骤顺序、异步与状态变更的逻辑细节层面，不能一句“负责处理 XX”带过；凡涉及调用模型或拼接 prompt / steer 指令，必须写清由哪个函数基于哪些数据拼成、包含哪几块，不能只写“拿到 prompt / 调模型”）');
  lines.push('  - `- **输出与去向**：…`');
  lines.push('  - `- **设计原因与边界异常**：…`');
  lines.push('  严禁写成函数说明书，禁止用函数名当章节标题。');
  lines.push('- `## 5. 我没把握 / 在猜的地方`：必须列 3–5 条你在这次实现中真实拿不准或可能理解错的地方（每条：不确定什么 + 代码线索 + 猜错会影响主链路哪一环），禁止写“全部清楚、没有不确定”交差。');
  lines.push('- `## 6. 补充参考（数据流、配置与使用边界）`：精简合并，不超过全文 15%。');
  lines.push('');
  lines.push('写完后用文件工具核对文档确实已落盘到上述路径，然后正常向用户简短汇报任务完成情况即可（不要在聊天里重复整篇文档）。');
  lines.push('注意：这份文档是执行者自述，不是审查报告；不要写“已审查通过/理解已验证”，不要修改任务无关文件。插件会在你本轮结束后自动核验文档里的行号/符号并提示「写入完成」或「写入失败」。');
  return lines.join('\n');
}

/**
 * 校验模型返回内容并写入输出文件（文件目标 `${file}.interpret.md`；目录目标 `<dir>/<目录名>.interpret.md`）。
 * 写入前做两件确定性处理（不依赖模型）：
 *   1. 锚点解析：把 `文件#符号` 解析为 `文件#符号@行号`；
 *   2. 引文机械核验：核对文档里的 `file:line` 引用，未通过的追加 [未核验] 标记。
 * 同时旁挂 `<输出路径>.slices.json`，记录锚点、核验结果与读取覆盖情况。
 * @param {ReturnType<typeof prepareFileInterpretation>} prepared
 * @param {unknown} rawResult
 * @param {object} [extraSlices] 追加到 slices.json 的附加元数据（如 delta 判据与核心代码指纹）
 */
export function finalizeFileInterpretation(prepared, rawResult, extraSlices = {}) {
  const rawText = normalizeChatText(rawResult);
  if (!rawText.trim()) {
    throw new Error('ERR_HISTORY_EMPTY_COMPLETION: 模型返回空内容');
  }
  let doc = stripWrappingFence(rawText);
  // 语义骨架声明是给判据看的机器标记，不留在最终文档正文里（允许单独成行出现在任意位置）
  doc = doc.replace(/^\s*<!--\s*ai-history:\s*semantic-major\s*-->\s*\r?\n?/gimu, '').trimStart();
  if (doc.length < 20) {
    throw new Error('ERR_HISTORY_EMPTY_INTERPRETATION: 模型返回的解读内容过短，未写入文件');
  }
  // 确定性处理（不依赖模型）：
  //   1. 锚点解析：把 `文件#符号` 解析为 `文件#符号@行号`；
  //   2. 引文机械核验：核对文档里的 `file:line` 引用，未通过的追加 [未核验] 标记。
  const verified = verifyDocumentCitations(doc, prepared.snapshot.files);
  // 机械核验只证明“行号/符号真实存在”，不能证明“AI 理解正确”。
  // 在文末显式标注口径，避免读者看到一堆“已核验引用”就误以为整篇理解已被背书。
  const calibrationNote =
    '---\n' +
    '> **核验口径说明**：文中未标 `[未核验]` / `[不可见]` 的引用，仅表示本地脚本核对过该行号/符号在已读快照中真实存在；' +
    '这**不代表 AI 对该代码目的或逻辑的理解正确**。请重点阅读第 1 节（AI 自述的目的）、第 2 节（AI 推演的实际运行）与第 5 节（AI 自述的存疑点）来判断它到底懂没懂。';
  doc = `${verified.text.trimEnd()}\n\n${calibrationNote}`;
  fs.writeFileSync(prepared.outputPath, doc.endsWith('\n') ? doc : `${doc}\n`, 'utf8');
  const slicesPath = `${prepared.outputPath}.slices.json`;
  const slices = {
    target: prepared.snapshot.target,
    kind: prepared.snapshot.kind,
    generatedAt: new Date().toISOString(),
    outputPath: prepared.outputPath,
    files: prepared.snapshot.files.map((f) => ({
      file: f.relative,
      size: f.size,
      chars: f.content.length,
      truncated: Boolean(f.truncated),
      totalLines: f.totalLines ?? null,
      visibleLines: f.content.split(/\r?\n/u).length,
      kind: f.kind || 'code',
      score: f.score ?? null,
      inDegree: f.inDegree ?? null,
      symbols: (f.symbols || []).map((s) => ({ symbol: s.symbol, line: s.line })),
    })),
    // 完整候选清单（含分数、被引用次数、入选与否、淘汰原因）
    candidates: prepared.snapshot.coverage?.candidateList || null,
    coverage: prepared.snapshot.coverage
      ? {
          candidates: prepared.snapshot.coverage.candidates,
          collectOverflow: prepared.snapshot.coverage.collectOverflow || 0,
          selected: prepared.snapshot.coverage.selected,
          droppedByLimit: prepared.snapshot.coverage.droppedByLimit,
          droppedByLimitNames: prepared.snapshot.coverage.droppedByLimitNames,
          truncatedFiles: prepared.snapshot.coverage.truncatedFiles,
          scores: prepared.snapshot.coverage.scores,
        }
      : null,
    citations: verified.stats.citations,
    // 锚点逐条解析结果（成功与失败都要能人工复核）
    anchors: verified.stats.anchors.map((a) => ({
      file: a.file,
      symbol: a.symbol,
      line: a.line,
      status: 'resolved',
    })),
    unresolvedAnchors: verified.stats.unresolvedAnchors.map((a) => ({
      file: a.file,
      symbol: a.symbol,
      line: null,
      status: 'unresolved',
      reason: a.reason || null,
    })),
    verification: {
      verified: verified.stats.verified,
      unverified: verified.stats.unverified,
      unverifiable: verified.stats.unverifiable ?? 0,
      anchorsResolved: verified.stats.anchorsResolved,
      anchorsUnresolved: verified.stats.anchorsUnresolved,
    },
    ...(extraSlices && typeof extraSlices === 'object' ? extraSlices : {}),
  };
  // 旁挂产物是硬契约：写失败必须暴露，不能静默吞掉（否则核验结果不可审计）。
  try {
    fs.writeFileSync(slicesPath, `${JSON.stringify(slices, null, 2)}\n`, 'utf8');
  } catch (e) {
    const reason = String(e?.message || e);
    try {
      fs.writeFileSync(
        `${slicesPath}.error.txt`,
        `ai-history /h 旁挂产物写入失败：${reason}\n输出：${slicesPath}\n时间：${new Date().toISOString()}\n`,
        'utf8',
      );
    } catch {
      /* 连错误说明都写不进去时，靠抛出的异常告知调用方 */
    }
    const err = new Error(`ERR_HISTORY_SLICES_WRITE_FAILED: 旁挂核验产物写入失败：${reason}（主文档已写入：${prepared.outputPath}）`);
    err.code = 'ERR_HISTORY_SLICES_WRITE_FAILED';
    err.slicesPath = slicesPath;
    err.cause = e;
    throw err;
  }
  return {
    target: prepared.snapshot.target,
    kind: prepared.snapshot.kind,
    outputPath: prepared.outputPath,
    chars: doc.length,
    files: prepared.snapshot.files.length,
    slicesPath,
    verification: slices.verification,
  };
}

/**
 * 在 interpret 文档旁写一个错误说明（不改动已有的有效 interpret 文档）。
 * @param {ReturnType<typeof prepareFileInterpretation>} prepared
 * @param {unknown} error
 */
export function writeFileInterpretationError(prepared, error) {
  const errorPath = `${prepared.outputPath}.error.txt`;
  const message = String(error?.message || error);
  fs.writeFileSync(
    errorPath,
    `ai-history /h 生成失败：${message}\n目标：${prepared.snapshot.target}\n时间：${new Date().toISOString()}\n`,
    'utf8',
  );
  return errorPath;
}

/**
 * 生成目标路径的 interpret 文档并落盘。
 * @param {string} inputPath /h 后的原始输入
 * @param {{ chat: (prompt: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown, signal?: AbortSignal, cwd?: string }} deps
 */
export async function generateFileInterpretation(inputPath, deps = {}) {
  if (!deps || typeof deps.chat !== 'function') {
    throw new Error('ERR_HISTORY_NO_CHAT: 缺少 deps.chat（模型调用必须依赖注入）');
  }
  const prepared = prepareFileInterpretation(inputPath, deps.cwd);
  const rawResult = await deps.chat(prepared.prompt, {
    kind: 'file-interpretation',
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  return finalizeFileInterpretation(prepared, rawResult);
}
