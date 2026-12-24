/**
 * code-importance.js — 为 /h 目录解读计算文件重要性权重与符号锚点。
 *
 * 目的：
 *   1. 让快照预算按「代码重要性」而不是「文件名字母序」分配，
 *      消灭「入口文件被 8k 截断、scripts/ 与 test/ 被 40 文件上限挤掉」的问题；
 *   2. 建立 文件#符号 锚点索引，供提示词要求模型用锚点引用，并支持本地把锚点解析回行号。
 *
 * 纯函数 + 只读文件系统，不写任何文件。
 */

import fs from 'node:fs';
import path from 'node:path';

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.go', '.rs', '.java', '.kt', '.kts', '.c', '.h', '.cc', '.cpp', '.hpp',
  '.cs', '.rb', '.php', '.swift', '.scala', '.sh', '.bash', '.ps1',
  '.sql', '.vue', '.svelte',
]);

const DOC_EXTS = new Set(['.md', '.mdx', '.rst', '.txt', '.adoc', '.org']);

const ENTRY_NAMES = new Set([
  'index.js', 'index.mjs', 'index.cjs', 'index.ts', 'index.mts', 'index.cts',
  'main.js', 'main.ts', 'app.js', 'app.ts', 'server.js', 'server.ts',
  'client.js', 'client.mjs', 'client.cjs', 'client.ts',
  'cli.js', 'cli.ts', '__main__.py', 'main.py', 'app.py', 'setup.py',
]);

const CONFIG_NAMES = new Set([
  'package.json', 'tsconfig.json', 'jsconfig.json', 'pyproject.toml',
  'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'requirements.txt',
]);

export function isCodeFile(name) {
  return CODE_EXTS.has(path.extname(name).toLowerCase());
}

export function isDocFile(name) {
  return DOC_EXTS.has(path.extname(name).toLowerCase());
}

export function isConfigFile(name) {
  return CONFIG_NAMES.has(path.basename(name).toLowerCase());
}

/** 判断文件是否像「入口文件」：名字是 index/main/app/cli 等。 */
export function isEntryName(name) {
  return ENTRY_NAMES.has(path.basename(name).toLowerCase());
}

/**
 * 统计目录内所有文本文件对某个相对路径的引用次数（import/require/from 粗匹配）。
 * 用于「被引用越多越重要」的权重。
 * @param {string} root
 * @param {string[]} relPaths 所有候选文件的相对路径
 * @returns {Map<string, number>} 相对路径 -> 被引用次数
 */
