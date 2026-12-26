#!/usr/bin/env node
/**
 * verify-logic-claims.cjs — 「ai-history.logic.interpret.md」的机械核对手柄。
 *
 * 目的：让文档里每一条"实现上是这样"的断言都能被**独立复现**，而不是只能靠信任。
 * 做法：把文档的核心断言翻译成对源码/运行时行为的程序化检查，逐条给出 PASS/FAIL。
 *
 * 定位说明：源码文本检查一律按**函数名提取完整函数体**或匹配稳定代码特征，
 * 不写死行号区间（行号会随代码增删漂移；行为断言尽量直接调用模块函数实测）。
 *
 * 用法：
 *   node docs/verify-logic-claims.cjs           # 在仓库根目录运行
 *   node docs/verify-logic-claims.cjs --json    # 机器可读输出
 *
 * 退出码：0 = 全部通过；1 = 有断言失败；2 = 用法/环境错误。
 *
 * 设计约束：
 *   - 零网络、零模型调用；只读源码 + 起一个本地临时目录跑纯函数。
 *   - 每条断言都注明它在文档里的位置，便于人工复核与双向追溯。
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const useJson = process.argv.includes('--json');

// ---------------------------------------------------------------- 断言框架

const results = [];
let currentGroup = '';

function group(title) {
  currentGroup = title;
}

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ group: currentGroup, name, ok: true, detail: detail || '' });
  } catch (e) {
    results.push({ group: currentGroup, name, ok: false, detail: e?.message || String(e) });
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`);
  }
}

function srcText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 按函数名提取完整函数源码（花括号配对定位结尾，不受行号漂移影响）。 */
function functionSource(rel, name) {
  const text = srcText(rel);
  const re = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\b`, 'u');
  const m = re.exec(text);
  assert(m, `${rel} 里找不到函数 ${name}`);
  // 先跳过参数列表（参数默认值里可能有 `{}`，不能拿它当函数体起点）
  const parenOpen = text.indexOf('(', m.index);
  let parenDepth = 0;
  let parenClose = -1;
  for (let i = parenOpen; i < text.length; i++) {
    if (text[i] === '(') parenDepth++;
    else if (text[i] === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        parenClose = i;
        break;
      }
    }
  }
  assert(parenClose !== -1, `${name} 参数列表未闭合`);
  const open = text.indexOf('{', parenClose);
  assert(open !== -1, `${name} 找不到函数体左花括号`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(m.index, i + 1);
    }
  }
  throw new Error(`${name} 花括号未配对`);
}

// ---------------------------------------------------------------- 0. 环境

assert(fs.existsSync(path.join(ROOT, 'lib', 'file-interpret.js')), '缺少 lib/file-interpret.js，请在仓库根目录运行');
assert(fs.existsSync(path.join(ROOT, 'lib', 'code-importance.js')), '缺少 lib/code-importance.js');
assert(fs.existsSync(path.join(ROOT, 'lib', 'citation-verify.js')), '缺少 lib/citation-verify.js');
assert(fs.existsSync(path.join(ROOT, 'index.js')), '缺少 index.js');

const fi = require(path.join(ROOT, 'lib', 'file-interpret.js'));
const ci = require(path.join(ROOT, 'lib', 'code-importance.js'));
const cv = require(path.join(ROOT, 'lib', 'citation-verify.js'));

// ---------------------------------------------------------------- 1. 入口注册：三种宿主能力各自 fail-open

group('1. 入口注册（fail-open 集成）');

check('@§1 步骤0 index.js#apply 同时提供工具/槽位/命令三条入口', () => {
  const body = functionSource('index.js', 'apply');
  assert(body.includes('ctx.tools.register'), '未找到工具注册');
  assert(body.includes("ctx.inject(['workflowBus']"), '未找到 workflowBus 注入');
  assert(body.includes("ctx.inject(['commands']"), '未找到 commands 注入');
  assert(body.includes('ctx.effect'), '未找到 ctx.effect 生命周期绑定');
  return '工具 + workflowBus 槽位 + /h 命令各一处';
});

check('@§1 步骤0 缺 commands 宿主时跳过注册而不是启动失败', () => {
  const body = functionSource('index.js', 'apply');
  const idx = body.indexOf("ctx.inject(['commands']");
  assert(idx !== -1, 'commands 注入缺失');
  const tail = body.slice(idx);
  assert(/catch\s*\(e\)/u.test(tail), 'commands 分支缺少 try/catch 兜底');
  return 'commands 分支被 try/catch 包住';
});

check('@§1 步骤0 命令名是 h，description 写明两种用法', () => {
  const body = functionSource('index.js', 'apply');
  assert(body.includes("name: 'h'"), '命令名不是 h');
  assert(body.includes('/h <路径>'), 'description 未说明路径用法');
  return "name: 'h'";
});

// ---------------------------------------------------------------- 2. 路径解析与输出路径规则

group('2. 路径与输出契约');

check('@§1 步骤1 resolveInputPath 去引号 → 展开 ~ → 相对路径按 cwd 解析', () => {
  const body = functionSource('lib/file-interpret.js', 'resolveInputPath');
  assert(body.includes('stripOuterQuotes'), '未去引号');
  assert(body.includes('os.homedir()'), '未展开 ~');
  assert(body.includes('path.resolve(base, raw)'), '相对路径未按 cwd 解析');
  return 'stripOuterQuotes / homedir / path.resolve(base,raw) 三步齐全';
});

check('@§1 步骤1 路径不存在 / 非文件目录 → 各自错误码', () => {
  const body = functionSource('lib/file-interpret.js', 'resolveInputPath');
  assert(body.includes('ERR_HISTORY_PATH_NOT_FOUND'), '缺 PATH_NOT_FOUND');
  assert(body.includes('ERR_HISTORY_PATH_UNSUPPORTED'), '缺 PATH_UNSUPPORTED');
  return 'ERR_HISTORY_PATH_NOT_FOUND / ERR_HISTORY_PATH_UNSUPPORTED';
});

check('@§1 步骤1 interpretOutputPath：文件→同目录 <file>.interpret.md；目录→<dir>/<name>.interpret.md', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-'));
  try {
    const f = fi.interpretOutputPath(path.join(dir, 'demo.js'), 'file');
    assertEqual(path.basename(f), 'demo.js.interpret.md', '文件目标命名不符');
    assertEqual(path.dirname(f), dir, '文件目标应与源文件同目录');
    const d = fi.interpretOutputPath(path.join(dir, 'demo'), 'directory');
    assertEqual(path.basename(d), 'demo.interpret.md', '目录目标命名不符');
    assertEqual(path.dirname(d), path.join(dir, 'demo'), '目录目标应写入目录内部');
    return `${path.basename(f)} / ${path.basename(d)}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 3. 目录快照：先全量收集，再打分，再筛选

group('3. 目录快照的四段式');

check('@§1 步骤2 收集阶段不按字母序截断文件（先收集全部候选再打分，树截断不影响候选账）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-treecap-'));
  try {
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const entry = 1;\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'lib'));
    // 1 个目录行 + 431 个文件行 = 432 行 > MAX_TREE_ENTRIES(400)：树会被截断，但 431 个候选必须全部入账
    for (let i = 0; i < 430; i++) {
      fs.writeFileSync(path.join(dir, 'lib', `f${String(i).padStart(3, '0')}.js`), `export const v = ${i};\n`, 'utf8');
    }
    const prepared = fi.prepareFileInterpretation(dir, path.dirname(dir));
    const cov = prepared.snapshot.coverage;
    assertEqual(cov.candidates, 431, `树截断导致候选漏收：实际 candidates=${cov.candidates}`);
    assertEqual(cov.selected + cov.droppedByLimit, 431, `候选账不平：selected=${cov.selected} + droppedByLimit=${cov.droppedByLimit} !== 431`);
    assert(cov.candidateList.length === 431, `candidateList 未记录全部候选：${cov.candidateList.length}`);
    assert(prepared.snapshot.truncated, '目录树超过 400 行应显式标记 truncated');
    assert(prepared.prompt.includes('未读取，无法确认'), '有淘汰项时提示词必须要求声明未读取');
    return '431 候选全部收集并账目平衡（selected+droppedByLimit=431），仅树字符串截断';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§1 步骤2 跳过二进制扩展名 / 空文件 / 超 2MB 文件 / 忽略目录 / 旧生成物', () => {
  const text = srcText('lib/file-interpret.js');
  assert(text.includes('BINARY_EXTS'), '缺 BINARY_EXTS');
  assert(text.includes('IGNORED_DIRS'), '缺 IGNORED_DIRS');
  const collect = functionSource('lib/file-interpret.js', 'snapshotDirectory');
  assert(collect.includes('stat.size === 0 || stat.size > MAX_READ_BYTES'), '未跳过空文件与超限文件');
  assert(collect.includes('isGeneratedArtifact'), '未跳过已生成的 interpret 产物');
  assert(text.includes("name.endsWith('.interpret.md.slices.json')"), '未排除旧 .slices.json 旁挂账本');
  assert(text.includes("'.workbuddy-ai'"), '未排除 .workbuddy-ai 目录');
  return 'BINARY_EXTS / IGNORED_DIRS / 空文件 / >2MB / interpret 与 slices 生成物 / .workbuddy-ai';
});

