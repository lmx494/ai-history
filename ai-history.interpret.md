# ai-history interpret

## 1. 我理解的目的（AI 自述）

我认为这份代码要解决的是“AI 干完活之后，人怎么判断它到底有没有读懂”：代码里明确写着两类能力，一是 workflow-engine 的 history 槽位，把一轮 run 的 `HistoryRunBundle` 变成 `HistoryOutput`，里面包含 `historyMd` 分步实录、知识卡草稿和可选 pack 草稿；二是 `/h` 命令，给路径写事后解读，给任务让执行 AI 当场写自述，留空则生成会话实录。所有产物都是草稿，`humanReviewed` 恒为 false，不写正式记忆库、不改 pack（`lib/contracts.js:305-374`）。

这套东西的读者是审查或使用 AI 的人，不是要一份漂亮说明书。我推测作者最看重的取舍是审计性：宁可 fail-closed 抛错、把模型输出限制成纯 JSON 并逐条做契约校验与来源溯源，也不返回半成品；网络只留在 `lib/llm.js` 一个出口。代价是灵活性——模型格式稍有偏差就整体失败，用户拿不到部分结果。

最容易被误解的一点：外人第一眼可能以为它是“AI 自动总结、自动写记忆库”的工具；从代码看，它明确拒绝自动入正式库，而且它反复强调机械核验只证明行号和符号真实存在，不证明理解正确，生成文档末尾还专门追加了这条口径说明。我推测 `/h <任务>` 让执行者本人当场写自述、与 `/h <路径>` 的事后解读分开，是作者为了区分“执行者自述”与“旁观解读”，因为只有前者才配被对照审查（`index.js:448-521`）。

## 2. 它实际跑起来是什么样（一次运行推演）

用户在会话里输入 `/h demo/checkout`。命令 handler 拿到原始输入和会话 cwd，先做输入分诊：去掉首尾引号后尝试把整段当路径解析，存在就判为事后解读；如果打错但形态像路径，也会走事后解读，不会把错路径当成任务交给 AI（`lib/file-interpret.js:675-708`）。

命令执行器接着解析模型出口 `resolveChat(cfg)`，并同步完成快照准备：路径解析为 `demo/checkout`，输出路径定为 `demo/checkout/checkout.interpret.md`，然后递归收集候选、按重要性打分排序、选文件并分配字符预算，读文本、截断并记下原始总行数（`index.js:531-548`）。

提示词构造把固定的 12 条铁律、目标信息、读取覆盖情况、目录树、符号索引和带行号的源码拼成一份长 prompt；被截断的文件会在覆盖情况里注明“只读取到前 N 行”（`lib/file-interpret.js:520-622`）。

命令不等模型，立即返回“已开始后台生成”的 started 文本；后台任务调用注入的 chat 函数或默认网关 chat，模型返回经 `normalizeChatText` 归一化为纯文本（`index.js:549-588`）。

生成结果先剥掉整段 markdown 围栏并检查长度，再做确定性核验：`file#symbol` 锚点用本地符号索引解析成 `@行号`，`file:line` 引用按文件原始总行数判越界，超出可见范围的标 `[不可见]`，查不到文件或真越界的标 `[未核验]`（`lib/citation-verify.js:380-424`）。

正文末尾追加“核验口径说明”后写入主文档，同时写旁挂的 `<输出>.slices.json` 记录候选清单、读取覆盖、锚点解析与引文统计；若旁挂文件写失败，主文档不覆盖，另写错误说明并抛出 `ERR_HISTORY_SLICES_WRITE_FAILED`（`lib/file-interpret.js:775-879`）。

成功时向 session 追加一条 `ai-history/interpret-status` 日志事件，client.js 事先已订阅该会话的 eventSource，按 seq 增量取出事件、按 stage/kind 生成去重键，最后调 `conversation.input.for(...).notify` 弹出“写入完成”；失败则写 `.error.txt` 并弹“写入失败”，已有有效文档不被覆盖（`client.js:75-137`）。

## 3. 主链路总览与模块分工

