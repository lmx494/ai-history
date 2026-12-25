# ai-history：run 轨迹 → 分步实录与学习草稿（history 槽位零件）

> 一个 DSH 插件 / workflow-engine 零件：把一轮 run 的执行轨迹（`HistoryRunBundle`）
> 总结成 `HistoryOutput` 草稿——**分步实录 `historyMd`**（AI 自述本轮逐步如何完成的 markdown 文档）、
> 整体交付说明、摘要、知识卡候选、可选 pack 草稿。
> **只产草稿：不写正式记忆库、不自动改 pack，`humanReviewed` 恒为 `false`，等人来定稿。**

---

## 一句话

workflow-engine 跑完一轮多步任务后，ai-history 负责"最后一公里"：
读轨迹、读审查结论、读检索证据，起草这轮 run 发生了什么、AI 一步步是怎么做完的、
哪些值得沉淀成知识卡。

`historyMd` 的读者有两个：**想复盘这轮 run 的人**，和**要审查这份实录写得对不对的人**——
所以它只允许基于 bundle 里有记录的内容，禁止脑补过程。

它有两种用法，**同一份代码、同一套铁律**：

1. **独立 DSH 插件**：注册 `ai_history` 工具与 `/h` 命令，agent 或用户可随时调用；`/h <路径>` 可把指定文件/目录生成 Markdown interpret 文档，`/h <任务>` 先让执行 AI 在当前工作区完成任务并当场写下自述，`/h` 不带参数时生成当前会话的 run 实录；
2. **workflow-engine 的 history 槽位**：检测到 `workflowBus` 时注册 `history` 槽位
   （`standaloneCapable: true`，能力 `generate_history_artifact`），在 `/srh`、`/wsrh`
   这类带 `h` 的命令里作为门禁之后的尾段被调用；不带 `h` 的命令（`/sr`、`/wsr`）不会触发它。

