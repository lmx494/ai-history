/**
 * WorkBuddy 适配层测试：验证清单合规、技能骨架、桥子命令与 DSH 非回归。
 * 独立运行：node test/workbuddy-adapter.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'skills', 'ai-history', 'scripts', 'bridge.mjs');
const MANIFEST = path.join(ROOT, '.workbuddy-plugin', 'plugin.json');
const SKILL = path.join(ROOT, 'skills', 'ai-history', 'SKILL.md');
const PACKER = path.join(ROOT, 'workbuddy', 'pack.mjs');
const SKILL_PACKER = path.join(ROOT, 'workbuddy', 'pack-skill.mjs');

let passed = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    console.log(`FAIL ${name}\n     ${e?.message || e}`);
  }
}

function runBridge(args, opts = {}) {
  const out = execFileSync(process.execPath, [BRIDGE, ...args], {
    encoding: 'utf8',
    ...opts,
  });
  return JSON.parse(out);
}

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-wb-'));
}

function makeDraft() {
  return [
    '## 1. 我理解的目的（AI 自述）',
    '这是一个加法模块（`src/math.js#add`）。',
    '',
    '## 2. 它实际跑起来是什么样（一次运行推演）',
    '调用 add（`src/math.js:1`）返回两数之和。',
    '',
    '## 3. 主链路总览与模块分工',
    '单文件。',
    '',
    '## 4. 逐步实现详解',
    '### 步骤 1：加法',
    '- **代码定位**：`src/math.js#add`（`src/math.js:1-3`）',
    '- **输入与触发条件**：两个数字',
    '- **具体实现机制**：直接返回 a + b',
    '- **输出与去向**：返回值',
    '- **设计原因与边界异常**：最简单实现',
    '',
    '## 5. 我没把握 / 在猜的地方',
    '1. 是否需要处理非数字输入',
    '',
    '## 6. 补充参考（数据流、配置与使用边界）',
    '无。',
  ].join('\n');
}

function makeProject(tmp) {
  const dir = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
  return dir;
}

// ---------------------------------------------------------------- 1. 清单与图标

t('WorkBuddy 清单合规：顶层与 ai.workbuddy 均无表外字段，name 等于目录名', () => {
  const m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  assert.equal(m.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(m.name, path.basename(ROOT));
  assert.match(m.version, /^\d+\.\d+\.\d+/);
  assert.ok(m.description && m.description.trim());
  const allowedTop = new Set(['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']);
  for (const key of Object.keys(m)) assert.ok(allowedTop.has(key), `顶层表外字段：${key}`);
  const ext = m.extensions['ai.workbuddy'];
  assert.equal(ext.schemaVersion, '1.0.0');
  const allowedExt = new Set(['schemaVersion', 'display', 'auth', 'setup', 'policy', 'connectors']);
  for (const key of Object.keys(ext)) assert.ok(allowedExt.has(key), `ai.workbuddy 表外字段：${key}`);
  assert.equal(ext.display.displayName.zh, 'AI 理解自白书');
  assert.ok(ext.display.displayName.en);
  assert.ok(fs.existsSync(path.join(ROOT, 'ai.workbuddy', 'assets', 'icon.svg')));
});

// ---------------------------------------------------------------- 2. 技能骨架

t('SKILL.md：frontmatter 合规，含三模式、定位声明、6 节骨架与 5 个加粗标签', () => {
  const text = fs.readFileSync(SKILL, 'utf8');
  assert.match(text, /^---\r?\n[\s\S]*?\r?\n---/);
  assert.match(text, /^name:\s*ai-history$/m);
  assert.match(text, /^description:\s*\S/m);
  assert.match(text, /执行 AI 的自述/);
  assert.match(text, /阅卷人/);
  assert.match(text, /不能证明执行者当时是否理解/);
  for (const h of [
    '## 1. 我理解的目的（AI 自述）',
    '## 2. 它实际跑起来是什么样（一次运行推演）',
    '## 3. 主链路总览与模块分工',
    '## 4. 逐步实现详解',
    '## 5. 我没把握 / 在猜的地方',
    '## 6. 补充参考（数据流、配置与使用边界）',
  ]) {
    assert.ok(text.includes(h), `缺少 6 节标题：${h}`);
  }
  for (const b of ['代码定位', '输入与触发条件', '具体实现机制', '输出与去向', '设计原因与边界异常']) {
    assert.ok(text.includes(`**${b}**：`), `缺少加粗标签：**${b}**：`);
  }
  assert.ok(text.includes('scripts/bridge.mjs'));
});

// ---------------------------------------------------------------- 3. 桥子命令

t('桥 parse：与 DSH 共享 parseInterpretInput 的三种模式', () => {
  assert.equal(runBridge(['parse', '']).mode, 'history');
  assert.equal(runBridge(['parse', 'lib/file-interpret.js']).mode, 'posthoc');
  assert.equal(runBridge(['parse', '修复 src/foo.js 的 bug']).mode, 'task');
  assert.equal(runBridge(['parse', '修复 src/foo.js 的 bug']).task, '修复 src/foo.js 的 bug');
});

t('桥 task-context：工作区、输出路径与两步自述指令', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    const r = runBridge(['task-context', '--cwd', dir, '--task', '加一个导出']);
    assert.equal(r.workspace, dir);
    assert.equal(r.outputPath, path.join(dir, 'proj.interpret.md'));
    assert.ok(r.instruction.includes('第一步：完成用户任务：加一个导出'));
    assert.ok(r.instruction.includes(r.outputPath));
    assert.ok(r.instruction.includes('## 5. 我没把握 / 在猜的地方'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

t('桥 prepare → finalize-posthoc：锚点解析、引文核验、口径说明与 slices 落盘', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    const preparedPath = path.join(tmp, 'prepared.json');
    const p = runBridge(['prepare', dir, '--out', preparedPath]);
    assert.equal(p.outputPath, path.join(dir, 'proj.interpret.md'));
    assert.equal(p.files, 1);
    const draftPath = path.join(tmp, 'draft.md');
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const r = runBridge(['finalize-posthoc', dir, draftPath]);
    assert.equal(r.outputPath, path.join(dir, 'proj.interpret.md'));
    assert.equal(r.verification.anchorsResolved, 2);
    assert.equal(r.verification.unverified, 0);
    const doc = fs.readFileSync(r.outputPath, 'utf8');
    assert.ok(doc.includes('`src/math.js#add@1`'));
    assert.ok(doc.includes('核验口径说明'));
    const slices = JSON.parse(fs.readFileSync(r.slicesPath, 'utf8'));
    assert.equal(slices.citations.length, 2);
    assert.equal(slices.anchors.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

t('桥 finalize-task：任务完成后重新快照最终代码并落盘自述', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    // 模拟任务对代码做了真实修改
    fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export function add(a, b) {\n  // 任务新增的注释\n  return a + b;\n}\n', 'utf8');
    const draftPath = path.join(tmp, 'draft.md');
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const r = runBridge(['finalize-task', draftPath, '--cwd', dir]);
    assert.equal(r.outputPath, path.join(dir, 'proj.interpret.md'));
    assert.equal(r.verification.verified, 2);
    assert.ok(fs.existsSync(r.slicesPath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

t('桥 finalize-task：草稿缺失时写 error.txt 并返回 ERR_HISTORY_TASK_REPORT_MISSING', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    const draftPath = path.join(tmp, 'missing.md');
    let stderr = '';
    try {
      execFileSync(process.execPath, [BRIDGE, 'finalize-task', draftPath, '--cwd', dir], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.fail('应当抛出错误');
    } catch (e) {
      stderr = String(e.stderr || '');
    }
    const payload = JSON.parse(stderr);
    assert.equal(payload.code, 'ERR_HISTORY_TASK_REPORT_MISSING');
    assert.ok(fs.existsSync(path.join(dir, 'proj.interpret.md.error.txt')));
    assert.ok(!fs.existsSync(path.join(dir, 'proj.interpret.md')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

t('桥 error / finalize / history-bundle 子命令均可用', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    const preparedPath = path.join(tmp, 'prepared.json');
    runBridge(['prepare', dir, '--out', preparedPath]);
    const e = runBridge(['error', preparedPath, '模拟失败']);
    assert.ok(fs.existsSync(e.errorPath));
    assert.ok(fs.readFileSync(e.errorPath, 'utf8').includes('模拟失败'));

    const draftPath = path.join(tmp, 'draft.md');
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const f = runBridge(['finalize', preparedPath, draftPath]);
    assert.equal(f.verification.anchorsResolved, 2);

    const eventsPath = path.join(tmp, 'events.json');
    fs.writeFileSync(eventsPath, JSON.stringify([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我加一个加法函数' }] } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'request/context', data: { model: 'test-model' } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '已添加 src/math.js' }] } } },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]), 'utf8');
    const b = runBridge(['history-bundle', eventsPath]);
    assert.ok(b.bundle && typeof b.prompt === 'string' && b.prompt.length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 4. 打包产物与 DSH 非回归

t('打包器：可生成自包含 WorkBuddy 包，含 package.json(type=module)，不混入 DSH 适配层', () => {
  const tmp = makeTmp();
  try {
    const out = runBridge(['version']); // 确认桥可执行
    assert.equal(out.adapter, 'workbuddy');
    const packed = execFileSync(process.execPath, [PACKER, '--out', tmp], { encoding: 'utf8' });
    const r = JSON.parse(packed);
    assert.equal(r.ok, true);
    const target = path.join(tmp, 'ai-history');
    const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
    assert.equal(pkg.type, 'module');
    assert.ok(fs.existsSync(path.join(target, '.workbuddy-plugin', 'plugin.json')));
    assert.ok(fs.existsSync(path.join(target, 'skills', 'ai-history', 'scripts', 'bridge.mjs')));
    assert.ok(fs.existsSync(path.join(target, 'lib', 'file-interpret.js')));
    assert.ok(!fs.existsSync(path.join(target, 'index.js')));
    assert.ok(!fs.existsSync(path.join(target, 'client.js')));
    // 安装后的桥也要能直接跑（ESM 语义由 package.json 提供）
    const installed = execFileSync(
      process.execPath,
      [path.join(target, 'skills', 'ai-history', 'scripts', 'bridge.mjs'), 'parse', '写自白书'],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(installed).mode, 'task');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** 最小 ZIP 读取器（解析 EOCD + 中央目录 + 本地头），与平台解压器同视角核对真实字节流。 */
