# WorkBuddy 适配层：桥命令与 DSH 对位

## 适配层结构

```
ai-history/                       ← 同一个目录，同时是 DSH 插件与 WorkBuddy 插件
├── package.json / index.js / client.js / cordis.patch.yml   ← DSH 适配层（未改动）
├── lib/*.js                                                 ← 核心层（唯一事实来源，含 interpret-delta.js 判据）
├── .workbuddy-plugin/plugin.json                            ← WorkBuddy 清单
├── ai.workbuddy/assets/icon.svg                             ← 市场图标
└── skills/ai-history/
    ├── SKILL.md                                             ← WorkBuddy 技能（执行 AI 读它）
    ├── scripts/bridge.mjs                                   ← 确定性桥（薄封装 core lib）
    └── references/modes.md                                  ← 本文件
```

WorkBuddy 的组件模型只有「技能 / 连接器 / 命令行工具」，没有 DSH 的 `commands.register` 与浏览器 `client.js`。因此适配方式是**技能 + 薄 CLI 桥**：执行者本人在 WorkBuddy 会话内写自述，确定性处理全部委托给 core `lib/`。

## 子命令一览

所有子命令成功时向 stdout 写 JSON（含 `ok: true`），失败时向 stderr 写 `{ ok: false, code, error }` 并以非 0 退出。

| 子命令 | 参数 | 复用的核心函数 |
|---|---|---|
| `parse` | `<rawInput>` `[--cwd <dir>]` | `parseInterpretInput` |
| `task-context` | `[--cwd <dir>] [--task <text>]` | `resolveTaskWorkspace`、`buildTaskSelfReportInstruction` |
| `delta-before` | `[--cwd <dir>] [--out <file>]` | `snapshotCoreFingerprint` |
| `prepare` | `<inputPath>` `[--cwd <dir>] [--out <file>]` | `prepareFileInterpretation` |
| `finalize` | `<preparedJson>` `[draftPath]` | `finalizeFileInterpretation` |
| `finalize-posthoc` | `<inputPath>` `<draftPath>` `[--cwd <dir>]` | `prepareFileInterpretation` + `finalizeFileInterpretation` |
| `finalize-task` | `<draftPath>` `[--cwd <dir>] [--before <json>]` | `resolveTaskWorkspace` + `decideInterpretOutput` + `finalizeFileInterpretation` / `writeFileInterpretationError` |
| `error` | `<preparedJson>` `<message>` | `writeFileInterpretationError` |
| `history-bundle` | `<eventsJson>` `[--out <file>]` | `buildHistoryBundleFromEvents` + `buildHistoryPrompt` |
| `version` | 无 | — |

`draftPath` 省略时 `finalize` 从 stdin 读取草稿文本。

## 迭代自述的改动量阈值（delta）

任务模式每次都把当场自述写到 `draftPath`，收尾时由 `lib/interpret-delta.js` 按阈值决定落成哪里：

- **完整新基线**（`<名>.interpret.md`，覆盖旧基线、压实时清掉旧补丁链）——满足任一：
  1. 核心代码增改 > 100 行（含删含增；排除测试/文档/锁文件/生成文件）；
  2. 旧基线锚点失效率 > 20%；
  3. 命中语义骨架（草稿首行 `<!-- ai-history: semantic-major -->`，只升级不降级）；
  4. 补丁累计 ≥ 3 个（压实）；
  5. 无既有基线、旧基线旁挂 slices 缺失/损坏，或缺少任务前指纹（保守落成完整基线）。
- **单开补丁文件**（`<名>.interpret.patch-NN.md`，不动基线）——以上都不满足时。

补丁是相对当前基线的增量：只要本次落成完整基线（无论因哪条触发），旧补丁就已被新基线覆盖，一律清掉（不会与新基线混链，也不会被下一次 `listPatchFiles` 重复计数）；补丁累计 ≥ 3 个只是强制触发完整基线的一条条件。

