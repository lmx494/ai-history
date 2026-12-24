#!/usr/bin/env node
/**
 * mutation-check.cjs — 验证「核对手柄」本身不是恒真断言。
 *
 * 做法：故意破坏源码里的一条关键不变量，确认 docs/verify-logic-claims.cjs 会 FAIL，
 * 然后还原，确认回到 PASS。恒真的检查等于没有检查——这条脚本给检查本身上保险。
 *
 * 用法：node docs/mutation-check.cjs
 * 退出码：0 = 每次变异都被捕获且还原成功；1 = 有变异逃逸或还原失败。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const VERIFY = path.join(__dirname, 'verify-logic-claims.cjs');

/** 每条变异：改哪一行、改成什么、期望哪条断言失败。 */
const MUTATIONS = [
  {
    name: '淘汰项排序被反向（dropped 不再按分数降序）',
    file: 'lib/file-interpret.js',
    from: 'dropped.sort((a, b) => (rankOf.get(a.rel) ?? 0) - (rankOf.get(b.rel) ?? 0))',
    to: 'dropped.sort((a, b) => (rankOf.get(b.rel) ?? 0) - (rankOf.get(a.rel) ?? 0))',
  },
  {
    name: 'totalLines 不再按完整文件统计（截断后才算行数）',
    file: 'lib/file-interpret.js',
    from: 'totalLines = full.split(/\\r?\\n/u).length;',
    to: 'totalLines = null;',
  },
  {
    name: '候选超上限时不再保底入口文件',
    file: 'lib/file-interpret.js',
    from: 'if (isEntryName(path.basename(c.rel))) keep.add(c.rel);',
    to: 'if (false) keep.add(c.rel);',
  },
  {
    name: '打分权重：文档不再降权（+5 → +40）',
    file: 'lib/code-importance.js',
    from: 'if (isDoc) score += 5; // 文档类降权',
    to: 'if (isDoc) score += 40; // 文档类降权',
  },
  {
    name: '引文核验：不再区分「不可见」与「越界」',
    file: 'lib/citation-verify.js',
    from: '} else if (c.end > entry.lineCount) {',
    to: '} else if (false) {',
  },
  {
    name: '任务模式：steer 消息 source 不再是 user（宿主会拒收/不触发本轮）',
    file: 'index.js',
    from: "source: { kind: 'user' },",
    to: "source: { kind: 'system' },",
  },
  {
    name: '任务模式：当场写自述被弱化为「可选」（执行 AI 可以只做任务不写文档）',
    file: 'lib/file-interpret.js',
    from: '第二步：任务完成后，**立即用文件写入工具**把一份自述文档写到以下绝对路径',
    to: '第二步：任务完成后，可选地用文件写入工具把一份自述文档写到以下绝对路径',
  },
  {
    name: '任务模式：执行 AI 漏写自述时不再报专用错误码（静默失败）',
    file: 'index.js',
    from: 'ERR_HISTORY_TASK_REPORT_MISSING:',
    to: 'ERR_HISTORY_EMPTY_COMPLETION:',
  },
  {
    name: '任务模式：cwd 退化匹配比对了不存在的 job.cwd 字段（无 session id 的会话永远收不了尾）',
    file: 'index.js',
    from: 'if (job.workspace && job.workspace === normCwd) return { key, job };',
    to: 'if (job.cwd && job.cwd === normCwd) return { key, job };',
  },
];

function runVerify() {
  try {
    const out = execFileSync(process.execPath, [VERIFY], { cwd: ROOT, encoding: 'utf8' });
    return { ok: true, out: String(out || '') };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

const baseline = runVerify();
if (!baseline.ok) {
  process.stdout.write('基线就 FAIL：核对手柄当前不通过，先修好它再谈变异测试。\n');
  process.stdout.write(baseline.out);
  process.exit(1);
}
process.stdout.write(`基线 PASS（${(baseline.out.match(/PASS/g) || []).length} 项）\n\n`);

let escaped = 0;
for (const m of MUTATIONS) {
  const abs = path.join(ROOT, m.file);
  const orig = fs.readFileSync(abs, 'utf8');
  if (!orig.includes(m.from)) {
    process.stdout.write(`SKIP  ${m.name}\n      锚点未在 ${m.file} 中找到（源码已变，变异脚本需更新）\n`);
    escaped++;
    continue;
  }
  fs.writeFileSync(abs, orig.replace(m.from, m.to), 'utf8');
  const mutated = runVerify();
  // 还原
  fs.writeFileSync(abs, orig, 'utf8');
  const restored = runVerify();

  const caught = !mutated.ok;
  const clean = restored.ok;
  if (caught && clean) {
    const failedNames = (mutated.out.match(/FAIL\s+(.+)/g) || []).map((s) => s.replace(/^\s*FAIL\s+/, '').trim());
    process.stdout.write(`PASS  ${m.name}\n      被捕获：${failedNames.length} 条断言失败 → ${failedNames[0] || '(未标注)'}\n      还原后回到全绿\n`);
  } else {
    escaped++;
    process.stdout.write(`FAIL  ${m.name}\n      捕获=${caught} 还原=${clean}\n`);
    if (caught) {
      const failedNames = (mutated.out.match(/FAIL\s+(.+)/g) || []).map((s) => s.replace(/^\s*FAIL\s+/, '').trim());
      process.stdout.write(`      捕获到的断言：${failedNames.join(' | ') || '(无)'}\n`);
    }
  }
}

process.stdout.write(
  escaped === 0
    ? `\n全部 ${MUTATIONS.length} 个变异都被核对手柄捕获，且都能干净还原。\n`
    : `\n${escaped} 个变异逃逸或还原失败——核对手柄存在恒真断言。\n`,
);
process.exit(escaped === 0 ? 0 : 1);