- **入口与编排层（`index.js`）**：`apply` 负责装配，注册 `ai_history` 工具、可选的 workflow history 槽位、`/h` 命令，并监听 `session/event` 做任务模式收尾；`executeHistoryCommand` 分诊三模式，`startTaskReportJob`/`processTaskReportJob` 负责任务模式的 steer 与核验。
- **run 实录核心（`lib/history.js`）**：bundle 校验 → 受限提示词 → 调 chat → 严格解析 → 契约校验 → 反编造溯源；`createCandidatePushService` 提供候选写回包装。
- **事件归并（`lib/session-bundle.js`）**：把 DSH 会话事件日志归并成最近一轮有步骤的 turn，并截断拼成 `HistoryRunBundle`。
- **契约与守卫（`lib/contracts.js`）**：`HistoryOutput`、`KnowledgeCardDraft`、候选载荷转换、带批内/跨调用去重的 memory sink 守卫、无损 JSON。
- **文件解读（`lib/file-interpret.js`）**：路径校验、文件/目录快照、提示词、模型输出核验落盘、错误旁挂；`lib/code-importance.js` 负责重要性打分与预算（该文件只读到前 37 行）；`lib/citation-verify.js` 负责锚点解析与引文机械核验。
- **模型出口（`lib/llm.js`）**：默认 OpenAI 兼容网关，配置可覆盖，是唯一网络代码出口（该文件只读到前 41 行）。
- **反馈与适配**：`client.js` 是浏览器侧状态通知；`skills/ai-history` 提供 WorkBuddy 技能与薄 CLI 桥；`workbuddy/pack.mjs` 负责打包；`docs/*.cjs` 是文档断言自检工具；`demo/checkout` 是 README 与代码故意矛盾的演示目标。

## 4. 逐步实现详解

### 步骤 1：插件装配与多入口注册

- **代码定位**：`index.js#apply@162`（`index.js:162-290`）
- **输入与触发条件**：宿主加载插件时调用 `apply(ctx, config)`；config 可带 `enabled`、`chat`、`gateway` 及网关覆盖项。
- **具体实现机制**：先用 `mergeConfig` 规范化配置，`enabled === false` 时直接返回；接着用同一份 cfg 分别构造工具实例和 history 槽位适配器，让配置随闭包隔离，避免多次 apply 串话。然后尝试在 `ctx.on` 上注册 `session/event` 监听，命中 turn 结束事件时查待收尾任务。工具注册走 `ctx.tools.register`；槽位注册走 `ctx.inject(['workflowBus'])`，再在 `scoped.effect` 里调用 `workflowBus.register(manifest, historyAdapter)`；命令注册走 `ctx.inject(['commands'])`，注册名为 `h`、handler 调 `executeHistoryCommand` 的命令。每处注册都包在 try/catch 并用 `ctx.effect` 管理 dispose，工作流或命令服务缺失时只 warn 跳过。另外还会生成模块级的默认工具/适配器（gateway 默认开启）供外部直接引用。
- **输出与去向**：宿主侧得到三个可用入口和一个事件监听；工具和槽位最终都汇入 `generateHistoryArtifact`，命令入口汇入 `executeHistoryCommand`。
- **设计原因与边界异常**：注册失败都 fail-open，保证独立环境没有 workflow-engine 也能用工具和 `/h`；把 cfg 放进闭包而不是模块级单例，是为了多次 apply 不互相污染；任务模式待收尾表按 apply 实例创建。

### 步骤 2：`/h` 输入分诊到三种模式

- **代码定位**：`lib/file-interpret.js#resolveInputPath@116`（`lib/file-interpret.js:116-138`）
- **输入与触发条件**：`executeHistoryCommand` 拿到 `invocation.rawInput` 和 `invocationCwd`，输入可能是空串、路径、带引号的路径、任务描述。
- **具体实现机制**：`parseInterpretInput` 先 trim，空输入返回 `history` 模式。非空时用 `stripOuterQuotes` 去引号，把候选路径交给 `resolveInputPath`：它负责展开 `~`、按 cwd 解析为绝对路径、`statSync` 校验存在性和文件/目录类型，成功即返回 `posthoc`。两次尝试都失败后，如果整段被引号包住且含盘符或路径分隔符，或 `looksLikePath` 判定为单段无空白、带分隔符/`~`/点开头/扩展名的文本，仍然走 `posthoc`，让后续准备阶段抛出“路径不存在”；其余文本判为 `task`。区分点是普通任务句子里即使提到 `src/foo.js`，因为有空白也不会被误判成路径。
- **输出与去向**：返回 `{mode:'history'}`、`{mode:'posthoc', path}` 或 `{mode:'task', task}`，由执行器分派到三条链路。
- **设计原因与边界异常**：打错的路径宁可报路径错误，也不把一串文件路径当任务交给执行 AI 去“改”；引号处理兼容复制粘贴和 Windows 自动加引号；空输入保留旧的会话实录行为。

