// history 离线测试：node:assert/strict，模型调用全部 mock，零网络。
// 注意：所有异步断言必须 await（记忆教训：异步断言未 await 导致假通过）。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  generateHistoryArtifact,
  parseHistoryOutput,
  buildHistoryPrompt,
  validateHistoryRunBundle,
  collectUsableEvidence,
  createCandidatePushService,
} from '../lib/history.js';
import { validateHistoryOutput } from '../lib/contracts.js';
import { apply, inject as pluginInject, waitForPendingFileInterpretations, readInterpretStatus } from '../index.js';
import { stripOuterQuotes } from '../lib/session-bundle.js';
import {
  prepareFileInterpretation,
  finalizeFileInterpretation,
  parseInterpretInput,
  resolveTaskWorkspace,
  buildTaskSelfReportInstruction,
} from '../lib/file-interpret.js';
import {
  allocateCharBudget,
  countIncomingReferences,
  extractSymbols,
  scoreFiles,
} from '../lib/code-importance.js';
import {
  buildSnapshotIndex,
  extractAnchors,
  extractCitations,
  resolveAnchors,
  verifyCitations,
  verifyDocumentCitations,
} from '../lib/citation-verify.js';
import {
  DEFAULT_DELTA_THRESHOLDS,
  SEMANTIC_MAJOR_MARKER,
  isCoreCodeFile,
  snapshotCoreFingerprint,
  countChangedCoreLines,
  computeAnchorStaleness,
  classifyInterpretDelta,
  decideInterpretOutput,
  patchFilePath,
  listPatchFiles,
  deltaSlicesMeta,
} from '../lib/interpret-delta.js';

let passed = 0;
let failed = 0;
const queue = [];
function t(name, fn) {
  queue.push({ name, fn });
}
async function at(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL ${name}\n  ${e?.stack || e}`);
  }
}

const RUN_ID = 'run-20261217-abc';

const USABLE_EVIDENCE = {
  id: 'ev-1',
  sourceKind: 'pack_mistake',
  title: '异步断言未 await',
  content: '测试辅助函数必须 await 异步断言，否则假通过。',
  source: 'pack:mistake#1',
};

function makeBundle(overrides = {}) {
  return {
    runId: RUN_ID,
    goal: '实现 history 插件',
    checkpoint: {
      runId: RUN_ID,
      goal: '实现 history 插件',
      workspaceRoot: 'C:/x',
      whiteboxSessionId: 'sess-1',
      cursor: 1,
      completedSteps: ['p1'],
      pendingSteps: [],
      upstream: {},
      stepArtifacts: { p1: ['index.js'] },
      reviewIds: ['r-1'],
      accumulatedPromptTokens: 10,
      turnCount: 2,
      updatedAt: '2026-12-17T00:00:00Z',
    },
    whiteboxDecisionsSummary: ['采用契约校验 fail-closed'],
    stepResults: [
      {
        stepId: 'p1',
        ok: true,
        model: 'm',
        summaryText: '完成 history 实现',
        deliverables: [{ path: 'index.js', content: '...', action: 'create' }],
        undefinedClaims: [],
        retrievedEvidenceIds: ['ev-1'],
      },
    ],
    reviewVerdicts: [
      {
        ok: true,
        reviewId: 'r-1',
        verdict: 'approve',
        pass: true,
        critique: '',
        quality: '',
        summary: '通过',
        findings: [
          { id: 'F1', severity: 'low', file: 'index.js', line: '10', msg: '补充注释', hint: '', evidence: '' },
        ],
      },
    ],
    retrievedEvidence: [USABLE_EVIDENCE],
    ...overrides,
  };
}

function makeCard(overrides = {}) {
  return {
    type: 'mistake',
    title: '异步断言必须 await',
    content: '测试辅助函数必须 await 异步断言，否则假通过。',
    evidence: '测试辅助函数必须 await 异步断言',
    source: 'pack:mistake#1',
    origin: 'ai_history',
    human_reviewed: false,
    status: 'candidate',
    ...overrides,
  };
}

function makeOutput(overrides = {}) {
  return {
    runId: RUN_ID,
    overallGuideMd: '## 交付说明\n完成 history 插件实现并通过离线测试。',
    historyMd:
      '# Run 实录：' +
      RUN_ID +
      '\n## 一句话结论\n已完成实现。\n## 分步实录\n- p1 完成实现。\n## 审查结论\napprove。\n## 证据与来源\npack:mistake#1\n## 遗留问题\n无。',
    summary: '完成 history 插件实现',
    memoryCandidates: [makeCard()],
    humanReviewed: false,
    ...overrides,
  };
}

function mockChat(text) {
  return async () => (typeof text === 'string' ? text : JSON.stringify(text));
}

// ---------- 1. 合法 bundle → 合法输出 ----------
t('合法 HistoryRunBundle 生成合法 HistoryOutput', async () => {
  const promptSeen = [];
  const bundle = makeBundle();
  const out = await generateHistoryArtifact(bundle, {
    chat: async (prompt) => {
      promptSeen.push(prompt);
      return JSON.stringify(makeOutput());
    },
  });
  assert.equal(out.runId, RUN_ID);
  assert.equal(out.humanReviewed, false);
  assert.equal(out.memoryCandidates.length, 1);
  assert.equal(out.memoryCandidates[0].origin, 'ai_history');
  assert.equal(out.memoryCandidates[0].human_reviewed, false);
  assert.equal(out.memoryCandidates[0].status, 'candidate');
  assert.equal(typeof out.historyMd, 'string');
  assert.match(out.historyMd, /分步实录/);
  const checked = validateHistoryOutput(out);
  assert.equal(checked.ok, true);
  assert.equal(promptSeen.length, 1);
  assert.match(promptSeen[0], /只允许基于/);
  assert.match(promptSeen[0], /pack:mistake#1/);
});

t('严格 JSON：带 markdown 围栏被拒', async () => {
  await assert.rejects(
    async () =>
      generateHistoryArtifact(makeBundle(), {
        chat: async () => '```json\n' + JSON.stringify(makeOutput()) + '\n```',
      }),
    /ERR_HISTORY_PARSE/,
  );
});

t('严格 JSON：夹杂前后文本被拒', async () => {
  await assert.rejects(
    async () =>
      generateHistoryArtifact(makeBundle(), {
        chat: async () => '说明：' + JSON.stringify(makeOutput()) + ' 以上。',
      }),
    /ERR_HISTORY_PARSE/,
  );
});

// ---------- 2. humanReviewed / human_reviewed 被拒 ----------
t('HistoryOutput 外层 humanReviewed:true 被拒', async () => {
  const out = makeOutput({ humanReviewed: true });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_VALIDATION/,
  );
});

t('知识卡 human_reviewed:true 被拒', async () => {
  const out = makeOutput({ memoryCandidates: [makeCard({ human_reviewed: true })] });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_VALIDATION/,
  );
});

t('知识卡 status 非 candidate 被拒', async () => {
  const out = makeOutput({ memoryCandidates: [makeCard({ status: 'published' })] });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_VALIDATION/,
  );
});

// ---------- 3. 占位来源被拒 ----------
t('占位来源 TBD 被契约校验拒绝', async () => {
  const out = makeOutput({ memoryCandidates: [makeCard({ source: 'TBD' })] });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_VALIDATION/,
  );
});

t('占位来源“待定”被契约校验拒绝', async () => {
  const out = makeOutput({ memoryCandidates: [makeCard({ source: '待定' })] });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_VALIDATION/,
  );
});

t('buildHistoryPrompt 不把占位来源证据放入提示词', async () => {
  const bundle = makeBundle({
    retrievedEvidence: [{ ...USABLE_EVIDENCE, source: 'TBD' }],
  });
  const prompt = buildHistoryPrompt(bundle);
  assert.ok(!prompt.includes('source=TBD'));
  assert.match(prompt, /没有带有效非占位来源的检索证据/);
  assert.equal(collectUsableEvidence(bundle).length, 0);
});

// ---------- 4. 缺字段卡片被拒 ----------
t('缺 title/content/evidence/source 的卡片被拒', async () => {
  for (const field of ['title', 'content', 'evidence', 'source']) {
    const card = makeCard();
    delete card[field];
    const out = makeOutput({ memoryCandidates: [card] });
    await assert.rejects(
      async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
      /ERR_HISTORY_VALIDATION/,
      `缺 ${field} 应被拒绝`,
    );
  }
});

// ---------- 5. packDraft 校验 ----------
t('packDraft 缺字段被拒', async () => {
  const packDraft = {
    packName: 'learn-pack',
    domains: ['code'],
    partsCount: 1,
    manualDrafts: [{ partId: 'p1', entriesMarkdown: '## 条目\n内容' }],
  };
  let out = makeOutput({ packDraft });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_VALIDATION/,
  );
  // 合法 packDraft 应通过
  out = makeOutput({ packDraft: { ...packDraft, catalogYamlDraft: 'pack: learn-pack\n' } });
  const ok = await generateHistoryArtifact(makeBundle(), { chat: mockChat(out) });
  assert.equal(ok.packDraft.packName, 'learn-pack');
});

t('packDraft 非法 partsCount（小数/负数）被拒', async () => {
  for (const partsCount of [1.5, -1]) {
    const out = makeOutput({
      packDraft: {
        packName: 'learn-pack',
        domains: ['code'],
        partsCount,
        catalogYamlDraft: 'pack: learn-pack\n',
        manualDrafts: [{ partId: 'p1', entriesMarkdown: '## 条目\n内容' }],
      },
    });
    await assert.rejects(
      async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
      /ERR_HISTORY_VALIDATION/,
      `partsCount=${partsCount} 应被拒绝`,
    );
  }
});

// ---------- 6. 无来源证据不生成候选 ----------
t('无可用来源证据时返回候选卡被拒（不生成候选）', async () => {
  const bundle = makeBundle({
    retrievedEvidence: [{ ...USABLE_EVIDENCE, source: 'TBD' }],
    reviewVerdicts: [],
  });
  // 模型仍返回了候选卡 → fail-closed
  await assert.rejects(
    async () => generateHistoryArtifact(bundle, { chat: mockChat(makeOutput()) }),
    /ERR_HISTORY_NO_SOURCE_CANDIDATE/,
  );
  // 模型按提示返回空候选 → 通过
  const out = await generateHistoryArtifact(bundle, {
    chat: mockChat(makeOutput({ memoryCandidates: [] })),
  });
  assert.equal(out.memoryCandidates.length, 0);
});

t('不可溯源候选：伪造 source 被拒（即使 evidence 合法）', async () => {
  const out = makeOutput({
    memoryCandidates: [makeCard({ source: 'fabricated:xyz', evidence: '测试辅助函数必须 await 异步断言' })],
  });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_UNTRACEABLE_CANDIDATE/,
  );
});

t('不可溯源候选：source 合法但 evidence 非原文片段被拒', async () => {
  const out = makeOutput({
    memoryCandidates: [makeCard({ source: 'pack:mistake#1', evidence: '编造的引用' })],
  });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_UNTRACEABLE_CANDIDATE/,
  );
});

t('审查 finding 作为来源可被追溯（review:r-1#F1）', async () => {
  const out = makeOutput({
    memoryCandidates: [
      makeCard({ source: 'review:r-1#F1', evidence: '补充注释', origin: 'ai_history' }),
    ],
  });
  const ok = await generateHistoryArtifact(makeBundle(), { chat: mockChat(out) });
  assert.equal(ok.memoryCandidates[0].source, 'review:r-1#F1');
});

// ---------- 7. fail-closed ----------
t('模型返回非 JSON 时 fail-closed', async () => {
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: async () => '这不是 JSON' }),
    /ERR_HISTORY_PARSE/,
  );
});

t('模型返回非法结构时 fail-closed', async () => {
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat({ foo: 'bar' }) }),
    /ERR_HISTORY_VALIDATION/,
  );
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat([]) }),
    /ERR_HISTORY_VALIDATION/,
  );
});

t('输出 runId 与输入不一致被拒', async () => {
  const out = makeOutput({ runId: 'run-other' });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_RUNID_MISMATCH/,
  );
});

t('缺 historyMd 或过短被契约校验拒绝', async () => {
  const noHistory = makeOutput();
  delete noHistory.historyMd;
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(noHistory) }),
    /ERR_HISTORY_VALIDATION/,
  );
  await assert.rejects(
    async () =>
      generateHistoryArtifact(makeBundle(), { chat: mockChat(makeOutput({ historyMd: '太短' })) }),
    /ERR_HISTORY_VALIDATION/,
  );
});

t('知识卡 origin 非 ai_history 被拒', async () => {
  const out = makeOutput({ memoryCandidates: [makeCard({ origin: 'ai_review' })] });
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: mockChat(out) }),
    /ERR_HISTORY_ORIGIN/,
  );
});

t('模型返回空内容时 fail-closed', async () => {
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle(), { chat: async () => '   ' }),
    /ERR_HISTORY_EMPTY_COMPLETION/,
  );
});

t('缺 deps.chat 时 fail-closed', async () => {
  await assert.rejects(async () => generateHistoryArtifact(makeBundle(), {}), /ERR_HISTORY_NO_CHAT/);
});

t('非法 bundle（缺 runId/stepResults）被拒', async () => {
  await assert.rejects(async () => validateHistoryRunBundle({ goal: 'x' }), /ERR_HISTORY_INVALID_BUNDLE/);
  await assert.rejects(
    async () => generateHistoryArtifact(makeBundle({ stepResults: null }), { chat: mockChat(makeOutput()) }),
    /ERR_HISTORY_INVALID_BUNDLE/,
  );
  assert.throws(() => parseHistoryOutput('{}', ''), /ERR_HISTORY_INVALID_RUN_ID/);
});

// ---------- 7.5 chat 返回对象 / runId 一致性 / 提示词口径 ----------
t('chat 直接返回 HistoryOutput 对象时按 JSON 校验通过', async () => {
  const out = await generateHistoryArtifact(makeBundle(), {
    chat: async () => makeOutput(),
  });
  assert.equal(out.runId, RUN_ID);
  assert.equal(out.memoryCandidates.length, 1);
});

t('bundle.runId 与 checkpoint.runId 不一致被拒', async () => {
  const bundle = makeBundle();
  bundle.checkpoint = { ...bundle.checkpoint, runId: 'run-other-checkpoint' };
  await assert.rejects(
    async () => generateHistoryArtifact(bundle, { chat: mockChat(makeOutput()) }),
    /ERR_HISTORY_INVALID_BUNDLE/,
  );
});

t('占位 msg 的审查 finding 不进提示词', async () => {
  const bundle = makeBundle({
    reviewVerdicts: [
      {
        reviewId: 'r-1',
        verdict: 'approve',
        findings: [
          { id: 'F1', severity: 'low', msg: '待定', hint: '' },
          { id: 'F2', severity: 'low', msg: '正常 finding', hint: '' },
        ],
      },
    ],
  });
  const prompt = buildHistoryPrompt(bundle);
  assert.ok(!prompt.includes('msg=待定'));
  assert.ok(prompt.includes('msg=正常 finding'));
});

t('finding 的 evidence 字段不作为可引用原文', async () => {
  // finding 只有 evidence、msg 是占位 → 源集合为空 → 有候选卡必被拒
  const bundle = makeBundle({
    retrievedEvidence: [],
    reviewVerdicts: [
      {
        reviewId: 'r-1',
        verdict: 'approve',
        findings: [{ id: 'F1', severity: 'low', msg: 'TBD', evidence: '这段证据模型从未在 prompt 中见过' }],
      },
    ],
  });
  await assert.rejects(
    async () =>
      generateHistoryArtifact(bundle, {
        chat: mockChat(
          makeOutput({
            memoryCandidates: [
              makeCard({ source: 'review:r-1#F1', evidence: '这段证据模型从未在 prompt 中见过' }),
            ],
          }),
        ),
      }),
    /ERR_HISTORY_NO_SOURCE_CANDIDATE|ERR_HISTORY_UNTRACEABLE_CANDIDATE/,
  );
});

// ---------- 8. guarded sink 去重 ----------
t('候选写回经 guarded sink 校验与去重', async () => {
  const savedPayloads = [];
  const svc = createCandidatePushService({
    async pushCandidates(runId, payloads) {
      savedPayloads.push(...payloads);
      return { saved: payloads.length };
    },
  });
  const draft = makeCard({ id: 'cand-1', reviewId: 'r-1', findingId: 'F1' });
  const first = await svc.pushCandidates(RUN_ID, [draft]);
  assert.equal(first.saved, 1);
  assert.equal(first.deduped, 0);
  const second = await svc.pushCandidates(RUN_ID, [draft]);
  assert.equal(second.saved, 0);
  assert.equal(second.deduped, 1);
  assert.equal(savedPayloads.length, 1);
  await assert.rejects(
    async () => svc.pushCandidates(RUN_ID, [makeCard({ human_reviewed: true })]),
    /ERR_CANDIDATE_REJECTED/,
  );
  assert.equal(savedPayloads.length, 1);
});

// ---------- 9. 插件入口：工具 + workflowBus history 注册 ----------
t('apply 注册 ai_history 工具，并 fail-open 注册 history 槽位', async () => {
  const tools = [];
  const registrations = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {
          const i = tools.indexOf(tool);
          if (i >= 0) tools.splice(i, 1);
        };
      },
    },
    effect(fn) {
      const d = fn();
      return () => {
        try {
          d?.();
        } catch {
          /* ignore */
        }
      };
    },
    inject(deps, cb) {
      if (!deps.includes('workflowBus')) return;
      cb({
        effect: (fn) => fn(),
        workflowBus: {
          register(manifest, adapter) {
            registrations.push({ manifest, adapter });
          },
          unregister(id) {
            const i = registrations.findIndex((r) => r.manifest.id === id);
            if (i >= 0) registrations.splice(i, 1);
          },
        },
        logger: ctx.logger,
      });
    },
  };

  apply(ctx, { enabled: true, chat: async () => JSON.stringify(makeOutput()) });

  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'ai_history');
  assert.equal(registrations.length, 1);
  const { manifest, adapter } = registrations[0];
  assert.equal(manifest.id, 'ai-history');
  assert.equal(manifest.slot, 'history');
  assert.equal(manifest.standaloneCapable, true);
  assert.deepEqual(manifest.capabilities, ['generate_history_artifact']);
  assert.equal(typeof adapter.generateHistoryArtifact, 'function');

  const viaAdapter = await adapter.generateHistoryArtifact(makeBundle());
  assert.equal(viaAdapter.runId, RUN_ID);
  assert.equal(validateHistoryOutput(viaAdapter).ok, true);

  const toolText = await tools[0].execute({ bundle: makeBundle() }, {});
  const parsed = JSON.parse(toolText);
  assert.equal(parsed.runId, RUN_ID);
  assert.equal(parsed.memoryCandidates[0].human_reviewed, false);
});

// ---------- 9.5 /h 人命令注册与处理 ----------
function makeCommandCtx(chat) {
  const registrations = [];
  const eventHandlers = [];
  const routes = [];
  const ctx = {
    logger: { warn() {}, info() {} },
    on(event, fn) {
      if (event === 'session/event') eventHandlers.push(fn);
    },
    webServer: {
      register(def, desc) {
        routes.push({ def, desc });
        return () => {};
      },
    },
    tools: {
      register() {
        return () => {};
      },
    },
    effect(fn) {
      const d = fn();
      return () => d?.();
    },
    inject(deps, cb) {
      if (!deps.includes('commands')) return;
      cb({
        effect: (fn) => fn(),
        commands: {
          register(def) {
            registrations.push(def);
            return () => {};
          },
        },
        logger: ctx.logger,
      });
    },
  };
  apply(ctx, { enabled: true, chat });
  const def = registrations[0];
  if (def) {
    // 测试用：模拟宿主 session/event 广播（turn/end 等）
    def._sessionEvent = (session, event) => {
      for (const h of eventHandlers) h(session, event);
    };
    def._routes = routes;
  }
  return def;
}

function makeSessionEvents({ userText = '实现功能', assistantText = '已完成功能', turn = 1, ended = true } = {}) {
  const events = [
    { type: 'turn/start', data: { turn } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '系统提示应忽略' }] } },
    { type: 'step/start', data: { turn, step: 1 } },
    { type: 'request/context', data: { provider: 'op', model: 'test-model' } },
    { type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] } } },
    {
      type: 'tool/call',
      data: { turn, step: 1, callId: 'call-1', name: 'read', arguments: '{"file_path":"index.js"}' },
    },
    {
      type: 'tool/result',
      data: { turn, step: 1, message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: '文件内容片段' }] } },
    },
    { type: 'step/end', data: { turn, step: 1 } },
  ];
  if (ended) events.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  return events;
}

function makeChat(extractRunId) {
  let prompt = '';
  const chat = async (p) => {
    prompt = p;
    const runId = extractRunId(p);
    return JSON.stringify(
      makeOutput({
        runId,
        historyMd: `# Run 实录：${runId}\n## 一句话结论\n完成测试。\n## 分步实录\n- 测试步骤完成。\n## 审查结论\n无。\n## 证据与来源\n无。\n## 遗留问题\n无。`,
        memoryCandidates: [],
      }),
    );
  };
  return { chat, getPrompt: () => prompt };
}