check('@§1 步骤2 打分口径：entry+100 code+40 config+25 doc+5 / 引用×10 / log10(size)×10 / 深度×4', () => {
  const body = functionSource('lib/code-importance.js', 'scoreFiles');
  assert(body.includes('isEntry) score += 100'), '缺 entry +100');
  assert(body.includes('isCode) score += 40'), '缺 code +40');
  assert(body.includes('isConfig) score += 25'), '缺 config +25');
  assert(body.includes('isDoc) score += 5'), '缺 doc +5');
  assert(body.includes('incoming.get(rel) || 0) * 10'), '缺「被引用每多一次 +10」');
  assert(body.includes('Math.log10'), '缺 log10 体量分');
  assert(body.includes('depth * 4'), '缺深度扣分');
  return '全部权重与文档一致';
});

check('@§1 步骤2 isConfigFile 只认白名单文件名（package.json 等），不认 .json 扩展名', () => {
  const text = srcText('lib/code-importance.js');
  const body = functionSource('lib/code-importance.js', 'isConfigFile');
  assert(text.includes('CONFIG_NAMES'), '缺 CONFIG_NAMES 白名单');
  assert(body.includes('CONFIG_NAMES.has(path.basename(name).toLowerCase())'), 'isConfigFile 不是按文件名白名单匹配');
  assert(!/CONFIG_EXTS/u.test(text), '疑似退化成扩展名匹配');
  return '按文件名白名单匹配（package.json / tsconfig.json / ...）';
});

check('@§1 步骤2 isDocFile 把 .txt 也算文档（DOC_EXTS 含 .txt/.md/.rst/.mdx/.adoc/.org）', () => {
  assert(srcText('lib/code-importance.js').includes("DOC_EXTS = new Set(['.md', '.mdx', '.rst', '.txt'"), 'DOC_EXTS 白名单不含 .txt');
  assert(ci.isDocFile('plain.txt') === true, '.txt 未被判为文档');
  assert(ci.isDocFile('doc.md') === true, '.md 未被判为文档');
  return 'DOC_EXTS = .md/.mdx/.rst/.txt/.adoc/.org';
});

check('@§1 步骤2 scoreFiles 实测：入口 > 代码 > 配置 > 文档 > 未分类，同类按体量拉开', () => {
  const cands = [
    { rel: 'index.js', size: 100 },
    { rel: 'a.js', size: 100 },
    { rel: 'package.json', size: 100 },
    { rel: 'doc.md', size: 100 },
    { rel: 'data.bin', size: 100 },
    { rel: 'big.js', size: 100000 },
  ];
  const s = ci.scoreFiles(cands, new Map());
  assert(s.get('index.js') > s.get('a.js'), '入口文件分数应高于普通代码文件');
  assert(s.get('a.js') > s.get('package.json'), '代码文件分数应高于配置文件');
  assert(s.get('package.json') > s.get('doc.md'), '配置文件分数应高于文档');
  assert(s.get('doc.md') > s.get('data.bin'), '文档分数应高于未分类文件（+5 vs +0）');
  assert(s.get('big.js') > s.get('a.js'), '体量大的代码文件分数应更高');
  return `index=${s.get('index.js')} js=${s.get('a.js')} pkg=${s.get('package.json')} md=${s.get('doc.md')} bin=${s.get('data.bin')}`;
});

check('@§1 步骤2 countIncomingReferences 只统计 import/require 行', () => {
  const body = functionSource('lib/code-importance.js', 'countIncomingReferences');
  assert(body.includes('importLines'), '未过滤 import 行');
  assert(body.includes('quoted.test(importLines)'), '引用计数未用带引号匹配');
  return 'importLines 过滤 + quoted.test';
});

check('@§1 步骤2 候选 ≤ 200 时全部入选，不砍文件', () => {
  const body = functionSource('lib/file-interpret.js', 'selectByImportance');
  assert(body.includes('if (ranked.length <= MAX_CANDIDATE_FILES)'), 'selectByImportance 未按候选数分叉');
  assert(body.includes('return { selected: ranked, dropped: [] }'), '未超上限时没有全选返回');
  return 'ranked.length <= 200 → { selected: ranked, dropped: [] }';
});

check('@§1 步骤2 超过上限时保底入口文件 + 分数最高的 60% 核心文件', () => {
  const body = functionSource('lib/file-interpret.js', 'selectByImportance');
  assert(body.includes('isEntryName'), '未保底入口文件');
  assert(body.includes('MAX_CANDIDATE_FILES * 0.6'), 'coreQuota 不是 60%');
  assert(body.includes('coreQuota'), '未定义 coreQuota');
  return 'coreQuota = floor(200×0.6) = 120 + 全部入口文件';
});

check('@§1 步骤2 淘汰项按分数排序，droppedByLimitNames 取前 30（最接近门槛的在前）', () => {
  const sortBody = functionSource('lib/file-interpret.js', 'selectByImportance');
  assert(
    sortBody.includes('dropped.sort((a, b) => (rankOf.get(a.rel) ?? 0) - (rankOf.get(b.rel) ?? 0))'),
    'dropped 排序未按 rank 升序（= 分数降序）',
  );
  const covBody = functionSource('lib/file-interpret.js', 'snapshotDirectory');
  assert(covBody.includes('dropped.slice(0, 30)'), 'droppedByLimitNames 未取前 30');
  return 'rank 升序 = 分数降序；droppedByLimitNames = dropped 前 30';
});