### 步骤 3：事后解读的确定性快照、重要性裁剪与提示词构造

- **代码定位**：`lib/file-interpret.js#snapshotDirectory@305`（`lib/file-interpret.js:305-508`）
- **输入与触发条件**：分诊为 `posthoc` 后，`prepareFileInterpretation` 用 `resolveInputPath` 得到目标绝对路径和类型，用 `interpretOutputPath` 计算输出路径（文件目标同目录 `<file>.interpret.md`，目录目标 `<dir>/<目录名>.interpret.md`），然后进入目录或文件快照。
- **具体实现机制**：目录快照先建立排除集合，包括输出路径及其 `.error.txt`、`.slices.json` 等生成物，并在递归收集时过滤 `.interpret.md` 一类已生成文档。随后用 `collect` 递归遍历目录，使用 `seenDirs` 防重、`IGNORED_DIRS` 跳过依赖和构建目录、`BINARY_EXTS` 跳过二进制扩展名、跳过空文件及超过 `MAX_READ_BYTES` 的文件；目录深度上限 6，候选硬上限 1000，目录树展示上限 400 行，超出部分计入 `collectOverflow` 或标记树截断，但不会停止收集候选。收集完候选后，调用 `countIncomingReferences` 与 `scoreFiles` 打分，按分数降序、体积次之排序；若候选数不超过 200 则全选，超过时用 `selectByImportance` 保底入口文件和前 60% 核心名额，再按分数补满，淘汰项逐条记录原因。预读一次文件内容，用 `allocateCharBudget` 在目录总预算 150k、单文件上限 60k、单文件保底 1.2k 下分配预算；按预算截断文本时保留完整文件统计出的 `totalLines`，最后把每个入选文件的相对路径、内容、是否截断、`totalLines`、分数、类型和 `extractSymbols` 结果组装成 `files`，同时生成带候选清单、截断列表、分数和淘汰原因的 `coverage`。文件目标由 `snapshotFile` 直接读取单文件，拒绝二进制扩展名和 NUL 字节文件，按 120k 字符截断，空文件报错。准备阶段最后调用提示词构造，把 12 条固定铁律、目标信息、读取覆盖情况（含截断文件可见行数/原始总行数）、目录树、符号索引（每文件最多列 60 个）和带行号的源码拼成 prompt（`lib/file-interpret.js:520-622`）。
- **输出与去向**：返回 `{ snapshot, prompt, outputPath }`；`snapshot` 后续供核验和 slices.json 使用，`prompt` 交给模型调用。
- **设计原因与边界异常**：先收集全部候选再打分，避免按字母序在 40 个文件处截断时入口文件被 scripts 挤掉；预算集中给核心代码，文档/测试只拿保底；截断信息显式写进提示词并要求模型不得脑补；`totalLines` 与可见行数分开，防止被截断文件后半段的合法行号被判越界；真正无文本文件时抛 `ERR_HISTORY_NO_TEXT_FILES`。

### 步骤 4：模型调用出口与后台结果归一