t('apply 注册 /h 带路径输入命令（路径文件解读，fail-open，commands 可用时）', async () => {
  const def = makeCommandCtx(async () => JSON.stringify(makeOutput()));

  assert.equal(def.name, 'h');
  // /h 需要接收文件/目录路径，必须声明 input：客户端输入 /h 空格 后进入命令标签，
  // 输入路径再按回车执行；不声明 input 时带路径的 /h 会被当普通消息发给模型。
  assert.equal(def.input?.attachments, false);
  assert.match(def.input?.hint || '', /路径/);
  assert.match(def.input?.hint || '', /回车/);
  assert.match(def.description, /interpret/);
  assert.equal(typeof def.handler, 'function');
});

t('/h 裸命令：读取当前会话最近已结束轮次的步骤生成实录', async () => {
  const mock = makeChat((p) => p.match(/^- runId: (.+)$/m)?.[1]?.trim());
  const def = makeCommandCtx(mock.chat);
  const events = [
    ...makeSessionEvents({ userText: '旧步骤目标', assistantText: '旧步骤已完成', turn: 1, ended: true }),
    ...makeSessionEvents({ userText: '未结束目标', assistantText: '未结束步骤内容', turn: 2, ended: false }),
  ];
  const result = await def.handler({
    rawInput: '',
    signal: { aborted: false },
    agent: { session: { snapshotEvents: () => events } },
  });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /runId: ai-history-/);
  assert.match(result.text, /summary:/);
  assert.match(mock.getPrompt(), /旧步骤目标/);
  assert.match(mock.getPrompt(), /旧步骤已完成/);
  assert.match(mock.getPrompt(), /工具调用.*read/);
  assert.doesNotMatch(mock.getPrompt(), /未结束步骤内容/);
  assert.doesNotMatch(mock.getPrompt(), /系统提示应忽略/);
});

t('stripOuterQuotes 兼容单侧尾部引号（用户从终端/资源管理器粘贴路径）', async () => {
  assert.equal(stripOuterQuotes(' "C:\\tmp\\a.js" '), 'C:\\tmp\\a.js');
  assert.equal(stripOuterQuotes('C:\\tmp\\a.js"'), 'C:\\tmp\\a.js');
  assert.equal(stripOuterQuotes('"C:\\tmp\\a.js'), 'C:\\tmp\\a.js');
  assert.equal(stripOuterQuotes(" C:\\tmp\\a.js' "), 'C:\\tmp\\a.js');
});

