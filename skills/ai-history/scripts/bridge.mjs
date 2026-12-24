#!/usr/bin/env node
/**
 * ai-history — WorkBuddy 适配层的确定性桥（CLI）。
 *
 * 定位：
 *   WorkBuddy 插件组件模型只支持「技能 / 连接器 / 命令行工具」，没有 DSH 的
 *   `commands.register` 与浏览器 `client.js`。本桥把 DSH 适配层里已经稳定的
 *   核心逻辑（lib/*.js）以子命令形式暴露给 WorkBuddy 技能，让执行 AI 自己
 *   完成「准备快照 → 写自述 → 机械核验落盘」的同一条链路。
 *
 * 硬约束：
 *   - 核心 lib/ 是唯一事实来源，本桥不重写任何解读/核验逻辑，只做参数编解码；
 *   - 零外部 npm 依赖，仅用 Node 内置模块 + 相对导入 core lib；
 *   - 本桥不含任何网络代码（模型调用由 WorkBuddy 执行 AI 自己完成，
 *     DSH 侧网络出口仍唯一在 lib/llm.js）；
 *   - 所有子命令成功时把 JSON 写到 stdout，失败时写 JSON 到 stderr 并以非 0 退出。
 *
 * 用法：node bridge.mjs <command> [args...]
 *   parse          <rawInput> [--cwd <dir>]                        解析 /h 输入为三种模式
 *   task-context   [--cwd <dir>] [--task <text>]                   任务模式工作区 + 自述草稿指令
 *   delta-before   [--cwd <dir>] [--out <file>]                    抓取任务前核心代码指纹
 *   prepare        <inputPath> [--cwd <dir>] [--out <file>]        生成快照与解读提示词
 *   finalize       <preparedJson> [draftPath]                      锚点解析 + 引文核验 + 落盘
 *   finalize-posthoc <inputPath> <draftPath> [--cwd <dir>]         事后解读一步落盘
 *   finalize-task    <draftPath> [--cwd <dir>] [--before <json>]   任务模式收尾：按改动量阈值落成基线/补丁
 *   error          <preparedJson> <message>                        写 .error.txt
 *   history-bundle <eventsJson> [--out <file>]                     会话事件 → history 提示词
 *   version                                                        打印适配层信息
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_VERSION = '1.0.0';

/**
 * 定位核心 lib/：优先与打包插件共处的 `../../../lib`（工作区或插件缓存内），
 * 再尝试相邻 `../lib`、环境变量 `AI_HISTORY_CORE`，最后逐级向上搜索。
 * 这样无论桥被装在插件市场还是用户技能目录，都能共享同一份核心。
 */
function resolveCoreLibDir() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', '..', 'lib'),
    path.resolve(here, '..', 'lib'),
    process.env.AI_HISTORY_CORE ? path.resolve(process.env.AI_HISTORY_CORE, 'lib') : null,
  ];
  let dir = here;
  for (let i = 0; i < 6; i += 1) {
    candidates.push(path.resolve(dir, 'lib'));
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, 'file-interpret.js'))) return c;
  }
  throw new Error('ERR_WORKBUDDY_CORE_NOT_FOUND: 找不到 ai-history 核心 lib/ 目录');
}

const CORE_LIB = resolveCoreLibDir();
const coreUrl = (name) => pathToFileURL(path.join(CORE_LIB, name)).href;
const core = await import(coreUrl('file-interpret.js'));
const sessionBundle = await import(coreUrl('session-bundle.js'));
const historyCore = await import(coreUrl('history.js'));
const deltaCore = await import(coreUrl('interpret-delta.js'));
const {
  prepareFileInterpretation,
  finalizeFileInterpretation,
  writeFileInterpretationError,
  parseInterpretInput,
  resolveTaskWorkspace,
  buildTaskSelfReportInstruction,
} = core;
const {
  decideInterpretOutput,
  deltaSlicesMeta,
  snapshotCoreFingerprint,
  listPatchFiles,
} = deltaCore;
const { buildHistoryBundleFromEvents } = sessionBundle;
const { buildHistoryPrompt } = historyCore;

function emit(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message, code = 'ERR_WORKBUDDY_BRIDGE', extra = {}) {
  process.stderr.write(`${JSON.stringify({ ok: false, code, error: String(message), ...extra })}\n`);
  process.exitCode = 1;
}