- **代码定位**：`index.js#resolveChat@74`（`index.js:74-78`）
- **输入与触发条件**：`posthoc` 分支拿到 `prepared.prompt` 后调用 `resolveChat(cfg)` 取得 chat 函数；若注入的 `cfg.chat` 是函数则直接用，否则 `gateway !== false` 时用 `createGatewayChat(cfg)`，`gateway === false` 返回 undefined，由上层抛 `ERR_HISTORY_NO_CHAT`。
- **具体实现机制**：在 `executeHistoryCommand` 的 `posthoc` 分支中，先同步做路径校验和快照，这样输入错误立即返回而不是拖到后台；确认 chat 可用后创建后台异步任务，调用 `chat(prepared.prompt, { kind: 'file-interpretation' })`，返回值交给 `normalizeChatText` 归一化：支持直接字符串、`{content}` 字符串或内容数组（取 text part）、`{text}`、`{output}`、嵌套 `{message}`，最后兜底把已解析对象序列化回 JSON。任务被加入 `pendingFileInterpretations` 以便测试等待；命令本身立即返回 started 文本，其中列出输出路径、目标类型、读取文件数和旁挂产物提示。
- **输出与去向**：后台任务拿到模型原始结果并交给 finalize；命令返回给客户端一条 started 消息；任务结束时从 pending 集合移除。
- **设计原因与边界异常**：耗时模型调用不阻塞输入框；模型出口只有 `lib/llm.js` 一个默认实现，测试和嵌入方可通过 config.chat 整体替换；`gateway=false` 且无注入时 fail-closed；后台任何异常都会走 finalize 外的 catch 写 `.error.txt` 并 notify 失败，不把主文档覆盖。

### 步骤 5：确定性核验与落盘

- **代码定位**：`lib/citation-verify.js#verifyDocumentCitations@380`（`lib/citation-verify.js:380-424`）
- **输入与触发条件**：后台任务拿到模型返回文本，或任务模式收尾读到执行 AI 写下的文档后，调用 `finalizeFileInterpretation(prepared, rawResult)`。
- **具体实现机制**：先把模型结果经 `normalizeChatText` 归一，剥掉整体包裹的 markdown 围栏（只匹配整段首尾围栏），长度不足 20 抛 `ERR_HISTORY_EMPTY_INTERPRETATION`。随后调用 `verifyDocumentCitations`：先 `buildSnapshotIndex` 把每个文件转成包含 `LineCount`、`totalLines`、`symbols` 的条目；再 `resolveAnchors` 用 `extractAnchors` 抽出 `file#symbol` 锚点（优先白名单路径匹配，模型若照抄 `@行号` 会一起吞掉但被本地真实行号覆盖），从后往前替换成 `file#symbol@真实行号`，找不到文件的锚点记入 unresolved；然后 `verifyCitations` 按文件索引核验 `file:line` 引用——文件不存在或行号小于 1 或结束行超过 `totalLines` 记 `unverified`，结束行在原始文件内但超过可见行数记 `unverifiable`，其余通过；最后从后往前给失败引用追加 `[未核验]` 或 `[不可见]` 标记。返回的文本末尾再追加“核验口径说明”，写明机械核验不代表理解正确，然后写入 `prepared.outputPath`。同时构造 slices.json，包含目标、文件清单及符号、完整候选清单、覆盖统计、引文明细、锚点解析结果和核验计数；写 slices 失败时写一份 `.slices.json.error.txt` 并抛出带 `ERR_HISTORY_SLICES_WRITE_FAILED` 的错误，主文档不覆盖。
- **输出与去向**：主文档、旁挂 slices.json 落盘；成功时调用方删除旧的 `.error.txt`、写 `interpreter-status` completed 事件并返回 `{outputPath, chars, files, slicesPath, verification}`；失败时写 `.error.txt` 并 notify error。
- **设计原因与边界异常**：模型输出校验和引文核验完全不依赖模型，失败标记由本地索引决定；`slices.json` 被视为审计硬契约，写失败必须暴露；错误说明只写 `.error.txt`，不覆盖已有有效 interpret 文档；`extractCitations` 以快照文件清单为白名单扫描，避免无扩展名、带空格、点目录路径漏匹配，兜底正则只处理白名单外引用并跳过行内代码字面量。

### 步骤 6：任务模式闭环（steer、turn/end 触发、收尾核验）