export function countIncomingReferences(root, relPaths) {
  const incoming = new Map();
  const specs = relPaths.map((rel) => ({
    rel,
    base: path.basename(rel).toLowerCase(),
    stem: path.basename(rel, path.extname(rel)).toLowerCase(),
  }));
  for (const rel of relPaths) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      continue;
    }
    // 只看 import/require/from 语句行，避免正文里偶然出现的文件名造成误计
    const importLines = text
      .split(/\r?\n/u)
      .filter((line) => /^\s*(?:import\b|export\b[^;]*\bfrom\b|const\b[^=]*=\s*require\s*\(|.*\brequire\s*\(\s*['"`])/u.test(line))
      .join('\n');
    if (!importLines) continue;
    for (const spec of specs) {
      if (spec.rel === rel) continue;
      const escaped = spec.base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const quoted = new RegExp(`['"\`]([^'"\`]*${escaped})['"\`]`, 'iu');
      if (quoted.test(importLines)) {
        // 计数挂在「被引用的文件」上，而不是引用方
        incoming.set(spec.rel, (incoming.get(spec.rel) || 0) + 1);
      }
    }
  }
  return incoming;
}

/**
 * 提取文件内的符号锚点（函数/类/方法/导出常量）。
 * 返回 [{ symbol, line, kind }]
 * @param {string} content
 */
export function extractSymbols(content) {
  const lines = content.split(/\r?\n/u);
  const out = [];
  const patterns = [
    { re: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/u, kind: 'function' },
    { re: /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/u, kind: 'class' },
    { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/u, kind: 'function' },
    { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\/\*|object|new\s|\[|\{|['"`])/u, kind: 'const' },
    // 纯字面量/数字/布尔赋值同样算一个具名符号（导出的常量往往是配置入口）
    { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/u, kind: 'const' },
    { re: /^\s*export\s*\{([^}]*)\}/u, kind: 'export' },
    { re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/u, kind: 'function' },
    { re: /^\s*class\s+([A-Za-z_][\w]*)/u, kind: 'class' },
    { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/u, kind: 'function' },
    { re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/u, kind: 'function' },
    { re: /^\s*type\s+([A-Za-z_][\w]*)/u, kind: 'type' },
    { re: /^\s*interface\s+([A-Za-z_][\w]*)/u, kind: 'type' },
  ];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { re, kind } of patterns) {
      const m = line.match(re);
      if (!m) continue;
      if (kind === 'export') {
        for (const raw of m[1].split(',')) {
          const sym = raw.trim().split(/\s+as\s+/u).pop()?.trim();
          if (sym && /^[A-Za-z_$][\w$]*$/u.test(sym)) out.push({ symbol: sym, line: i + 1, kind: 'export' });
        }
        continue;
      }
      out.push({ symbol: m[1], line: i + 1, kind });
      break;
    }
  }
  return out;
}

/**
 * 计算每个候选文件的重要性评分。
 * 评分要素：
 *   - 入口文件（index/main/app/cli）：最高保底
 *   - 被 import/require 的次数：被依赖越多越核心
 *   - 是否代码文件（代码 > 配置 > 文档）
 *   - 文件大小（大的通常承载更多逻辑）
 *   - 目录深度（浅层通常是公共入口）
 * @param {{rel: string, size: number}[]} candidates
 * @param {Map<string, number>} incoming
 * @returns {Map<string, number>} 相对路径 -> 分数
 */
export function scoreFiles(candidates, incoming = new Map()) {
  const scores = new Map();
  for (const c of candidates) {
    const name = path.basename(c.rel);
    const rel = c.rel;
    const isCode = isCodeFile(name);
    const isDoc = isDocFile(name);
    const isEntry = isEntryName(name);
    const isConfig = isConfigFile(name);
    const depth = rel.split('/').length - 1;

    let score = 0;
    if (isEntry) score += 100;
    if (isCode) score += 40;
    if (isConfig) score += 25;
    if (isDoc) score += 5; // 文档类降权
    score += Math.min(30, (incoming.get(rel) || 0) * 10);
    score += Math.min(30, Math.round(Math.log10(Math.max(1, c.size)) * 10));
    score -= Math.min(12, depth * 4);
    // test/ 与 scripts/ 适度降权但不为零（它们承载验收与运维流程）
    if (/(^|\/)(test|tests|__tests__|spec)\//iu.test(rel)) score -= 15;
    if (/(^|\/)scripts?\//iu.test(rel)) score -= 5;
    scores.set(rel, score);
  }
  return scores;
}

/**
 * 按分数分配每个文件的字符预算：
 *   - 第一轮：给每个文件保底最低可读字符数（minPerFile），保证低分文件也能看到开头/概述；
 *   - 第二轮：剩余预算**严格按分数从高到低依次把文件补满到完整大小**（不超过 maxPerFile），
 *     不再用「left 递减下的固定分数占比」——那种算法会让排在中游的核心大文件只拿到半截预算，
 *     即使剩余预算本可以把它读完。
 *
 * @param {{rel: string, size: number}[]} candidates
 * @param {Map<string, number>} scores
 * @param {number} totalBudget 目录级总字符预算
 * @param {{ maxPerFile?: number, minPerFile?: number }} [opts]
 * @returns {Map<string, number>} 相对路径 -> 字符预算
 */
export function allocateCharBudget(candidates, scores, totalBudget, opts = {}) {
  const maxPerFile = Number.isFinite(opts.maxPerFile) ? opts.maxPerFile : 60_000;
  const minPerFile = Number.isFinite(opts.minPerFile) ? opts.minPerFile : 1_200;
  const sorted = [...candidates].sort((a, b) => {
    const d = (scores.get(b.rel) || 0) - (scores.get(a.rel) || 0);
    if (d !== 0) return d;
    return b.size - a.size;
  });
  const budgets = new Map();
  let left = Math.max(0, totalBudget);
  // c.size 是 stat 的字节数，中文 UTF-8 一个字 3 字节但 JS 字符长度按 code unit 算（常常只有字节数的一半多）。
  // 预算单位是「字符数」（后面 text.slice(0, budget)），所以必须优先用真实字符长度 charLength，
  // 否则会按字节数虚报需求，白白吞掉预算、让排在后面的中小代码文件在只差几千字符时被截成半截。
  const fullLen = (c) => (Number.isFinite(c.charLength) ? c.charLength : c.size);

  // 第一轮：保底下限。若入选文件数过多导致「每人保底 minPerFile」超过总预算，
  // 把保底均摊下调（而不是前 100 个拿满、后面的直接给 0），保证入选文件都有内容可读。
  const floorUnit = Math.min(minPerFile, Math.floor(Math.max(0, totalBudget) / Math.max(1, sorted.length)));
  for (const c of sorted) {
    const floor = Math.min(fullLen(c), floorUnit);
    const give = Math.min(left, floor);
    budgets.set(c.rel, give);
    left -= give;
  }

  // 第二轮：按分数顺序把每个文件补满（读全核心文件优先于给边缘文件多分一点）
  for (const c of sorted) {
    if (left <= 0) break;
    const cur = budgets.get(c.rel) || 0;
    const target = Math.min(fullLen(c), maxPerFile);
    if (cur >= target) continue;
    const give = Math.min(left, target - cur);
    budgets.set(c.rel, cur + give);
    left -= give;
  }
  return budgets;
}