t('/h 带引号文件路径：读取目标文件并生成同名解读 md 文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-test-'));
  try {
    const target = path.join(dir, 'demo.js');
    const source = 'export function hello(name) {\n  return `hello ${name}`;\n}\n';
    fs.writeFileSync(target, source, 'utf8');
    let seenPrompt = '';
    const def = makeCommandCtx(async (prompt) => {
      seenPrompt = prompt;
      return '# demo.js interpret\n\n## 概览\n这是一个演示脚本，导出 hello 函数用于生成问候语。\n\n## 关键逻辑\nhello 接收 name 并返回拼接后的问候文本。\n';
    });

    const result = await def.handler({
      rawInput: ` "${target}" `,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });

    const outputPath = `${target}.interpret.md`;
    assert.equal(result.kind, 'success');
    assert.match(result.text, /已开始后台生成 interpret 文档/);
    assert.ok(result.text.includes(outputPath));
    await waitForPendingFileInterpretations();
    assert.equal(fs.existsSync(outputPath), true);
    const doc = fs.readFileSync(outputPath, 'utf8');
    assert.match(doc, /demo\.js interpret/);
    assert.match(doc, /hello/);
    assert.match(seenPrompt, /export function hello/);
    assert.match(seenPrompt, /demo\.js/);
    // 路径解读走文件解读提示词，不是 run 实录提示词
    assert.doesNotMatch(seenPrompt, /HistoryOutput/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 文件路径：命令立即返回，模型生成在后台完成后落盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-bg-'));
  try {
    const target = path.join(dir, 'slow.js');
    fs.writeFileSync(target, 'export const x = 1;\n', 'utf8');
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let started = false;
    const def = makeCommandCtx(async () => {
      started = true;
      await gate;
      return '# slow.js interpret\n\n## 概览\nslow.js 导出常量 x，用于测试后台生成不阻塞命令返回。\n';
    });
    const before = Date.now();
    const result = await def.handler({
      rawInput: target,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    assert.equal(result.kind, 'success');
    assert.match(result.text, /已开始后台生成 interpret 文档/);
    assert.ok(Date.now() - before < 1000, 'handler 不应等待模型生成');
    const outputPath = `${target}.interpret.md`;
    assert.equal(fs.existsSync(outputPath), false);
    assert.equal(started, true);
    release();
    await waitForPendingFileInterpretations();
    assert.equal(fs.existsSync(outputPath), true);
    assert.match(fs.readFileSync(outputPath, 'utf8'), /slow\.js interpret/);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 文件路径：后台生成失败写 error.txt，不覆盖已有解读', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-bgerr-'));
  try {
    const target = path.join(dir, 'broken.js');
    fs.writeFileSync(target, 'export const y = 2;\n', 'utf8');
    const outputPath = `${target}.interpret.md`;
    fs.writeFileSync(outputPath, '已有的有效解读内容\n', 'utf8');
    const def = makeCommandCtx(async () => {
      throw new Error('network down');
    });
    const result = await def.handler({
      rawInput: target,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    assert.equal(result.kind, 'success');
    assert.match(result.text, /已开始后台生成 interpret 文档/);
    await waitForPendingFileInterpretations();
    assert.equal(fs.readFileSync(outputPath, 'utf8'), '已有的有效解读内容\n');
    const err = fs.readFileSync(`${outputPath}.error.txt`, 'utf8');
    assert.match(err, /生成失败/);
    assert.match(err, /network down/);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录路径：生成目录解读文件并跳过 node_modules 与二进制文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-dir-'));
  try {
    const project = path.join(dir, 'demo-project');
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.mkdirSync(path.join(project, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(project, 'README.md'), '# Demo Project\n', 'utf8');
    fs.writeFileSync(path.join(project, 'src', 'index.js'), 'export const answer = 42;\n', 'utf8');
    fs.writeFileSync(path.join(project, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n', 'utf8');
    fs.writeFileSync(path.join(project, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
    // 已有生成物（旧版 .解读.md 与新版 .interpret.md）不得被再次读入提示词
    fs.writeFileSync(path.join(project, 'demo-project.解读.md'), '# 旧版生成物\n', 'utf8');
    fs.writeFileSync(path.join(project, 'demo-project.interpret.md'), '# 旧版 interpret 生成物\n', 'utf8');

    let seenPrompt = '';
    const def = makeCommandCtx(async (prompt) => {
      seenPrompt = prompt;
      return '# demo-project interpret\n\n## 概览\n这是一个演示项目，包含 README 与 src/index.js。\n\n## 结构与职责\n- README.md 说明项目用途\n- src/index.js 导出 answer 常量\n';
    });

    const result = await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });

    const outputPath = path.join(project, 'demo-project.interpret.md');
    assert.equal(result.kind, 'success');
    assert.ok(result.text.includes(outputPath));
    assert.match(result.text, /已开始后台生成 interpret 文档/);
    await waitForPendingFileInterpretations();
    assert.equal(fs.existsSync(outputPath), true);
    assert.match(fs.readFileSync(outputPath, 'utf8'), /demo-project interpret/);
    assert.match(seenPrompt, /README\.md/);
    assert.match(seenPrompt, /export const answer = 42/);
    assert.doesNotMatch(seenPrompt, /module\.exports = 1/);
    assert.doesNotMatch(seenPrompt, /blob\.bin/);
    assert.doesNotMatch(seenPrompt, /旧版生成物/);
    assert.doesNotMatch(seenPrompt, /旧版 interpret 生成物/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 路径不存在：返回明确错误且不调用模型', async () => {
  let chatCalls = 0;
  const def = makeCommandCtx(async () => {
    chatCalls++;
    return '# should not happen\n';
  });
  const missing = path.join(os.tmpdir(), `ai-history-missing-${Date.now()}`);
  const result = await def.handler({
    rawInput: `"${missing}"`,
    signal: { aborted: false },
    agent: { session: { snapshotEvents: () => [] } },
  });
  assert.equal(result.kind, 'error');
  assert.match(result.text, /路径不存在/);
  assert.equal(chatCalls, 0);
});

// ---------- 深度代码解读：重要性分配 / 锚点 / 引文核验 ----------

t('code-importance: 入口文件与被引用文件分数高于文档类文件', () => {
  const candidates = [
    { rel: 'index.js', size: 30_000 },
    { rel: 'lib/core.js', size: 12_000 },
    { rel: 'README.md', size: 4_000 },
    { rel: 'scripts/deploy.md', size: 2_000 },
  ];
  const incoming = new Map([['lib/core.js', 3]]);
  const scores = scoreFiles(candidates, incoming);
  assert.ok(scores.get('index.js') > scores.get('README.md'), '入口文件应高于文档');
  assert.ok(scores.get('lib/core.js') > scores.get('README.md'), '被引用文件应高于文档');
  assert.ok(scores.get('README.md') > scores.get('scripts/deploy.md'), '浅层文档应高于深层文档');
});

t('code-importance: 字符预算按重要性分配，核心文件不被 8k 一刀切截断', () => {
  const candidates = [
    { rel: 'index.js', size: 40_000 },
    { rel: 'lib/small.js', size: 2_000 },
  ];
  const scores = scoreFiles(candidates, new Map());
  const budgets = allocateCharBudget(candidates, scores, 120_000);
  assert.ok(budgets.get('index.js') > 8_000, `index.js 预算应超过旧的 8k 上限，实际 ${budgets.get('index.js')}`);
  assert.ok(budgets.get('lib/small.js') >= 2_000, '小文件应被完整读完');
});

t('code-importance: 中游核心大文件被优先补满读全，不被递减份额截成半截（回归）', () => {
  // 模拟真实仓库形态：头部几个大文件 + 排在中游的核心模块 + 一堆大文档/测试
  const candidates = [
    { rel: 'index.js', size: 16_000 },
    { rel: 'lib/a.js', size: 20_000 },
    { rel: 'lib/b.js', size: 20_000 },
    { rel: 'lib/core-mid.js', size: 30_000 },
    { rel: 'lib/next.js', size: 20_000 },
    ...Array.from({ length: 8 }, (_, i) => ({ rel: `docs/d${i}.md`, size: 20_000 })),
  ];
  const scores = scoreFiles(candidates, new Map());
  const budgets = allocateCharBudget(candidates, scores, 150_000);
  // 前 5 个代码文件总分 106k，远低于 150k 总预算：必须全部完整读入，而文档只拿保底
  assert.equal(budgets.get('lib/core-mid.js'), 30_000);
  assert.equal(budgets.get('lib/next.js'), 20_000);
  assert.equal(budgets.get('docs/d7.md'), 1_200);
});

t('code-importance: 预算按真实字符长度 charLength 分配，中文大文件不虚报字节预算挤截 client.js（回归）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-charlen-'));
  try {
    const project = path.join(dir, 'proj');
    fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
    // 5 个中文注释很多的文件：字节数约为字符数的 1.6 倍（5 个字节数合计 > 150k，但真实字符数合计约 115k）
    for (let i = 0; i < 5; i++) {
      const line = `export const v${i} = '这是一段中文说明文字用来拉大字节的体积同时保持字符长度适中';\n`;
      const text = line.repeat(Math.ceil(23_000 / line.length));
      const f = path.join(project, 'lib', `mod${i}.js`);
      fs.writeFileSync(f, text, 'utf8');
      assert.ok(fs.statSync(f).size > 32_000, `mod${i}.js 字节数应明显大于字符数`);
    }
    // 排在后面的小入口文件 client.js：完整长度约 8k 字符，必须 100% 读全不被截断
    const body = 'export function helper(x) { return x + 1; }\n'.repeat(170);
    const clientFull = `${body}\nexport function apply(ctx) {\n  ctx.on('command/executed', () => {});\n  // TAIL_MARKER_APPLY_COMPLETE\n}\n`;
    fs.writeFileSync(path.join(project, 'client.js'), clientFull, 'utf8');

    const prepared = prepareFileInterpretation(project, dir);
    const clientSnap = prepared.snapshot.files.find((f) => f.relative === 'client.js');
    assert.ok(clientSnap, 'client.js 应入选快照');
    assert.equal(clientSnap.truncated, false, 'client.js 不应被字节预算虚报挤成截断');
    assert.ok(clientSnap.content.includes('TAIL_MARKER_APPLY_COMPLETE'), 'client.js 尾部 apply 代码应完整可见');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('citation-verify: 模型自带 @行号的锚点用索引真值整体覆盖（不出现双 @ 或盲信错行号）', async () => {
  const cv = await import('../lib/citation-verify.js');
  const files = [{
    relative: 'lib/history.js',
    content: 'x\n'.repeat(500),
    totalLines: 500,
    symbols: [{ symbol: 'generateHistoryArtifact', line: 423 }],
  }];
  const out = cv.verifyDocumentCitations('见 `lib/history.js#generateHistoryArtifact@999` 与 `lib/history.js#generateHistoryArtifact`。', files);
  assert.ok(out.text.includes('`lib/history.js#generateHistoryArtifact@423` 与 `lib/history.js#generateHistoryArtifact@423`'), `实际输出：${out.text}`);
  assert.ok(!out.text.includes('@999') && !out.text.includes('@@') && !/@\d+@/.test(out.text), `未整体替换旧行号：${out.text}`);
  assert.equal(out.stats.anchorsResolved, 2);
});

t('citation-verify: 反引号内举例（如 `a.com:80`）不走兜底误报，但真实未知引用与白名单核验不受影响', async () => {
  const cv = await import('../lib/citation-verify.js');
  const files = [{ relative: 'a.js', content: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n'), totalLines: 20, symbols: [] }];
  const doc = [
    '说明：避免把普通文本里的 `a.com:80` 当引用。',
    '真正未知文件 other.js:12 仍应标出。',
    '快照内越界引用 `a.js:999` 也仍应标出。',
  ].join('\n');
  const out = cv.verifyDocumentCitations(doc, files);
  assert.ok(out.text.includes('`a.com:80`'), `反引号内举例被改写：${out.text}`);
  assert.ok(!out.text.includes('a.com:80 [未核验]'), '反引号内举例被误标 [未核验]');
  assert.ok(out.text.includes('other.js:12 [未核验]'), `反引号外未知引用漏标：${out.text}`);
  assert.ok(out.text.includes('a.js:999 [未核验]'), `白名单内越界引用漏标：${out.text}`);
  assert.equal(out.stats.verified, 0);
  assert.equal(out.stats.unverified, 2);
});

t('/h 目录：排除上一轮生成的 .slices.json 与 .workbuddy-ai，不喂给模型当源码', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-noslices-'));
  try {
    const project = path.join(dir, 'clean-proj');
    fs.mkdirSync(path.join(project, '.workbuddy-ai'), { recursive: true });
    fs.writeFileSync(path.join(project, 'index.js'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(project, `${project.split(/[\\/]/).pop()}.interpret.md`), '# old\n', 'utf8');
    fs.writeFileSync(path.join(project, `${project.split(/[\\/]/).pop()}.interpret.md.slices.json`), '{"secretOldSlices":true}', 'utf8');
    fs.writeFileSync(path.join(project, 'other.interpret.md.slices.json'), '{"otherOldSlices":true}', 'utf8');
    fs.writeFileSync(path.join(project, '.workbuddy-ai', 'note.md'), 'private agent scratchpad\n', 'utf8');

    let seenPrompt = '';
    const def = makeCommandCtx(async (prompt) => {
      seenPrompt = prompt;
      return '# clean-proj interpret\n\n## 步骤\n读取 index.js。\n';
    });
    const result = await def.handler({ rawInput: project, agent: { session: { snapshotEvents: () => [] } } });
    assert.equal(result.kind, 'success');
    await waitForPendingFileInterpretations();
    assert.doesNotMatch(seenPrompt, /secretOldSlices/);
    assert.doesNotMatch(seenPrompt, /otherOldSlices/);
    assert.doesNotMatch(seenPrompt, /private agent scratchpad/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('code-importance: extractSymbols 提取函数与类锚点', () => {
  const src = [
    'export function hello(name) {',
    '  return name;',
    '}',
    'export class Widget {',
    '}',
    'export const VALUE = 42;',
  ].join('\n');
  const syms = extractSymbols(src);
  const names = syms.map((s) => s.symbol);
  assert.ok(names.includes('hello'));
  assert.ok(names.includes('Widget'));
  assert.ok(names.includes('VALUE'));
  assert.equal(syms.find((s) => s.symbol === 'hello').line, 1);
});

t('code-importance: countIncomingReferences 统计 import 引用次数', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-inc-'));
  try {
    fs.writeFileSync(path.join(dir, 'core.js'), 'export const core = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'a.js'), "import { core } from './core.js';\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'b.js'), "const core = require('./core.js');\n", 'utf8');
    const incoming = countIncomingReferences(dir, ['core.js', 'a.js', 'b.js']);
    assert.equal(incoming.get('core.js'), 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('citation-verify: 抽取 file:line 引用并识别行号越界', () => {
  const doc = '见 lib/a.js:10-20 与 lib/b.js:5，以及 lib/a.js:99999。';
  const entries = [
    { relative: 'lib/a.js', content: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n'), symbols: [] },
    { relative: 'lib/b.js', content: 'x\ny\nz\nw\nv\nu', symbols: [] },
  ];
  const index = buildSnapshotIndex(entries);
  const citations = extractCitations(doc, index);
  assert.equal(citations.length, 3);
  assert.equal(citations[0].file, 'lib/a.js');
  assert.equal(citations[0].start, 10);
  assert.equal(citations[0].end, 20);
  const res = verifyCitations(doc, index);
  assert.equal(res.verified, 2);
  assert.equal(res.unverified, 1);
  assert.match(res.citations[2].note, /超出文件总行数/);
});

t('citation-verify: 锚点 file#symbol 解析回行号', () => {
  const entries = [
    {
      relative: 'lib/a.js',
      content: 'export function alpha() {\n  return 1;\n}\n',
      symbols: [{ symbol: 'alpha', line: 1 }],
    },
  ];
  const doc = '核心函数是 `lib/a.js#alpha`。';
  const anchors = extractAnchors(doc, buildSnapshotIndex(entries));
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].symbol, 'alpha');
  const resolved = resolveAnchors(doc, buildSnapshotIndex(entries));
  assert.equal(resolved.resolved.length, 1);
  assert.equal(resolved.resolved[0].line, 1);
  assert.match(resolved.text, /lib\/a\.js#alpha@1/);
});

t('citation-verify: 无法解析的锚点被记录为 unresolved 且不伪造行号', () => {
  const entries = [{ relative: 'lib/a.js', content: 'x\n', symbols: [] }];
  const resolved = resolveAnchors('见 `lib/a.js#ghost`。', buildSnapshotIndex(entries));
  assert.equal(resolved.resolved.length, 0);
  assert.equal(resolved.unresolved.length, 1);
  assert.doesNotMatch(resolved.text, /ghost@\d/);
});

// ---------- 审查 r20261224-6dec45 的整改项 ----------

t('citation-verify: 白名单扫描覆盖无扩展名/带空格/带连字符/点目录路径', () => {
  const entries = [
    { relative: 'Makefile', content: 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj', symbols: [] },
    { relative: 'docs/my notes.md', content: 'x\ny\nz', symbols: [] },
    { relative: 'src/my-utils.js', content: 'p\nq\nr\ns\nt', symbols: [] },
    { relative: './lib/a.js', content: 'u\nv\nw\nx\ny', symbols: [] },
  ];
  const index = buildSnapshotIndex(entries);
  const doc = '见 Makefile:3、docs/my notes.md:2、src/my-utils.js:4、./lib/a.js:5。';
  const cites = extractCitations(doc, index);
  assert.equal(cites.length, 4);
  // 规范化后的文件标识（./ 前缀会被归一，去重后不应重复计数）
  const files = cites.map((c) => c.file).sort();
  assert.deepEqual(files, ['Makefile', 'docs/my notes.md', 'lib/a.js', 'src/my-utils.js'].sort());
  const res = verifyCitations(doc, index);
  assert.equal(res.unverified, 0, JSON.stringify(res.citations));
  assert.equal(res.verified, 4);
});

t('citation-verify: 行号边界用原始总行数，被截断文件的合法后续行不误判为越界', () => {
  // 可见只有 2 行，但原始文件共 50 行
  const entries = [
    { relative: 'lib/big.js', content: 'line1\nline2', totalLines: 50, symbols: [] },
  ];
  const index = buildSnapshotIndex(entries);
  const res = verifyCitations('见 lib/big.js:40。', index);
  assert.equal(res.unverified, 0, JSON.stringify(res.citations));
  assert.equal(res.unverified, 0);
  assert.equal(res.unverifiable, 1);
  assert.match(res.citations[0].note, /超出可见范围/);
  // 超出原始行数才算越界
  const res2 = verifyCitations('见 lib/big.js:999。', index);
  assert.equal(res2.unverified, 1);
  assert.match(res2.citations[0].note, /超出文件总行数\(50\)/);
});

t('citation-verify: 清单外的路径被兜底抽取并判为未核验', () => {
  const entries = [{ relative: 'lib/a.js', content: 'x\ny\nz', symbols: [] }];
  const index = buildSnapshotIndex(entries);
  const res = verifyCitations('见 ghost/file.js:3。', index);
  assert.equal(res.unverified, 1);
  assert.match(res.citations[0].note, /不在已读取范围内/);
});

t('/h 目录：候选文件数未超上限时全部入选（不再固定砍到 40 个）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-many-'));
  try {
    const project = path.join(dir, 'bigproject');
    fs.mkdirSync(project, { recursive: true });
    // 60 个文件：超过旧的 40 个硬上限
    for (let i = 0; i < 60; i++) {
      fs.writeFileSync(path.join(project, `f${String(i).padStart(2, '0')}.js`), `export const v${i} = ${i};\n`, 'utf8');
    }
    fs.writeFileSync(path.join(project, 'index.js'), 'export const main = 1;\n', 'utf8');

    let seenPrompt = '';
    const def = makeCommandCtx(async (prompt) => {
      seenPrompt = prompt;
      return '# bigproject interpret\n\n## 概览\nok\n';
    });
    await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();
    // 60 个文件全部参与解读（旧的 slice(0,40) 会砍掉 20 个）
    assert.match(seenPrompt, /目录内候选文本文件: 61 个/);
    assert.match(seenPrompt, /实际参与解读: 61 个/);
    assert.doesNotMatch(seenPrompt, /因数量上限未参与解读/);
    // 最后一个文件也在快照里
    assert.match(seenPrompt, /export const v59 = 59;/);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：slices.json 记录完整候选清单（含分数/被引用次数/入选与否/淘汰原因）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-cand-'));
  try {
    const project = path.join(dir, 'candproject');
    fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(project, 'index.js'), 'export const main = 1;\n', 'utf8');
    fs.writeFileSync(path.join(project, 'lib', 'core.js'), 'export const core = 1;\n', 'utf8');
    fs.writeFileSync(path.join(project, 'README.md'), '# readme\n', 'utf8');

    const def = makeCommandCtx(async () => '# candproject interpret\n\n## 概览\nok\n');
    await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();
    const slices = JSON.parse(fs.readFileSync(`${path.join(project, 'candproject.interpret.md')}.slices.json`, 'utf8'));
    assert.ok(Array.isArray(slices.candidates));
    assert.equal(slices.candidates.length, 3);
    for (const c of slices.candidates) {
      assert.ok(c.file, '候选项要有 file');
      assert.equal(typeof c.score, 'number');
      assert.equal(typeof c.inDegree, 'number');
      assert.equal(typeof c.selected, 'boolean');
      assert.ok('skippedReason' in c);
    }
    const index = slices.candidates.find((c) => c.file === 'index.js');
    assert.equal(index.selected, true);
    assert.equal(index.skippedReason, null);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：slices.json 逐条记录锚点解析成功与失败', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-anch2-'));
  try {
    const project = path.join(dir, 'anchproject');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'index.js'), 'export function entry() {\n  return 1;\n}\n', 'utf8');

    const def = makeCommandCtx(async () =>
      '# anchproject interpret\n\n## 流程\n用 `index.js#entry`，另见 `index.js#ghost`。\n');
    await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();
    const slices = JSON.parse(fs.readFileSync(`${path.join(project, 'anchproject.interpret.md')}.slices.json`, 'utf8'));
    assert.equal(slices.anchors.length, 1);
    assert.equal(slices.anchors[0].symbol, 'entry');
    assert.equal(slices.anchors[0].line, 1);
    assert.equal(slices.anchors[0].status, 'resolved');
    assert.equal(slices.unresolvedAnchors.length, 1);
    assert.equal(slices.unresolvedAnchors[0].symbol, 'ghost');
    assert.equal(slices.unresolvedAnchors[0].status, 'unresolved');
    assert.ok(slices.unresolvedAnchors[0].reason);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：被截断文件的原始总行数被记录，行号越界判定用原始行数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-tl-'));
  try {
    const project = path.join(dir, 'tlproject');
    fs.mkdirSync(project, { recursive: true });
    // 单文件 > 60k 字符上限，会被截断
    const body = Array.from({ length: 4000 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(project, 'index.js'), `${body}\n`, 'utf8');

    const def = makeCommandCtx(async () => '# tlproject interpret\n\n## 概览\nok\n');
    await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();
    const outputPath = path.join(project, 'tlproject.interpret.md');
    const slices = JSON.parse(fs.readFileSync(`${outputPath}.slices.json`, 'utf8'));
    const f = slices.files.find((x) => x.file === 'index.js');
    assert.equal(f.truncated, true);
    assert.ok(f.totalLines > f.visibleLines, '原始行数应大于可见行数');
    assert.ok(slices.coverage.truncatedFiles[0].totalLines > slices.coverage.truncatedFiles[0].visibleLines);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 单文件：原始总行数在截断前统计，不被截断后的可见行数污染', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-sf-'));
  try {
    // 单个超长文本文件：>120k 字符上限，会被截断。
    // 回归点：totalLines 必须在 slice 之前统计，否则会被截断后的可见行数覆盖，
    // 导致该文件后续合法行号被误判为「超出文件总行数」。
    const body = Array.from({ length: 40000 }, (_, i) => `line ${i} ${'x'.repeat(10)}`).join('\n');
    const target = path.join(dir, 'huge.txt');
    fs.writeFileSync(target, body, 'utf8');
    const trueLines = body.split('\n').length;

    let seenPrompt = '';
    const def = makeCommandCtx(async (prompt) => {
      seenPrompt = prompt;
      return '# huge interpret\n\n## 概览\nok\n';
    });
    await def.handler({
      rawInput: target,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();

    // 文件目标的输出名是 `<target>.interpret.md`（同目录）
    const outputPath = `${target}.interpret.md`;
    const slices = JSON.parse(fs.readFileSync(`${outputPath}.slices.json`, 'utf8'));
    const f = slices.files.find((x) => x.file === 'huge.txt');
    assert.equal(f.truncated, true, '超长单文件应被标记为截断');
    assert.equal(f.totalLines, trueLines, 'totalLines 必须是原始总行数');
    assert.ok(f.totalLines > f.visibleLines, '原始行数应大于可见行数');
    // 关键断言：末尾合法行号不应被判为越界
    assert.match(seenPrompt, /totalLines=/);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：超出候选上限的淘汰项按重要性排序且原因准确', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-drop-'));
  try {
    const project = path.join(dir, 'dropproject');
    fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(project, 'index.js'), 'export const main = 1;\n', 'utf8');
    // 候选数必须超过 MAX_CANDIDATE_FILES(200)，否则 selectByImportance 不会淘汰任何文件。
    // 夹具分数梯度设计（关键：要让**被淘汰的文件**分数可区分，否则排序方向无法验证）：
    // 打分口径见 lib/code-importance.js:146-171 —— 类型分 code+40 / config+25 / doc+5，
    // 体量分 min(30, round(log10(size)*10))，所以 10B→10、100B→20、1000B→30。
    //   - 199 个高分 .js（1000B，代码分 40 + 体量分 30 = 70）→ 填满 200 个名额的主体；
    //   - 60 个「梯子」文件，类型与体量交叉组合 → 分数落在 46/31/21/16/11/6 六档；
    //     它们整体排在 200 名之后，即**全部落在淘汰区间**，且淘汰区间内部有梯度。
    // 这样 droppedByLimitNames 的前 30 项里含多个不同分数档位，
    // 排序方向写反时断言必然失败（而不是恒真通过）。
    for (let i = 0; i < 199; i++) {
      fs.writeFileSync(path.join(project, 'sub', `hi${i}.js`), `x${i}\n`.padEnd(1000, ' '), 'utf8');
    }
    const ladder = [
      { ext: 'md', bytes: 10 },
      { ext: 'md', bytes: 100 },
      { ext: 'md', bytes: 1000 },
      { ext: 'json', bytes: 10 },
      { ext: 'json', bytes: 100 },
      { ext: 'js', bytes: 10 },
    ];
    for (let i = 0; i < 60; i++) {
      const k = ladder[i % ladder.length];
      fs.writeFileSync(path.join(project, 'sub', `lad${i}.${k.ext}`), `d${i}\n`.padEnd(k.bytes, ' '), 'utf8');
    }

    const def = makeCommandCtx(async () => '# dropproject interpret\n\n## 概览\nok\n');
    await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();
    const slices = JSON.parse(fs.readFileSync(`${path.join(project, 'dropproject.interpret.md')}.slices.json`, 'utf8'));
    const cands = slices.candidates;
    const dropped = cands.filter((c) => !c.selected);
    const selected = cands.filter((c) => c.selected);
    // 候选总数 = 199 个 hi*.js + 60 个梯子文件 + index.js = 260
    assert.equal(cands.length, 260);
    assert.ok(cands.length > 200, `候选数应超过上限，实际 ${cands.length}`);
    assert.equal(selected.length, 200);
    assert.equal(dropped.length, 60);
    // 入口文件必须保底入选
    assert.equal(cands.find((c) => c.file === 'index.js').selected, true);
    // 每条淘汰项都必须带真实原因，不能退化成默认文案
    for (const d of dropped) {
      assert.ok(d.skippedReason && d.skippedReason.length > 0, `淘汰项 ${d.file} 缺原因`);
      assert.notEqual(d.skippedReason, '未参与解读');
    }
    // 入选文件的分数不应低于被淘汰文件的分数（重要性排序生效）
    const minSelected = Math.min(...selected.map((c) => c.score));
    const maxDropped = Math.max(...dropped.map((c) => c.score));
    assert.ok(minSelected >= maxDropped, `入选最低分 ${minSelected} 不应低于淘汰最高分 ${maxDropped}`);
    // 淘汰区间内部必须真的有梯度，否则下面的排序方向断言是恒真的
    const droppedScoreTiers = new Set(dropped.map((c) => c.score));
    assert.ok(droppedScoreTiers.size >= 3, `淘汰区间应至少有 3 个分数档位，实际 ${[...droppedScoreTiers].join(',')}`);
    // 真正被排序、并展示给用户的是 coverage.droppedByLimitNames（前 30 个淘汰项）。
    // 它的顺序必须是「分数降序」：ranked 按分数降序，rank 升序即分数降序，
    // 所以首位是最接近入选门槛（分数最高）的淘汰项。
    const names = slices.coverage.droppedByLimitNames;
    assert.ok(Array.isArray(names), 'coverage.droppedByLimitNames 应为数组');
    assert.equal(names.length, 30, 'droppedByLimitNames 应展示前 30 个淘汰项');
    const scoreOf = (rel) => cands.find((c) => c.file === rel)?.score ?? -1;
    const headScores = names.map(scoreOf);
    // 前 30 项里必须真的出现分数下降，否则「非递增」只是恒真
    assert.ok(
      headScores.some((v, i) => i > 0 && headScores[i - 1] > v),
      `淘汰示例前 30 项应出现分数下降，实际 ${headScores.join(',')}`,
    );
    for (let i = 1; i < headScores.length; i++) {
      assert.ok(headScores[i] <= headScores[i - 1], `淘汰示例第 ${i} 项分数 ${headScores[i]} 不应高于前一项 ${headScores[i - 1]}`);
    }
    // 首位必须是所有淘汰项中分数最高（最接近入选门槛）的那个
    assert.equal(names[0], cands.filter((c) => !c.selected).sort((a, b) => b.score - a.score)[0].file);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 单文件：超过读取字节上限时 totalLines 仍取完整文件行数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-bigread-'));
  try {
    // 超过 MAX_READ_BYTES（2MB）的文件：readTextFile 只能读到前 2MB，
    // 但 totalLines 必须反映完整文件的行数，否则文件后半段的合法行号
    // 会被 citation-verify 误判为「超出文件总行数」。
    const lineCount = 60_000;
    const body = Array.from({ length: lineCount }, (_, i) => `line ${i} ${'y'.repeat(60)}`).join('\n');
    const target = path.join(dir, 'big.txt');
    fs.writeFileSync(target, body, 'utf8');
    assert.ok(fs.statSync(target).size > 2 * 1024 * 1024, '测试文件应超过 2MB 读取上限');
    const trueLines = body.split('\n').length;

    const def = makeCommandCtx(async () => '# big interpret\n\n## 概览\nok\n');
    await def.handler({
      rawInput: target,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();

    const outputPath = `${target}.interpret.md`;
    const slices = JSON.parse(fs.readFileSync(`${outputPath}.slices.json`, 'utf8'));
    const f = slices.files.find((x) => x.file === 'big.txt');
    assert.equal(f.truncated, true, '超过读取上限的文件应被标记为截断');
    assert.equal(f.totalLines, trueLines, 'totalLines 必须是完整文件的总行数');
    assert.ok(f.totalLines > f.visibleLines, '原始行数应大于可见行数');
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：核心入口文件被完整读取（不再只读到 8k 截断），并输出 slices.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-deep-'));
  try {
    const project = path.join(dir, 'deep-project');
    fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
    // 入口文件：超过旧的 8k 单文件上限
    const body = Array.from({ length: 900 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(project, 'index.js'), `${body}\n`, 'utf8');
    fs.writeFileSync(path.join(project, 'lib', 'helper.js'), 'export function helper() { return 1; }\n', 'utf8');

    let seenPrompt = '';
    const def = makeCommandCtx(async (prompt) => {
      seenPrompt = prompt;
      return '# deep-project interpret\n\n## 概览\n项目包含入口 index.js 与 lib/helper.js。\n';
    });
    const result = await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    assert.equal(result.kind, 'success');
    await waitForPendingFileInterpretations();

    const outputPath = path.join(project, 'deep-project.interpret.md');
    assert.equal(fs.existsSync(outputPath), true);
    // 入口文件不再被截断到 8k
    assert.doesNotMatch(seenPrompt, /index\.js[\s\S]{0,400}truncated=yes/);
    assert.match(seenPrompt, /export const v899 = 899;/);
    // 提示词里给出读取覆盖情况与符号索引
    assert.match(seenPrompt, /读取覆盖情况/);
    assert.match(seenPrompt, /符号索引/);
    // 旁挂 slices.json
    const slicesPath = `${outputPath}.slices.json`;
    assert.equal(fs.existsSync(slicesPath), true);
    const slices = JSON.parse(fs.readFileSync(slicesPath, 'utf8'));
    assert.ok(slices.files.some((f) => f.file === 'index.js'));
    assert.ok(slices.files.every((f) => typeof f.score === 'number'));
    assert.ok(slices.coverage);
    assert.ok(Array.isArray(slices.citations));
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：模型引用了不存在的行号时，机械核验标 [未核验]', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-verify-'));
  try {
    const project = path.join(dir, 'vproject');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'index.js'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');

    const def = makeCommandCtx(async () =>
      '# vproject interpret\n\n## 概览\n见 index.js:1 与 index.js:9999，还有 ghost.js:3。\n');
    const result = await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    assert.equal(result.kind, 'success');
    await waitForPendingFileInterpretations();
    const outputPath = path.join(project, 'vproject.interpret.md');
    const doc = fs.readFileSync(outputPath, 'utf8');
    assert.match(doc, /index\.js:9999 \[未核验\]/);
    assert.match(doc, /ghost\.js:3 \[未核验\]/);
    assert.doesNotMatch(doc, /index\.js:1 \[未核验\]/);

    const slices = JSON.parse(fs.readFileSync(`${outputPath}.slices.json`, 'utf8'));
    assert.ok(slices.verification.unverified >= 2);
    assert.ok(slices.verification.verified >= 1);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：模型用了符号锚点时，本地解析出行号并写回文档', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-anchor-'));
  try {
    const project = path.join(dir, 'aproject');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'index.js'), 'export function entry() {\n  return 1;\n}\n', 'utf8');

    const def = makeCommandCtx(async () =>
      '# aproject interpret\n\n## 关键流程\n入口是 `index.js#entry`。\n');
    const result = await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    assert.equal(result.kind, 'success');
    await waitForPendingFileInterpretations();
    const outputPath = path.join(project, 'aproject.interpret.md');
    const doc = fs.readFileSync(outputPath, 'utf8');
    assert.match(doc, /index\.js#entry@1/);

    const slices = JSON.parse(fs.readFileSync(`${outputPath}.slices.json`, 'utf8'));
    assert.ok(slices.anchors.some((a) => a.symbol === 'entry' && a.line === 1));
    assert.equal(slices.verification.anchorsResolved, 1);
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 目录：超出候选上限的文件被显式告知模型（未读取即写明无法确认）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-limit-'));
  try {
    const project = path.join(dir, 'manyproject');
    fs.mkdirSync(project, { recursive: true });
    // 260 个文件：超过候选上限（200），必须有文件被淘汰并被显式告知
    for (let i = 0; i < 260; i++) {
      fs.writeFileSync(path.join(project, `zz-doc-${String(i).padStart(3, '0')}.md`), `# doc ${i}\n`, 'utf8');
    }
    fs.writeFileSync(path.join(project, 'index.js'), 'export const main = 1;\n', 'utf8');

    let seenPrompt = '';
    const def = makeCommandCtx(async (prompt) => {
      seenPrompt = prompt;
      return '# manyproject interpret\n\n## 概览\nok\n';
    });
    await def.handler({
      rawInput: project,
      signal: { aborted: false },
      agent: { session: { snapshotEvents: () => [] } },
    });
    await waitForPendingFileInterpretations();
    // 淘汰项必须被告知，且附带「未读取，无法确认」的约束
    assert.match(seenPrompt, /因候选数量上限未参与解读/);
    assert.match(seenPrompt, /未读取，无法确认/);
    // 入口文件必须入选，不能被文档挤掉
    assert.match(seenPrompt, /export const main = 1/);
    // 淘汰原因必须落进 slices.json 的候选清单
    const slices = JSON.parse(fs.readFileSync(`${path.join(project, 'manyproject.interpret.md')}.slices.json`, 'utf8'));
    const skipped = slices.candidates.filter((c) => !c.selected);
    assert.ok(skipped.length > 0, '应有文件被淘汰');
    assert.ok(skipped.every((c) => typeof c.skippedReason === 'string' && c.skippedReason.length > 0));
  } finally {
    await waitForPendingFileInterpretations();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 命令处理器返回 error kind 时生成失败文本', async () => {
  // chat 抛错 → 生成失败 → error 结果
  const def = makeCommandCtx(async () => {
    throw new Error('network down');
  });

  const result = await def.handler({
    rawInput: '',
    signal: { aborted: false },
    agent: { session: { snapshotEvents: () => makeSessionEvents() } },
  });
  assert.equal(result.kind, 'error');
  assert.match(result.text, /ai-history \/h 失败/);
});

t('/h 会话没有任何模型步骤时返回明确错误且不调用模型', async () => {
  let chatCalls = 0;
  const def = makeCommandCtx(async () => {
    chatCalls++;
    return JSON.stringify(makeOutput({ memoryCandidates: [] }));
  });
  const result = await def.handler({
    rawInput: '',
    signal: { aborted: false },
    agent: { session: { snapshotEvents: () => [] } },
  });
  assert.equal(result.kind, 'error');
  assert.match(result.text, /没有可生成实录/);
  assert.equal(chatCalls, 0);
});

t('apply 在无 commands 的宿主上 fail-open（不注册 /h）', async () => {
  const registrations = [];
  const ctx = {
    logger: { warn() {} },
    tools: {
      register() {
        return () => {};
      },
    },
    effect(fn) {
      const d = fn();
      return () => d?.();
    },
    inject() {
      throw new Error('commands 不可用');
    },
  };

  assert.doesNotThrow(() => apply(ctx, { enabled: true, chat: async () => JSON.stringify(makeOutput()) }));
  assert.equal(registrations.length, 0);
});

t('apply 在无 workflowBus 的宿主上 fail-open（工具仍可用）', async () => {
  const tools = [];
  const ctx = {
    logger: { warn() {} },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    effect(fn) {
      const d = fn();
      return () => d?.();
    },
    inject() {
      throw new Error('workflowBus 不可用');
    },
  };
  assert.doesNotThrow(() => apply(ctx, { enabled: true, chat: async () => JSON.stringify(makeOutput()) }));
  assert.equal(tools.length, 1);
});

t('未注入 config.chat 且 gateway=false 时工具与 history adapter 均 fail-closed', async () => {
  const tools = [];
  const registrations = [];
  const ctx = {
    logger: { warn() {} },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    effect(fn) {
      const d = fn();
      return () => d?.();
    },
    inject(deps, cb) {
      if (!deps.includes('workflowBus')) return;
      cb({
        effect: (fn) => fn(),
        workflowBus: {
          register(manifest, adapter) {
            registrations.push({ manifest, adapter });
          },
          unregister() {},
        },
        logger: ctx.logger,
      });
    },
  };
  apply(ctx, { enabled: true, gateway: false });
  assert.equal(tools.length, 1);
  await assert.rejects(
    async () => tools[0].execute({ bundle: makeBundle() }, {}),
    /ERR_HISTORY_NO_CHAT/,
  );
  assert.equal(registrations.length, 1);
  await assert.rejects(
    async () => registrations[0].adapter.generateHistoryArtifact(makeBundle()),
    /ERR_HISTORY_NO_CHAT/,
  );
});

t('两次 apply 使用不同 chat 时互不串话（无模块级单例）', async () => {
  function makeCtx(tools) {
    return {
      logger: { warn() {} },
      tools: {
        register(tool) {
          tools.push(tool);
          return () => {};
        },
      },
      effect(fn) {
        const d = fn();
        return () => d?.();
      },
      inject() {},
    };
  }
  const toolsA = [];
  const toolsB = [];
  apply(makeCtx(toolsA), {
    enabled: true,
    chat: async () => JSON.stringify(makeOutput({ summary: '来自 A' })),
  });
  apply(makeCtx(toolsB), {
    enabled: true,
    chat: async () => JSON.stringify(makeOutput({ summary: '来自 B' })),
  });
  const outA = JSON.parse(await toolsA[0].execute({ bundle: makeBundle() }, {}));
  const outB = JSON.parse(await toolsB[0].execute({ bundle: makeBundle() }, {}));
  assert.equal(outA.summary, '来自 A');
  assert.equal(outB.summary, '来自 B');
});

// ---------- 10. 审查来源口径一致性 / signal 透传 ----------
t('单字符 reviewId/findingId 可被引用（提示词与溯源索引口径一致）', async () => {
  const bundle = makeBundle({
    retrievedEvidence: [],
    reviewVerdicts: [
      {
        reviewId: 'r',
        verdict: 'approve',
        findings: [{ id: '1', severity: 'low', msg: '短 id finding' }],
      },
    ],
  });
  const prompt = buildHistoryPrompt(bundle);
  assert.match(prompt, /source=review:r#1/);
  const out = await generateHistoryArtifact(bundle, {
    chat: mockChat(
      makeOutput({
        memoryCandidates: [makeCard({ source: 'review:r#1', evidence: '短 id finding' })],
      }),
    ),
  });
  assert.equal(out.memoryCandidates[0].source, 'review:r#1');
});

t('history adapter 在宿主传入 signal 时透传给 chat', async () => {
  const registrations = [];
  const ctx = {
    logger: { warn() {} },
    tools: {
      register() {
        return () => {};
      },
    },
    effect(fn) {
      const d = fn();
      return () => d?.();
    },
    inject(deps, cb) {
      if (!deps.includes('workflowBus')) return;
      cb({
        effect: (fn) => fn(),
        workflowBus: {
          register(manifest, adapter) {
            registrations.push({ manifest, adapter });
          },
          unregister() {},
        },
        logger: ctx.logger,
      });
    },
  };
  apply(ctx, {
    enabled: true,
    chat: async (_prompt, opts) => {
      assert.ok(opts?.signal instanceof AbortSignal, 'chat 应收到宿主 signal');
      return JSON.stringify(makeOutput());
    },
  });
  const ctrl = new AbortController();
  const out = await registrations[0].adapter.generateHistoryArtifact(makeBundle(), { signal: ctrl.signal });
  assert.equal(out.runId, RUN_ID);
});

t('client.js 在 /h 执行后通过原生 composer notice 显示 AI 正在工作并忽略其他命令', async () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let def;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(d) { def = d; },
      },
    },
    console,
  };
  vm.runInNewContext(src, sandbox, { filename: 'client.js' });
  assert.equal(def.id, 'dsh-ai-history');
  const plugin = def.factory(function () {
    throw new Error('client.js 不应再依赖 React 或 slots');
  });
  const listeners = {};
  const notices = [];
  const conversation = {
    input: {
      for(scope) {
        return {
          notify(level, text) { notices.push({ level, text, scope }); },
        };
      },
    },
  };
  const actx = {
    get(name) { return name === 'conversation' ? conversation : undefined; },
  };
  const sessions = {
    scope(id) { return actx; },
  };
  const ctx = {
    on(name, fn) { (listeners[name] ||= []).push(fn); },
    get(name) { return name === 'sessions' ? sessions : undefined; },
    sessions,
  };
  plugin.apply(ctx);
  assert.deepEqual(Array.from(plugin.inject), ['sessions']);
  assert.equal(listeners['command/executed']?.length, 1);
  listeners['command/executed'][0]('session-a', 'h', {
    kind: 'success',
    text: '已开始后台生成 interpret 文档：C:\\tmp\\a.interpret.md',
  });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, 'info');
  assert.equal(notices[0].scope, actx);
  assert.match(notices[0].text, /AI 正在工作/);
  assert.match(notices[0].text, /a\.interpret\.md/);
  assert.equal(plugin.__test.latest().kind, 'success');
  assert.match(plugin.__test.latest().text, /a\.interpret\.md/);
  listeners['command/executed'][0]('session-a', 'other', { kind: 'error', text: 'ignore' });
  assert.equal(notices.length, 1);
  assert.match(plugin.__test.latest().text, /a\.interpret\.md/);
  listeners['command/executed'][0]('session-a', 'h', { kind: 'error', text: 'ai-history /h 失败：路径不存在' });
  assert.equal(notices.length, 2);
  assert.equal(notices[1].level, 'info');
  assert.match(notices[1].text, /路径不存在/);
  assert.equal(plugin.__test.latest().kind, 'error');
});

t('client.js 在 /h 后台生成完成后显示写入完成通知，失败时显示写入失败', async () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let def;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(d) { def = d; },
      },
    },
    console,
  };
  vm.runInNewContext(src, sandbox, { filename: 'client.js' });
  const plugin = def.factory(function () {
    throw new Error('client.js 不应再依赖 React 或 slots');
  });
  const notices = [];
  const conversation = {
    input: {
      for(scope) {
        return {
          notify(level, text) { notices.push({ level, text, scope }); },
        };
      },
    },
  };
  const actx = {
    get(name) { return name === 'conversation' ? conversation : undefined; },
  };
  const sessions = {
    scope(id) { return actx; },
  };
  const captured = [];
  const ctx = {
    on(name, fn) { captured.push({ name, fn }); },
    get(name) { return name === 'sessions' ? sessions : undefined; },
    sessions,
  };
  plugin.apply(ctx);
  // 完成通知
  const listener = captured.find(c => c.name === 'command/executed');
  assert.ok(listener, 'client.js 应订阅 command/executed');
  listener.fn('session-a', 'h', {
    kind: 'success',
    stage: 'completed',
    text: 'interpret 文档已写入：C:\\tmp\\a.interpret.md（1234 字符）',
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /写入完成/);
  assert.match(notices[0].text, /a\.interpret\.md/);
  // 失败通知
  listener.fn('session-a', 'h', {
    kind: 'error',
    stage: 'completed',
    text: 'ai-history /h 生成失败：路径不存在',
  });
  assert.equal(notices.length, 2);
  assert.match(notices[1].text, /写入失败/);
  assert.match(notices[1].text, /路径不存在/);
});

t('/h 提示词：要求按步骤讲清实现机制，严禁写成函数说明书', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-prompt-'));
  try {
    const target = path.join(dir, 'step.js');
    fs.writeFileSync(target, 'export function runStep(a) {\n  return a * 2;\n}\n', 'utf8');
    const prepared = prepareFileInterpretation(target);
    assert.match(prepared.prompt, /执行步骤 \/ 处理阶段/);
    assert.match(prepared.prompt, /具体实现机制/);
    assert.match(prepared.prompt, /严禁写成“函数说明书”/);
    assert.match(prepared.prompt, /禁止用函数名当章节标题/);
    assert.ok(!prepared.prompt.includes('每个关键函数/类必须给出'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 理解自白结构：目的自述、一次运行推演、存疑点齐全，且区分事实与推断', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-self-'));
  try {
    const target = path.join(dir, 'run.js');
    fs.writeFileSync(target, 'export function runStep(a) {\n  return a + 1;\n}\n', 'utf8');
    const prepared = prepareFileInterpretation(target);
    for (const heading of [
      '## 1. 我理解的目的（AI 自述）',
      '## 2. 它实际跑起来是什么样（一次运行推演）',
      '## 3. 主链路总览与模块分工',
      '## 4. 逐步实现详解',
      '## 5. 我没把握 / 在猜的地方',
    ]) {
      assert.ok(prepared.prompt.includes(heading), `提示词缺少固定章节：${heading}`);
    }
    assert.match(prepared.prompt, /我理解的目的/);
    assert.match(prepared.prompt, /一次运行推演/);
    assert.match(prepared.prompt, /最容易被误解的一点/);
    assert.match(prepared.prompt, /我推测/);
    assert.match(prepared.prompt, /不允许写“全部清楚、没有不确定”/);
    assert.match(prepared.prompt, /固定用以下 5 个加粗列表项书写/);
    assert.match(prepared.prompt, /标签文字与加粗必须原样保留/);
    assert.match(prepared.prompt, /- \*\*输入与触发条件\*\*：/);
    assert.match(prepared.prompt, /- \*\*设计原因与边界异常\*\*：/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 落盘：追加“引用核验≠理解正确”的口径说明，且不干扰 [未核验] 标记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-note-'));
  try {
    const target = path.join(dir, 'note.js');
    fs.writeFileSync(target, 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    const prepared = prepareFileInterpretation(target);
    const raw = [
      '# note.js interpret',
      '',
      '## 1. 我理解的目的（AI 自述）',
      '见 note.js:1 与 note.js:999。',
      '',
      '### 步骤 1：导出',
      '见 `note.js#a`。',
    ].join('\n');
    const res = finalizeFileInterpretation(prepared, { text: raw });
    const written = fs.readFileSync(res.outputPath, 'utf8');
    assert.match(written, /核验口径说明/);
    assert.match(written, /不代表 AI 对该代码目的或逻辑的理解正确/);
    assert.match(written, /note\.js:999 \[未核验\]/);
    assert.match(written, /note\.js#a@1/);
    assert.equal(res.verification.verified, 1);
    assert.equal(res.verification.unverified, 1);
    assert.equal(res.verification.anchorsResolved, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h 后台进度经进程内 status hub 发布（不写 session 日志），started/completed/error 齐全', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-events-'));
  try {
    const okFile = path.join(dir, 'ok.js');
    fs.writeFileSync(okFile, 'export const ok = 1;\n', 'utf8');
    const appended = [];
    const session = {
      id: 'sess-progress',
      append(type, data) {
        appended.push({ type, data });
        return { type, seq: appended.length, data };
      },
      snapshotEvents: () => [],
    };

    const okDef = makeCommandCtx(async () => '# ok interpret\n\n## 步骤\n步骤 1：导出常量 ok。\n');
    const okRes = await okDef.handler({
      rawInput: okFile,
      commandId: 'cmd-ok-1',
      signal: { aborted: false },
      agent: { session },
    });
    assert.equal(okRes.kind, 'success');
    await waitForPendingFileInterpretations();
    // 根因回归：绝不能再往 session 日志追加自定义事件类型（会让 harness 拒绝恢复该会话）
    assert.equal(appended.length, 0, '不应向 session 日志写入自定义事件');
    const first = readInterpretStatus('sess-progress', 0);
    assert.equal(first.ok, true);
    assert.equal(first.items.length, 2);
    assert.equal(first.items[0].stage, 'started');
    assert.equal(first.items[0].jobId, 'cmd-ok-1');
    assert.equal(first.items[1].stage, 'completed');
    assert.equal(first.items[1].kind, 'success');
    assert.equal(first.items[1].jobId, 'cmd-ok-1');
    assert.match(first.items[1].text, /interpret 文档已写入/);
    // 无 since → 只回水位：取最近一条 started 的 seq（跳过历史与本次 started，又不漏抢先落盘的 completed）
    const watermark = readInterpretStatus('sess-progress');
    assert.equal(watermark.items.length, 0);
    assert.equal(watermark.nextSeq, first.items[0].seq);

    const failDef = makeCommandCtx(async () => { throw new Error('model boom'); });
    const failRes = await failDef.handler({
      rawInput: okFile,
      commandId: 'cmd-fail-1',
      signal: { aborted: false },
      agent: { session },
    });
    assert.equal(failRes.kind, 'success');
    await waitForPendingFileInterpretations();
    assert.equal(appended.length, 0);
    const next = readInterpretStatus('sess-progress', first.nextSeq);
    assert.equal(next.items.length, 2);
    assert.equal(next.items[1].stage, 'completed');
    assert.equal(next.items[1].kind, 'error');
    assert.match(next.items[1].text, /model boom/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/ai-history/status 只读 HTTP 路由：注册在 /ai-history 前缀，按 session 返回状态 JSON', async () => {
  assert.ok(Array.from(pluginInject || []).includes('webServer'), 'inject 必须声明 webServer，否则 ctx.webServer 不可用、路由注册被跳过');
  assert.ok(Array.from(pluginInject || []).includes('tools'), 'inject 必须保留 tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-route-'));
  try {
    const file = path.join(dir, 'ok.js');
    fs.writeFileSync(file, 'export const ok = 1;\n', 'utf8');
    const def = makeCommandCtx(async () => '# ok interpret\n\n## 步骤\n步骤 1：导出常量 ok。\n');
    const route = (def._routes || []).find((r) => r.def?.path === '/ai-history');
    assert.ok(route, '应注册 /ai-history 前缀路由');
    assert.equal(route.def.kind, 'prefix');
    assert.equal(typeof route.def.handler, 'function');
    const session = { id: 'sess-route', snapshotEvents: () => [] };
    const res = await def.handler({ rawInput: file, commandId: 'cmd-route-1', agent: { session } });
    assert.equal(res.kind, 'success');
    await waitForPendingFileInterpretations();

    const call = async (url) => {
      let code = 0;
      let body = '';
      const fakeRes = {
        writeHead(c) { code = c; },
        end(b) { body = b || ''; },
      };
      await route.def.handler({ url, method: 'GET' }, fakeRes);
      return { code, json: JSON.parse(body) };
    };
    const all = await call('/ai-history/status?session=sess-route&since=0');
    assert.equal(all.code, 200);
    assert.equal(all.json.ok, true);
    assert.equal(all.json.items.length, 2);
    assert.equal(all.json.items[1].stage, 'completed');
    const wm = await call('/api/ai-history/status?session=sess-route');
    assert.equal(wm.json.items.length, 0);
    assert.equal(wm.json.nextSeq, all.json.items[0].seq);
    const missing = await call('/ai-history/other');
    assert.equal(missing.code, 404);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('parseInterpretInput 区分三种模式：空=history、路径=posthoc、其余=task（任务不需要额外路径）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-parse-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const spacedDir = path.join(dir, 'my dir');
    fs.mkdirSync(spacedDir);
    const spacedFile = path.join(spacedDir, 'b.js');
    fs.writeFileSync(spacedFile, 'export const b = 1;\n', 'utf8');

    assert.deepEqual(parseInterpretInput('', dir), { mode: 'history' });
    assert.deepEqual(parseInterpretInput('   ', dir), { mode: 'history' });
    // 整段就是存在的路径 → 事后解读（文件/目录/带引号/含空格均可）
    assert.deepEqual(parseInterpretInput(file, dir), { mode: 'posthoc', path: file });
    assert.deepEqual(parseInterpretInput(`"${file}"`, dir), { mode: 'posthoc', path: file });
    assert.deepEqual(parseInterpretInput(dir, dir), { mode: 'posthoc', path: dir });
    assert.deepEqual(parseInterpretInput(spacedDir, dir), { mode: 'posthoc', path: spacedDir });
    assert.deepEqual(parseInterpretInput(`"${spacedFile}"`, dir), { mode: 'posthoc', path: spacedFile });
    // 其余输入都是任务：任务就是任务，不需要额外路径（工作区=会话 cwd，AI 自己决定写哪里）
    assert.deepEqual(parseInterpretInput('把 foo 改成返回 2', dir), {
      mode: 'task',
      task: '把 foo 改成返回 2',
    });
    assert.deepEqual(parseInterpretInput('重构', dir), { mode: 'task', task: '重构' });
    // 任务里提到路径也只是任务文本的一部分
    assert.deepEqual(parseInterpretInput(`${file} 把 foo 改成返回 2`, dir), {
      mode: 'task',
      task: `${file} 把 foo 改成返回 2`,
    });
    assert.deepEqual(parseInterpretInput('a.js 改一下注释', dir), {
      mode: 'task',
      task: 'a.js 改一下注释',
    });
    // 含空白的任务里提到路径（带 / 或 \）仍是任务，不因提到路径被误判为事后解读
    assert.deepEqual(parseInterpretInput('修复 src/foo.js 的 bug', dir), {
      mode: 'task',
      task: '修复 src/foo.js 的 bug',
    });
    assert.deepEqual(parseInterpretInput('改一下 C:\\proj\\a.js 的返回值', dir), {
      mode: 'task',
      task: '改一下 C:\\proj\\a.js 的返回值',
    });
    // 用引号包住的任务文本也是任务（引号内没有路径特征）
    assert.deepEqual(parseInterpretInput('"修复登录"', dir), {
      mode: 'task',
      task: '"修复登录"',
    });
    assert.deepEqual(parseInterpretInput('no-such-file.js 做点什么', dir), {
      mode: 'task',
      task: 'no-such-file.js 做点什么',
    });
    // 看起来像路径（单段含分隔符/~/点开头/扩展名）却不存在 → 仍按事后解读，抛路径不存在，不误当任务
    assert.deepEqual(parseInterpretInput('no-such-file.js', dir), { mode: 'posthoc', path: 'no-such-file.js' });
    assert.deepEqual(parseInterpretInput('./no-such-dir', dir), { mode: 'posthoc', path: './no-such-dir' });
    assert.deepEqual(parseInterpretInput('"C:\\no such\\path"', dir), {
      mode: 'posthoc',
      path: 'C:\\no such\\path',
    });

    // resolveTaskWorkspace 只解析工作区（会话 cwd）与自述输出路径，不读快照内容；
    // 输出路径与 `/h <目录>` 事后解读同口径：<工作区>/<目录名>.interpret.md
    const ws = resolveTaskWorkspace(dir);
    assert.equal(ws.workspace, dir);
    assert.equal(ws.outputPath, path.join(dir, `${path.basename(dir)}.interpret.md`));
    // 校验的是会话工作区本身，不再把工作区当用户输入塞给 resolveInputPath，也不静默回退 process.cwd()
    assert.throws(() => resolveTaskWorkspace(undefined), /ERR_HISTORY_TASK_CWD_MISSING/);
    assert.throws(() => resolveTaskWorkspace('   '), /ERR_HISTORY_TASK_CWD_MISSING/);
    assert.throws(
      () => resolveTaskWorkspace(path.join(dir, 'no-such-workspace')),
      /ERR_HISTORY_TASK_WORKSPACE_NOT_FOUND/,
    );
    const notDir = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(notDir, 'x', 'utf8');
    assert.throws(() => resolveTaskWorkspace(notDir), /ERR_HISTORY_TASK_WORKSPACE_NOT_DIR/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('buildTaskSelfReportInstruction：两步指令、工作区与输出路径、6 节骨架与 5 个加粗标签齐全', async () => {
  const text = buildTaskSelfReportInstruction({
    workspace: 'C:\\proj',
    outputPath: 'C:\\proj\\proj.interpret.md',
    task: '把 foo 改成返回 2',
  });
  assert.match(text, /你既是本次任务的执行者，也是这份自述文档的作者/);
  assert.match(text, /第一步：完成用户任务：把 foo 改成返回 2/);
  assert.match(text, /当前工作区（目录）：C:\\proj/);
  assert.match(text, /第二步：任务完成后，\*\*立即用文件写入工具\*\*把一份自述文档写到以下绝对路径/);
  assert.match(text, /C:\\proj\\proj\.interpret\.md/);
  assert.match(text, /当场写下，基于你刚才实际做的修改与读到的代码，不是事后旁观解读/);
  for (const h of [
    '## 1. 我理解的目的（AI 自述）',
    '## 2. 它实际跑起来是什么样（一次运行推演）',
    '## 3. 主链路总览与模块分工',
    '## 4. 逐步实现详解',
    '## 5. 我没把握 / 在猜的地方',
    '## 6. 补充参考（数据流、配置与使用边界）',
  ]) {
    assert.ok(text.includes(h), `指令缺少固定标题：${h}`);
  }
  for (const b of [
    '- **代码定位**：',
    '- **输入与触发条件**：',
    '- **具体实现机制**：',
    '- **输出与去向**：',
    '- **设计原因与边界异常**：',
  ]) {
    assert.ok(text.includes(b), `指令缺少固定加粗项：${b}`);
  }
  assert.match(text, /标签文字与加粗必须原样保留/);
  assert.match(text, /必须列 3–5 条/);
  assert.match(text, /以任务完成后的最终文件为准/);
  assert.match(text, /相对当前工作区的路径/);
  assert.match(text, /插件会在你本轮结束后自动核验文档里的行号\/符号并提示「写入完成」或「写入失败」/);
});

function makeTaskDoc() {
  return [
    '## 1. 我理解的目的（AI 自述）',
    '把 foo 的返回值从 1 改成 2，供调用方使用。`a.js:1`',
    '',
    '## 2. 它实际跑起来是什么样（一次运行推演）',
    '调用方调用 foo 得到 2。`a.js:1`',
    '',
    '## 3. 主链路总览与模块分工',
    '只有一个文件。',
    '',
    '## 4. 逐步实现详解',
    '### 步骤 1：修改 foo 返回值',
    '- **代码定位**：`a.js#foo`（`a.js:1-3`）',
    '- **输入与触发条件**：调用 foo。',
    '- **具体实现机制**：函数体直接返回 2。',
    '- **输出与去向**：返回给调用方。',
    '- **设计原因与边界异常**：无副作用。',
    '',
    '## 5. 我没把握 / 在猜的地方',
    '- 不确定是否还有别的调用方依赖旧返回值 1。',
    '',
    '## 6. 补充参考（数据流、配置与使用边界）',
    '无。',
    '',
  ].join('\n');
}

function makeTaskAgent({ sessionId, cwd, appended, steered }) {
  const session = {
    id: sessionId,
    header: { cwd },
    append(type, data) {
      appended.push({ type, data });
      return { type, seq: appended.length, data };
    },
    snapshotEvents: () => [],
  };
  const agent = {
    session,
    steer(msg) {
      steered.push(msg);
    },
  };
  return { session, agent };
}

t('/h <任务>：steer 执行 AI 在当前工作区完成任务，turn/end 后核验其当场写的自述并落盘 slices', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-task-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    // 自述写到工作区（会话 cwd）里：<工作区>/<目录名>.interpret.md，不需要用户给路径
    const outputPath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    const appended = [];
    const steered = [];
    // 任务模式不应调用 config.chat（模型就是当前会话执行 AI 本身）
    const def = makeCommandCtx(async () => {
      throw new Error('task mode should not call config.chat');
    });
    const { session, agent } = makeTaskAgent({
      sessionId: 'sess-task-1',
      cwd: dir,
      appended,
      steered,
    });

    const res = await def.handler({
      rawInput: '把 foo 改成返回 2',
      commandId: 'cmd-task-1',
      signal: { aborted: false },
      agent,
    });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /已把任务交给当前会话的执行 AI：把 foo 改成返回 2/);
    assert.ok(res.text.includes(`工作区：${dir}`));
    assert.ok(res.text.includes(outputPath));
    assert.equal(steered.length, 1);
    const msg = steered[0];
    assert.equal(msg.role, 'user');
    assert.equal(msg.source?.kind, 'user');
    assert.match(msg.content[0].text, /把 foo 改成返回 2/);
    assert.ok(msg.content[0].text.includes(outputPath));
    assert.ok(msg.content[0].text.includes(`当前工作区（目录）：${dir}`));

    // started 进度状态（客户端据此显示「AI 正在工作」）
    const startedEvents = readInterpretStatus('sess-task-1', 0).items.filter((e) => e.stage === 'started');
    assert.equal(startedEvents.length, 1);
    assert.equal(startedEvents[0].stage, 'started');
    assert.equal(startedEvents[0].jobId, 'cmd-task-1');
    assert.equal(startedEvents[0].outputPath, outputPath);
    assert.equal(appended.length, 0, '不应向 session 日志写入自定义事件');
    // 还没到 turn/end：不能提前核验/写文件
    assert.equal(fs.existsSync(outputPath), false);

    // 模拟执行 AI：先完成任务（改代码），再当场写自述草稿到 draftPath
    const draftPath = path.join(dir, `${path.basename(dir)}.interpret.draft.md`);
    fs.writeFileSync(file, 'export function foo() {\n  return 2;\n}\n', 'utf8');
    fs.writeFileSync(draftPath, makeTaskDoc(), 'utf8');

    // 非 turn/end 事件不触发核验
    def._sessionEvent(session, { type: 'step/end', data: {} });
    await waitForPendingFileInterpretations();
    assert.equal(readInterpretStatus('sess-task-1', 0).items.filter((e) => e.stage === 'completed').length, 0);

    // 本轮结束 → 自动核验
    def._sessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();

    const completed = readInterpretStatus('sess-task-1', 0).items.filter((e) => e.stage === 'completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].kind, 'success');
    assert.equal(completed[0].jobId, 'cmd-task-1');
    assert.match(completed[0].text, /执行 AI 自述已核验并写入/);

    const doc = fs.readFileSync(outputPath, 'utf8');
    assert.match(doc, /核验口径说明/);
    // 锚点由本地索引真值解析（基于任务完成后的最终文件）
    assert.match(doc, /a\.js#foo@1/);
    const slicesPath = `${outputPath}.slices.json`;
    assert.equal(fs.existsSync(slicesPath), true);
    const slices = JSON.parse(fs.readFileSync(slicesPath, 'utf8'));
    assert.equal(slices.verification.anchorsResolved >= 1, true);
    assert.equal(slices.verification.unverified, 0);

    // 同一 turn/end 不会重复收尾（任务已从 pendingTaskReports 移除）
    def._sessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();
    assert.equal(readInterpretStatus('sess-task-1', 0).items.filter((e) => e.stage === 'completed').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h <任务>：执行 AI 没写自述文档时写 error.txt 并提示写入失败', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-task-missing-'));
  try {
    const file = path.join(dir, 'b.js');
    fs.writeFileSync(file, 'export const b = 1;\n', 'utf8');
    const outputPath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    const appended = [];
    const steered = [];
    const def = makeCommandCtx(async () => JSON.stringify({}));
    const { session, agent } = makeTaskAgent({
      sessionId: 'sess-task-2',
      cwd: dir,
      appended,
      steered,
    });
    const res = await def.handler({
      rawInput: '把 b 改成 2',
      commandId: 'cmd-task-2',
      agent,
    });
    assert.equal(res.kind, 'success');
    assert.equal(steered.length, 1);

    // 执行 AI 本轮结束，但没写 outputPath
    def._sessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();

    const completed = readInterpretStatus('sess-task-2', 0).items.filter((e) => e.stage === 'completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].kind, 'error');
    assert.match(completed[0].text, /任务模式核验失败/);
    assert.match(completed[0].text, /ERR_HISTORY_TASK_REPORT_MISSING/);
    const errPath = `${outputPath}.error.txt`;
    assert.equal(fs.existsSync(errPath), true);
    assert.match(fs.readFileSync(errPath, 'utf8'), /ERR_HISTORY_TASK_REPORT_MISSING/);
    assert.equal(fs.existsSync(outputPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h <任务>：会话没有 id 时按 cwd 退化匹配待收尾任务', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-task-noid-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const outputPath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    const appended = [];
    const steered = [];
    const def = makeCommandCtx(async () => JSON.stringify({}));
    // 会话无 id，只有 header.cwd：待收尾键为 cwd:<workspace>，turn/end 事件也只能按 cwd 匹配
    const session = {
      header: { cwd: dir },
      append(type, data) {
        appended.push({ type, data });
        return { type, seq: appended.length, data };
      },
      snapshotEvents: () => [],
    };
    const agent = { session, steer(msg) { steered.push(msg); } };

    const res = await def.handler({ rawInput: '把 foo 改成返回 2', commandId: 'cmd-task-noid', agent });
    assert.equal(res.kind, 'success');
    assert.equal(steered.length, 1);

    fs.writeFileSync(file, 'export function foo() {\n  return 2;\n}\n', 'utf8');
    fs.writeFileSync(path.join(dir, `${path.basename(dir)}.interpret.draft.md`), makeTaskDoc(), 'utf8');
    // 事件里的 session 同样没有 id，仅靠 cwd 匹配
    def._sessionEvent({ header: { cwd: dir } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();

    // 会话无 id → 无客户端可推送（状态按 session id 归档，不强写任何日志）；核验仍按 cwd 匹配完成落盘
    assert.equal(appended.length, 0, '不应向 session 日志写入自定义事件');
    assert.equal(readInterpretStatus('', 0).items.length, 0);
    assert.match(fs.readFileSync(outputPath, 'utf8'), /a\.js#foo@1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h <任务>：宿主不支持 steer 时返回明确错误；重复发起任务会顶掉旧任务', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-task-edge-'));
  try {
    const file = path.join(dir, 'c.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const outputPath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    const def = makeCommandCtx(async () => JSON.stringify({}));

    // 1) 宿主会话没有 steer → 明确报错，不注册待收尾任务
    const noSteer = await def.handler({
      rawInput: '改 c',
      commandId: 'cmd-task-nosteer',
      agent: { session: { id: 'sess-nosteer', header: { cwd: dir }, append() {}, snapshotEvents: () => [] } },
    });
    assert.equal(noSteer.kind, 'error');
    assert.match(noSteer.text, /ERR_HISTORY_STEER_UNAVAILABLE/);

    // 2) 同一会话重复发起：新任务顶掉旧任务，turn/end 只收尾一次（jobId 是新任务的）
    const appended = [];
    const steered = [];
    const { session, agent } = makeTaskAgent({
      sessionId: 'sess-task-dup',
      cwd: dir,
      appended,
      steered,
    });
    const r1 = await def.handler({ rawInput: '任务一', commandId: 'cmd-dup-1', agent });
    assert.equal(r1.kind, 'success');
    const r2 = await def.handler({ rawInput: '任务二', commandId: 'cmd-dup-2', agent });
    assert.equal(r2.kind, 'success');
    assert.equal(steered.length, 2);

    fs.writeFileSync(path.join(dir, `${path.basename(dir)}.interpret.draft.md`), makeTaskDoc().replace(/a\.js/g, 'c.js'), 'utf8');
    def._sessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();
    const completed = readInterpretStatus('sess-task-dup', 0).items.filter((e) => e.stage === 'completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].jobId, 'cmd-dup-2');
    assert.equal(completed[0].kind, 'success');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('client.js 轮询 /ai-history/status 接收后台完成状态（去重“正在工作”，且不遗漏写入完成/失败）', async () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let def;
  const notices = [];
  const listeners = {};
  const conversation = {
    input: {
      for() {
        return { notify(level, text) { notices.push({ level, text }); } };
      },
    },
  };
  const actx = { get(name) { return name === 'conversation' ? conversation : undefined; } };
  const sessions = { scope: () => actx };

  // 模拟浏览器轮询：fetch 按队列返回状态；setTimeout 手动触发
  const fetchCalls = [];
  let nextBodies = [];
  const timers = [];
  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const sandbox = {
    window: { __ModuleLoader__: { load(d) { def = d; } } },
    console,
    fetch: async (url) => {
      fetchCalls.push(url);
      const body = nextBodies.shift() || { ok: true, items: [], nextSeq: 0 };
      return { ok: true, json: async () => body };
    },
    setTimeout: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {},
  };
  vm.runInNewContext(src, sandbox, { filename: 'client.js' });
  const plugin = def.factory(function () {
    throw new Error('client.js 不应再依赖 React 或 slots');
  });
  plugin.apply({
    on(name, fn) { (listeners[name] ||= []).push(fn); },
    get(name) { return name === 'sessions' ? sessions : undefined; },
    sessions,
  });

  const cmdListener = listeners['command/executed'][0];
  const startedText = '已开始后台生成 interpret 文档：C:\\tmp\\a.interpret.md';

  // 1) command/executed 立即到达：弹出一次“AI 正在工作”；随后首轮轮询取水位（不带 since）
  nextBodies = [{ ok: true, items: [], nextSeq: 1 }];
  cmdListener('session-a', 'h', { kind: 'success', text: startedText });
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /AI 正在工作/);
  await flush();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0], '/ai-history/status?session=session-a');
  assert.equal(timers.length, 1, '首轮水位后应安排下一次轮询');

  // 2) 后台写完：轮询拿到 completed=success → 写入完成，且停止轮询
  nextBodies = [
    {
      ok: true,
      items: [
        {
          seq: 2,
          stage: 'completed',
          kind: 'success',
          text: 'interpret 文档已写入：C:\\tmp\\a.interpret.md（2345 字符）',
        },
      ],
      nextSeq: 2,
    },
  ];
  timers.shift()();
  await flush();
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1], '/ai-history/status?session=session-a&since=1');
  assert.equal(notices.length, 2);
  assert.match(notices[1].text, /写入完成/);
  assert.match(notices[1].text, /2345 字符/);
  assert.equal(timers.length, 0, '收到 completed 后应停止轮询');

  // 3) 后台失败：触发“写入失败”
  nextBodies = [{ ok: true, items: [], nextSeq: 4 }];
  cmdListener('session-b', 'h', { kind: 'success', text: startedText });
  await flush();
  nextBodies = [
    {
      ok: true,
      items: [{ seq: 5, stage: 'completed', kind: 'error', text: 'ai-history /h 生成失败：模型超时' }],
      nextSeq: 5,
    },
  ];
  timers.shift()();
  await flush();
  const failNotice = notices.find((n) => /写入失败/.test(n.text));
  assert.ok(failNotice, '应弹出写入失败');
  assert.match(failNotice.text, /模型超时/);
  assert.equal(timers.length, 0);

  // 4) 无关命令 / 同步返回的失败：不轮询
  const fetchCountBefore = fetchCalls.length;
  cmdListener('session-c', 'other', { kind: 'success', text: startedText });
  cmdListener('session-d', 'h', { kind: 'error', text: 'ai-history /h 失败：ERR_HISTORY_PATH_NOT_FOUND' });
  await flush();
  assert.equal(fetchCalls.length, fetchCountBefore, '无关命令与同步失败不应发起轮询');

  // 5) 任务模式（/h <任务>）：command/executed 的“已把任务交给执行 AI”显示“AI 正在工作”，不误显示“已完成”
  const taskStarted = '已把任务交给当前会话的执行 AI：把 foo 改成返回 2\n工作区：C:\\tmp\\proj';
  nextBodies = [{ ok: true, items: [], nextSeq: 9 }];
  cmdListener('session-e', 'h', { kind: 'success', text: taskStarted });
  const taskStartNotice = notices[notices.length - 1];
  assert.match(taskStartNotice.text, /AI 正在工作/);
  assert.doesNotMatch(taskStartNotice.text, /已完成/);
  await flush();
  nextBodies = [
    {
      ok: true,
      items: [
        {
          seq: 10,
          stage: 'completed',
          kind: 'success',
          text: '执行 AI 自述已核验并写入：C:\\tmp\\proj\\proj.interpret.md（1234 字符）',
        },
      ],
      nextSeq: 10,
    },
  ];
  timers.shift()();
  await flush();
  const taskDone = notices[notices.length - 1];
  assert.match(taskDone.text, /写入完成/);
  assert.match(taskDone.text, /执行 AI 自述已核验并写入/);
});

// ---------------------------------------------------------------- 改动量阈值判据（delta）

t('delta：默认阈值与核心代码文件口径（排除测试/文档/锁文件/生成文件）', () => {
  assert.equal(DEFAULT_DELTA_THRESHOLDS.maxCoreChangedLines, 100);
  assert.equal(DEFAULT_DELTA_THRESHOLDS.maxAnchorStaleRate, 0.2);
  assert.equal(DEFAULT_DELTA_THRESHOLDS.maxPatchesBeforeCompact, 3);
  assert.equal(isCoreCodeFile('src/pricing.js'), true);
  assert.equal(isCoreCodeFile('index.js'), true);
  assert.equal(isCoreCodeFile('test.js'), false);
  assert.equal(isCoreCodeFile('src/foo.test.js'), false);
  assert.equal(isCoreCodeFile('tests/a.js'), false);
  assert.equal(isCoreCodeFile('README.md'), false);
  assert.equal(isCoreCodeFile('package-lock.json'), false);
  assert.equal(isCoreCodeFile('Cargo.lock'), false);
  assert.equal(isCoreCodeFile('proj.interpret.md'), false);
  assert.equal(isCoreCodeFile('proj.interpret.patch-01.md'), false);
  assert.equal(isCoreCodeFile('proj.interpret.draft.md'), false);
  assert.equal(isCoreCodeFile('src/a.min.js'), false);
  assert.equal(isCoreCodeFile('node_modules/x/index.js'), false);
});

t('delta：countChangedCoreLines 按 diff 增改行数（含删含增）统计', () => {
  const before = { 'a.js': ['line1', 'line2', 'line3'] };
  const after = { 'a.js': ['line1', 'line2X', 'line4'] };
  // LCS=1(line1)，删 2 增 2 → 4
  const r = countChangedCoreLines(before, after);
  assert.equal(r.total, 4);
  assert.equal(r.perFile[0].file, 'a.js');
  // 新增文件全部算增，删除文件全部算删
  const r2 = countChangedCoreLines({}, { 'a.js': ['x', 'y'], 'b.js': ['z'] });
  assert.equal(r2.total, 3);
  assert.equal(countChangedCoreLines({}, {}).total, 0);
});

t('delta/快照：.kilo/worktrees 等工具工作树不计入核心指纹与快照文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-kilo-ignore-'));
  try {
    fs.writeFileSync(path.join(dir, 'main.js'), 'export function main() { return 1; }\n');
    const kiloDir = path.join(dir, '.kilo', 'worktrees', 'wt1');
    fs.mkdirSync(kiloDir, { recursive: true });
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(kiloDir, `copy${i}.js`), 'export function main() { return 2; }\n');
    }
    const fp = snapshotCoreFingerprint(dir);
    assert.deepEqual(Object.keys(fp), ['main.js']);
    const snap = prepareFileInterpretation(dir, dir).snapshot;
    assert.ok(snap.files.every((f) => !f.relative.startsWith('.kilo/')), '快照不应包含 .kilo 内文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('delta：classifyInterpretDelta 满足任一 full 条件即 full，否则 patch；semanticMajor 只升级不降级', () => {
  const base = { hasBaseline: true, patchCount: 0, coreChangedLines: 10, anchorStaleRate: 0 };
  assert.equal(classifyInterpretDelta(base).mode, 'patch');
  assert.equal(classifyInterpretDelta({ ...base, coreChangedLines: 100 }).mode, 'patch'); // 阈值是「>100」
  assert.equal(classifyInterpretDelta({ ...base, coreChangedLines: 101 }).mode, 'full');
  assert.equal(classifyInterpretDelta({ ...base, anchorStaleRate: 0.2 }).mode, 'patch');
  assert.equal(classifyInterpretDelta({ ...base, anchorStaleRate: 0.21 }).mode, 'full');
  assert.equal(classifyInterpretDelta({ ...base, semanticMajor: true }).mode, 'full');
  // 即使机械信号很小，semanticMajor 依然 full（只升级）
  assert.equal(classifyInterpretDelta({ ...base, coreChangedLines: 1, semanticMajor: true }).mode, 'full');
  // 补丁累计 ≥ 3 压实
  const compact = classifyInterpretDelta({ ...base, patchCount: 3 });
  assert.equal(compact.mode, 'full');
  assert.equal(compact.compact, true);
  // 压实与「为什么 full」正交：大改同时补丁已 ≥3 也要压实（否则旧补丁链永远漏清）
  const compactBig = classifyInterpretDelta({ ...base, patchCount: 3, coreChangedLines: 200 });
  assert.equal(compactBig.mode, 'full');
  assert.equal(compactBig.compact, true, '大改同时补丁已 ≥3 也必须压实');
  assert.ok(compactBig.reasons.some((r) => r.includes('压实')), '压实原因必须写进 reasons');
  // 基线存在但旁挂 slices 不可读 → 保守重建完整基线，且原因不是「无既有基线」
  const unreadable = classifyInterpretDelta({ ...base, slicesUnreadable: true });
  assert.equal(unreadable.mode, 'full');
  assert.match(unreadable.reasons[0], /slices/);
  // 无基线 / 缺任务前指纹 → 保守 full
  assert.equal(classifyInterpretDelta({ ...base, hasBaseline: false }).mode, 'full');
  assert.equal(classifyInterpretDelta({ ...base, beforeMissing: true }).mode, 'full');
  // 没有任何「强制 patch」入口：semanticMajor=false 时完全由机械信号决定
  assert.equal(classifyInterpretDelta({ ...base, coreChangedLines: 500, semanticMajor: false }).mode, 'full');
});

t('delta：computeAnchorStaleness 计算旧锚点在新代码里的失效率', () => {
  const slices = {
    anchors: [
      { file: 'a.js', symbol: 'foo', status: 'resolved' },
      { file: 'a.js', symbol: 'gone', status: 'resolved' },
    ],
    citations: [
      { file: 'a.js', line: 1, endLine: 1, status: 'verified' },
      { file: 'a.js', line: 99, endLine: 99, status: 'verified' },
    ],
  };
  const current = [{ relative: 'a.js', content: 'export function foo() {\n  return 2;\n}\n' }];
  const r = computeAnchorStaleness(slices, current);
  assert.equal(r.total, 4);
  assert.equal(r.stale, 2); // gone 符号 + 越界行号 99
  assert.equal(r.rate, 0.5);
  assert.equal(computeAnchorStaleness(null, current).rate, 0);
});

t('delta：decideInterpretOutput + 完整 DSH 任务流（小改→补丁，累计压实，大改→新完整基线）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-delta-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const baselinePath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    const draftPath = path.join(dir, `${path.basename(dir)}.interpret.draft.md`);
    let counter = 0;
    const def = makeCommandCtx(async () => JSON.stringify({}));

    // 辅助：跑一次 /h <任务> 并在 turn/end 前模拟「改代码 + 写草稿」
    const runTask = async (mutate) => {
      counter++;
      const appended = [];
      const { session, agent } = makeTaskAgent({ sessionId: `sess-d-${counter}`, cwd: dir, appended, steered: [] });
      const beforeFp = snapshotCoreFingerprint(dir);
      const res = await def.handler({ rawInput: `改第 ${counter} 次`, commandId: `cmd-d-${counter}`, agent });
      assert.equal(res.kind, 'success');
      mutate();
      fs.writeFileSync(draftPath, makeTaskDoc(), 'utf8');
      def._sessionEvent(session, { type: 'turn/end', data: { turn: counter, reason: { kind: 'completed' } } });
      await waitForPendingFileInterpretations();
      const done = readInterpretStatus(`sess-d-${counter}`, 0).items.filter((e) => e.stage === 'completed');
      assert.equal(done.length, 1);
      assert.equal(done[0].kind, 'success');
      return done[0].text;
    };

    // 首次：无基线 → 完整基线
    const t1 = await runTask(() => {
      fs.writeFileSync(file, 'export function foo() {\n  return 1;\n  // r1\n}\n', 'utf8');
    });
    assert.match(t1, /完整基线/);
    assert.equal(fs.existsSync(baselinePath), true);
    assert.equal(fs.existsSync(draftPath), false);
    const bSlices = JSON.parse(fs.readFileSync(`${baselinePath}.slices.json`, 'utf8'));
    assert.equal(bSlices.delta.mode, 'full');
    assert.ok(bSlices.delta.coreFingerprint && bSlices.delta.coreFingerprint['a.js']);

    // 小改 1~3 次：每次几行 → 单开补丁文件，基线不动
    const baselineMtimeBefore = fs.statSync(baselinePath).mtimeMs;
    for (let i = 1; i <= 3; i++) {
      const text = await runTask(() => {
        fs.writeFileSync(file, `export function foo() {\n  return 1;\n  // r${i}\n}\n`, 'utf8');
      });
      assert.match(text, /补丁文件/);
    }
    assert.equal(fs.statSync(baselinePath).mtimeMs, baselineMtimeBefore, '小改不应覆盖基线');
    assert.equal(listPatchFiles(baselinePath).length, 3);
    assert.equal(patchFilePath(baselinePath, 1).endsWith('.interpret.patch-01.md'), true);
    const p1 = JSON.parse(fs.readFileSync(`${patchFilePath(baselinePath, 1)}.slices.json`, 'utf8'));
    assert.equal(p1.delta.mode, 'patch');
    assert.equal(p1.delta.coreFingerprint, null, '补丁不携带指纹，基线才是指纹基准');

    // 第 4 次小改：补丁已累计 3 个 → 压实成新完整基线，旧补丁链被清掉
    const tCompact = await runTask(() => {
      fs.writeFileSync(file, 'export function foo() {\n  return 1;\n  // r4\n}\n', 'utf8');
    });
    assert.match(tCompact, /压实补丁链/);
    assert.equal(listPatchFiles(baselinePath).length, 0, '压实后旧补丁链应被清除');
    const cSlices = JSON.parse(fs.readFileSync(`${baselinePath}.slices.json`, 'utf8'));
    assert.equal(cSlices.delta.compact, true);

    // 大改（>100 行核心代码）：semanticMajor=false 也生成新完整基线
    const tBig = await runTask(() => {
      const lines = ['export function foo() {', '  return 1;'];
      for (let k = 0; k < 120; k++) lines.push(`  // big line ${k}`);
      lines.push('}', '');
      fs.writeFileSync(file, lines.join('\n'), 'utf8');
    });
    assert.match(tBig, /完整基线/);
    const bigSlices = JSON.parse(fs.readFileSync(`${baselinePath}.slices.json`, 'utf8'));
    assert.equal(bigSlices.delta.mode, 'full');
    assert.ok(bigSlices.delta.coreChangedLines > 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('delta：semantic-major 声明升级为完整基线且标记不留在正文', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-delta-sm-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const baselinePath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    const draftPath = path.join(dir, `${path.basename(dir)}.interpret.draft.md`);
    const def = makeCommandCtx(async () => JSON.stringify({}));
    // 先建立基线
    const a1 = makeTaskAgent({ sessionId: 'sm-1', cwd: dir, appended: [], steered: [] });
    await def.handler({ rawInput: 'init', commandId: 'sm-c1', agent: a1.agent });
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n  // tiny\n}\n', 'utf8');
    fs.writeFileSync(draftPath, makeTaskDoc(), 'utf8');
    def._sessionEvent(a1.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();

    // 仅改 1 行，但草稿声明语义骨架 → 升级为完整基线
    const a2 = makeTaskAgent({ sessionId: 'sm-2', cwd: dir, appended: [], steered: [] });
    await def.handler({ rawInput: '小改但触及语义骨架', commandId: 'sm-c2', agent: a2.agent });
    fs.writeFileSync(file, 'export function foo() {\n  return 2;\n  // tiny\n}\n', 'utf8');
    fs.writeFileSync(draftPath, `${SEMANTIC_MAJOR_MARKER}\n${makeTaskDoc()}`, 'utf8');
    def._sessionEvent(a2.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();

    const slices = JSON.parse(fs.readFileSync(`${baselinePath}.slices.json`, 'utf8'));
    assert.equal(slices.delta.mode, 'full');
    assert.equal(slices.delta.semanticMajor, true);
    assert.ok(slices.delta.coreChangedLines <= 100);
    assert.equal(fs.readFileSync(baselinePath, 'utf8').includes('ai-history: semantic-major'), false, '标记不应留在正文');
    assert.equal(listPatchFiles(baselinePath).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('delta：deltaSlicesMeta 仅在 full 时携带 coreFingerprint', () => {
  const dFull = { mode: 'full', compact: false, coreChangedLines: 5, anchorStaleRate: 0, anchorStale: 0, anchorTotal: 3, patchCount: 0, semanticMajor: false, reasons: [], thresholds: DEFAULT_DELTA_THRESHOLDS };
  const dPatch = { ...dFull, mode: 'patch' };
  assert.ok(deltaSlicesMeta(dFull, { 'a.js': ['x'] }, 'p').delta.coreFingerprint);
  assert.equal(deltaSlicesMeta(dPatch, { 'a.js': ['x'] }, 'p').delta.coreFingerprint, null);
});

t('delta：基线 slices 损坏时保守重建完整基线（不误报「无既有基线」），且可复用调用方快照', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-delta-corrupt-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const baselinePath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    fs.writeFileSync(baselinePath, '# 旧基线\n', 'utf8');
    fs.writeFileSync(`${baselinePath}.slices.json`, '{broken json', 'utf8');
    const before = snapshotCoreFingerprint(dir);
    // 基线存在但 slices 损坏 → full，原因如实说明 slices 不可读
    const plan = decideInterpretOutput({ workspace: dir, baselinePath, beforeFingerprint: before, draftText: makeTaskDoc() });
    assert.equal(plan.decision.mode, 'full');
    assert.match(plan.decision.reasons[0], /slices/);
    assert.equal(plan.finalPath, baselinePath);
    // 形状不对（数组/缺 files）同样当作不可读
    fs.writeFileSync(`${baselinePath}.slices.json`, '[]', 'utf8');
    const plan2 = decideInterpretOutput({ workspace: dir, baselinePath, beforeFingerprint: before, draftText: makeTaskDoc() });
    assert.equal(plan2.decision.mode, 'full');
    assert.match(plan2.decision.reasons[0], /slices/);
    // 传入 currentSnapshot 时不再重新遍历工作区（workspace 不存在也不应抛错）
    const snap = { files: [], target: dir, kind: 'directory' };
    const plan3 = decideInterpretOutput({
      workspace: path.join(os.tmpdir(), 'ai-history-no-such-workspace-xyz'),
      baselinePath: path.join(dir, 'other.interpret.md'),
      beforeFingerprint: {},
      currentSnapshot: snap,
    });
    assert.equal(plan3.currentSnapshot, snap);
    assert.equal(plan3.decision.mode, 'full');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h <任务>：任务开始时清掉遗留草稿，旧草稿不会被当成本轮当场自述', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-stale-draft-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const draftPath = path.join(dir, `${path.basename(dir)}.interpret.draft.md`);
    const baselinePath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    // 模拟上一次崩溃遗留的草稿
    fs.writeFileSync(draftPath, makeTaskDoc(), 'utf8');
    const appended = [];
    const steered = [];
    const def = makeCommandCtx(async () => JSON.stringify({}));
    const { session, agent } = makeTaskAgent({ sessionId: 'stale-1', cwd: dir, appended, steered });
    const res = await def.handler({ rawInput: '改一下 foo', commandId: 'stale-c1', agent });
    assert.equal(res.kind, 'success');
    assert.equal(fs.existsSync(draftPath), false, '任务开始时应清掉遗留草稿');
    // 本轮执行 AI 没写草稿 → 必须报错，而不是把旧草稿当成本轮自述落盘
    def._sessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();
    const completed = readInterpretStatus('stale-1', 0).items.filter((e) => e.stage === 'completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].kind, 'error');
    assert.match(completed[0].text, /ERR_HISTORY_TASK_REPORT_MISSING/);
    assert.equal(fs.existsSync(baselinePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('/h <任务>：补丁写盘失败时错误说明写在补丁旁（不误报到基线旁），草稿保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-history-patch-err-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n}\n', 'utf8');
    const draftPath = path.join(dir, `${path.basename(dir)}.interpret.draft.md`);
    const baselinePath = path.join(dir, `${path.basename(dir)}.interpret.md`);
    const def = makeCommandCtx(async () => JSON.stringify({}));
    const appended = [];
    const steered = [];

    const startTask = async (sid, cmdId) => {
      const { session, agent } = makeTaskAgent({ sessionId: sid, cwd: dir, appended, steered });
      const res = await def.handler({ rawInput: '小改 foo', commandId: cmdId, agent });
      assert.equal(res.kind, 'success');
      return session;
    };

    // 第一次：建立基线
    const s1 = await startTask('pe-1', 'pe-c1');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n  // r1\n}\n', 'utf8');
    fs.writeFileSync(draftPath, makeTaskDoc(), 'utf8');
    def._sessionEvent(s1, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();
    assert.equal(fs.existsSync(baselinePath), true);
    const baselineMtime = fs.statSync(baselinePath).mtimeMs;

    // 第二次：小改 → 目标补丁 patch-01；预先在 patch-01 的 slices 路径放一个目录让写盘失败
    const s2 = await startTask('pe-2', 'pe-c2');
    fs.writeFileSync(file, 'export function foo() {\n  return 1;\n  // r2\n}\n', 'utf8');
    fs.writeFileSync(draftPath, makeTaskDoc(), 'utf8');
    const patchPath = path.join(dir, `${path.basename(dir)}.interpret.patch-01.md`);
    fs.mkdirSync(`${patchPath}.slices.json`, { recursive: true });
    def._sessionEvent(s2, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
    await waitForPendingFileInterpretations();

    const p1 = readInterpretStatus('pe-1', 0).items.filter((e) => e.stage === 'completed');
    assert.equal(p1.length, 1);
    assert.equal(p1[0].kind, 'success');
    const p2 = readInterpretStatus('pe-2', 0).items.filter((e) => e.stage === 'completed');
    assert.equal(p2.length, 1);
    assert.equal(p2[0].kind, 'error');
    assert.match(p2[0].text, /ERR_HISTORY_SLICES_WRITE_FAILED/);
    assert.equal(fs.existsSync(`${patchPath}.error.txt`), true, '错误说明应写在补丁旁');
    assert.equal(fs.existsSync(`${baselinePath}.error.txt`), false, '不应误报到基线旁');
    assert.equal(fs.statSync(baselinePath).mtimeMs, baselineMtime, '基线不应被改动');
    assert.equal(fs.existsSync(draftPath), true, '失败时草稿保留，便于排查/重试');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 逐个 await 执行
for (const { name, fn } of queue) {
  await at(name, fn);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
