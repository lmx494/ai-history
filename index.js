/**
 * ai-history — DSH 插件入口（history 槽位零件）。
 *
 * 能力：
 *   - 接收 HistoryRunBundle，生成 HistoryOutput（整体交付说明、分步实录 historyMd、
 *     摘要、知识卡草稿、可选 pack 草稿）；
 *   - 只产草稿：humanReviewed 恒 false、知识卡 human_reviewed 恒 false / status 'candidate' / origin 'ai_history'；
 *   - historyMd 是 AI 自述的分步实录：只基于 bundle 内容，供人学习与复核，禁止编造；
 *   - 不直接写 dsh-memory-domains 正式库，不自动修改 pack；
 *   - 检测到 workflowBus 时 fail-open 注册 history 槽位（adapters.generateHistoryArtifact）；
 *   - 未安装 workflow-engine 时也可通过 ai_history 工具独立调用。
 *
 * 模型调用：优先 config.chat 依赖注入；未注入时回退到 lib/llm.js 的默认网关 chat
 * （OpenAI 兼容端点，默认 DSH 内置网关 127.0.0.1:8326，baseUrl/apiKey/historyModel 可配）。
 * config.gateway=false 且未注入 chat 时保持 fail-closed（ERR_HISTORY_NO_CHAT）。
 * 网络代码只存在于 lib/llm.js 一个出口。
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { generateHistoryArtifact, createCandidatePushService } from './lib/history.js';
import { buildHistoryBundleFromEvents } from './lib/session-bundle.js';
import {
  prepareFileInterpretation,
  finalizeFileInterpretation,
  writeFileInterpretationError,
  parseInterpretInput,
  resolveTaskWorkspace,
  buildTaskSelfReportInstruction,
} from './lib/file-interpret.js';
import { toLosslessJson } from './lib/contracts.js';
import { createGatewayChat } from './lib/llm.js';
import {
  decideInterpretOutput,
  deltaSlicesMeta,
  snapshotCoreFingerprint,
  listPatchFiles,
} from './lib/interpret-delta.js';

const require = createRequire(import.meta.url);
const PKG = require('./package.json');
export const name = 'ai-history';
export const version = PKG.version;
export const inject = ['tools', 'webServer'];

const SLOT_ID = 'ai-history';
const SLOT_KIND = 'history';
const CAPABILITIES = ['generate_history_artifact'];

const GATEWAY_KEYS = ['baseUrl', 'apiKeyFile', 'apiKey', 'historyModel', 'historyTimeoutMs'];
// /h 后台任务进度：只放进程内内存（不写 session 日志），由客户端轮询
// GET /ai-history/status?session=<id>&since=<seq> 获取。
// 注意：不能往 session 日志写自定义事件类型——当前 harness 的会话恢复器不认识
// 未知事件类型（未带 ignorable:true）会拒绝解析整份日志，导致该会话再也打不开/新建失败；
// 也不能靠服务端 ctx.emit('command/executed')——那是浏览器本地事件，服务端发出客户端收不到。
const STATUS_ROUTE_PATH = '/ai-history';
const STATUS_RING_MAX = 50;
const STATUS_SESSION_MAX = 200;
const interpretStatusHub = new Map(); // sessionId -> { seq, items: [{ seq, time, jobId, stage, kind, text, outputPath }] }
// 后台文件解读任务：/h <路径> 立即返回，模型生成在后台完成；供测试等待全部落盘。
const pendingFileInterpretations = new Set();
// 任务模式（/h <任务>）：等待当前会话执行 AI 本轮结束（turn/end）后核验其当场写的自述文档。
const TASK_REPORT_TIMEOUT_MS = 45 * 60 * 1000;

function mergeConfig(config) {
  const c = config && typeof config === 'object' ? config : {};
  const out = {
    enabled: c.enabled !== false,
    chat: typeof c.chat === 'function' ? c.chat : null,
    // gateway=false 时不回退到内置网关 chat（供无网络嵌入场景保持 fail-closed）
    gateway: c.gateway !== false,
  };
  for (const k of GATEWAY_KEYS) {
    if (c[k] !== undefined) out[k] = c[k];
  }
  return out;
}

/**
 * chat 解析顺序：config.chat（函数注入，测试/宿主用）> 默认网关 chat（lib/llm.js）。
 * gateway=false 且未注入 chat 时返回 undefined，由 generateHistoryArtifact fail-closed 抛 ERR_HISTORY_NO_CHAT。
 */