在生态里，本仓库是流水线最后一步的 `history` 零件：检索来自 [dsh-memory-domains](https://github.com/lmx494/dsh-memory-domains)、
规划来自 [whitebox-workflow](https://github.com/lmx494/white_box-work)、审查来自 [dsh-ai-review](https://github.com/lmx494/dsh-ai-review)，
而把它们按顺序接起来的润滑层是 [workflow-engine](https://github.com/lmx494/workflow_engine)。每个零件都能单独安装使用，
装齐后才会在同一命令里协作——实录只基于本次 run 的真实轨迹，不编造过程。

## 定位声明：自述最好由执行 AI 自己写；事后解读只是另一个 AI 的解读

这个工具产出的“目的自述、运行推演、步骤实现与代码定位”，**作者是谁决定了它是什么**：

- **理想形态——执行者自己的自述（可审查）**：由执行/写代码的那个 AI 自己在完成实现时（或 run 结束当场）写下：我理解的目标是什么、我实际是怎么跑通的、哪一步实现在哪里（`文件:行号` / `文件#符号` 定位）、我哪里不确定。
  只有**执行者自己写出来的**，才是可被对照审查的真实自述——人（或异源审查）才能拿它去核对“你说你理解了 X，代码实际是不是 X”“你说实现在这里，代码是不是这样做”“你当时哪里在猜”。workflow 的 `history` 槽位（基于本次 run 的 `HistoryRunBundle` 生成 `historyMd`）就是朝这个方向设计的。
- **事后解读——另一个 AI 的解读（不可冒充自述）**：`/h <路径>` 是**后一个 AI 读已有代码**写出来的文档。它依然有用：快速带你读懂一个文件/目录、给出可跳转的代码定位把手；可以作为一个第三方评测；但它的性质是**另一个 AI 的阅读理解**，不是执行者的真实自述。**不能用它来证明“执行 AI 当时明白了/按要求实现了”**；要审查执行过程，应看执行阶段当场留下的轨迹与自述。

代码里的机械核验（行号/符号是否存在）对两种形态都只保证“定位真实存在”，不改变“谁写的”这一作者归属问题。

`/h` 已把这两种形态做成**可选择的两种模式**：`/h <路径>` 是纯事后解读；`/h <任务>` 则是先让当前会话的执行 AI 在它的工作区里完成任务，再由它当场写下同一份 6 节自述——后者才是可审查的执行者自述（详见下方 `/h 人命令`）。

## 输入 / 输出

- **输入 `HistoryRunBundle`**：`{ runId, goal, checkpoint, whiteboxDecisionsSummary, stepResults, reviewVerdicts, retrievedEvidence }`。
  `checkpoint.runId` 必须与 `bundle.runId` 一致（同一 run 的快照，防串 run）。
- **输出 `HistoryOutput`**：`{ runId, overallGuideMd, historyMd, summary, memoryCandidates[], packDraft?, humanReviewed: false }`。
  - `historyMd`：分步实录 markdown，固定章节结构（结论 / 目标与决策 / 分步实录 / 审查结论 / 证据与来源 / 遗留问题）；
  - 每张知识卡强制 `origin: 'ai_history'`、`status: 'candidate'`、`human_reviewed: false`。

## 铁律（fail-closed，违反即抛错）

- **只基于证据**：知识卡的 `source` 必须是检索证据的 `source` 原值，
  或审查 finding 的 `review:<reviewId>#<findingId>`；`evidence` 必须是该来源原文的连续片段。
  伪造来源、编造引文 → `ERR_HISTORY_UNTRACEABLE_CANDIDATE`。
- **无来源不产候选**：没有可用证据/finding 时 `memoryCandidates` 必须为空，否则 `ERR_HISTORY_NO_SOURCE_CANDIDATE`。
- **占位不进场**：`TBD`/`待定`/`待确认` 等占位来源和占位 finding msg 既不进提示词也不能成为候选来源。
- **只产草稿**：`humanReviewed`/`human_reviewed` 写 `true`、`status` 非 `candidate`、`origin` 非 `ai_history` 一律拒绝。
- **严格 JSON**：模型输出必须是纯 JSON（不接受 markdown 围栏或前后缀文本）。
- **runId 对账**：输出 `runId` 必须等于输入 `runId`。
- **historyMd 必填**：缺失或过短（<20 字符）直接被契约校验拒绝。

## 模型调用

网络代码只存在于 `lib/llm.js` 一个出口（OpenAI 兼容 `chat/completions`）：

- **默认**：DSH 内置网关 `http://127.0.0.1:8326/v1`（端口可用 `DSH_OPENAI_GATEWAY_PORT` 覆盖），
  API key 依次取 `DSH_OPENAI_GATEWAY_API_KEY` 环境变量 → `config.apiKey` → `~/.dsh/openai-gateway/api-key`。
- **注入**：`config.chat`（函数）优先级最高，测试与 workflow-engine 嵌入场景用它整体替换。
- **关闭**：`config.gateway: false` 且未注入 `chat` 时 fail-closed（`ERR_HISTORY_NO_CHAT`），适合无网络环境。

可配项：`historyModel`（默认 `deepseek-account/deepseek-flash`）、`baseUrl`、`apiKeyFile`、`apiKey`、`historyTimeoutMs`（默认 180s）。

## 配置（cordis.patch.yml）

```yaml
- insert:
    - id: ai-history
      name: 'ai-history'
      config:
        enabled: true
        # historyModel: 'deepseek-account/deepseek-flash'
        # baseUrl: 'http://127.0.0.1:8326/v1'
        # gateway: false
```

## /h 人命令

在 Cordis 宿主已安装 `@deepseek-ai/dsh-commands` 时，ai-history 注册 `/h` 人命令，有三种用法：

1. **`/h <文件或目录路径>`：生成“事后解读 AI 的理解自述 + 主链路精读”文档**
   - **定位（阅读 AI 的理解自白书，不是权威说明书，也不是执行者自述）**：生成完全交给模型，不设人审前置。人的角色是阅卷人——通过模型自己写出的「我理解的目的」「一次具体输入的实际运行推演」「我没把握/在猜的地方」和步骤化实现精读，在几分钟内判断这个**阅读 AI** 到底读没读懂，而不是逐行通读代码。注意按上方《定位声明》：`/h <路径>` 是**后一个 AI 读代码的解读**，不能当作执行 AI 当时理解与实现的自述来审查（审查执行过程请用 run 实录/执行者自述）；
   - **固定 6 节骨架**：`1. 我理解的目的（AI 自述）`（区分代码事实与“我推测”的意图、点出最容易被误解的一点）→ `2. 它实际跑起来是什么样（一次运行推演）`（**极简运行路径概览/路线图**：一条典型主路径 3–5 拍、每拍一句话「谁 → 做了什么 / 交给谁」，**不写任何代码引用**、不展开实现细节，正文 ≤600 字；路径不得跳步、产物都能看出谁产出的；prompt/指令的构造与组成交给第 4 节写清）→ `3. 主链路总览与模块分工` → `4. 逐步实现详解`（严禁函数说明书，按步骤写清输入/实现机制/输出/边界）→ `5. 我没把握 / 在猜的地方`（3–5 条具体存疑点）→ `6. 补充参考`；
   - **核验口径写在文末**：落盘时自动追加「核验口径说明」——未标 `[未核验]` 只代表行号/符号在已读快照里真实存在，**不代表 AI 的理解正确**；
   - 读取目标路径：文件直接读取；目录递归读取文本文件（自动跳过 `node_modules`、`.git`、`dist`、`build` 等目录以及二进制/超大文件），把目录树与文件内容（带行号）交给当前配置的模型；
   - **目录快照按重要性分配预算**（`lib/code-importance.js`）：入口文件（index/main/app/cli）、被 import/require 引用次数多的文件、体量大的代码文件优先拿到预算，文档类降权；不再按文件名字母序「读到 40 个就停」，核心文件也不再被一刀切 8k 截断；
    - **候选文件不再硬砍**：候选数 ≤ 上限（200）时**全部参与解读**，一个不丢；只有超过上限才按「入口文件 + 分数最高的核心文件」保底、其余按重要性分数从高到低补足名额，落选者按分数从低到高淘汰，并把每个淘汰项与原因写进 `.slices.json` 的候选清单（淘汰项按重要性排序，示例先列最接近入选门槛的文件，便于人工复核）；
   - **符号锚点与行号定位**：提示词要求每步给 2–4 处定位（以 `文件:行号区间` 为主，可搭配 `文件#符号` 锚点）；第 4 节每步的定位行必须挂**本步骤的主入口函数**（不是它调用的辅助函数），区间覆盖其完整实现体；模型写锚点即使自带 `@行号` 也会被本地索引真值整体覆盖纠正，解析不到的锚点原样保留、记入 `unresolvedAnchors`；兜底扫描跳过反引号内举例，避免把 `a.com:80` 这类字面量误标 `[未核验]`；
    - **引文机械核验（三态）**：文档里所有 `file:line` 引用逐条核对「文件是否在已读取范围内」「行号是否越界」，结果分三类——`verified`（行号在已读取范围内）、`[未核验]`（文件不在快照里，或行号超出**原始文件总行数**）、`[不可见]`（行号在原始文件内但落在被截断掉的区段，无法确认）；原始总行数按**完整文件**统计（在字符截断与 2MB 读取上限之前，单文件与目录两条路径都如此），被截断文件的合法后续行不会被误判为越界；
   - **旁挂 `.slices.json`**：在 interpret 文档旁写 `<输出名>.slices.json`，记录参与解读的文件清单、每个文件的重要性分数/被引用次数/符号索引/原始总行数/可见行数、**完整候选清单**（含分数、被引用次数、是否入选、淘汰原因）、锚点逐条解析结果（成功/失败与原因）以及引文核验三态统计；
   - **写盘失败不静默**：`.slices.json` 写失败会抛 `ERR_HISTORY_SLICES_WRITE_FAILED`（带 `slicesPath` 与原始 `cause`），并在 `<输出名>.interpret.md.error.txt` 留下说明，不覆盖已生成的主文档；
   - 生成中文 Markdown interpret 文档：文件目标写入同目录 `<file>.interpret.md`（`demo.js` → `demo.js.interpret.md`）；目录目标写入目录内部 `<dir>/<目录名>.interpret.md`（`demo` → `demo\demo.interpret.md`）；
   - **命令立即返回**：路径校验和目标读取同步完成，模型生成放到后台（通常需要 1–2 分钟），期间输入框可继续使用；完成后再写入对应 `.interpret.md`；
   - 若后台生成失败，会写入对应 `.interpret.md.error.txt` 说明错误，且不会覆盖已存在的有效 interpret 文档；
   - 路径可用引号包裹（成对或粘贴时只带单侧引号也可），也可用相对路径（按当前会话 cwd 解析）；路径不存在、指向二进制文件或空文件时立即返回明确错误，不调用模型，不写文件。
2. **`/h <任务>`：先完成这个任务，再由执行 AI 当场写下自述（执行者自述）**
   - **定位**：这是《定位声明》里“理想形态”的落地——任务就是任务，**不需要额外给路径**：指令通过 `agent.steer` 交给**当前会话的执行 AI**，它就在会话当前工作区（cwd）里先用工具真实完成任务（改代码、需要新文件就自己建），完成后**立即用文件写入工具**把自述草稿写到 `<工作区>/<目录名>.interpret.draft.md`。不调用 `config.chat`，没有第二个模型参与；
   - **固定 6 节与格式不变**：目的自述 / 一次运行推演（极简运行路径概览：3–5 拍、每拍一句话、**不写代码引用**、不展开实现细节、≤600 字）/ 主链路总览 / 逐步实现详解（每步 5 个加粗项 + `代码定位` 双轨：`文件#符号` 与 `文件:行号区间`，路径相对当前工作区、行号以任务完成后的最终文件为准）/ 存疑点 / 补充参考；
   - **迭代自述的改动量阈值（`lib/interpret-delta.js`，双宿主共用）**：这份工作区已有基线自述、后来又做修改时，**不把新解释追加到原文件**，而是按改动量决定落成哪里——满足任一即「完全生成一份新的完整基线」（覆盖旧基线；旧补丁链一并清掉，因为补丁是相对旧基线的增量）：① 核心代码增改 > 100 行（按行级 diff 含删含增，排除测试/文档/锁文件/生成文件）；② 旧基线锚点失效率 > 20%；③ 命中语义骨架（执行 AI 在草稿首行加 `<!-- ai-history: semantic-major -->` 声明，该标记**只升级不降级**）；④ 补丁累计 ≥ 3 个（压实）。都不满足则「单开一个补丁文件」`<工作区>/<目录名>.interpret.patch-NN.md`（不动基线）。阈值判据是机械的，语义骨架只能把结果推向完整基线、不能强制降级为补丁；
   - **本轮结束自动核验**：执行 AI 本轮结束（`turn/end`）时，插件重新读取**任务完成后的最终代码**做工作区快照，读回草稿，用任务前抓取的核心代码指纹按上述阈值决定输出到基线还是补丁文件，再走与事后解读相同的 `finalizeFileInterpretation`（锚点解析、`file:line` 三态核验、文末追加「核验口径说明」、旁挂 `.slices.json`，并在 `delta` 字段记录判定原因与指标），弹出「写入完成」通知；若草稿缺失或核验失败，会在本次目标旁写 `.error.txt`（补丁失败就写在补丁路径旁，不误报到基线旁）并提示「写入失败」（不静默通过）；
   - **输入解析规则**：整段就是一个存在的路径 → 事后解读；看起来像路径（单段含分隔符/`~`/点开头/扩展名，或整段被引号包住）却不存在 → 仍按路径报错、不误当任务；其余输入（含普通任务文本、任务里提到路径）→ 任务模式；含空格路径请加引号（`"C:\my dir"`）；
   - **进度与超时**：命令立即返回并提示「AI 正在工作」；等待执行 AI 结束的超时为 45 分钟，超时会移除待收尾任务并提示错误；同一会话重复发起会顶掉旧任务（避免 `turn/end` 错配到旧任务）；
   - 限制：依赖执行 AI 遵守指令写文档；若它中途向用户提问导致本轮提前结束，会被当作本轮结束立即核验（此时文档多半缺失，会落到 `.error.txt` 提示）。
3. **`/h`（不带路径）：生成当前会话实录**
   - 读取当前会话最近一个已结束且有模型步骤的轮次，只提取可见 assistant 文本、工具调用与工具结果，构造 `HistoryRunBundle`，再使用当前配置（`config.chat` 或内置网关）生成一份 `HistoryOutput` 草稿，并返回文本摘要（`runId`、`summary`、`historyMd` 长度、`memoryCandidates` 数量、`packDraft` 等）；
   - 无可用模型步骤时返回明确错误，不调用模型，不生成空草稿；`runId` 始终自动生成为 `ai-history-<时间戳>`。

- 输入方式：直接输入 `/h 路径` 后按一次回车即可执行；命令会立即在输入框上方显示持久的“AI 正在工作：已开始后台生成 interpret 文档……”状态，写完后会再提示“写入完成”（失败提示“写入失败”）。通知由 `client.js` 调用 DSH 原生 `conversation.input.for(scope).notify('info', ...)` 展示，在欢迎页(hero)和普通输入框(composer)都可见，专门解决空会话中只有 command 节点、chat 视图未激活导致命令卡片不可见的问题。
  - 进度传递机制：DSH 的 `command/executed` 是浏览器本地一次性回执（服务端 `ctx.emit` 无法推到浏览器），因此后台进度（`started` / `completed`）由服务端写入**进程内内存**（不写 session 日志——自定义会话事件类型会被当前 harness 的会话恢复器拒绝解析，导致该会话日志损坏、无法打开/新建），客户端在 `/h` 发起后轮询 `GET /ai-history/status?session=<id>[&since=<seq>]`（`ctx.webServer` 注册的只读同源接口），并与 `command/executed` 去重合并，保证“开始”和“完成”各只提示一次。
- 限制：未安装 `@deepseek-ai/dsh-commands` 时自动跳过注册（fail-open），不影响 `ai_history` 工具与 history 槽位。

### 按回车后的实际流程

1. 输入 `/h C:\path\to\project`，按一次回车即可，不需要再按第二次。
2. 命令会立即返回，输入框上方出现持久提示：`AI 正在工作：已开始后台生成 interpret 文档：<输出路径>`；此时输入框可以继续使用，不需要等待。
3. 模型在后台生成完成后，文件会自动出现在目标文件夹内部：`C:\path\to\project\project.interpret.md`（文件目标则在同目录生成 `<file>.interpret.md`），同时输入框上方弹出 `写入完成：interpret 文档已写入：...` 通知。不会把整篇文档贴在对话里，也不需要手动保存。
4. 若后台生成失败，同目录会写入 `<...>.interpret.md.error.txt`，并弹出 `写入失败：...` 通知；已存在的有效 interpret 文档不会被覆盖。

### 与 `/wsrh` 的关系

- `/wsrh` 是 workflow-engine 润滑层注册的命令，流程为 `planner(whitebox) → retriever → executor(agent) → reviewer → gate → history`。
- 它通过 `history` 槽位调用本插件的 `generateHistoryArtifact`，把本次 run 生成 `historyMd`/整体说明，并落盘到 `.workflow-run/wsr/<runId>.history.md` 和 `.history.json`。
- `/wsrh` **不会**调用 `/h <路径>` 的 interpret 文档流程，也不接受文件/目录路径参数；`/h <路径>` 是独立的文件/目录 interpret 入口，两者不要混淆。

### 深度解读的三层机制（防「快速摘要」与「编造」）

| 层 | 位置 | 作用 |
| --- | --- | --- |
| 快照层 | `lib/code-importance.js` | 决定**读什么**：全量候选 → 重要性打分（入口/被引用/代码/文档/大小/深度）→ 候选 ≤ 200 全部入选，超限时保底入口与核心文件、其余按分数淘汰（淘汰项与原因入档）→ 按分数分配字符预算（核心文件完整读，边缘文件压缩而非被丢） |
| 提示层 | `lib/file-interpret.js` `buildFileInterpretPrompt` | 决定**怎么写**：固定 6 节理解自白骨架（目的自述 → 一次运行推演 → 主链路总览 → 逐步实现详解 → 存疑点 → 补充参考）；步骤以 `文件:行号区间` + `文件#符号` 做定位；显式告知哪些文件被截断/淘汰未读 |
| 校验层 | `lib/citation-verify.js` | 决定**信不信**：锚点解析回行号；引文按三态标注——`verified` / `[未核验]`（文件缺失或超出原始总行数）/ `[不可见]`（行号落在被截断区段），结果写进 `.slices.json` 供人工复核 |

三层都不依赖模型自觉：模型只负责文字，读取范围、锚点、行号由本地代码决定。

### 分步记录、interpret 文档与任务交付物的区别

- **`/wsrh` 生成的 `.history.md`（分步记录 / run 实录）**
  - 来源：workflow-engine 的 history 阶段读取本次 run 的 `HistoryRunBundle`（目标、计划、步骤结果、审查结论、检索证据）后生成。
  - 内容：记录这次 run **是怎么做的**，包括一句话结论、目标与决策、分步实录、审查结论、证据来源、遗留问题。
  - 性质：AI 起草的复盘文档，`humanReviewed: false`，不是原始日志；部分内容会被摘要或截断，不是无损记录。
  - 落盘：`.workflow-run/wsr/<runId>.history.md` 和 `.history.json`。
  - 作用：供人复盘或审查本次 run；不替代任务本身产出的代码、README 等交付物。
- **`/h <路径>` 生成的 `.interpret.md`（事后阅读 AI 的理解自述 + 实现精读文档）**
  - 来源：读取目标文件或目录快照，交给模型生成 interpret 文档；作者是**阅读该代码的 AI**，不是写这份代码的执行 AI（见《定位声明》）。
  - 内容：模型自述的理解目的、具体输入的实际运行推演、步骤化实现精读与存疑点，不是某次 run 的执行记录，也不是权威说明书，更不是执行者自述。
  - 落盘：文件目标同目录 `<file>.interpret.md`；目录目标内部 `<dir>/<目录名>.interpret.md`。
  - 作用：供人快速判断 AI 对该目标的理解是否正确，并顺着已核验的代码出处跳转核对，不依赖 workflow run。
- **`/h <任务>` 生成的 `.interpret.md` / `.interpret.patch-NN.md`（执行者当场自述）**
  - 来源：执行 AI 先完成任务，再当场写下自述；作者就是刚改完代码的执行者本人，因此可被对照审查。
  - 内容与落盘路径同 `.interpret.md`（6 节骨架 + 核验口径说明 + `.slices.json`），核验基于任务完成后的最终工作区代码。
  - 迭代时按改动量阈值分两种落盘：改动大→新完整基线 `<名>.interpret.md`（覆盖旧基线并清掉旧补丁链），改动小→单开补丁 `<名>.interpret.patch-NN.md`（基线不动）；从不把新解释追加到原文件；核验失败时不会覆盖已有有效文档。
  - 限制：仍不能机械证明“理解正确”或“一定会写”；漏写/核验失败会落到 `.error.txt` 并提示「写入失败」。
- **执行阶段生成的实际文件（如 README、代码等）**
  - 这是 agent 执行任务的结果，是真正的任务交付物。
  - `.history.md` 只记录“这轮 run 做了什么、怎么做的”，不会替代这些交付物，也不会修改它们。

简单说：**`.history.md` 是“这次 run 的复盘记录”，`.interpret.md` 是“AI 对目标的理解自述与实现精读”，执行阶段生成的 README/代码才是“任务的实际交付物”**。

```text
/h C:\path\to\file.js
/h C:\path\to\project
/h 给 foo 加输入校验并补测试
/h
```

## 已知边界（如实说明）

- `overallGuideMd`/`historyMd`/`summary`/`packDraft` **没有来源核验**——只有知识卡做了可溯源检查；
  这几块的质量靠 `humanReviewed: false` 挡在人审之前。`historyMd` 的防编造靠提示词约束
  （"只写 bundle 里有记录的内容"），不是机械校验。
- `/h <路径>` 的 interpret 文档**正文内容没有逐句来源核验，目的与逻辑理解也无法机械证明正确**：机械核验只覆盖 `file:line` 引用与 `文件#符号` 锚点是否存在，
  模型在目的自述、运行推演和「为什么这样设计」上的偏差需要读者对照自己的真实意图和代码来判断（第 5 节存疑点也只是线索，模型仍可能把“自省”写成套话）；`.slices.json` 的 `verification` 段是定位核验依据，不是理解正确性证明（文档末尾也已注明）。
- `/h <目录>` 仍有读取上限（候选文件 200 个 / 目录总字符 150k / 单文件 60k）：**候选数未超上限时全部参与解读**，
  超出上限被淘汰的文件会在提示词里显式告知模型「未读取，无法确认」，但模型仍可能偶尔越界断言——
  以 `.slices.json` 的 `coverage.candidateList`（逐文件入选与否与淘汰原因）为准。
- 证据引文允许引用证据的 `title`（提示词里展示过的原文），引用标题不等于引用正文，人工审核时留意。
- 本插件零运行时依赖：HistoryOutput / 知识卡草稿的契约校验内置在 `lib/contracts.js`
  （与 `@lmxzsa/contracts` 规范保持一致，规范变更需手动同步）。
- `/h <任务>` 依赖执行 AI 遵守指令写文档，且“执行者自述”只解决作者归属，不证明它真的理解正确或诚实自曝；`history` 槽位目前仍由独立的 `historyModel` 调用生成，不是同一会话模型亲笔。
- ai-history 槽位 adapter 仅在宿主以第二个参数传入 `signal` 时透传；宿主未传时无法取消在途模型调用。

## 双宿主适配：DSH 与 WorkBuddy 都能用（同一份核心，两个适配层）

`ai-history` 是**一个仓库、两份宿主适配、一份核心**，不是一个宿主换皮成另一个宿主：

```
ai-history/
├── lib/*.js                                    ← 核心层（唯一事实来源，零外部依赖）
├── index.js / client.js / cordis.patch.yml     ← DSH 适配层（原样保留，未改动）
├── .workbuddy-plugin/plugin.json               ← WorkBuddy 清单
├── ai.workbuddy/assets/icon.svg                ← WorkBuddy 市场图标
├── skills/ai-history/                          ← WorkBuddy 适配层（技能 + 确定性桥）
│   ├── SKILL.md
│   ├── scripts/bridge.mjs
│   └── references/modes.md
└── workbuddy/pack.mjs                          ← 打包为可上架的 WorkBuddy 插件
```

- **核心共用**：`parseInterpretInput`、`prepareFileInterpretation`、`finalizeFileInterpretation`、
  `buildTaskSelfReportInstruction`、`decideInterpretOutput`（迭代自述改动量阈值）、引文核验、
  `.slices.json` / `.error.txt` 与口径说明，两个宿主共用同一份实现。
- **DSH 适配层不变**：`index.js`（`apply(ctx)` / `/h` 命令 / `agent.steer` / `session/event`）、
  `client.js`（浏览器进度通知）、`cordis.patch.yml` 与 `package.json` 的 `dsh.*`、`workflowSlot` 字段全部保持原样；
  已部署的 `~/.dsh/local-plugins/dsh-ai-history` 行为零变化。
- **WorkBuddy 适配层是新增的一层**：WorkBuddy 插件组件模型只有「技能 / 连接器 / 命令行工具」，
  不支持 DSH 的 `commands.register` 与浏览器 `client.js`。因此用 `SKILL.md` 承载三模式路由与
  「执行者自述」定位，用 `scripts/bridge.mjs` 以 CLI 子命令薄封装 `lib/*.js`（零外部依赖、零网络代码），
  与 DSH 的 `finalizeFileInterpretation` / `processTaskReportJob` 走完全相同的落盘与核验产物。

### WorkBuddy 安装与使用

**运行前提**：本机需安装 Node.js `>=20`（`package.json` 的 `engines`），供技能桥 `skills/ai-history/scripts/bridge.mjs` 调用核心 `lib/*.js`。插件本身零外部 npm 依赖、零网络代码。

```bash
npm run workbuddy:pack   # 生成自包含插件包到 $WORKBUDDY_CONFIG_DIR/plugins/marketplaces/workbuddy-plugins-local/ai-history
```

打包后按 WorkBuddy 插件规范校验并注册即可在本地插件市场安装；`skills/ai-history/references/modes.md`
列出了桥的全部子命令与 DSH 对位。三模式语义与 DSH 一致：给路径=事后解读、给任务=执行者当场写自述、留空=会话实录。
区别仅在触发方式：WorkBuddy 用自然语言触发技能（无 `/h` 输入框命令与浏览器通知），由执行 AI 依 `SKILL.md` 执行。

### WorkBuddy 上架（开放平台技能 zip / 第三方插件市场）

两条渠道形态不同，不要混传：

1. **WorkBuddy 开放平台（`open.workbuddy.cn`）上架「技能」**：平台上传入口按「技能 / 专家 / 连接器 / Buddy 应用」区分，不接收 `.workbuddy-plugin` 插件包。用专用打包器生成官方技能 zip（单顶层目录 `ai-history/`，含 `SKILL.md`、`scripts/`、`references/`，并自带核心 `lib/*.js` 与 `{"type":"module"}` 的 `package.json`，保证脱离插件根目录也能独立运行）：
   ```bash
   npm run workbuddy:pack-skill   # 生成 dist/ai-history-skill-1.0.0.zip
   ```
   - 版本号在 `skills/ai-history/SKILL.md` frontmatter 的 `version`（首版 `1.0.0`）；`SKILL.md` 已按开放平台 `/docs/skill` 配齐 `display_name` / `display_name_en` / `description_zh` / `description_en` / `version` / `author` / `examples_zh` / `examples_en`；
   - 提交步骤：开放平台登录并完成开发者认证 → 进入「技能」创建/上传 → 提交上述 zip → 平台解析通过后提交审核 → 审核通过后点击发布；后续更新先升 `version` 再重新上传；
   - 前置条件：使用方本机安装 Node.js `>=20`（桥脚本调用本地核心库所需）。

2. **第三方插件市场（zip / git 市场索引）**：用 `.workbuddy-plugin/plugin.json` 形态的插件包：
   - 版本在 `.workbuddy-plugin/plugin.json` 的 `version`（当前 `1.0.0`），**版本号变化才触发更新**；
   - 本地校验与打包命令：

   ```bash
   # 用 WorkBuddy 自带校验器（路径随安装版本变化）
   python "<WorkBuddy>/resources/app.asar.unpacked/resources/plugins/workbuddy-builtin/skills/plugin-creator/scripts/validate_plugin.py" .
   npm run workbuddy:pack
   ```

## 开发

```bash
npm test   # node test/run.mjs + node test/workbuddy-adapter.mjs，111 项离线测试，模型调用全部 mock，零网络
node docs/verify-logic-claims.cjs   # 55/55 逻辑断言
node docs/cross-check-doc.cjs       # 文档锚点交叉核对
node docs/mutation-check.cjs        # 9/9 变异检查
```

契约字段/校验内置于 `lib/contracts.js`，与 `@lmxzsa/contracts` 的规范保持一致；
插件间靠数据格式连接，不共享代码。

## DSH Plugin 收录

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

安装：

```bash
dsh plugin --profile web add dsh-ai-history
```