- **代码定位**：`index.js#startTaskReportJob@448`（`index.js:448-521`）
- **输入与触发条件**：`/h <任务>` 被判为 task 模式时进入；当前会话必须支持 `agent.steer`，且 pendingTaskReports 已初始化。
- **具体实现机制**：先用 `invocationCwd` 和 `resolveTaskWorkspace` 确认工作区是目录，得到 `<工作区>/<目录名>.interpret.md` 作为输出路径；用 `buildTaskSelfReportInstruction` 生成两段式指令，要求执行 AI 先完成用户任务，再立刻用文件工具把 6 节自述写到绝对路径。随后懒加载宿主 `@deepseek-ai/dsh-llm` 的 `createUserMessage`，失败则用 `node:crypto` 的 `randomUUID` 拼一个 `{role:'user', id}` 兜底对象。待收尾表以 `sid:<sessionId>` 或 `cwd:<workspace>` 为键，同一键已有旧任务时清掉旧 timer 并顶掉；新任务设置 45 分钟超时，超时只从待收尾表删除并 notify 超时错误，不跑核验。设置 timer 后调用 `agent.steer` 把指令注入当前会话，失败则回滚 timer 和待收尾记录；成功 notify started 并返回。真正的收尾由 apply 注册的 `session/event` 监听触发：`isTurnEndEvent` 判断 `type === 'turn/end'` 或 `data.reason.kind === 'completed'`，`findTaskReportJob` 先按 sessionId 匹配，否则按规范化 cwd 匹配；命中后删除待收尾记录、清 timer，把 `processTaskReportJob` 加入 pending 集合。收尾任务重新 `prepareFileInterpretation` 取任务完成后的最终快照，读取执行 AI 写下的文档，空或不存在则抛 `ERR_HISTORY_TASK_REPORT_MISSING`，否则调用 `finalizeFileInterpretation` 做锚点/引文核验并落盘，清理 `.error.txt`；失败则写 `.error.txt` 并 notify。
- **输出与去向**：命令返回 started 文本；本轮结束后由监听异步完成核验并 notify completed 成功/失败。
- **设计原因与边界异常**：执行者本人当场写的自述才具备被对照审查的资格；重新取快照保证核验的是任务完成后的代码；steer 消息使用 `source.kind:'user'` 以符合宿主会话格式；超时和 steer 失败都只影响本次任务状态，不抛出到插件装配层。

### 步骤 7：会话实录链路：事件归并为 HistoryRunBundle

- **代码定位**：`lib/session-bundle.js#buildHistoryBundleFromEvents@68`（`lib/session-bundle.js:68-323`）
- **输入与触发条件**：`/h` 不带路径/任务时，执行器取 `session.snapshotEvents()` 的事件数组，传入安全生成的 `runId` 和原始输入文本。
- **具体实现机制**：函数以 Map 按 turnNo 归并、子 Map 按 stepNo 归并，遍历事件：`turn/start` 建 turn 并设为 active，`turn/end` 标记结束、记录 reason 和失败信息，`user/message` 只接收 `source.kind === 'user'` 的文本，`request/context` 与 `request/header` 更新当前 model，`step/start`、`step/end`、`assistant/message` 建 step 并收集可见文本和中断标记，`tool/call` 记录 callId/name/args，`tool/result` 记录 isError、callId、文本和错误文本并更新 step 的 `hasError`。遍历结束后筛选有步骤的 turn，优先取最近一个已结束的 turn，否则取最新有步骤的 turn，一个都没有则抛 `ERR_HISTORY_NO_RUN`。goal 优先采用命令传入的文本并加前缀，否则拼该 turn 的 user 文本，太短则用默认文案。每个 step 生成 `stepId`、`ok`（step 已结束、无错误、未中断、turn 未失败）、`error`、`model` 和 `summaryText`；摘要里 assistant 文本截断到 800 字符、工具参数 160、工具结果 240、整段 1500，工具结果按 callId 与调用配对，未配对的单独列出。reviewVerdicts、retrievedEvidence、whiteboxDecisionsSummary 始终为空数组，不做编造。
- **输出与去向**：得到 `HistoryRunBundle`，交给 `generateHistoryArtifact` 走后面的生成链路。
- **设计原因与边界异常**：只读会话里真实存在的事件，不把 reasoning 或系统注入内容混进实录；用户输入只作为 goal，不充当 runId，避免特殊字符导致 runId 校验失败；`stripOuterQuotes` 兼容粘贴引号；无步骤或事件为空时明确报错。

