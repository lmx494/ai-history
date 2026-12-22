/**
 * 从 DSH session 事件日志构造 HistoryRunBundle。
 *
 * 只读取当前会话里真实存在的事件：
 *   - 选最近一个「已结束且有模型步骤」的 turn（若都在进行中则退而取最新有步骤的 turn）；
 *   - 只把 source.kind === 'user' 的 user/message 作为目标兜底，忽略系统/注入上下文；
 *   - step 摘要包含可见 assistant 文本、tool/call 名称与参数摘要、tool/result 输出片段，
 *     不把 reasoning 或系统提示混进实录；
 *   - 不编造 reviewVerdicts / retrievedEvidence，保持为空数组。
 *
 * 用户输入只作为 goal 文本，不再充当 runId（避免路径、引号、长度或特殊字符触发
 * ERR_HISTORY_RUNID_MISMATCH）；runId 始终由调用方生成安全 ID。
 */

const MAX_ASSISTANT_CHARS = 800;
const MAX_ARG_CHARS = 160;
const MAX_TOOL_RESULT_CHARS = 240;
const MAX_STEP_CHARS = 1500;

function truncate(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function eventData(event) {
  return event && typeof event.data === 'object' && event.data !== null ? event.data : event || {};
}

function stringifyArgs(args) {
  if (typeof args === 'string') return args;
  if (args === undefined) return '';
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

/** 去掉 /h 输入首尾空白与引号（成对或单侧，支持 Windows 路径被资源管理器/终端自动加引号的情况）。 */
export function stripOuterQuotes(input) {
  let text = typeof input === 'string' ? input.trim() : '';
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1).trim();
    }
  }
  if (text.startsWith('"') || text.startsWith("'")) text = text.slice(1).trim();
  if (text.endsWith('"') || text.endsWith("'")) text = text.slice(0, -1).trim();
  return text;
}

/**
 * @param {readonly unknown[]} events
 * @param {{ runId?: string, text?: string, now?: number }} [options]
 */
