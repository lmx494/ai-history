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

import { createRequire } from 'node:module';

import { generateHistoryArtifact, createCandidatePushService } from './lib/history.js';
import { toLosslessJson } from './lib/contracts.js';
import { createGatewayChat } from './lib/llm.js';
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand';

const require = createRequire(import.meta.url);
const PKG = require('./package.json');
export const name = 'ai-history';
export const version = PKG.version;
export const inject = ['tools'];

const SLOT_ID = 'ai-history';
const SLOT_KIND = 'history';
const CAPABILITIES = ['generate_history_artifact'];

const GATEWAY_KEYS = ['baseUrl', 'apiKeyFile', 'apiKey', 'historyModel', 'historyTimeoutMs'];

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
    },
    async execute(args, exec) {
      const output = await generateHistoryArtifact(args?.bundle, {
        chat: resolveChat(cfg),
        signal: exec?.signal,
      });
      return JSON.stringify(toLosslessJson(output), null, 2);
    },
    render(_args, value, meta) {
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
        const dispose = scoped.commands.register({
          definitionId: CommandDefinitionId('@deepseek-ai/dsh-ai-history'),
          name: 'h',
          description: 'ai-history：触发本轮 run 生成历史实录与学习草稿（HistoryOutput）',
          input: {
            hint: '[<runId 或任意说明文本>]',
            attachments: false,
          },
          handler: async (invocation) => executeHistoryCommand(invocation, cfg),
        });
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

/** 执行 /h 人命令：用本轮上下文生成 ai-history 草稿并返回文本摘要。 */
async function executeHistoryCommand(invocation, cfg) {
  const { rawInput, agent } = invocation ?? {};
  const text = rawInput?.trim() ?? '';
  const runId = text.length > 0 ? text : `ai-history-${Date.now()}`;
  const bundle = {
    runId,
    goal: `ai-history /h 命令触发：${text || '（未填写）'}`,
    checkpoint: { runId, goal: text || '(未填写)' },
    whiteboxDecisionsSummary: [],
    stepResults: [],
    reviewVerdicts: [],
    retrievedEvidence: [],
  };
  try {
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

// 供测试/宿主直接调用
export {
  generateHistoryArtifact,
  createCandidatePushService,
  HISTORY_TOOL,
  HISTORY_ADAPTER,
};