function readZipEntries(zipBuf) {
  let eocd = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65558); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, '缺少 EOCD 记录');
  const count = zipBuf.readUInt16LE(eocd + 10);
  let ptr = zipBuf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let i = 0; i < count; i += 1) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, '中央目录签名错误');
    const method = zipBuf.readUInt16LE(ptr + 10);
    const csize = zipBuf.readUInt32LE(ptr + 20);
    const fnlen = zipBuf.readUInt16LE(ptr + 28);
    const extralen = zipBuf.readUInt16LE(ptr + 30);
    const commentlen = zipBuf.readUInt16LE(ptr + 32);
    const lho = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + fnlen).toString('utf8');
    assert.equal(zipBuf.readUInt32LE(lho), 0x04034b50, '本地文件头签名错误');
    const lFnlen = zipBuf.readUInt16LE(lho + 26);
    const lExtralen = zipBuf.readUInt16LE(lho + 28);
    const dataStart = lho + 30 + lFnlen + lExtralen;
    const raw = zipBuf.subarray(dataStart, dataStart + csize);
    out.set(name, method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw));
    ptr += 46 + fnlen + extralen + commentlen;
  }
  return out;
}

t('开放平台技能 SKILL.md：市场必填 frontmatter 齐全且定位行要求主入口函数', () => {
  const text = fs.readFileSync(SKILL, 'utf8');
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)[1];
  for (const key of [
    'name', 'display_name', 'display_name_en', 'description', 'description_zh',
    'description_en', 'version', 'author',
  ]) {
    assert.match(fm, new RegExp(`^${key}:\\s*\\S`, 'm'), `缺少市场必填 frontmatter 字段：${key}`);
  }
  assert.match(fm, /^version:\s*1\.0\.0$/m, '首版 version 应为 1.0.0');
  assert.match(fm, /^examples_zh:\r?\n(?:\s+-\s+[^\n]+\r?\n?){3}/m, 'examples_zh 至少 3 条');
  assert.match(fm, /^examples_en:\r?\n(?:\s+-\s+[^\n]+\r?\n?){3}/m, 'examples_en 至少 3 条');
  assert.ok(text.includes('本步骤的主入口函数'), '代码定位规则未同步「主入口函数」口径');
});