export function buildHistoryBundleFromEvents(events, options = {}) {
  const runId =
    typeof options.runId === 'string' && options.runId.trim().length > 0
      ? options.runId.trim()
      : `ai-history-${options.now ?? Date.now()}`;
  const userText = stripOuterQuotes(typeof options.text === 'string' ? options.text : '');
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error('ERR_HISTORY_NO_RUN: 当前会话还没有可生成实录的模型步骤');
  }

  /** @type {Map<string, any>} */
  const turns = new Map();
  let activeTurn = null;
  let order = 0;
  let activeModel = '';
  let anonymousSteps = 0;

  function ensureTurn(turnNo) {
    const key = turnNo === undefined || turnNo === null ? 'unknown' : String(turnNo);
    let turn = turns.get(key);
    if (!turn) {
      turn = {
        number: turnNo,
        order: order++,
        started: false,
        ended: false,
        endReason: null,
        failureKind: null,
        failureMessage: '',
        userTexts: [],
        steps: [],
        stepMap: new Map(),
      };
      turns.set(key, turn);
    }
    return turn;
  }

  function ensureStep(turn, stepNo) {
    const key = stepNo === undefined || stepNo === null ? `anon-${++anonymousSteps}` : String(stepNo);
    let step = turn.stepMap.get(key);
    if (!step) {
      step = {
        number: stepNo,
        order: order++,
        ended: false,
        interrupted: false,
        hasError: false,
        errorText: '',
        model: activeModel || null,
        assistantTexts: [],
        calls: [],
        results: [],
      };
      turn.stepMap.set(key, step);
      turn.steps.push(step);
    }
    return step;
  }

  function resolveTurn(data) {
    if (typeof data.turn === 'number') return ensureTurn(data.turn);
    if (activeTurn) return activeTurn;
    return ensureTurn(undefined);
  }

  for (const rawEvent of events) {
    if (!rawEvent || typeof rawEvent !== 'object') continue;
    const event = rawEvent;
    const type = event.type;
    const data = eventData(event);

    switch (type) {
      case 'turn/start': {
        const turn = ensureTurn(data.turn);
        turn.started = true;
        activeTurn = turn;
        break;
      }
      case 'turn/end': {
        const turn = ensureTurn(data.turn);
        turn.ended = true;
        turn.endReason = data.reason ?? null;
        const kind =
          typeof data.reason === 'object' && data.reason !== null
            ? data.reason.kind
            : typeof data.reason === 'string'
              ? data.reason
              : '';
        if (kind && kind !== 'completed') {
          turn.failureKind = kind;
          turn.failureMessage =
            typeof data.reason === 'object' && data.reason?.error
              ? String(data.reason.error.message || data.reason.error.code || kind)
              : kind;
        }
        if (activeTurn === turn) activeTurn = null;
        break;
      }
      case 'user/message': {
        const sourceKind = data.source && typeof data.source === 'object' ? data.source.kind : undefined;
        if (sourceKind !== 'user') break;
        const text = messageText(data.content).trim();
        if (!text) break;
        const turn = activeTurn || ensureTurn(undefined);
        turn.userTexts.push(text);
        break;
      }
      case 'request/context': {
        if (typeof data.model === 'string' && data.model.trim()) activeModel = data.model.trim();
        break;
      }
      case 'request/header': {
        const model = data.header?.config?.model ?? data.config?.model;
        if (typeof model === 'string' && model.trim()) activeModel = model.trim();
        break;
      }
      case 'step/start': {
        const turn = resolveTurn(data);
        const step = ensureStep(turn, data.step);
        if (!step.model && activeModel) step.model = activeModel;
        break;
      }
      case 'step/end': {
        const turn = resolveTurn(data);
        const step = ensureStep(turn, data.step);
        step.ended = true;
        break;
      }
      case 'assistant/message': {
        const turn = resolveTurn(data);
        const step = ensureStep(turn, data.step);
        if (!step.model && activeModel) step.model = activeModel;
        const text = messageText(data.message?.content ?? data.content).trim();
        if (text) step.assistantTexts.push(text);
        if (data.interrupted === true) step.interrupted = true;
        break;
      }
      case 'tool/call': {
        const turn = resolveTurn(data);
        const step = ensureStep(turn, data.step);
        const callId = data.callId === undefined || data.callId === null ? '' : String(data.callId);
        step.calls.push({
          callId,
          name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'tool',
          args: stringifyArgs(data.arguments),
        });
        break;
      }
      case 'tool/result': {
        const turn = resolveTurn(data);
        const step = ensureStep(turn, data.step);
        const message = data.message && typeof data.message === 'object' ? data.message : {};
        const isError = message.isError === true || data.isError === true;
        const callId =
          message.toolCallId !== undefined && message.toolCallId !== null
            ? String(message.toolCallId)
            : data.callId !== undefined && data.callId !== null
              ? String(data.callId)
              : '';
        const text = messageText(message.content ?? data.content);
        const errorText =
          isError && typeof data.error === 'object' && data.error
            ? String(data.error.reason || data.error.message || data.error.code || 'tool error')
            : isError
              ? text || 'tool error'
              : '';
        step.results.push({ callId, isError, text, errorText });
        if (isError) {
          step.hasError = true;
          if (!step.errorText) step.errorText = errorText;
        }
        break;
      }
      default:
        break;
    }
  }

  const turnsWithSteps = [...turns.values()].filter((turn) => turn.steps.length > 0);
  if (turnsWithSteps.length === 0) {
    throw new Error('ERR_HISTORY_NO_RUN: 当前会话还没有可生成实录的模型步骤');
  }
  const endedTurns = turnsWithSteps.filter((turn) => turn.ended);
  const chosen = endedTurns.length > 0 ? endedTurns[endedTurns.length - 1] : turnsWithSteps[turnsWithSteps.length - 1];

  const userGoal = chosen.userTexts.map((text) => text.trim()).filter(Boolean).join('\n');
  let goal;
  if (userText) {
    goal = `ai-history /h 命令触发：${userText}`;
  } else if (userGoal.length >= 2) {
    goal = userGoal;
  } else {
    goal = `当前会话第 ${chosen.number ?? '?'} 轮 run 实录`;
  }

  const completedSteps = [];
  const stepResults = chosen.steps.map((step, index) => {
    const stepNumber = step.number === undefined || step.number === null ? index + 1 : step.number;
    const stepId = `turn-${chosen.number ?? '?'}-step-${stepNumber}`;
    completedSteps.push(stepId);

    const lines = [];
    for (const text of step.assistantTexts) {
      lines.push(truncate(text, MAX_ASSISTANT_CHARS));
    }
    for (const call of step.calls) {
      lines.push(`工具调用: ${call.name}(${truncate(call.args, MAX_ARG_CHARS)})`);
      const matched = step.results.find((result) => result.callId && result.callId === call.callId);
      if (matched) {
        const resultText = matched.text.trim() || (matched.isError ? matched.errorText : '(无输出)');
        lines.push(`工具结果 ${call.name}: ${truncate(resultText, MAX_TOOL_RESULT_CHARS)}`);
      }
    }
    const unmatchedResults = step.results.filter(
      (result) => !result.callId || !step.calls.some((call) => call.callId === result.callId),
    );
    for (const result of unmatchedResults) {
      const resultText = result.text.trim() || (result.isError ? result.errorText : '(无输出)');
      lines.push(`工具结果: ${truncate(resultText, MAX_TOOL_RESULT_CHARS)}`);
    }

    const turnFailed = chosen.ended && chosen.failureKind && chosen.failureKind !== 'completed';
    const ok = step.ended && !step.hasError && !step.interrupted && !turnFailed;
    const error =
      (!ok &&
        (step.errorText ||
          (chosen.failureKind === 'error' ? chosen.failureMessage : '') ||
          (step.interrupted ? 'assistant interrupted' : !step.ended ? 'step not ended' : 'turn failed'))) ||
      undefined;

    const result = {
      stepId,
      ok,
      model: step.model || chosen.model || 'unknown',
      summaryText: truncate(lines.join('\n') || '未记录', MAX_STEP_CHARS),
    };
    if (error) result.error = truncate(error, 500);
    return result;
  });

  return {
    runId,
    goal,
    checkpoint: {
      runId,
      goal,
      completedSteps,
      reviewIds: [],
    },
    whiteboxDecisionsSummary: [],
    stepResults,
    reviewVerdicts: [],
    retrievedEvidence: [],
  };
}