function readJson(file) {
  const text = fs.readFileSync(file, 'utf8');
  return JSON.parse(text);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readDraft(file) {
  if (typeof file === 'string' && file.trim()) {
    return fs.readFileSync(file, 'utf8');
  }
  return fs.readFileSync(0, 'utf8');
}

/** 解析 `key value` / `--key=value` 形式的简单选项。 */
function parseArgs(argv, valueKeys = []) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      let value;
      if (eq !== -1) {
        value = arg.slice(eq + 1);
      } else if (valueKeys.includes(key)) {
        value = argv[++i];
        if (value === undefined) throw new Error(`选项 --${key} 缺少值`);
      } else {
        value = true;
      }
      opts[key] = value;
    } else {
      positional.push(arg);
    }
  }
  return { positional, opts };
}

function run() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    emit({
      ok: true,
      plugin: 'ai-history',
      version: PLUGIN_VERSION,
      commands: [
        'parse',
        'task-context',
        'delta-before',
        'prepare',
        'finalize',
        'finalize-posthoc',
        'finalize-task',
        'error',
        'history-bundle',
        'version',
      ],
    });
    return;
  }
  if (command === 'version') {
    emit({ ok: true, plugin: 'ai-history', version: PLUGIN_VERSION, adapter: 'workbuddy' });
    return;
  }

  if (command === 'parse') {
    const { positional, opts } = parseArgs(rest, ['cwd']);
    const rawInput = positional.join(' ');
    const cwd = typeof opts.cwd === 'string' ? opts.cwd : process.cwd();
    emit({ ok: true, ...parseInterpretInput(rawInput, cwd) });
    return;
  }

  if (command === 'task-context') {
    const { opts } = parseArgs(rest, ['cwd', 'task']);
    const cwd = typeof opts.cwd === 'string' ? opts.cwd : process.cwd();
    const { workspace, outputPath, draftPath } = resolveTaskWorkspace(cwd);
    // 清掉上次遗留的草稿：保证收尾读到的只能是本轮当场写下的自述
    try {
      fs.rmSync(draftPath, { force: true });
    } catch {
      /* ignore stale draft cleanup error */
    }
    const instruction = typeof opts.task === 'string'
      ? buildTaskSelfReportInstruction({
          workspace,
          outputPath: draftPath,
          baselinePath: outputPath,
          task: opts.task,
          deltaMode: true,
        })
      : undefined;
    emit({ ok: true, workspace, outputPath, draftPath, ...(instruction ? { instruction } : {}) });
    return;
  }

  if (command === 'delta-before') {
    const { opts } = parseArgs(rest, ['cwd', 'out']);
    const cwd = typeof opts.cwd === 'string' ? opts.cwd : process.cwd();
    const fingerprint = snapshotCoreFingerprint(cwd);
    if (typeof opts.out === 'string' && opts.out.trim()) {
      writeJson(opts.out, fingerprint);
      emit({ ok: true, out: path.resolve(opts.out), files: Object.keys(fingerprint).length });
    } else {
      emit({ ok: true, fingerprint });
    }
    return;
  }

  if (command === 'prepare') {
    const { positional, opts } = parseArgs(rest, ['cwd', 'out']);
    const inputPath = positional[0];
    if (!inputPath) throw new Error('prepare 需要 <inputPath>');
    const cwd = typeof opts.cwd === 'string' ? opts.cwd : process.cwd();
    const prepared = prepareFileInterpretation(inputPath, cwd);
    if (typeof opts.out === 'string' && opts.out.trim()) {
      writeJson(opts.out, prepared);
      emit({
        ok: true,
        out: path.resolve(opts.out),
        outputPath: prepared.outputPath,
        target: prepared.snapshot.target,
        kind: prepared.snapshot.kind,
        files: prepared.snapshot.files.length,
        promptChars: prepared.prompt.length,
      });
    } else {
      emit({ ok: true, ...prepared });
    }
    return;
  }

  if (command === 'finalize') {
    const { positional } = parseArgs(rest);
    const preparedPath = positional[0];
    if (!preparedPath) throw new Error('finalize 需要 <preparedJson>');
    const prepared = readJson(preparedPath);
    const draft = readDraft(positional[1]);
    emit({ ok: true, ...finalizeFileInterpretation(prepared, draft) });
    return;
  }

  if (command === 'finalize-posthoc') {
    const { positional, opts } = parseArgs(rest, ['cwd']);
    const [inputPath, draftPath] = positional;
    if (!inputPath || !draftPath) throw new Error('finalize-posthoc 需要 <inputPath> <draftPath>');
    const cwd = typeof opts.cwd === 'string' ? opts.cwd : process.cwd();
    const prepared = prepareFileInterpretation(inputPath, cwd);
    const draft = readDraft(draftPath);
    emit({ ok: true, ...finalizeFileInterpretation(prepared, draft) });
    return;
  }

  if (command === 'finalize-task') {
    const { positional, opts } = parseArgs(rest, ['cwd', 'before']);
    const draftPath = positional[0];
    if (!draftPath) throw new Error('finalize-task 需要 <draftPath>');
    const cwd = typeof opts.cwd === 'string' ? opts.cwd : process.cwd();
    // 任务完成后重新快照最终工作区（与 DSH processTaskReportJob 同口径）
    const { workspace, outputPath } = resolveTaskWorkspace(cwd);
    const prepared = prepareFileInterpretation(workspace, undefined);
    let draft = '';
    try {
      draft = readDraft(draftPath);
    } catch {
      draft = '';
    }
    if (!draft.trim()) {
      const error = new Error('ERR_HISTORY_TASK_REPORT_MISSING: 执行 AI 没有写出自述草稿，或草稿为空');
      const errorPath = writeFileInterpretationError(prepared, error);
      fail(error.message, 'ERR_HISTORY_TASK_REPORT_MISSING', { workspace, outputPath, errorPath });
      return;
    }
    // 任务前核心代码指纹：由 delta-before 生成，缺则保守落成完整基线
    let beforeFingerprint = null;
    if (typeof opts.before === 'string' && opts.before.trim()) {
      beforeFingerprint = readJson(opts.before);
    }
    const plan = decideInterpretOutput({
      workspace,
      baselinePath: outputPath,
      beforeFingerprint,
      draftText: draft,
      currentSnapshot: prepared.snapshot,
    });
    const { decision, finalPath, afterFingerprint } = plan;
    const destPrepared = finalPath === prepared.outputPath ? prepared : { ...prepared, outputPath: finalPath };
    let result;
    try {
      result = finalizeFileInterpretation(destPrepared, draft, deltaSlicesMeta(decision, afterFingerprint, finalPath));
    } catch (e) {
      // 失败说明写在本次真正的目标路径旁（补丁失败就写在补丁路径旁）
      const errorPath = writeFileInterpretationError(destPrepared, e);
      fail(e?.message || e, e?.code || 'ERR_WORKBUDDY_FINALIZE', {
        workspace,
        outputPath: destPrepared.outputPath,
        errorPath,
      });
      return;
    }
    // 清理草稿；压实成新基线时清掉被合并的旧补丁链
    const rm = (p) => { try { fs.rmSync(p, { force: true }); } catch { /* ignore */ } };
    if (path.resolve(draftPath) !== path.resolve(outputPath)) rm(draftPath);
    if (decision.mode === 'full' && decision.compact) {
      for (const patch of listPatchFiles(outputPath)) {
        rm(patch.path);
        rm(`${patch.path}.slices.json`);
        rm(`${patch.path}.error.txt`);
      }
    }
    // 成功落盘后清掉可能遗留的 .error.txt（基线与本次目标路径两处）
    for (const errPath of new Set([`${outputPath}.error.txt`, `${result.outputPath}.error.txt`])) rm(errPath);
    emit({ ok: true, ...result, delta: decision });
    return;
  }

  if (command === 'error') {
    const { positional } = parseArgs(rest);
    const [preparedPath, message] = positional;
    if (!preparedPath || !message) throw new Error('error 需要 <preparedJson> <message>');
    const prepared = readJson(preparedPath);
    const errorPath = writeFileInterpretationError(prepared, new Error(message));
    emit({ ok: true, errorPath, outputPath: prepared.outputPath });
    return;
  }

  if (command === 'history-bundle') {
    const { positional, opts } = parseArgs(rest, ['out']);
    const eventsPath = positional[0];
    if (!eventsPath) throw new Error('history-bundle 需要 <eventsJson>');
    const events = readJson(eventsPath);
    const bundle = buildHistoryBundleFromEvents(events);
    const prompt = buildHistoryPrompt(bundle);
    if (typeof opts.out === 'string' && opts.out.trim()) {
      writeJson(opts.out, { bundle, prompt });
      emit({ ok: true, out: path.resolve(opts.out), promptChars: prompt.length });
    } else {
      emit({ ok: true, bundle, prompt });
    }
    return;
  }

  throw new Error(`未知子命令：${command}`);
}

try {
  run();
} catch (e) {
  fail(e?.message || e, e?.code || 'ERR_WORKBUDDY_BRIDGE');
}