t('开放平台技能 zip 打包器：单顶层目录自包含，解压到仓库外可独立跑通桥闭环', () => {
  const tmp = makeTmp();
  try {
    const zipOut = path.join(tmp, 'out', 'ai-history-skill.zip');
    const res = JSON.parse(execFileSync(process.execPath, [SKILL_PACKER, '--out', zipOut], { encoding: 'utf8' }));
    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(zipOut));
    const entries = readZipEntries(fs.readFileSync(zipOut));
    for (const must of [
      'ai-history/SKILL.md',
      'ai-history/scripts/bridge.mjs',
      'ai-history/references/modes.md',
      'ai-history/lib/file-interpret.js',
      'ai-history/package.json',
    ]) {
      assert.ok(entries.has(must), `zip 缺少 ${must}`);
    }
    for (const key of entries.keys()) {
      assert.ok(key === 'ai-history/' || key.startsWith('ai-history/'), `zip 含顶层目录外的条目：${key}`);
    }
    const innerPkg = JSON.parse(entries.get('ai-history/package.json').toString('utf8'));
    assert.equal(innerPkg.type, 'module');
    assert.equal(innerPkg.version, '1.0.0');
    // 零网络代码承诺：技能 zip 内不得含 DSH 网关客户端 llm.js，其余打包 lib 也不得出现 fetch(
    assert.ok(!entries.has('ai-history/lib/llm.js'), '技能包不应携带 llm.js 网关客户端');
    for (const [name, data] of entries) {
      if (name.startsWith('ai-history/lib/') && name.endsWith('.js')) {
        assert.ok(!/\bfetch\s*\(/.test(data.toString('utf8')), `${name} 含 fetch 网络调用`);
      }
    }

    // 解压到系统临时目录（非仓库目录），去掉 AI_HISTORY_CORE，验证只能依赖包内 lib/
    const extractRoot = path.join(tmp, 'extracted');
    for (const [name, data] of entries) {
      if (name.endsWith('/')) continue;
      const dest = path.join(extractRoot, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    }
    const skillBridge = path.join(extractRoot, 'ai-history', 'scripts', 'bridge.mjs');
    const env = { ...process.env };
    delete env.AI_HISTORY_CORE;
    const runSkillBridge = (args) => JSON.parse(execFileSync(process.execPath, [skillBridge, ...args], {
      encoding: 'utf8', cwd: extractRoot, env,
    }));
    assert.equal(runSkillBridge(['version']).adapter, 'workbuddy');
    assert.equal(runSkillBridge(['parse', 'review this']).mode, 'task');

    // 事后解读 prepare → finalize-posthoc 全链路
    const projDir = path.join(extractRoot, 'sample-proj');
    fs.mkdirSync(projDir);
    fs.writeFileSync(path.join(projDir, 'calc.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
    const preparedJson = path.join(tmp, 'prepared.json');
    runSkillBridge(['prepare', projDir, '--cwd', projDir, '--out', preparedJson]);
    const prepared = JSON.parse(fs.readFileSync(preparedJson, 'utf8'));
    assert.ok(prepared.prompt.includes('主入口函数'), 'prepare 提示词未含主入口函数要求');
    const draft = path.join(tmp, 'draft.md');
    fs.writeFileSync(draft, [
      '## 1. 我理解的目的（AI 自述）',
      '这是一个两数相加的小函数，用于计算和。',
      '## 2. 它实际跑起来是什么样（一次运行推演）',
      '调用方传入 a 与 b，进入 add 相加返回（`calc.js:1-3`）。',
      '## 3. 主链路总览与模块分工',
      '只有 calc.js 一个文件。',
      '## 4. 逐步实现详解',
      '### 步骤 1：相加',
      '- **代码定位**：`calc.js#add`（`calc.js:1-3`）',
      '- **输入与触发条件**：传入两个数 a、b',
      '- **具体实现机制**：return a + b 返回两数之和',
      '- **输出与去向**：返回数值给调用方',
      '- **设计原因与边界异常**：无特殊边界，非数字按 JS 规则处理',
      '## 5. 我没把握 / 在猜的地方',
      '1. 不知道是否处理浮点精度问题（`calc.js:2`），猜错影响返回值精度。',
      '2. 不知道调用方是否保证参数类型为数字（`calc.js:1`），猜错影响拼接行为。',
      '3. 不知道是否需要负零处理（`calc.js:2`），猜错影响边界断言。',
      '## 6. 补充参考（数据流、配置与使用边界）',
      '纯函数，无配置。',
    ].join('\n'));
    const fin = runSkillBridge(['finalize-posthoc', projDir, draft, '--cwd', projDir]);
    assert.equal(fin.ok, true, JSON.stringify(fin));
    assert.equal(fin.verification.unverified, 0, JSON.stringify(fin.verification));
    assert.ok(fs.existsSync(path.join(projDir, 'sample-proj.interpret.md')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

t('DSH 非回归：入口、client、cordis patch 与 package.json dsh 字段原样保留', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-ai-history');
  assert.equal(pkg.main, 'index.js');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.workflowSlot.entryPath, 'index.js');
  assert.ok(fs.existsSync(path.join(ROOT, 'index.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'client.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'cordis.patch.yml')));
  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.ok(patch.includes("name: 'dsh-ai-history'"));
});

// ---------------------------------------------------------------- 8. 迭代自述改动量阈值（delta）

t('桥 delta-before 与 task-context：输出草稿路径与任务前核心代码指纹', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    // 遗留草稿：task-context 应清掉，保证收尾读到的只能是本轮写下的自述
    const staleDraft = path.join(dir, 'proj.interpret.draft.md');
    fs.writeFileSync(staleDraft, 'stale draft', 'utf8');
    const ctx = runBridge(['task-context', '--cwd', dir, '--task', '把 add 改成减法']);
    assert.equal(ctx.outputPath, path.join(dir, 'proj.interpret.md'));
    assert.equal(ctx.draftPath, path.join(dir, 'proj.interpret.draft.md'));
    assert.equal(fs.existsSync(staleDraft), false, 'task-context 应清掉上次遗留的草稿');
    assert.ok(ctx.instruction.includes('<!-- ai-history: semantic-major -->'));
    assert.ok(ctx.instruction.includes(ctx.draftPath));
    assert.ok(ctx.instruction.includes(ctx.outputPath));
    const beforePath = path.join(tmp, 'before.json');
    const b = runBridge(['delta-before', '--cwd', dir, '--out', beforePath]);
    assert.equal(b.files, 1);
    const fp = JSON.parse(fs.readFileSync(beforePath, 'utf8'));
    assert.ok(fp['src/math.js'] && fp['src/math.js'].length >= 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

t('桥 finalize-task：小改→单开补丁文件、不动基线；缺 before→保守完整基线', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    const baselinePath = path.join(dir, 'proj.interpret.md');
    const draftPath = path.join(dir, 'proj.interpret.draft.md');
    const beforePath = path.join(tmp, 'before.json');
    // 先建基线（无 before）
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const r0 = runBridge(['finalize-task', draftPath, '--cwd', dir]);
    assert.equal(r0.outputPath, baselinePath);
    assert.equal(r0.delta.mode, 'full');
    assert.equal(fs.existsSync(draftPath), false);
    const mtimeBefore = fs.statSync(baselinePath).mtimeMs;

    // 任务前指纹 + 小改（加 1 行注释）
    runBridge(['delta-before', '--cwd', dir, '--out', beforePath]);
    fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export function add(a, b) {\n  // tiny\n  return a + b;\n}\n', 'utf8');
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const r1 = runBridge(['finalize-task', draftPath, '--cwd', dir, '--before', beforePath]);
    assert.equal(r1.delta.mode, 'patch');
    assert.equal(r1.outputPath, path.join(dir, 'proj.interpret.patch-01.md'));
    assert.equal(fs.statSync(baselinePath).mtimeMs, mtimeBefore, '补丁不应覆盖基线');
    assert.ok(fs.existsSync(`${r1.outputPath}.slices.json`));

    // 基线已存在但缺 --before：保守落成完整基线（不拿旧指纹凑合）
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const rNoBefore = runBridge(['finalize-task', draftPath, '--cwd', dir]);
    assert.equal(rNoBefore.delta.mode, 'full');
    assert.match(rNoBefore.delta.reasons[0], /任务前代码快照/);
    assert.equal(rNoBefore.outputPath, baselinePath);

    // 基线旁挂 slices 损坏：保守重建完整基线，原因如实说明 slices 不可读
    fs.writeFileSync(`${baselinePath}.slices.json`, '{broken', 'utf8');
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const rCorrupt = runBridge(['finalize-task', draftPath, '--cwd', dir]);
    assert.equal(rCorrupt.delta.mode, 'full');
    assert.match(rCorrupt.delta.reasons[0], /slices/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

t('桥 finalize-task：大改→新完整基线；semantic-major 标记只升级不降级', () => {
  const tmp = makeTmp();
  try {
    const dir = makeProject(tmp);
    const beforePath = path.join(tmp, 'before.json');
    const draftPath = path.join(dir, 'proj.interpret.draft.md');
    const baselinePath = path.join(dir, 'proj.interpret.md');
    // 基线
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    runBridge(['finalize-task', draftPath, '--cwd', dir]);

    // 大改：加 120 行
    runBridge(['delta-before', '--cwd', dir, '--out', beforePath]);
    const lines = ['export function add(a, b) {', '  return a + b;'];
    for (let i = 0; i < 120; i++) lines.push(`  // big ${i}`);
    lines.push('}', '');
    fs.writeFileSync(path.join(dir, 'src', 'math.js'), lines.join('\n'), 'utf8');
    fs.writeFileSync(draftPath, makeDraft(), 'utf8');
    const rBig = runBridge(['finalize-task', draftPath, '--cwd', dir, '--before', beforePath]);
    assert.equal(rBig.delta.mode, 'full');
    assert.ok(rBig.delta.coreChangedLines > 100);
    assert.ok(rBig.delta.coreFingerprint || JSON.parse(fs.readFileSync(rBig.slicesPath, 'utf8')).delta.coreFingerprint);

    // semantic-major：小改但首行带标记 → full
    runBridge(['delta-before', '--cwd', dir, '--out', beforePath]);
    fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export function add(a, b) {\n  // tiny\n  return a + b;\n}\n', 'utf8');
    fs.writeFileSync(draftPath, '<!-- ai-history: semantic-major -->\n' + makeDraft(), 'utf8');
    const rSm = runBridge(['finalize-task', draftPath, '--cwd', dir, '--before', beforePath]);
    assert.equal(rSm.delta.mode, 'full');
    assert.equal(rSm.delta.semanticMajor, true);
    assert.equal(fs.readFileSync(baselinePath, 'utf8').includes('ai-history: semantic-major'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