function resolveChat(cfg) {
  if (typeof cfg.chat === 'function') return cfg.chat;
  if (cfg.gateway === false) return undefined;
  return createGatewayChat(cfg);
}

function viewOf(output) {
  const lines = [];
  const candidates = Array.isArray(output?.memoryCandidates) ? output.memoryCandidates : [];
  lines.push(`runId: ${output?.runId ?? '?'}`);
  lines.push(`summary: ${output?.summary ?? ''}`);
  lines.push(`historyMd: ${typeof output?.historyMd === 'string' ? `${output.historyMd.length} 字符` : '（无）'}`);
  lines.push(`memoryCandidates: ${candidates.length}`);
  lines.push(`packDraft: ${output?.packDraft?.packName ?? '（无）'}`);
  lines.push(`humanReviewed: ${output?.humanReviewed ?? '?'}`);
  return lines.join('\n');
}

/** 按配置构建 ai_history 工具实例；cfg 由闭包持有，避免模块级单例在多次 apply 间串话。 */
function makeHistoryTool(cfg) {
  return {
    name: 'ai_history',
    description:
      'ai-history：接收 HistoryRunBundle，生成 HistoryOutput 草稿（整体交付说明、分步实录 historyMd、摘要、知识卡草稿、可选 pack 草稿）。' +
      'historyMd 是 AI 自述本轮 run 逐步如何完成的 markdown 实录，供人学习与复核；只产草稿，不写正式记忆库、不自动改 pack；' +
      '输出必须通过 HistoryOutput 契约校验（lib/contracts.js），失败 fail-closed。' +
      '模型调用优先用 config.chat 注入，未注入时走内置网关（baseUrl/historyModel 可配）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        bundle: {
          type: 'object',
          additionalProperties: true,
          description: 'HistoryRunBundle：{ runId, goal, checkpoint, whiteboxDecisionsSummary, stepResults, reviewVerdicts, retrievedEvidence }',
        },
      },
      required: ['bundle'],
    },
    output: {
      schema: { type: 'string', description: 'HistoryOutput 的 JSON 文本（已通过 validateHistoryOutput 校验）' },
      render: (_args, value, meta) => {
        if (meta?.error) return [{ type: 'text', text: `ai-history 失败：${meta.error}` }];
        let parsed;
        try {
          parsed = typeof value === 'string' ? JSON.parse(value) : value;
        } catch {
          return [{ type: 'text', text: String(value ?? '') }];
        }
        return [
          { type: 'text', text: viewOf(parsed) },
          { type: 'text', text: JSON.stringify(parsed, null, 2) },
        ];
      },
    },
    async execute(args, exec) {
      const output = await generateHistoryArtifact(args?.bundle, {
        chat: resolveChat(cfg),
        signal: exec?.signal,
      });
      return JSON.stringify(toLosslessJson(output), null, 2);
    },
    presentCall(args) {
      return { title: 'ai-history 生成实录与学习草稿', kind: 'other', rawInput: args };
    },
  };
}

/** 按配置构建 history 槽位 adapter；cfg 闭包持有，宿主传入 opts.signal 时透传。 */
function makeHistoryAdapter(cfg) {
  return {
    async generateHistoryArtifact(bundle, exec) {
      return generateHistoryArtifact(bundle, {
        chat: resolveChat(cfg),
        ...(exec?.signal ? { signal: exec.signal } : {}),
      });
    },
  };
}

// 供外部直接引用的默认实例（mergeConfig(null)：gateway 默认开启）
const HISTORY_TOOL = makeHistoryTool(mergeConfig(null));
const HISTORY_ADAPTER = makeHistoryAdapter(mergeConfig(null));

/**
 * @param {any} ctx
 * @param {object} [config]
 */
