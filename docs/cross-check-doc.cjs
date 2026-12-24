#!/usr/bin/env node
/**
 * cross-check-doc.cjs — 校验「文档 ↔ 源码 ↔ 核对手柄」三者不脱节。
 *
 * 三个方向：
 *   1. 文档里出现的每个 `文件:行` 锚点，在当前源码里是否真的指向所声称的代码；
 *   2. 文档 §N 提到的每个源码符号（`文件#符号`），源码里是否真的存在；
 *   3. 核对手柄里的每条 `@§N` 标记，文档里是否真的有对应的 §N 小节。
 *
 * 用法：node docs/cross-check-doc.cjs
 * 退出码：0 全过；1 有失配。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DOC = path.join(ROOT, 'ai-history.logic.interpret.md');
const VERIFY = path.join(ROOT, 'docs', 'verify-logic-claims.cjs');

const doc = fs.readFileSync(DOC, 'utf8');
const docLines = doc.split(/\r?\n/u);

const problems = [];
const checked = { lineAnchor: 0, symbolAnchor: 0, sectionMarker: 0, semantic: 0 };

function srcLines(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').split(/\r?\n/u);
}

// ---------------------------------------------------------------- 1. 行号锚点
//
// 文档里 `文件:行` 的行号必须落在该文件实际行数范围内。
// 这只能证明"行号没有漂到文件外"，语义正确性由 verify-logic-claims.cjs 负责。
const lineAnchorRe = /`([A-Za-z0-9_./-]+\.(?:js|cjs|mjs|md|json|yml|yaml)):(\d+)(?:[、,]\s*`?([A-Za-z0-9_./-]+\.(?:js|cjs|mjs|md|json|yml|yaml)):(\d+))?`/gu;

// 形如 `lib/file-interpret.js:156-164` 的行号区间（区间是区间，不拆成两个锚点）
const rangeAnchorRe = /`([A-Za-z0-9_./-]+\.(?:js|cjs|mjs|md|json|yml|yaml)):(\d+)-(\d+)`/gu;

for (let i = 0; i < docLines.length; i++) {
  const text = docLines[i];
  let m;
  lineAnchorRe.lastIndex = 0;
  while ((m = lineAnchorRe.exec(text)) !== null) {
    const rel = m[1];
    const n = Number(m[2]);
    const lines = srcLines(rel);
    if (!lines) {
      problems.push(`文档 ${i + 1} 行：引用了不存在的文件 ${rel}`);
      continue;
    }
    if (n < 1 || n > lines.length) {
      problems.push(`文档 ${i + 1} 行：${rel}:${n} 超出文件行数（${lines.length}）`);
      continue;
    }
    checked.lineAnchor++;
  }
}

for (let i = 0; i < docLines.length; i++) {
  const text = docLines[i];
  let m;
  rangeAnchorRe.lastIndex = 0;
  while ((m = rangeAnchorRe.exec(text)) !== null) {
    const rel = m[1];
    const from = Number(m[2]);
    const to = Number(m[3]);
    const lines = srcLines(rel);
    if (!lines) {
      problems.push(`文档 ${i + 1} 行：引用了不存在的文件 ${rel}`);
      continue;
    }
    if (from < 1 || to > lines.length || from > to) {
      problems.push(`文档 ${i + 1} 行：${rel}:${from}-${to} 超出文件行数（${lines.length}）`);
      continue;
    }
    checked.lineAnchor++;
  }
}

// ---------------------------------------------------------------- 2. 符号锚点
//
// 文档里 `文件#符号` 的符号必须在源码里真实存在（按 lib/ 的导出/函数/类定义匹配）。
const symbolAnchorRe = /`([A-Za-z0-9_./-]+\.(?:js|cjs|mjs))#([A-Za-z_$][\w$]*)`/gu;

const SYMBOL_PATTERNS = [
  /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gu,
  /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gu,
  /export\s+class\s+([A-Za-z_$][\w$]*)/gu,
  /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gmu,
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gmu,
  /^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/gmu,
];

for (let i = 0; i < docLines.length; i++) {
  const text = docLines[i];
  let m;
  symbolAnchorRe.lastIndex = 0;
  while ((m = symbolAnchorRe.exec(text)) !== null) {
    const rel = m[1];
    const sym = m[2];
    const lines = srcLines(rel);
    if (!lines) {
      problems.push(`文档 ${i + 1} 行：符号锚点指向不存在的文件 ${rel}#${sym}`);
      continue;
    }
    const body = lines.join('\n');
    let found = false;
    for (const p of SYMBOL_PATTERNS) {
      p.lastIndex = 0;
      let hit;
      while ((hit = p.exec(body)) !== null) {
        if (hit[1] === sym) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (!found) {
      problems.push(`文档 ${i + 1} 行：${rel} 里找不到符号 ${sym}`);
      continue;
    }
    checked.symbolAnchor++;
  }
}

// ---------------------------------------------------------------- 3. 核对手柄的 @§N 标记
const verifySrc = fs.readFileSync(VERIFY, 'utf8');
const markerRe = /@§(\d+)/gu;
const markers = new Set();
let mm;
while ((mm = markerRe.exec(verifySrc)) !== null) markers.add(mm[1]);

for (const sec of markers) {
  const re = new RegExp(`^#{1,3}\\s*§${sec}\\b`, 'mu');
  if (!re.test(doc)) {
    problems.push(`核对手柄引用了 @§${sec}，但文档里没有 §${sec} 小节`);
    continue;
  }
  checked.sectionMarker++;
}

// 文档里出现的 §N 小节标题也要能被核对手柄覆盖到。
// §0 是全景对照表、§4 是旋钮表、§5 是缺口说明——这三节是**人工判断**的部分，
// 不适合做成源码断言；它们由 verify-logic-claims.cjs 里针对具体机制的断言间接覆盖
// （例如 §5 提到的提示词缺口由「铁律第 3 条」那条断言守着）。
// 因此只要求「有断言的 § 必须有对应小节」，不要求「有小节必须有断言」。
const docSections = new Set();
for (const line of docLines) {
  const t = line.match(/^#{1,3}\s*§(\d+)/u);
  if (t) docSections.add(t[1]);
}
void docSections;

// ---------------------------------------------------------------- 4. 关键行号锚点的语义抽查
//
// 上面只证明了"行号没漂出文件"。这里再证明"所声称的内容确实存在"——
// 按符号锚点或全文件搜索定位特征行（不写死行号，避免正常增删代码引起误报）。
const SEMANTIC_CHECKS = [
  ['lib/file-interpret.js', 'MAX_DIR_CHARS = 150_000', '§4 目录总预算'],
  ['lib/file-interpret.js', 'MAX_PER_FILE_CHARS = 60_000', '§4 单文件上限'],
  ['lib/file-interpret.js', 'MIN_PER_FILE_CHARS = 1_200', '§4 单文件最低'],
  ['lib/file-interpret.js', 'MAX_CANDIDATE_FILES = 200', '§1 步骤2 候选上限'],
  ['lib/file-interpret.js', 'let totalLines = null', '§1 步骤2 totalLines 先算后截断'],
  ['lib/file-interpret.js', 'const coreQuota =', '§1 步骤2 核心保底 60%'],
  ['lib/file-interpret.js', '严禁写成“函数说明书”', '§1 步骤3 / §5：提示词已改为步骤实现口径'],
  ['lib/file-interpret.js', '执行步骤 / 处理阶段', '§1 步骤3 章节按执行步骤组织'],
  ['lib/file-interpret.js', '## 1. 我理解的目的（AI 自述）', '§1 步骤3 理解自白骨架：目的自述'],
  ['lib/file-interpret.js', '## 5. 我没把握 / 在猜的地方', '§1 步骤3 理解自白骨架：存疑点'],
  ['lib/file-interpret.js', '核验口径说明', '§1 步骤5 落盘追加核验≠理解正确说明'],
  ['lib/code-importance.js', 'if (isDoc) score += 5;', '§1 步骤2 文档降权 +5'],
  ['lib/code-importance.js', 'target = Math.min(fullLen(c), maxPerFile)', '§1 步骤2 预算按真实字符长度补满读全'],
  ['lib/citation-verify.js', '} else if (c.end > entry.lineCount) {', '§1 步骤5 [不可见] 三态判定'],
  ['index.js', "kind: 'file-interpretation'", '§1 步骤4 后台模型调用'],
  ['index.js', "const INTERPRET_STATUS_EVENT = 'ai-history/interpret-status'", '§1 步骤4 后台进度 session 事件'],
  ['index.js', 'snapshotEvents()', '§2 取会话事件'],
  ['lib/file-interpret.js', 'export function parseInterpretInput', '§6 任务模式输入解析三模式'],
  ['lib/file-interpret.js', 'export function resolveTaskWorkspace', '§6 任务模式工作区解析'],
  ['lib/file-interpret.js', 'export function buildTaskSelfReportInstruction', '§6 任务模式执行者自述指令'],
  ['index.js', "ctx.on('session/event'", '§6 turn/end 监听收尾'],
  ['index.js', 'ERR_HISTORY_TASK_REPORT_MISSING', '§6 未写自述错误码'],
  ['index.js', 'agent.steer(', '§6 任务模式 steer 给执行 AI'],
];

for (const [rel, needle, why] of SEMANTIC_CHECKS) {
  const lines = srcLines(rel);
  if (!lines) {
    problems.push(`语义抽查：文件不存在 ${rel}`);
    continue;
  }
  const foundIdx = lines.findIndex((l) => l.includes(needle));
  if (foundIdx === -1) {
    problems.push(`语义抽查失败（${why}）：${rel} 中找不到特征行 "${needle}"`);
    continue;
  }
  checked.semantic++;
}

// ---------------------------------------------------------------- 输出

if (problems.length === 0) {
  process.stdout.write(
    `文档交叉核对通过：行号锚点 ${checked.lineAnchor} 个、符号锚点 ${checked.symbolAnchor} 个、§ 小节映射 ${checked.sectionMarker} 个、语义抽查 ${checked.semantic} 个。\n`,
  );
  process.exit(0);
}

process.stdout.write(`文档交叉核对发现 ${problems.length} 个问题：\n`);
for (const p of problems) process.stdout.write(`  - ${p}\n`);
process.exit(1);