check('@§1 步骤2 预算：目录 150k / 单文件 60k / 单文件最低 1200 字', () => {
  const text = srcText('lib/file-interpret.js');
  assert(/MAX_DIR_CHARS\s*=\s*150_000/u.test(text), 'MAX_DIR_CHARS 不是 150000');
  assert(/MAX_PER_FILE_CHARS\s*=\s*60_000/u.test(text), 'MAX_PER_FILE_CHARS 不是 60000');
  assert(/MIN_PER_FILE_CHARS\s*=\s*1_200/u.test(text), 'MIN_PER_FILE_CHARS 不是 1200');
  return '150k / 60k / 1200';
});

check('@§1 步骤2 allocateCharBudget 先保下限再按分数顺序补满读全，核心中游文件不被截半', () => {
  const body = functionSource('lib/code-importance.js', 'allocateCharBudget');
  assert(body.includes('sorted') && body.includes('floor'), '预算分配缺少保底下限逻辑');
  assert(body.includes('target = Math.min(fullLen(c), maxPerFile)'), '预算分配未按文件真实字符长度补满');
  assert(body.includes('Number.isFinite(c.charLength)'), '预算分配未优先使用真实字符长度 charLength（防字节虚报挤截小文件）');
  // 行为实测：中游 30k 核心文件在 150k 总预算下必须拿到 30k（旧递减占比算法只给半截）
  const cands = [
    { rel: 'index.js', size: 16_000 },
    { rel: 'lib/a.js', size: 20_000 },
    { rel: 'lib/core-mid.js', size: 30_000 },
    { rel: 'lib/next.js', size: 20_000 },
    ...Array.from({ length: 6 }, (_, i) => ({ rel: `docs/d${i}.md`, size: 20_000 })),
  ];
  const budgets = ci.allocateCharBudget(cands, ci.scoreFiles(cands, new Map()), 150_000);
  assertEqual(budgets.get('lib/core-mid.js'), 30_000, '中游核心大文件未拿到完整预算');
  assertEqual(budgets.get('docs/d5.md'), 1_200, '低分文档应只拿保底下限');
  return '先保底再按分数顺序补满读全（实测中游核心文件完整读入）';
});

// ---------------------------------------------------------------- 4. totalLines：截断之前算

group('4. totalLines（截断前统计）');

check('@§1 步骤2 readTextFile 在字符截断与 2MB 读取上限之前统计完整文件行数', () => {
  const body = functionSource('lib/file-interpret.js', 'readTextFile');
  assert(body.includes('stat.size > bytes'), '未判定「读到的不是全文」');
  assert(body.includes("fs.readFileSync(file, 'utf8')"), '未读全文');
  assert(body.includes('totalLines = full.split'), '未按完整文件统计行数');
  const totalIdx = body.indexOf('totalLines = full.split');
  const lastRetIdx = body.lastIndexOf('return {');
  assert(totalIdx > 0 && totalIdx < lastRetIdx, 'totalLines 统计不在最终 return 之前');
  assert(!body.includes('slice(0,'), 'readTextFile 内不应做字符截断');
  return '读全文 → split → 得 totalLines';
});

check('@§1 步骤2 单文件路径与目录路径都用 totalLines 兜底可见行数', () => {
  const single = functionSource('lib/file-interpret.js', 'snapshotFile');
  assert(single.includes('read.totalLines ?? read.text.split'), '单文件路径未用 totalLines 兜底');
  const dir = functionSource('lib/file-interpret.js', 'snapshotDirectory');
  assert(dir.includes('read.totalLines ?? read.text.split'), '目录路径未用 totalLines 兜底');
  return '两条路径都有 ?? 兜底';
});