### 步骤 8：HistoryOutput 的契约校验与反编造溯源

- **代码定位**：`lib/history.js#parseHistoryOutput@370`（`lib/history.js:370-394`）
- **输入与触发条件**：`generateHistoryArtifact` 先 `validateHistoryRunBundle` 校验 bundle（runId/goal 至少 2 字符、checkpoint.runId 必须与 runId 一致、stepResults 每项必须有 stepId、三个数组字段类型正确），再确认 deps.chat 是函数，然后用 `buildHistoryPrompt` 构造提示词并调用 chat。
- **具体实现机制**：`buildHistoryPrompt` 只允许模型基于可用检索证据和审查 findings 总结；它先过滤出非占位、非 generic、非 session_search 伪来源的 evidence，以及 reviewId/findingId 有效且 msg 非占位的 findings，并在提示词里列出 JSON 结构、9 条铁律和 historyMd 固定六节骨架，同时注明没有任何来源时 memoryCandidates 必须为空。模型返回先经 `normalizeChatText`，空内容报错；`parseHistoryOutput` 从纯 JSON 中解析（剥 BOM、trim，不剥围栏、不截前后文本），交给 `validateHistoryOutput`：校验 runId/overallGuideMd/historyMd/summary 长度、`humanReviewed === false`、memoryCandidates 每张卡走 `validateKnowledgeCardDraft`（type 枚举、必填非空非占位、origin 枚举、强制 `human_reviewed === false`、`status === 'candidate'`），以及可选 packDraft 的完整结构；然后检查输出 runId 与输入一致、每张卡 origin 必须为 `ai_history`。之后 `buildSourceIndex` 用归一化空白后的 source 建索引，来源内容只登记提示词里实际展示过的字段（证据的 content/title、finding 的 msg/hint），再逐张检查：没有来源却出现候选卡直接报错，每张卡的 source 必须命中索引，evidence 至少 2 字符且必须是该来源原文的连续子串，否则抛 `ERR_HISTORY_UNTRACEABLE_CANDIDATE`。
- **输出与去向**：通过全部校验后返回 `HistoryOutput`；工具入口用 `toLosslessJson` 序列化后再 JSON.stringify，槽位入口直接返回对象。
- **设计原因与边界异常**：提示词、解析、契约、溯源四层都 fail-closed，任何一步不合格都抛错不返回半成品；source 索引只登记模型见过的原文，避免模型引用它从未见过的 finding 附加字段；`normalizeChatText` 把宿主直接返回对象的情况统一拉回 JSON 字符串再校验。

### 步骤 9：候选写回守卫与旁挂接口

- **代码定位**：`lib/contracts.js#createGuardedMemorySink@383`（`lib/contracts.js:383-442`）
- **输入与触发条件**：外部调用 `createCandidatePushService(innerSink)` 得到候选推送服务后，按 runId 传入知识卡草稿数组。
- **具体实现机制**：`createCandidatePushService` 先用 `createGuardedMemorySink` 包住传入 sink；在调用底层 `pushCandidates` 前，用 `toMemoryDomainCandidatePayload` 把每张卡转成 memory-domain 载荷：校验 runId 符合安全字符集且不含 `..`，再走 `validateKnowledgeCardDraft`，把 `origin/scope/part/review/finding` 编码进 content 的溯源元数据行，global 作用域的卡在标题前加 `[建议全局]`，status 固定 candidate。守卫层校验 runId 与 drafts 类型，按 runId 在内存 Map 中维护已见集合，按 id 或 `origin:reviewId:findingId:title` 去重；任一条校验失败或底层 sink 抛错时，回滚本次新加入的去重键并重新抛出，全部成功时返回 `{saved, deduped}`。
- **输出与去向**：字段载荷交给注入的 innerSink；客户端侧由 `client.js` 的 `apply` 监听 `command/executed`（只认 `h` 命令）并确保订阅 session eventSource，`handleWindow` 按 seq 增量处理 `ai-history/interpret-status` 事件，`emitStatusNotice` 按 stage/kind 生成去重键后调会话 input 的 notify 展示。
- **设计原因与边界异常**：守卫把“AI 永不直接入正式库”落成代码硬约束，并在批内和跨调用两个层面幂等；失败回滚避免脏去重状态；客户端 fail-open，订阅或通知失败不影响主流程，初始订阅以当前快照最大 seq 为水位，避免把历史完成事件重新弹出来。

