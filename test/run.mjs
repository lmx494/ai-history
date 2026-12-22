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
import { apply, waitForPendingFileInterpretations } from '../index.js';
import { stripOuterQuotes } from '../lib/session-bundle.js';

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
  return registrations[0];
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

// 逐个 await 执行
for (const { name, fn } of queue) {
  await at(name, fn);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