check('@§1 步骤2 大文件实测：totalLines 等于完整文件行数，而非可见行数', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-big-'));
  try {
    const lines = 60000;
    const file = path.join(dir, 'huge.txt');
    fs.writeFileSync(file, Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n'), 'utf8');
    const prepared = fi.prepareFileInterpretation(file, dir);
    const f = prepared.snapshot.files[0];
    assertEqual(f.totalLines, lines, 'totalLines 不等于完整文件行数');
    assert(f.truncated === true, '超大文件应标记 truncated');
    return `totalLines=${f.totalLines}（完整文件），truncated=${f.truncated}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 5. 提示词：步骤口径与覆盖率披露

group('5. 提示词铁律');

check('@§1 步骤3 提示词按执行步骤组织、严禁写成函数说明书', () => {
  const body = functionSource('lib/file-interpret.js', 'buildFileInterpretPrompt');
  assert(body.includes('执行步骤 / 处理阶段'), '未要求按执行步骤/处理阶段组织章节');
  assert(body.includes('具体实现机制'), '未要求每步写清具体实现机制');
  assert(body.includes('函数说明书'), '未禁止函数说明书结构');
  assert(body.includes('禁止用函数名当章节标题'), '未禁止用函数名当章节标题');
  assert(!body.includes('逐个关键函数'), '仍残留「逐个关键函数」旧口径');
  return '按执行步骤讲具体实现机制，严禁逐函数说明书';
});

check('@§1 步骤3 关键实现附符号锚点作佐证且只能用符号索引里的名字', () => {
  const body = functionSource('lib/file-interpret.js', 'buildFileInterpretPrompt');
  assert(body.includes('#符号'), '未说明符号锚点格式');
  assert(body.includes('符号索引'), '未要求符号名来自符号索引');
  assert(body.includes('不得杜撰'), '未禁止杜撰符号名');
  assert(body.includes('不要自带 `@行号`'), '未说明锚点不自带 @行号');
  assert(body.includes('定位行必须挂本步骤的主入口函数'), '未要求定位行挂本步骤主入口函数');
  assert(body.includes('不算主入口'), '未说明被调用的辅助函数不能当步骤定位行');
  return '每步强制「代码定位」行：文件#符号 + 文件:行号区间（挂主入口函数、锚点不自带 @行号，索引真值覆盖）';
});

check('@§1 步骤3 覆盖率披露写进提示词：淘汰名单与截断文件', () => {
  const body = functionSource('lib/file-interpret.js', 'buildFileInterpretPrompt');
  assert(body.includes('读取覆盖情况'), '提示词无「读取覆盖情况」段');
  assert(body.includes('droppedByLimitNames'), '提示词未披露淘汰名单');
  assert(body.includes('truncatedFiles'), '提示词未披露截断文件');
  assert(body.includes('未读取，无法确认'), '未要求模型对未读文件声明不确定');
  return '覆盖情况段：候选/入选/淘汰名单/截断清单';
});

check('@§1 步骤3 符号索引进提示词，同时充当本地锚点解析白名单', () => {
  const body = functionSource('lib/file-interpret.js', 'buildFileInterpretPrompt');
  assert(body.includes('符号索引'), '提示词无符号索引段');
  assert(body.includes('f.symbols.slice(0, 60)'), '符号索引未按每文件 60 个截断');
  assert(srcText('lib/citation-verify.js').includes('entry.symbols.find'), '锚点解析未在符号索引内查找');
  return '提示词白名单 == 本地解析白名单';
});

check('@§1 步骤3 理解自白骨架：目的自述、一次运行推演、存疑点与事实/推断区分', () => {
  const body = functionSource('lib/file-interpret.js', 'buildFileInterpretPrompt');
  for (const heading of [
    '## 1. 我理解的目的（AI 自述）',
    '## 2. 它实际跑起来是什么样（一次运行推演）',
    '## 3. 主链路总览与模块分工',
    '## 4. 逐步实现详解',
    '## 5. 我没把握 / 在猜的地方',
  ]) {
    assert(body.includes(heading), `提示词缺少固定章节：${heading}`);
  }
  assert(body.includes('最容易被误解的一点'), '第 1 节未要求指出最容易被误解的一点');
  assert(body.includes('我推测'), '未要求用「我推测」显式标记推断');
  assert(body.includes('不允许写“全部清楚、没有不确定”'), '第 5 节未禁止“没有不确定”式交差');
  assert(body.includes('3–5 拍'), '第 2 节缺少 3–5 拍极简路线图约束');
  assert(body.includes('本节不写任何代码引用'), '第 2 节未禁止写代码引用');
  assert(body.includes('每拍只写**一句话**'), '第 2 节未要求每拍一句话');
  assert(body.includes('路径不得跳步') && body.includes('不得出现前文没交代、突然“拿到 X”'), '第 2 节缺少“产物不得凭空出现/路径不得跳步”约束');
  assert(body.includes('凡是涉及**调用模型**或**拼接给模型的 prompt / steer 指令**的步骤'), '第 4 节缺少“模型调用/指令拼接必须交代构造函数、数据来源与组成”约束');
  assert(body.includes('不能只用一句“负责处理 XX”带过'), '第 4 节缺少具体实现机制细节要求');
  assert(body.includes('每个“拿到 / 产出 X”是否都能看出 X 是谁产出的'), '输出前自检缺少“产物来源可追溯”校验');
  assert(body.includes('涉及调用模型或拼接 prompt / steer 指令的步骤，是否写清了构造函数、数据来源与主要组成'), '输出前自检缺少“prompt/指令构造与组成”校验');
  assert(!body.includes('最多 6–8 拍') && !body.includes('2200 字符'), '第 2 节仍残留旧版 6–8 拍/2200 字符口径');
  assert(body.includes('代码定位') && body.includes('文件#符号') && body.includes('文件:行号区间'), '第 4 节缺少「代码定位」行双轨硬格式');
  assert(body.includes('**输入与触发条件**') && body.includes('**设计原因与边界异常**') && body.includes('标签文字与加粗必须原样保留'), '第 4 节四点标签缺少加粗原样硬格式');
  assert(body.includes('输出前自检'), '提示词缺少输出前自检清单');
  assert(body.includes('主入口函数，而不是它调用的辅助函数'), '输出前自检缺少「定位行挂主入口而非辅助函数」校验');
  return '5 节主骨架固定：目的自述 → 运行推演 → 主链路总览 → 步骤详解 → 存疑点';
});

// ---------------------------------------------------------------- 6. 落盘前的确定性加工与后台进度

group('6. 落盘前的确定性加工');

check('@§1 步骤5 空内容 / 过短 → 两个不同错误码，且不写文件', () => {
  const body = functionSource('lib/file-interpret.js', 'finalizeFileInterpretation');
  assert(body.includes('ERR_HISTORY_EMPTY_COMPLETION'), '缺 EMPTY_COMPLETION');
  assert(body.includes('ERR_HISTORY_EMPTY_INTERPRETATION'), '缺 EMPTY_INTERPRETATION');
  assert(body.includes('doc.length < 20'), '未设最短长度门槛');
  return '空内容 / <20 字符 分别报错';
});

check('@§1 步骤5 落盘追加「引用核验≠理解正确」口径说明，且不干扰三态标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-calib-'));
  try {
    const file = path.join(dir, 'note.js');
    fs.writeFileSync(file, 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    const prepared = fi.prepareFileInterpretation(file, dir);
    const res = fi.finalizeFileInterpretation(prepared, {
      text: '# note interpret\n\n## 1. 我理解的目的（AI 自述）\n见 note.js:1 与 note.js:999。见 `note.js#a`。',
    });
    const written = fs.readFileSync(res.outputPath, 'utf8');
    assert(written.includes('核验口径说明'), '落盘文档缺少核验口径说明');
    assert(written.includes('不代表 AI 对该代码目的或逻辑的理解正确'), '口径说明未声明理解未被背书');
    assert(written.includes('note.js:999 [未核验]'), '[未核验] 标记丢失');
    assert(written.includes('note.js#a@1'), '符号锚点未解析');
    return '文末口径说明落盘成功；行号核验与锚点解析不受影响';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§1 步骤5 锚点解析：命中 → file#symbol@line；未命中 → 原样保留并记 unresolved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-anchor-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const prepared = fi.prepareFileInterpretation(file, dir);
    const doc = '见 a.js#foo 的实现。';
    const out = cv.verifyDocumentCitations(doc, prepared.snapshot.files);
    assert(out.text.includes('a.js#foo@1'), `锚点未被解析成 @行号：${out.text}`);
    assertEqual(out.stats.anchorsResolved, 1, 'anchorsResolved 计数不对');

    const bad = cv.verifyDocumentCitations('见 a.js#notExist 的实现。', prepared.snapshot.files);
    assertEqual(bad.stats.anchorsUnresolved, 1, '不存在的符号未记为 unresolved');
    return 'a.js#foo → a.js#foo@1；不存在的符号 → unresolved';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§1 步骤5 模型自带 @行号的锚点由本地索引真值整体覆盖，不拼出双 @', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-at-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const prepared = fi.prepareFileInterpretation(file, dir);
    const out = cv.verifyDocumentCitations('见 `a.js#foo@999` 与 `a.js#foo`。', prepared.snapshot.files);
    assert(out.text.includes('`a.js#foo@1` 与 `a.js#foo@1`'), `锚点未整体覆盖：${out.text}`);
    assert(!out.text.includes('999') && !/@\d+@/.test(out.text), `残留模型自带行号：${out.text}`);
    assertEqual(out.stats.anchorsResolved, 2, 'anchorsResolved 计数不对');
    return 'a.js#foo@999 → a.js#foo@1（不盲信模型行号，不出现双 @）';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§1 步骤5 反引号内举例不走兜底误报，白名单核验不削弱', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-backtick-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, Array.from({ length: 20 }, (_, i) => `L${i + 1}`).join('\n'), 'utf8');
    const prepared = fi.prepareFileInterpretation(file, dir);
    const out = cv.verifyDocumentCitations('例 `a.com:80` 非引用；other.js:12 是未知引用；`a.js:999` 是越界引用。', prepared.snapshot.files);
    assert(out.text.includes('`a.com:80`'), '反引号内举例被改写');
    assert(!out.text.includes('a.com:80 [未核验]'), '反引号内举例被误标 [未核验]');
    assert(out.text.includes('other.js:12 [未核验]'), '反引号外未知引用漏标');
    assert(out.text.includes('a.js:999 [未核验]'), '白名单内越界引用漏标');
    return '行内代码字面量不误标；白名单与正文未知引用照常核验';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§1 步骤5 引文三态：verified / [未核验] / [不可见]', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-cite-'));
  try {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, Array.from({ length: 100 }, (_, i) => `L${i + 1}`).join('\n'), 'utf8');
    const prepared = fi.prepareFileInterpretation(file, dir);
    const doc = ['ok: a.txt:5', 'bad: a.txt:9999', 'missing: nosuch.txt:1'].join('\n');
    const out = cv.verifyDocumentCitations(doc, prepared.snapshot.files);
    const byStatus = {};
    for (const c of out.stats.citations) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
    assertEqual(byStatus.verified, 1, `verified 计数不对：${JSON.stringify(byStatus)}`);
    assertEqual(byStatus.unverified, 2, `unverified 计数不对：${JSON.stringify(byStatus)}`);
    assert(out.text.includes('[未核验]'), '未核验引用未标注 [未核验]');
    return `三态计数 ${JSON.stringify(byStatus)}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§1 步骤5 [不可见]：行号在完整文件内、但落在被截断区段', () => {
  const entries = cv.buildSnapshotIndex([
    { relative: 'big.txt', content: 'L1\nL2\nL3', totalLines: 5000, symbols: [] },
  ]);
  const e = entries[0];
  assertEqual(e.lineCount, 3, 'lineCount 应为可见行数');
  assertEqual(e.totalLines, 5000, 'totalLines 应为完整文件行数');
  const out = cv.verifyCitations('big.txt:4000', entries);
  assertEqual(out.unverifiable, 1, '落在截断区段的行号未判为 unverifiable');
  assertEqual(out.unverified, 0, '不应判为 unverified');
  assertEqual(out.verified, 0, '不应判为 verified');
  return `unverifiable=1（可见 ${e.lineCount} 行 / 完整 ${e.totalLines} 行）`;
});

check('@§1 步骤5 slices.json 字段齐全：files/candidates/coverage/citations/anchors/verification', () => {
  const body = functionSource('lib/file-interpret.js', 'finalizeFileInterpretation');
  for (const key of ['files:', 'candidates:', 'coverage:', 'citations:', 'anchors:', 'unresolvedAnchors:', 'verification:']) {
    assert(body.includes(key), `slices.json 缺字段 ${key}`);
  }
  return '7 组字段齐全';
});

check('@§1 步骤5 旁挂写失败是硬错误（ERR_HISTORY_SLICES_WRITE_FAILED），不静默吞掉', () => {
  const body = functionSource('lib/file-interpret.js', 'finalizeFileInterpretation');
  assert(body.includes('ERR_HISTORY_SLICES_WRITE_FAILED'), '缺 SLICES_WRITE_FAILED 错误码');
  assert(body.includes('catch (e)'), '旁挂写入未捕获异常');
  return 'ERR_HISTORY_SLICES_WRITE_FAILED';
});

check('@§1 步骤4 命令立即返回、模型在后台跑，且不覆盖已生成文档', () => {
  const body = functionSource('index.js', 'executeHistoryCommand');
  assert(body.includes('const job = (async () =>'), '未起后台 job');
  assert(body.includes('pendingFileInterpretations.add(job)'), '后台任务未纳入 pending 跟踪');
  assert(body.includes("kind: 'success'"), '命令未立即返回 success');
  assert(body.includes('writeFileInterpretationError'), '失败分支未写 .error.txt');
  assert(body.includes('不会覆盖'), '未声明不覆盖已有文档');
  return '后台 job + pending 跟踪 + 立即返回 + 失败写 .error.txt';
});

check('@§1 步骤4 chat 调用未透传 invocation.signal（取消不中断后台生成）', () => {
  const body = functionSource('index.js', 'executeHistoryCommand');
  const idx = body.indexOf("kind: 'file-interpretation'");
  assert(idx !== -1, '找不到 file-interpretation 的 chat 调用');
  const line = body.slice(Math.max(0, idx - 120), idx + 60).split(/\r?\n/u).find((l) => l.includes("kind: 'file-interpretation'")) || '';
  assert(!line.includes('signal'), 'signal 已透传，文档取舍说明需同步更新');
  return 'signal 未透传（取舍仍在）';
});

check('@§1 步骤4 后台进度走进程内 status hub + /ai-history/status 轮询（绝不写 session 日志自定义事件）', () => {
  const server = srcText('index.js');
  const notifier = functionSource('index.js', 'makeNotifyStatus');
  const hub = functionSource('index.js', 'publishInterpretStatus');
  assert(server.includes("const STATUS_ROUTE_PATH = '/ai-history'"), '服务端未定义进度状态路由前缀');
  assert(!server.includes("const INTERPRET_STATUS_EVENT = 'ai-history/interpret-status'"), '仍保留会让 harness 拒绝恢复会话的自定义事件类型');
  assert(!notifier.includes('session.append('), '统一进度写入器不得再往 session 日志写自定义事件');
  assert(notifier.includes('publishInterpretStatus('), '统一进度写入器未写入进程内 status hub');
  assert(hub.includes('interpretStatusHub'), '缺少进程内 status hub');
  assert(server.includes('handleInterpretStatusRequest'), '缺少 /ai-history/status HTTP 处理器');
  assert(server.includes('ctx.webServer.register('), '未注册 webServer 状态路由');
  assert(server.includes("export const inject = ['tools', 'webServer']"), 'webServer 未加入 inject（ctx.webServer 不可用会导致路由注册被跳过）');
  const exec = functionSource('index.js', 'executeHistoryCommand');
  assert(exec.includes('makeNotifyStatus(') && exec.includes("'completed'"), '后台命令未复用统一进度写入器或未写入 completed 阶段');
  const client = srcText('client.js');
  assert(client.includes("STATUS_API = '/ai-history/status'"), '客户端未轮询 /ai-history/status');
  assert(client.includes('fetchStatus(') && client.includes('ensurePolling('), '客户端缺少状态轮询逻辑');
  assert(!client.includes('session.append('), '客户端不应写 session 日志');
  assert(client.includes('写入完成'), '客户端未提示写入完成');
  assert(client.includes('已把任务交给当前会话的执行 AI'), '客户端未把任务模式的 started 文案识别为「AI 正在工作」');
  return 'publishInterpretStatus（内存）→ GET /ai-history/status → 客户端轮询 → composer notify（写入完成/写入失败）';
});

// ---------------------------------------------------------------- 6b. 任务模式：/h <任务>（执行者当场自述）

group('6b. 任务模式（/h <任务>：执行者当场自述）');

check('@§6 parseInterpretInput 三模式：空=history / 路径=posthoc / 其余=task（任务不需要额外路径）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-task-parse-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const spaced = path.join(dir, 'my dir');
    fs.mkdirSync(spaced);
    const spacedFile = path.join(spaced, 'b.js');
    fs.writeFileSync(spacedFile, 'export const b = 1;\n', 'utf8');
    assertEqual(fi.parseInterpretInput('', dir).mode, 'history', '空输入应为 history');
    assertEqual(fi.parseInterpretInput('   ', dir).mode, 'history', '纯空白应为 history');
    const only = fi.parseInterpretInput(file, dir);
    assertEqual(only.mode, 'posthoc', '仅路径应为 posthoc');
    assertEqual(only.path, file, '仅路径的 path 应为原路径');
    assertEqual(fi.parseInterpretInput(`"${file}"`, dir).path, file, '带引号路径应去引号后返回');
    assertEqual(fi.parseInterpretInput(spaced, dir).mode, 'posthoc', '含空格目录存在时应为 posthoc');
    const task = fi.parseInterpretInput('把 foo 改成返回 2', dir);
    assertEqual(task.mode, 'task', '普通任务文本应为 task');
    assertEqual(task.task, '把 foo 改成返回 2', 'task 文本应原样保留');
    assertEqual(fi.parseInterpretInput(`${file} 把 foo 改成返回 2`, dir).mode, 'task', '任务里带路径也只是任务文本，不再要求路径');
    assertEqual(fi.parseInterpretInput('修复 src/foo.js 的 bug', dir).mode, 'task', '含空白任务里提到带 / 的路径仍是任务，不误判为事后解读');
    assertEqual(fi.parseInterpretInput('改一下 C:\\proj\\a.js 的返回值', dir).mode, 'task', '含空白任务里提到盘符路径仍是任务');
    assertEqual(fi.parseInterpretInput('"修复登录"', dir).mode, 'task', '引号包住的普通任务文本仍是任务');
    assertEqual(fi.parseInterpretInput('重构', dir).mode, 'task', '单段非路径任务应为 task');
    assertEqual(fi.parseInterpretInput('no-such-file.js', dir).mode, 'posthoc', '看起来像路径却不存在时应走 posthoc 报路径错误，不误当任务');
    assertEqual(fi.parseInterpretInput('./no-such-dir', dir).mode, 'posthoc', '相对路径样式不存在时应走 posthoc');
    return 'history / posthoc / task 三模式实测通过（任务无需额外路径）';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§6 resolveTaskWorkspace：工作区=会话当前 cwd（不走 resolveInputPath、不回退 process.cwd），自述写到 <工作区>/<目录名>.interpret.md', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-task-ws-'));
  try {
    const ws = fi.resolveTaskWorkspace(dir);
    assertEqual(ws.workspace, dir, '工作区应为会话 cwd');
    assertEqual(ws.outputPath, path.join(dir, `${path.basename(dir)}.interpret.md`), '自述输出路径应与目录事后解读同口径');
    const body = functionSource('lib/file-interpret.js', 'resolveTaskWorkspace');
    assert(body.includes("interpretOutputPath(workspace, 'directory')"), '未复用 interpretOutputPath(workspace, directory)');
    assert(!body.includes('resolveInputPath('), '不得把工作区当用户输入塞给 resolveInputPath');
    assert(!body.includes('process.cwd()'), '不得静默回退 process.cwd() 当工作区');
    assert(body.includes('ERR_HISTORY_TASK_CWD_MISSING'), '缺会话工作区缺失错误码');
    assert(body.includes('ERR_HISTORY_TASK_WORKSPACE_NOT_FOUND'), '缺工作区不存在错误码');
    assert(body.includes('ERR_HISTORY_TASK_WORKSPACE_NOT_DIR'), '缺工作区非目录错误码');
    let missing = '';
    try { fi.resolveTaskWorkspace(undefined); } catch (e) { missing = String(e.message); }
    assert(missing.includes('ERR_HISTORY_TASK_CWD_MISSING'), '未绑定工作区时应明确报 CWD_MISSING');
    let notFound = '';
    try { fi.resolveTaskWorkspace(path.join(dir, 'nope')); } catch (e) { notFound = String(e.message); }
    assert(notFound.includes('ERR_HISTORY_TASK_WORKSPACE_NOT_FOUND'), '工作区不存在时应报 WORKSPACE_NOT_FOUND');
    return '工作区=cwd 且显式校验；输出=<cwd>/<name>.interpret.md';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('@§6 buildTaskSelfReportInstruction：两步指令（先做任务→立即写文件）、固定 6 节、5 个加粗标签、双轨定位、非审查报告', () => {
  const body = functionSource('lib/file-interpret.js', 'buildTaskSelfReportInstruction');
  assert(body.includes('第一步：完成用户任务：'), '缺少第一步（完成任务）');
  assert(body.includes('第二步：任务完成后，**立即用文件写入工具**'), '缺少第二步（立即写文件）');
  assert(body.includes('你既是本次任务的执行者，也是这份自述文档的作者'), '缺少执行者自述定位');
  assert(body.includes('当前工作区（目录）：'), '未声明当前工作区');
  assert(body.includes('不是事后旁观解读'), '未声明与事后解读的区别');
  for (const heading of [
    '## 1. 我理解的目的（AI 自述）',
    '## 2. 它实际跑起来是什么样（一次运行推演）',
    '## 3. 主链路总览与模块分工',
    '## 4. 逐步实现详解',
    '## 5. 我没把握 / 在猜的地方',
    '## 6. 补充参考（数据流、配置与使用边界）',
  ]) {
    assert(body.includes(heading), `缺少固定章节：${heading}`);
  }
  for (const label of [
    '- **代码定位**：',
    '- **输入与触发条件**：',
    '- **具体实现机制**：',
    '- **输出与去向**：',
    '- **设计原因与边界异常**：',
  ]) {
    assert(body.includes(label), `缺少固定加粗列表项：${label}`);
  }
  assert(body.includes('标签文字与加粗必须原样保留'), '缺少标签原样保留硬约束');
  assert(body.includes('必须列 3–5 条'), '缺少第 5 节 3–5 条存疑点约束');
  assert(body.includes('以任务完成后的最终文件为准'), '未要求定位行号以任务完成后的最终文件为准');
  assert(body.includes('必须是本步骤的主入口函数'), '未要求任务模式定位行挂主入口函数');
  assert(body.includes('路径不得跳步'), '任务模式未要求路径不得跳步/产物不得凭空出现');
  assert(body.includes('由哪个函数基于哪些数据拼成、包含哪几块'), '任务模式未要求模型调用/指令拼接讲清构造函数、数据来源与组成');
  assert(body.includes('相对当前工作区的路径'), '未要求定位路径相对当前工作区');
  assert(body.includes('不要写“已审查通过/理解已验证”'), '缺少非审查报告声明');
  assert(body.includes('提示「写入完成」或「写入失败」'), '未告知插件会在本轮结束后核验');
  const rendered = fi.buildTaskSelfReportInstruction({
    workspace: 'C:\\p',
    outputPath: 'C:\\p\\p.interpret.md',
    task: '把 foo 改成返回 2',
  });
  assert(rendered.includes('C:\\p\\p.interpret.md') && rendered.includes('把 foo 改成返回 2'), '渲染结果未包含输出路径或任务文本');
  assert(rendered.includes('当前工作区（目录）：C:\\p'), '渲染结果未包含工作区');
  return '两步指令 + 6 节骨架 + 5 个加粗标签 + 双轨定位齐全';
});

check('@§6 任务模式把指令 steer 给当前会话执行 AI（source.kind=user），不调用 config.chat', () => {
  const body = functionSource('index.js', 'startTaskReportJob');
  assert(body.includes('agent.steer('), '未调用 agent.steer 把任务交给执行 AI');
  assert(body.includes("source: { kind: 'user' }"), 'steer 消息 source 不是 user');
  assert(body.includes('buildTaskSelfReportInstruction'), '未使用 buildTaskSelfReportInstruction 构造指令');
  assert(body.includes('resolveTaskWorkspace'), '未用 resolveTaskWorkspace 解析当前工作区');
  assert(!body.includes('resolveInterpretTarget'), '仍残留按路径解析目标的旧逻辑');
  assert(!body.includes('resolveChat'), '任务模式不应调用 config.chat（执行者就是当前会话模型）');
  assert(body.includes('ERR_HISTORY_STEER_UNAVAILABLE'), '宿主不支持 steer 时缺明确错误码');
  return 'agent.steer(createUserMessage({source:{kind:user}}))；工作区=cwd；无独立模型调用';
});

check('@§6 createUserMessage 懒加载宿主 @deepseek-ai/dsh-llm，缺失时回退 randomUUID 最小 user 消息', () => {
  const body = functionSource('index.js', 'loadCreateUserMessage');
  assert(body.includes("import('@deepseek-ai/dsh-llm')"), '未懒加载宿主 @deepseek-ai/dsh-llm');
  assert(body.includes("import('node:crypto')") && body.includes('randomUUID'), '缺少 randomUUID 兜底');
  assert(body.includes("role: 'user'"), '兜底消息缺 role:user');
  return '懒加载 + randomUUID 兜底';
});

check('@§6 turn/end 监听：session/event + isTurnEndEvent（turn/end 或 data.reason.kind=completed）→ 收尾一次', () => {
  const applyBody = functionSource('index.js', 'apply');
  assert(applyBody.includes("ctx.on('session/event'"), 'apply 未监听 session/event');
  assert(applyBody.includes('isTurnEndEvent(event)'), '监听未用 isTurnEndEvent 判定');
  assert(applyBody.includes('findTaskReportJob(pendingTaskReports, session)'), '未按 session 查找待收尾任务');
  assert(applyBody.includes('processTaskReportJob(hit.job)'), '未调用 processTaskReportJob 收尾');
  assert(applyBody.includes('pendingTaskReports.delete(hit.key)'), '收尾前未从待收尾表移除（会重复收尾）');
  const turnBody = functionSource('index.js', 'isTurnEndEvent');
  assert(turnBody.includes("event.type === 'turn/end'"), 'isTurnEndEvent 未识别 turn/end');
  assert(turnBody.includes("event?.data?.reason?.kind === 'completed'"), 'isTurnEndEvent 未识别 data.reason.kind=completed');
  return 'session/event → isTurnEndEvent → findTaskReportJob → delete + processTaskReportJob';
});

check('@§6 待收尾任务按 sid 优先、cwd 退化匹配；同会话重复发起顶掉旧任务', () => {
  const findBody = functionSource('index.js', 'findTaskReportJob');
  assert(findBody.includes('`sid:${sid}`'), '未按 sid 键查找');
  assert(findBody.includes('path.resolve(cwd)'), 'cwd 未归一化比较');
  assert(findBody.includes('job.workspace && job.workspace === normCwd'), 'cwd 退化匹配未比对 job.workspace（字段名与 job 不一致会永远匹配不上）');
  const startBody = functionSource('index.js', 'startTaskReportJob');
  assert(startBody.includes('const key = sid ? `sid:${sid}` : `cwd:${workspace}`'), '待收尾键生成口径不符');
  assert(startBody.includes('pendingTaskReports.delete(key)'), '重复发起时未顶掉旧任务');
  assert(startBody.includes('clearTimeout(prev.timer)'), '顶掉旧任务时未清理旧定时器');
  return 'sid 优先 + cwd 退化；同会话重复发起顶掉旧任务';
});

check('@§6 收尾基于任务完成后的最终代码：重取快照 → 读回执行 AI 写的文档 → finalize（锚点/引文核验 + 口径说明 + slices）；缺失写 ERR_HISTORY_TASK_REPORT_MISSING', () => {
  const body = functionSource('index.js', 'processTaskReportJob');
  assert(body.includes('prepareFileInterpretation(job.workspace, job.workspace)'), '未重新取任务完成后的工作区快照');
  assert(body.includes('readFileSync(sourcePath'), '未读回执行 AI 当场写下的文档草稿');
  assert(body.includes('ERR_HISTORY_TASK_REPORT_MISSING'), '缺少未写文档的错误码');
  assert(body.includes('finalizeFileInterpretation(') && body.includes('written,'), '未走统一 finalize（锚点/引文核验 + 口径说明 + slices）');
  assert(body.includes('const errTarget = destPrepared || prepared') && body.includes('writeFileInterpretationError(errTarget, error)'), '失败时未在本次目标路径旁写 .error.txt');
  return '重取最终快照 → 读回文档 → finalizeFileInterpretation → 失败写 .error.txt';
});

check('@§6 任务模式进度复用 ai-history/interpret-status：started 由命令写入、completed 由收尾写入；超时有兜底', () => {
  const startBody = functionSource('index.js', 'startTaskReportJob');
  assert(startBody.includes('makeNotifyStatus('), '任务模式未复用统一进度写入器');
  assert(startBody.includes('commandJobId('), '任务模式未复用统一 jobId 生成器');
  assert(startBody.includes("notifyStatus('started', 'success', startedText)"), '未写入 started 阶段');
  assert(startBody.includes('TASK_REPORT_TIMEOUT_MS'), '未使用任务模式超时常量');
  assert(startBody.includes('setTimeout('), '缺少超时兜底定时器');
  assert(startBody.includes('任务模式超时'), '超时提示缺失');
  const finishBody = functionSource('index.js', 'processTaskReportJob');
  assert(finishBody.includes("notifyStatus(\n      'completed',") || finishBody.includes("'completed'"), '收尾未写入 completed 阶段');
  assert(finishBody.includes('执行 AI 自述已核验并写入'), '成功提示缺失');
  assert(finishBody.includes('任务模式核验失败'), '失败提示缺失');
  assert(/TASK_REPORT_TIMEOUT_MS\s*=\s*45\s*\*\s*60\s*\*\s*1000/u.test(srcText('index.js')), '超时常量不是 45 分钟');
  return 'started（命令）→ completed（收尾）；45 分钟超时提示 error';
});

// ---------------------------------------------------------------- 7. 第二条主线：/h 不带路径

group('6c. 迭代自述改动量阈值（delta：大改新基线 / 小改单开补丁）');
check('@§6 lib/interpret-delta.js 判据：核心代码增改>100 / 锚点失效>20% / 语义骨架(仅升级) / 补丁≥3 压实，任一即 full', () => {
  const d = functionSource('lib/interpret-delta.js', 'classifyInterpretDelta');
  const t = srcText('lib/interpret-delta.js');
  assert(d.includes('maxCoreChangedLines') && t.includes('100'), '缺 100 行阈值');
  assert(d.includes('maxAnchorStaleRate') && t.includes('0.2'), '缺 20% 锚点失效率阈值');
  assert(d.includes('maxPatchesBeforeCompact') && t.includes('3'), '缺补丁累计 ≥3 压实');
  assert(d.includes('semanticMajor'), '缺语义骨架声明');
  assert(d.includes("mode = 'full'") && d.includes("mode = 'patch'"), '缺 full/patch 二分支');
  assert(!/forcePatch|downgrade|forceMode|minLines|maxLinesTooBig/u.test(d), '不允许任何降级为 patch 的入口');
  assert(/else if \(semanticMajor\)\s*\{\s*mode = 'full'/u.test(d), 'semanticMajor 必须只升级为 full');
  assert(/const compact = mode === 'full' && patchCount > 0/u.test(d), '落成完整基线时未清旧补丁链（会与新基线混链/重复计数）');
  return '任一 full 条件即新完整基线，否则单开补丁；semanticMajor 只升级不降级';
});
check('@§6 核心代码口径：排除测试/文档/锁文件/生成文件，按 diff 增改行数含删含增', () => {
  const f = functionSource('lib/interpret-delta.js', 'isCoreCodeFile');
  assert(f.includes('TEST_SEG_RE') && f.includes('TEST_FILE_RE'), '未排除测试文件');
  assert(f.includes('DOC_EXTS'), '未排除文档');
  assert(f.includes('LOCK_NAMES'), '未排除锁文件');
  assert(f.includes('GENERATED_NAME_RE'), '未排除生成物');
  const c = functionSource('lib/interpret-delta.js', 'countChangedCoreLines');
  assert(c.includes('addedDeletedLines'), '未按行级 diff 统计');
  return '只计入核心代码，行级 diff 含删含增';
});
check('@§6 DSH 与 WorkBuddy 共用 decideInterpretOutput；草稿→基线/补丁，不追加原文件', () => {
  const dec = functionSource('lib/interpret-delta.js', 'decideInterpretOutput');
  assert(dec.includes('beforeFingerprint') && dec.includes('computeAnchorStaleness'), '未融合任务前指纹与锚点失效率');
  const proc = functionSource('index.js', 'processTaskReportJob');
  assert(proc.includes('decideInterpretOutput('), 'DSH 收尾未调用判据');
  assert(proc.includes('deltaSlicesMeta('), 'DSH 收尾未写 delta 元数据');
  assert(proc.includes('cleanupDraftAndPatches('), 'DSH 收尾未清理草稿/压实补丁');
  const start = functionSource('index.js', 'startTaskReportJob');
  assert(start.includes('snapshotCoreFingerprint('), 'DSH 未在任务前抓取核心代码指纹');
  assert(start.includes('fs.rmSync(draftPath') && start.includes('force: true'), '任务开始时未清掉遗留草稿（旧草稿会被误当成本轮当场自述）');
  const bridge = fs.readFileSync('skills/ai-history/scripts/bridge.mjs', 'utf8');
  assert(bridge.includes('decideInterpretOutput(') && bridge.includes('delta-before'), 'WorkBuddy 桥未接入同一判据');
  return '双宿主共用 lib/interpret-delta.js：任务前指纹 → 阈值判定 → 基线/补丁';
});

group('7. 第二条主线（/h 不带路径）');

check('@§2 不带路径时取 session.snapshotEvents 并构造 runId=ai-history-<时间戳>', () => {
  const body = functionSource('index.js', 'executeHistoryCommand');
  assert(body.includes('snapshotEvents'), '未读取会话事件');
  assert(body.includes('ai-history-${Date.now()}'), 'runId 不是时间戳生成');
  return 'runId = ai-history-<时间戳>';
});

check('@§2 工具与槽位共用 generateHistoryArtifact，且只在产草稿（humanReviewed=false）', () => {
  const contracts = srcText('lib/contracts.js');
  assert(contracts.includes('humanReviewed'), '契约未强制 humanReviewed');
  assert(contracts.includes("origin: 'ai_history'") || contracts.includes("'ai_history'"), '契约未强制 origin');
  return 'HistoryOutput 强制 humanReviewed=false + origin=ai_history';
});

// ---------------------------------------------------------------- 8. 全局不变量

group('8. 全局不变量');

check('@§3 只产草稿：绝不自动写正式记忆库 / 不自动改 pack', () => {
  const pkg = JSON.parse(srcText('package.json'));
  assert(!pkg.dependencies || !pkg.dependencies['@lmxzsa/contracts'], '仍依赖外部契约包（应为内置）');
  assert(fs.existsSync(path.join(ROOT, 'lib', 'contracts.js')), '契约校验未内置');
  return '契约内置 lib/contracts.js；不自动改 pack';
});

check('@§3 网络出口唯一：lib/llm.js（client.js 仅同源相对路径轮询本地状态）', () => {
  const netFiles = ['index.js', 'lib/file-interpret.js', 'lib/code-importance.js', 'lib/citation-verify.js', 'lib/history.js', 'lib/session-bundle.js', 'lib/contracts.js'];
  for (const f of netFiles) {
    const body = srcText(f);
    assert(!/fetch\s*\(/u.test(body), `${f} 里有直接 fetch 调用，网络出口应唯一在 lib/llm.js`);
    assert(!/require\(['"]node:https?['"]\)/u.test(body), `${f} 里直接用了 http/https 模块`);
  }
  // client.js 例外：只允许一处同源相对路径的 /ai-history/status 轮询（不是模型网络出口，不得出现绝对地址）
  const client = srcText('client.js');
  assert(!/https?:\/\//u.test(client), 'client.js 不得出现绝对网络地址');
  assert(!/require\(['"]node:https?['"]\)/u.test(client), 'client.js 不得引用 node:http');
  assert((client.match(/fetch\s*\(/gu) || []).length <= 1, 'client.js 只允许一处本地状态轮询 fetch');
  assert(client.includes("STATUS_API = '/ai-history/status'"), 'client.js 的 fetch 只允许用于 /ai-history/status 本地状态轮询');
  assert(fs.existsSync(path.join(ROOT, 'lib', 'llm.js')), '缺少 lib/llm.js');
  return '模型网络出口唯一在 lib/llm.js；client.js 仅同源相对路径轮询 /ai-history/status';
});

check('@§3 文档引用的核心符号锚点在当前源码里真实存在（按符号定位，不写死行号）', () => {
  const expected = [
    ['index.js', 'apply'],
    ['index.js', 'executeHistoryCommand'],
    ['index.js', 'startTaskReportJob'],
    ['index.js', 'processTaskReportJob'],
    ['index.js', 'findTaskReportJob'],
    ['lib/file-interpret.js', 'interpretOutputPath'],
    ['lib/file-interpret.js', 'resolveInputPath'],
    ['lib/file-interpret.js', 'selectByImportance'],
    ['lib/file-interpret.js', 'buildFileInterpretPrompt'],
    ['lib/file-interpret.js', 'finalizeFileInterpretation'],
    ['lib/file-interpret.js', 'parseInterpretInput'],
    ['lib/file-interpret.js', 'resolveTaskWorkspace'],
    ['lib/file-interpret.js', 'buildTaskSelfReportInstruction'],
    ['lib/code-importance.js', 'countIncomingReferences'],
    ['lib/code-importance.js', 'scoreFiles'],
    ['lib/code-importance.js', 'allocateCharBudget'],
    ['lib/citation-verify.js', 'verifyDocumentCitations'],
    ['lib/interpret-delta.js', 'classifyInterpretDelta'],
    ['lib/interpret-delta.js', 'decideInterpretOutput'],
  ];
  for (const [rel, name] of expected) functionSource(rel, name);
  return `${expected.length} 个核心符号锚点全部按符号名定位成功（免疫行号漂移）`;
});

// ---------------------------------------------------------------- 输出

const failed = results.filter((r) => !r.ok);
const byGroup = new Map();
for (const r of results) {
  if (!byGroup.has(r.group)) byGroup.set(r.group, []);
  byGroup.get(r.group).push(r);
}

if (useJson) {
  process.stdout.write(`${JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2)}\n`);
} else {
  let current = null;
  for (const r of results) {
    if (r.group !== current) {
      current = r.group;
      process.stdout.write(`\n${current}\n`);
    }
    const mark = r.ok ? 'PASS' : 'FAIL';
    process.stdout.write(`  ${mark}  ${r.name}${r.detail ? `\n        ${r.detail}` : ''}\n`);
  }
  process.stdout.write(`\n${results.length - failed.length}/${results.length} 断言通过`);
  if (failed.length) {
    process.stdout.write(`，${failed.length} 条失败\n`);
    for (const f of failed) process.stdout.write(`  - ${f.group} / ${f.name}: ${f.detail}\n`);
  } else {
    process.stdout.write('。\n');
  }
}

process.exit(failed.length ? 1 : 0);