`finalize-task`、`processTaskReportJob`（DSH）共用 `decideInterpretOutput`；完整基线的 `.slices.json` 会记下 `delta.coreFingerprint`（基线时刻的核心代码行指纹，供审计/追溯），但每次判定都要求本次任务前的实时指纹（DSH 在 `startTaskReportJob` 抓、WorkBuddy 用 `delta-before` 在改代码前抓），缺失时保守落成完整基线，不拿旧指纹凑合。`task-context` 会清掉上次遗留的草稿，保证收尾读到的只能是本轮当场写下的自述。

## 与 DSH 的对位

| 环节 | DSH 适配层 | WorkBuddy 适配层 |
|---|---|---|
| 入口 | `index.js` `apply(ctx)` + `/h` 命令 | `SKILL.md` 三模式路由 |
| 输入解析 | `parseInterpretInput` | 桥 `parse` → 同一函数 |
| 快照 / 提示词 | `prepareFileInterpretation` | 桥 `prepare` → 同一函数 |
| 模型 / 写作 | `config.chat` 或 `createGatewayChat`（事后）；`agent.steer` 让执行 AI 当场写（任务） | 执行 AI 本人写（两种模式都不额外调模型） |
| 收尾核验 | `processTaskReportJob` / `finalizeFileInterpretation` | 桥 `finalize-task` / `finalize-posthoc` → 同一函数 |
| 进度通知 | 进程内 status hub + `GET /ai-history/status` 轮询 + `client.js`（不写 session 日志） | 命令即时返回 JSON 结果，由执行 AI 向用户汇报 |
| 机械核验产物 | `<输出>.interpret.md` + `.slices.json` / `.error.txt` | 完全相同 |
| 核心层 | `lib/*.js` | `lib/*.js`（同一份，零改动） |

## 错误码与失败处理

- `ERR_HISTORY_TASK_REPORT_MISSING`：任务模式下执行 AI 没写出自述草稿或草稿为空 → 写 `<输出>.error.txt`，如实告知写入失败，不得编造文档。
- `ERR_HISTORY_EMPTY_COMPLETION` / `ERR_HISTORY_EMPTY_INTERPRETATION`：草稿为空或过短 → 不写文档。
- `ERR_HISTORY_SLICES_WRITE_FAILED`：旁挂 `.slices.json` 写失败 → 主文档已写入，但抛出错误并留 `.slices.json.error.txt`。
- `ERR_HISTORY_TASK_CWD_MISSING`：任务模式下当前会话没有绑定工作区目录（不回退 `process.cwd()`）→ 提示先打开/选择目录，或改用 `/h <目录>`。
- `ERR_HISTORY_TASK_WORKSPACE_NOT_FOUND`：会话绑定的工作区目录不存在 → 提示重新打开/选择该目录，或改用 `/h <目录>`。
- `ERR_HISTORY_TASK_WORKSPACE_NOT_DIR`：会话绑定的工作区不是目录。
- `ERR_HISTORY_BINARY_PATH` / 路径不存在：事后解读目标不可读 → 用 `error` 子命令写 `.error.txt`。

## 已知边界

- WorkBuddy 技能是「提示词 + 工具说明」，不提供 DSH 那种输入框 `/h` 命令自动触发与浏览器通知；由用户以自然语言触发，或由执行 AI 在识别到「写自白书 / 解读 / /h」时按 `SKILL.md` 执行。
- 事后解读模式在 WorkBuddy 中由执行 AI 本人依 `prompt` 撰写，本质上仍是「读代码后写的解读」，与 DSH 中另起一次 `config.chat` 调用一样，都不构成对原执行者理解力的证明；只有任务模式（执行者当场自述）具备被审查资格。
- 本桥零网络代码：需要用 `lib/llm.js` 默认网关时，仍由 DSH 侧触发；WorkBuddy 侧不额外引入网络出口。