## 5. 我没把握 / 在猜的地方

1. **重要性打分的具体权重**：`lib/code-importance.js` 只读取到前 37 行，我能看到代码/文档扩展名集合和入口名集合，也知道 `file-interpret.js` 注释说会参考入口、被引用次数、体量、类别和深度，但具体加减权看不到。若我猜错，第 3 节对排序和按预算分配的说法会失准；入口调用链本身不受影响。
2. **任务模式 45 分钟超时与“同键顶掉旧任务”**：`startTaskReportJob` 里明确有同 key 旧任务被清 timer 删除的逻辑，超时也只看从待收尾表移除并报错。我不确定这是否是有意接受“同一会话同一时刻只保留一个未收尾任务”，还是另有宿主层约定；如果实际存在并行任务场景，第 6 节任务模式时序要修正。
3. **`lib/llm.js` 的默认网关行为**：文件只读到第 41 行，只能确认默认端口、默认模型、超时、API key 读取顺序，`createGatewayChat` 的真实错误处理（是否重试、超时如何抛）看不到。如果默认路径失败方式与我描述不同，会影响“未注入 chat 时网关回退”那一环的失败表现，但不影响注入 chat 的主链路。
4. **`lib/file-interpret.js` 末尾**：只读取到 907/913 行，`generateFileInterpretation` 结尾被截断，不确定它是否还做了 signal 透传或额外错误包装。若它另有行为，只影响程序化调用入口，不影响 `/h` 命令这条主链路。
5. **`docs/*.cjs` 与目录树中的目标文档**：三个校验脚本都引用 `ai-history.logic.interpret.md`，但目标快照目录树里没有这份文档。我怀疑它可能未随快照提供，或由使用者在仓库根目录生成；如果它确实不存在，这些脚本只是维护者自检工具，不参与运行时，也不应被当作主链路的一部分。

## 6. 补充参考（数据流、配置与使用边界）

- **配置**：`enabled` 控制是否装配；`chat` 函数注入优先于默认网关；`gateway=false` 且无注入时抛 `ERR_HISTORY_NO_CHAT`；网关可覆盖 `baseUrl`、`apiKeyFile`、`apiKey`、`historyModel`、`historyTimeoutMs`（`index.js:56-78`）。
- **数据流**：会话事件 →（`buildHistoryBundleFromEvents`）→ `HistoryRunBundle` → `generateHistoryArtifact` → `HistoryOutput`；或 `/h <路径/任务>` → 快照 → prompt → 模型文本 → 锚点解析/引文核验 → `.interpret.md` + `.slices.json`（失败写 `.error.txt`）。
- **使用方式**：`ai_history` 工具供模型自选调用；workflow-engine 通过 history 槽位调用；`/h` 三模式分别做会话实录、事后解读、任务自述；WorkBuddy 侧通过 `skills/ai-history` 技能和 `scripts/bridge.mjs` 子命令复用同一套核心库。
- **边界与注意事项**：快照对超大目录有候选数、树展示、读取字节、单/总字符多级截断，截断信息会写进提示词和覆盖记录；失败产物不覆盖已有有效文档；`demo/checkout` 的 README 与代码故意矛盾，是演示材料；`lib/code-importance.js`、`lib/llm.js`、`lib/file-interpret.js`、`test/run.mjs`、WorkBuddy 桥与三个 docs 脚本在本次读取中被截断，相关只读到可见部分的结论已注明。

---
> **核验口径说明**：文中未标 `[未核验]` / `[不可见]` 的引用，仅表示本地脚本核对过该行号/符号在已读快照中真实存在；这**不代表 AI 对该代码目的或逻辑的理解正确**。请重点阅读第 1 节（AI 自述的目的）、第 2 节（AI 推演的实际运行）与第 5 节（AI 自述的存疑点）来判断它到底懂没懂。