export function apply(ctx, config) {
  const cfg = mergeConfig(config);
  if (!cfg.enabled) return;
  const historyTool = makeHistoryTool(cfg);
  const historyAdapter = makeHistoryAdapter(cfg);
  // 任务模式待收尾表：key = `sid:<sessionId>` 或 `cwd:<workspace>`；按 apply 实例隔离，避免多次 apply 串话。
  const pendingTaskReports = new Map();

  // 监听会话事件：执行 AI 本轮结束（turn/end）时，核验它在任务模式下当场写下的自述文档。
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('session/event', (session, event) => {
        try {
          if (!isTurnEndEvent(event)) return;
          const hit = findTaskReportJob(pendingTaskReports, session);
          if (!hit) return;
          pendingTaskReports.delete(hit.key);
          if (hit.job.timer) clearTimeout(hit.job.timer);
          // 收尾核验也纳入 pendingFileInterpretations，waitForPendingFileInterpretations 可等到它结束
          const job = processTaskReportJob(hit.job);
          pendingFileInterpretations.add(job);
          void job.finally(() => pendingFileInterpretations.delete(job));
        } catch (e) {
          ctx.logger?.warn?.(`[ai-history] /h 任务模式处理 turn/end 失败：${String(e?.message || e)}`);
        }
      });
    }
  } catch (e) {
    ctx.logger?.warn?.(`[ai-history] 注册 session/event 监听失败（/h 任务模式不可用）：${String(e?.message || e)}`);
  }

  // 0) /h 进度状态 API：客户端在 /h 命令执行后轮询 /ai-history/status 获取后台完成/失败状态。
  //    只放进程内内存，不写 session 日志（自定义事件类型会让 harness 拒绝恢复该会话日志）。
  try {
    if (ctx.webServer && typeof ctx.webServer.register === 'function') {
      const disposeRoute = ctx.webServer.register(
        { kind: 'prefix', path: STATUS_ROUTE_PATH, handler: handleInterpretStatusRequest },
        'ai-history: /h 进度状态 API',
      );
      ctx.logger?.info?.('ai-history: /ai-history/status API registered');
      if (typeof ctx.on === 'function') {
        ctx.on('dispose', () => {
          try {
            disposeRoute?.();
          } catch {
            /* ignore dispose error */
          }
        });
      }
    }
  } catch (e) {
    ctx.logger?.warn?.(`[ai-history] /h 进度状态 API 注册失败（已跳过，客户端将收不到后台完成提示）：${String(e?.message || e)}`);
  }

  // 1) 独立工具（不依赖 workflow-engine）
  if (ctx.tools && typeof ctx.tools.register === 'function' && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const dispose = ctx.tools.register(historyTool);
      return () => {
        try {
          dispose?.();
        } catch {
          /* ignore dispose error */
        }
      };
    }, 'ai-history: ai_history tool');
  }

  // 2) 可选 workflowBus：注册 history 槽位（fail-open，未安装 workflow-engine 时跳过）
  try {
    ctx.inject(['workflowBus'], (scoped) => {
      if (
        !scoped ||
        typeof scoped.effect !== 'function' ||
        scoped.workflowBus == null ||
        typeof scoped.workflowBus.register !== 'function'
      ) {
        return;
      }
      scoped.effect(() => {
        try {
          scoped.workflowBus.register(
            {
              id: SLOT_ID,
              slot: SLOT_KIND,
              version,
              standaloneCapable: true,
              capabilities: [...CAPABILITIES],
            },
            historyAdapter,
          );
        } catch (e) {
          ctx.logger?.warn?.(
            `[ai-history] workflowBus 注册 history 槽位失败（已跳过）：${String(e?.message || e)}`,
          );
          return () => {};
        }
        return () => {
          try {
            scoped.workflowBus.unregister?.(SLOT_ID);
          } catch {
            /* ignore */
          }
        };
      }, 'ai-history: workflow history slot');
    });
  } catch (e) {
    ctx.logger?.warn?.(`[ai-history] 注入 workflowBus 失败（已跳过）：${String(e?.message || e)}`);
  }

  // 3) /h 人命令：触发 ai-history 生成本轮 run 实录与学习草稿（fail-open，未安装 commands 时跳过）
  try {
    ctx.inject(['commands'], (scoped) => {
      if (
        !scoped ||
        typeof scoped.effect !== 'function' ||
        scoped.commands == null ||
        typeof scoped.commands.register !== 'function'
      ) {
        return;
      }
      scoped.effect(() => {
        let dispose;
        try {
          dispose = scoped.commands.register({
            name: 'h',
            description:
              'ai-history：/h <路径> 事后解读文件/目录生成 interpret 文档；/h <任务> 在当前工作区完成任务并由执行 AI 当场写自述；不带参数生成当前会话实录',
            input: {
              hint: '<路径> 回车事后解读；<任务> 回车先做任务当场写自述；留空回车生成当前会话实录',
              attachments: false,
            },
            handler: async (invocation) =>
              executeHistoryCommand(invocation, cfg, scoped.logger, { pendingTaskReports }),
          });
        } catch (e) {
          scoped.logger?.warn?.(`[ai-history] /h 命令注册失败：${String(e?.message || e)}`);
          return () => {};
        }
        return () => {
          try {
            dispose?.();
          } catch {
            /* ignore dispose error */
          }
        };
      }, 'ai-history: /h command');
    });
  } catch (e) {
    ctx.logger?.warn?.(`[ai-history] 注入 commands 失败（已跳过）：${String(e?.message || e)}`);
  }
}

function invocationCwd(invocation) {
  const session = invocation?.agent?.session;
  return (
    session?.header?.cwd ??
    session?.cwd ??
    invocation?.agent?.cwd ??
    invocation?.cwd ??
    invocation?.agent?.ctx?.cwd
  );
}

/** 进度事件用的 jobId：优先命令自身 commandId，否则生成一个。 */
function commandJobId(invocation) {
  return (
    (invocation?.commandId !== undefined && invocation?.commandId !== null
      ? String(invocation.commandId)
      : null) ?? `h-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
}

/**
 * 统一的 /h 进度写入器（posthoc 与 task 两条分支共用，避免两边口径漂移）：
 * 写入进程内 status hub（不落 session 日志），由客户端轮询 `/ai-history/status` 读取。
 */
function makeNotifyStatus(session, jobId, outputPath, logger) {
  return (stage, kind, text) => {
    try {
      return publishInterpretStatus(session, { jobId, stage, kind, text, outputPath });
    } catch (e) {
      logger?.warn?.(`[ai-history] /h 进度状态写入失败：${String(e?.message || e)}`);
      return false;
    }
  };
}

/** 取会话 id（客户端轮询时也用同一个 id 作 key）。 */
function sessionIdOf(session) {
  return String(session?.id ?? session?.sessionId ?? session?.header?.id ?? session?.meta?.id ?? '') || '';
}

/**
 * 发布一条 /h 进度状态到进程内 hub（保留最近 STATUS_RING_MAX 条，按会话隔离）。
 * 不写 session 日志：自定义事件类型会让当前 harness 拒绝恢复该会话日志。
 */
export function publishInterpretStatus(session, data) {
  const sid = sessionIdOf(session);
  if (!sid) return false;
  let box = interpretStatusHub.get(sid);
  if (!box) {
    box = { seq: 0, items: [] };
    interpretStatusHub.set(sid, box);
  }
  const item = { seq: ++box.seq, time: Date.now(), ...data };
  box.items.push(item);
  if (box.items.length > STATUS_RING_MAX) box.items.shift();
  if (interpretStatusHub.size > STATUS_SESSION_MAX) {
    const oldest = interpretStatusHub.keys().next().value;
    interpretStatusHub.delete(oldest);
  }
  return true;
}

/**
 * 读取某会话的进度状态。
 * - since 缺省/非法：只回水位 nextSeq（取最近一条 started 的 seq，让本次轮询跳过历史与本次 started，
 *   同时不会漏掉水位探测期间已抢先落盘的 completed——它的 seq 更大）；
 * - since 为数字：返回 seq > since 的状态，nextSeq 为当前最大 seq。
 */
export function readInterpretStatus(sessionId, since) {
  const sid = String(sessionId || '');
  const box = interpretStatusHub.get(sid);
  const maxSeq = box ? box.seq : 0;
  const sinceNum = since === undefined || since === null || since === '' ? NaN : Number(since);
  if (!Number.isFinite(sinceNum) || sinceNum < 0) {
    let watermark = maxSeq;
    if (box) {
      for (let i = box.items.length - 1; i >= 0; i--) {
        if (box.items[i].stage === 'started') {
          watermark = box.items[i].seq;
          break;
        }
      }
    }
    return { ok: true, items: [], nextSeq: watermark };
  }
  const items = box ? box.items.filter((it) => it.seq > sinceNum) : [];
  return { ok: true, items, nextSeq: maxSeq };
}

/** `/ai-history/status` HTTP 处理器（fail-open，只读、无副作用；状态仅进程内瞬时数据）。 */
function handleInterpretStatusRequest(req, res) {
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    // 宿主可能挂成 /api/ai-history/status、/ai-history/status 或 /api/status，逐层去前缀
    let p = u.pathname.replace(/^\/api(?=\/)/, '').replace(/^\/ai-history(?=\/|$)/, '') || '/';
    if (p !== '/status') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
      return;
    }
    const sid = u.searchParams.get('session') || '';
    const sinceParam = u.searchParams.get('since');
    const body = readInterpretStatus(sid, sinceParam === null || sinceParam === '' ? null : Number(sinceParam));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  } catch (e) {
    try {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 300) }));
    } catch {
      /* 连接已断开 */
    }
  }
}

/** 与 workflow-engine execute-agent 同口径：turn/end 或 data.reason.kind==='completed' 视为一轮结束。 */
function isTurnEndEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.type === 'turn/end') return true;
  return event?.data?.reason?.kind === 'completed';
}

function sessionCwdOf(session) {
  return String(session?.header?.cwd || session?.cwd || session?.workspaceRoot || '');
}

/**
 * 找到 turn/end 对应的待收尾任务：优先按 sessionId（sid:<id>），
 * 事件 session 无 id 时退化为按 cwd 匹配。
 */
function findTaskReportJob(pendingTaskReports, session) {
  if (!pendingTaskReports || pendingTaskReports.size === 0) return null;
  const sid = String(session?.id || session?.sessionId || '');
  if (sid) {
    const key = `sid:${sid}`;
    const job = pendingTaskReports.get(key);
    if (job) return { key, job };
  }
  const cwd = sessionCwdOf(session);
  if (cwd) {
    let normCwd = cwd;
    try {
      normCwd = path.resolve(cwd);
    } catch {
      /* 非法路径时用原串比较 */
    }
    for (const [key, job] of pendingTaskReports) {
      if (job.workspace && job.workspace === normCwd) return { key, job };
    }
  }
  return null;
}

/**
 * 懒加载宿主的 createUserMessage：仅在任务模式真正触发时才解析宿主包，
 * 让 `node test/run.mjs` 这类独立环境加载 index.js 时不依赖 @deepseek-ai/dsh-llm。
 */
let _createUserMessage;
async function loadCreateUserMessage() {
  if (_createUserMessage) return _createUserMessage;
  try {
    const mod = await import('@deepseek-ai/dsh-llm');
    _createUserMessage = mod.createUserMessage;
  } catch {
    // 兜底：宿主缺 dsh-llm 时用原生 uuid 拼一个最小合法 user 消息
    const { randomUUID } = await import('node:crypto');
    _createUserMessage = (input) => ({ ...input, role: 'user', id: randomUUID() });
  }
  return _createUserMessage;
}

/**
 * 任务模式收尾：执行 AI 本轮结束后，重新读取目标最终代码快照，
 * 读回执行 AI 当场写下的自述草稿 → 按改动量阈值决定落成完整基线还是单开补丁文件，
 * 再做锚点/引文机械核验并追加核验口径说明 → 旁挂 .slices.json。
 * 文档缺失/过短/核验写盘失败时写 .error.txt 并提示「写入失败」（不覆盖已有有效文档）。
 */
async function processTaskReportJob(job) {
  const { logger, notifyStatus } = job;
  let prepared = null;
  let destPrepared = null;
  try {
    // 任务完成后重新取快照：核验的是“任务完成后的最终代码”，不是任务开始前的旧代码。
    prepared = prepareFileInterpretation(job.workspace, job.workspace);
    const sourcePath = job.draftPath || prepared.outputPath;
    let written = '';
    try {
      written = fs.readFileSync(sourcePath, 'utf8');
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    if (!written.trim()) {
      throw new Error(
        `ERR_HISTORY_TASK_REPORT_MISSING: 执行 AI 本轮已结束，但未在 ${sourcePath} 找到自述文档（执行者未按指令当场写入）`,
      );
    }
    // 改动量阈值判据：满足任一 full 条件 → 新完整基线；否则单开补丁文件。
    const plan = decideInterpretOutput({
      workspace: job.workspace,
      baselinePath: job.outputPath,
      beforeFingerprint: job.beforeFingerprint,
      draftText: written,
      currentSnapshot: prepared.snapshot,
    });
    const { decision, finalPath, afterFingerprint } = plan;
    destPrepared = finalPath === prepared.outputPath
      ? prepared
      : { ...prepared, outputPath: finalPath };
    const result = finalizeFileInterpretation(
      destPrepared,
      written,
      deltaSlicesMeta(decision, afterFingerprint, finalPath),
    );
    // 草稿已被核验落成最终文档：清理草稿；压实成新基线时清掉被合并的旧补丁链。
    cleanupDraftAndPatches(job, decision, sourcePath);
    // 成功落盘后清掉可能遗留的 .error.txt（基线与本次目标路径两处）
    for (const errPath of new Set([`${prepared.outputPath}.error.txt`, `${destPrepared.outputPath}.error.txt`])) {
      try {
        fs.rmSync(errPath, { force: true });
      } catch {
        /* ignore cleanup error */
      }
    }
    const modeLabel = decision.mode === 'full'
      ? `完整基线（${decision.reasons.join('；')}）`
      : `补丁文件（补丁 ${decision.patchCount + 1}）`;
    logger?.info?.(
      `[ai-history] /h 任务模式已核验执行 AI 自述[${modeLabel}]：${result.outputPath}（${result.chars} 字符）`,
    );
    notifyStatus(
      'completed',
      'success',
      `执行 AI 自述已核验并写入[${modeLabel}]：${result.outputPath}（${result.chars} 字符）`,
    );
    return { ...result, delta: decision };
  } catch (error) {
    logger?.warn?.(`[ai-history] /h 任务模式核验失败：${String(error?.message || error)}`);
    try {
      // 失败说明写在本次真正的目标路径旁（补丁失败就写在补丁路径旁，不误报到基线旁）
      const errTarget = destPrepared || prepared;
      if (errTarget) {
        writeFileInterpretationError(errTarget, error);
      } else {
        fs.writeFileSync(
          `${job.outputPath}.error.txt`,
          `ai-history /h 任务模式核验失败：${String(error?.message || error)}\n工作区：${job.workspace}\n时间：${new Date().toISOString()}\n`,
          'utf8',
        );
      }
    } catch {
      /* ignore error-file failure */
    }
    notifyStatus('completed', 'error', `ai-history /h 任务模式核验失败：${String(error?.message || error)}`);
    return null;
  }
}

/** 清理草稿文件；压实为新基线时移除被合并的旧补丁链及其旁挂产物。 */
function cleanupDraftAndPatches(job, decision, sourcePath) {
  const rm = (p) => {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
  };
  if (sourcePath && sourcePath !== job.outputPath) rm(sourcePath);
  if (decision.mode === 'full' && decision.compact) {
    for (const patch of listPatchFiles(job.outputPath)) {
      rm(patch.path);
      rm(`${patch.path}.slices.json`);
      rm(`${patch.path}.error.txt`);
    }
  }
}

/**
 * 启动任务模式（/h <任务>）：
 * 任务就在当前会话工作区里完成（工作区就是 cwd，不需要用户另给路径）；
 * 把“先完成任务、再由执行 AI 当场写自述”的指令 steer 给当前会话模型；
 * 本轮结束（turn/end）时由 apply 里注册的 session/event 监听触发 processTaskReportJob 收尾。
 */
async function startTaskReportJob(invocation, parsed, { logger, deps }) {
  const cwd = invocationCwd(invocation);
  const { workspace, outputPath, draftPath } = resolveTaskWorkspace(cwd);
  const session = invocation?.agent?.session;
  const agent = invocation?.agent;
  if (!agent || typeof agent.steer !== 'function') {
    throw new Error('ERR_HISTORY_STEER_UNAVAILABLE: 当前宿主会话不支持 steer，无法把任务交给执行 AI');
  }
  const pendingTaskReports = deps?.pendingTaskReports;
  if (!(pendingTaskReports instanceof Map)) {
    throw new Error('ERR_HISTORY_TASK_MODE_UNAVAILABLE: 任务模式未初始化（缺少 pendingTaskReports）');
  }
  const jobId = commandJobId(invocation);
  const notifyStatus = makeNotifyStatus(session, jobId, outputPath, logger);
  // 任务前抓取核心代码指纹，供 turn/end 后按阈值度量改动量（含删含增）
  const beforeFingerprint = snapshotCoreFingerprint(workspace);
  // 清掉上次遗留的草稿：保证收尾读到的只能是「本轮当场写下」的自述，而不是上一次崩溃残留
  try {
    fs.rmSync(draftPath, { force: true });
  } catch {
    /* ignore stale draft cleanup error */
  }
  const instruction = buildTaskSelfReportInstruction({
    workspace,
    outputPath: draftPath,
    baselinePath: outputPath,
    task: parsed.task,
    deltaMode: true,
  });
  const createUserMessage = await loadCreateUserMessage();
  const sid = String(session?.id || session?.sessionId || '');
  const key = sid ? `sid:${sid}` : `cwd:${workspace}`;
  // 同一会话已有未收尾任务：顶掉旧任务，避免 turn/end 时错配到旧输出路径。
  const prev = pendingTaskReports.get(key);
  if (prev) {
    if (prev.timer) clearTimeout(prev.timer);
    pendingTaskReports.delete(key);
  }
  const job = {
    workspace,
    outputPath,
    draftPath,
    beforeFingerprint,
    notifyStatus,
    logger,
    timer: null,
  };
  job.timer = setTimeout(() => {
    if (pendingTaskReports.get(key) === job) pendingTaskReports.delete(key);
    const minutes = Math.round(TASK_REPORT_TIMEOUT_MS / 60000);
    logger?.warn?.(`[ai-history] /h 任务模式等待本轮结束超时（${minutes} 分钟）：${outputPath}`);
    notifyStatus(
      'completed',
      'error',
      `ai-history /h 任务模式超时：${minutes} 分钟内未等到本轮结束，未核验自述文档 ${outputPath}`,
    );
  }, TASK_REPORT_TIMEOUT_MS);
  if (job.timer.unref) job.timer.unref();
  pendingTaskReports.set(key, job);
  try {
    agent.steer(
      createUserMessage({
        content: [{ type: 'text', text: instruction }],
        // 宿主 v4 会话格式只认 producer-owned source：user 或 plugin+form/summary。
        // 这里要把指令喂给模型执行，故用 kind:'user'（同 dsh-ai-review /review 的 steer 用法）。
        source: { kind: 'user' },
      }),
    );
  } catch (e) {
    if (job.timer) clearTimeout(job.timer);
    if (pendingTaskReports.get(key) === job) pendingTaskReports.delete(key);
    throw e;
  }
  const startedText =
    `已把任务交给当前会话的执行 AI：${parsed.task.length > 120 ? `${parsed.task.slice(0, 120)}…` : parsed.task}\n` +
    `工作区：${workspace}\n` +
    `执行 AI 会先完成任务，完成后当场把自述草稿写到：${draftPath}\n` +
    `本轮结束时插件按改动量阈值落成最终文档：改动大→新完整基线（${outputPath}），改动小→单开补丁文件；` +
    `随后自动核验行号/符号并提示「写入完成」或「写入失败」；若未写草稿，会写入 ${outputPath}.error.txt 并提示「写入失败」。`;
  notifyStatus('started', 'success', startedText);
  return {
    kind: 'success',
    text: startedText,
    sourceEventSeq: undefined,
  };
}

/**
 * 执行 /h 人命令（三种模式，见 parseInterpretInput）：
 *   - `/h <任务>`（task）：把任务与“当场写自述”指令 steer 给当前会话执行 AI，
 *     任务就在当前会话工作区里完成；本轮结束时自动核验其写下的自述文档（执行者自述，可审计）；
 *   - `/h <路径>`（posthoc）：同步校验并读取目标快照，模型生成放到后台，命令立即返回；
 *     完成后写入 interpret 文档（文件同目录 `<file>.interpret.md`，目录内部 `<dir>/<目录名>.interpret.md`）；
 *   - `/h`（history）：读取当前会话最近已结束轮次的真实步骤，生成 ai-history 实录草稿。
 */
async function executeHistoryCommand(invocation, cfg, logger, deps = {}) {
  const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput : '';
  try {
    const parsed = parseInterpretInput(rawInput, invocationCwd(invocation));
    if (parsed.mode === 'task') {
      return await startTaskReportJob(invocation, parsed, { logger, deps });
    }
    if (parsed.mode === 'posthoc') {
      const inputPath = parsed.path;
      const chat = resolveChat(cfg);
      if (typeof chat !== 'function') {
        throw new Error('ERR_HISTORY_NO_CHAT: 缺少 deps.chat（模型调用必须依赖注入）');
      }
      // 路径校验与读取是同步的，先在这里完成：输入错误立刻返回，不让命令标签卡在后台。
      const prepared = prepareFileInterpretation(inputPath, invocationCwd(invocation));
      const session = invocation?.agent?.session;
      const jobId = commandJobId(invocation);
      const notifyStatus = makeNotifyStatus(session, jobId, prepared.outputPath, logger);
      const job = (async () => {
        try {
          const rawResult = await chat(prepared.prompt, { kind: 'file-interpretation' });
          const result = finalizeFileInterpretation(prepared, rawResult);
          try {
            fs.rmSync(`${prepared.outputPath}.error.txt`, { force: true });
          } catch {
            /* ignore cleanup error */
          }
          logger?.info?.(`[ai-history] /h 已生成 interpret 文档：${result.outputPath}（${result.chars} 字符）`);
          notifyStatus('completed', 'success', `interpret 文档已写入：${result.outputPath}（${result.chars} 字符）`);
          return result;
        } catch (error) {
          // 旁挂产物写失败（ERR_HISTORY_SLICES_WRITE_FAILED）：主文档已写入，
          // 只记录并留下错误说明，不把已生成的主文档当成「生成失败」覆盖掉。
          logger?.warn?.(`[ai-history] /h 后台生成失败：${String(error?.message || error)}`);
          try {
            writeFileInterpretationError(prepared, error);
          } catch {
            /* ignore error-file failure */
          }
          notifyStatus('completed', 'error', `ai-history /h 生成失败：${String(error?.message || error)}`);
          return null;
        }
      })();
      pendingFileInterpretations.add(job);
      void job.finally(() => pendingFileInterpretations.delete(job));
      const startedText =
        `已开始后台生成 interpret 文档：${prepared.outputPath}\n` +
        `目标：${prepared.snapshot.target}（${prepared.snapshot.kind === 'directory' ? '目录' : '文件'}）\n` +
        `读取文本文件：${prepared.snapshot.files.length} 个\n` +
        `模型生成通常需要 1–2 分钟；完成后会自动写入该文件并提示「写入完成」，期间可继续操作。\n` +
        `同时会旁挂 ${path.basename(prepared.outputPath)}.slices.json（锚点与引文核验结果）。\n` +
        `若生成失败，会写入 ${prepared.outputPath}.error.txt 并提示「写入失败」（不会覆盖已有的 interpret 文档）。`;
      notifyStatus('started', 'success', startedText);
      return {
        kind: 'success',
        text: startedText,
        sourceEventSeq: undefined,
      };
    }
    const session = invocation?.agent?.session;
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : null;
    // 用户输入只作为可选目标说明；runId 始终使用安全生成值，避免引号/路径导致 runId 不一致。
    const bundle = buildHistoryBundleFromEvents(events, {
      runId: `ai-history-${Date.now()}`,
      text: rawInput,
    });
    const output = await generateHistoryArtifact(bundle, {
      chat: resolveChat(cfg),
      signal: invocation?.signal,
    });
    return {
      kind: 'success',
      text: viewOf(output),
      sourceEventSeq: undefined,
    };
  } catch (e) {
    return {
      kind: 'error',
      text: `ai-history /h 失败：${String(e?.message || e)}`,
    };
  }
}

/** 等待所有后台文件解读任务结束（测试/关机清理用）。 */
export async function waitForPendingFileInterpretations() {
  while (pendingFileInterpretations.size > 0) {
    await Promise.allSettled([...pendingFileInterpretations]);
  }
}

// 供测试/宿主直接调用
export {
  generateHistoryArtifact,
  createCandidatePushService,
  HISTORY_TOOL,
  HISTORY_ADAPTER,
};
