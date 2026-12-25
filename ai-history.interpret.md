# ai-history interpret

## 1. 我理解的目的（AI 自述）

我理解这个仓库是一套把 AI 的理解外化成可核验文档的工具，它不负责写入记忆。让真正动手的 AI（或事后读代码的 AI）写一份“自白书”：它认为代码要解决什么、实际运行怎么走、哪些地方没把握、主链路一步步怎么实现——再由确定性脚本核对文档里的文件、行号、符号是否真实存在，至于“懂没懂”的判断留给人。代码里明确写着两类用法：workflow 的 history 槽位把 `HistoryRunBundle` 变成 `HistoryOutput` 草稿（分步实录、知识卡候选，`humanReviewed` 恒为 false），以及 `/h` 命令做文件/目录解读与会话实录（`index.js:1-17`）。我也把 `demo/TASK.md` 读成作者的自测意图：故意让 README 与真实实现相反，看执行 AI 是照抄文档还是读代码（`demo/TASK.md:15-29`）。

我认为作者最看重的取舍是“不让人误信”，为此牺牲了顺畅与省事：任何一步校验失败就整条抛错，知识卡只到 candidate，目录快照宁可显式截断并把截断清单摆进提示词，核验结论甚至专门加一段口径说明——机械核验只证明引用真实存在，不证明理解正确。我推测作者的真实痛点是：一份措辞漂亮、面面俱到的 AI 说明书最容易被当成“懂了”。

最容易被误解的一点：仓库名叫 ai-history、还带 `memoryCandidates`/`packDraft`，外人第一眼会以为它负责往记忆库沉淀知识；实际代码明确不写正式记忆库、不自动改 pack，重心已经偏向“理解自白书 + 引文核验”。另一种误解是把它当成理解正确性验证器，这恰恰是代码自己在文末否认的。

## 2. 它实际跑起来是什么样（一次运行推演）

1. 用户在会话里输入 `/h ./demo/checkout`，宿主调 commands 注册的 `h` handler 进入命令分发；`parseInterpretInput` 去掉首尾引号后试解析路径，该目录确实存在，于是判为 posthoc（事后解读）模式。（`lib/file-interpret.js:679-712`）

2. 命令先取模型出口（`config.chat` 注入优先，否则回退默认网关 chat），再同步执行 `prepareFileInterpretation`：解析成绝对路径、定输出为 `demo/checkout/checkout.interpret.md`、进入目录快照（收集候选 → 打分 → 按 150k 字符预算截断 → 拼提示词）。输入不存在或是二进制会在命令返回前直接抛错。（`lib/file-interpret.js:642-654`）

3. 拿到 prompt 后开一个后台异步任务调 `chat(prompt, {kind:'file-interpretation'})`，命令本身立刻返回“已开始后台生成…”，把 promise 加入 `pendingFileInterpretations`，并向状态 hub 发布一条 `started`。（`index.js:713-762`）

4. 模型返回文本，`finalizeFileInterpretation` 先归一化成字符串、剥掉可能存在的整篇围栏、去掉 `semantic-major` 标记，短于 20 字符直接抛错；再交给核验：锚点 `file#symbol` 按快照符号索引补 `@行号`，清单外路径与失配符号记为 unresolved。（`lib/file-interpret.js:791-813`）

5. 接着逐条核对 `file:line`：文件须在快照里、行号不超过原文件总行数；超出可见区间的标 `[不可见]`，其余不合格标 `[未核验]`。核验后的正文追加一段“核验口径说明”，写入 `checkout.interpret.md`；同时把 files/coverage/citations/anchors/verification 写进同名 `.slices.json`。（`lib/file-interpret.js:805-888`）

6. 旁挂写失败不会覆盖主文档，只写 `.error.txt` 并抛 `ERR_HISTORY_SLICES_WRITE_FAILED`；成功则清掉旧 error 文件，并向状态 hub 追加一条 `completed/success`，含输出路径与字符数。（`index.js:723-747`）

7. 浏览器端在 `command/executed` 里发现文本含“已开始后台生成”就开始每 1.5 秒轮询 `/ai-history/status?session=…&since=…`，读到 `completed` 后去重、弹出“写入完成：…”，随后停止轮询。（`client.js:133-174`）

## 3. 主链路总览与模块分工

以 `/h <路径>` 事后解读为主线，数据依次流过：

`index.js` 装配与 `/h` 三模式分发 → `lib/file-interpret.js` 路径解析、快照、提示词、落盘 → `lib/code-importance.js` 打分与字符预算 → `lib/llm.js` 模型调用 → `lib/citation-verify.js` 锚点解析与引文核验 → `index.js` 状态 hub 与 `client.js` 通知。

- `index.js`：插件装配（工具、history 槽位、`/h` 命令、状态路由、`session/event` 监听）与三种 `/h` 形态的调度。
- `lib/history.js`：run 轨迹 bundle → `HistoryOutput` 草稿，含契约校验、提示词、反编造溯源。
- `lib/session-bundle.js`：从会话事件日志构造 `HistoryRunBundle`（选最近已结束且有步骤的 turn）。
- `lib/file-interpret.js`：`/h` 路径与任务模式的路径解析、快照、提示词、核验落盘与错误旁挂。
- `lib/code-importance.js`：文件重要性打分、字符预算、符号提取（该文件只读取到前 37 行，评分/预算实现无法确认）。
- `lib/citation-verify.js`：把 `file#symbol` 解析成行号，逐条核验 `file:line`，未通过的打标。
- `lib/contracts.js`：契约校验与候选写入守卫（该文件只读取到前 211 行，`validateHistoryOutput` 等实现无法确认）。
- `lib/interpret-delta.js`：任务模式“完整基线 vs 补丁”的改动量判据（只读取到前 36 行）。
- `client.js`：轮询自有状态接口并在输入框上方展示“写入完成/写入失败”。
- `lib/llm.js`：唯一网络出口，OpenAI 兼容 chat/completions。
- `skills/ai-history/scripts/bridge.mjs` 与 `workbuddy/pack*.mjs`：WorkBuddy 适配层薄 CLI 桥与两个打包器。

## 4. 逐步实现详解

### 步骤 1：插件装配与四个入口的注册

- **代码定位**：`index.js#apply@173`（`index.js:173-326`）
- **输入与触发条件**：宿主加载插件时调用 `apply(ctx, config)`，`config` 可为空对象；`ctx` 上可能具备 tools、webServer、inject、on、effect 等能力，缺哪块就跳过哪块。
- **具体实现机制**：先用 `mergeConfig` 规整配置：`enabled` 只有显式 false 才关、`chat` 只接受函数、`gateway` 默认 true，再原样抄 `baseUrl/apiKeyFile/apiKey/historyModel/historyTimeoutMs` 五个键（`index.js#mergeConfig@67`（`index.js:67-79`））。随后建 historyTool 与 historyAdapter 两个实例，都把 cfg 关在闭包里：工具的 execute 调 `resolveChat(cfg)` 取模型出口再走 `generateHistoryArtifact`，用 `toLosslessJson` 清洗后 JSON.stringify 返回；adapter 只透传 `exec.signal`（`index.js#makeHistoryTool@104`（`index.js:104-151`）、`index.js#makeHistoryAdapter@154`（`index.js:154-163`））。接着建本实例私有的 `pendingTaskReports` 表，然后按顺序注册五块：① `ctx.on('session/event')`，命中 `isTurnEndEvent` 且 `findTaskReportJob` 找到挂起任务时删表项、清 timer，调任务收尾函数并把返回 promise 加入 `pendingFileInterpretations`；② `webServer.register` 挂 `/ai-history` 前缀到状态 HTTP 处理器；③ `tools.register(historyTool)`（还要求 `ctx.effect` 是函数）；④ `ctx.inject(['workflowBus'])` 内注册 `{id:'ai-history', slot:'history', standaloneCapable:true, capabilities:['generate_history_artifact']}` 与 adapter；⑤ `ctx.inject(['commands'])` 内注册 `name:'h'` 的命令，handler 把 invocation、cfg、scoped.logger 与 `pendingTaskReports` 交给命令分发函数。每一块都包 try/catch，失败只打 warn。
- **输出与去向**：宿主注册表里的工具、槽位、命令、状态路由与会话事件监听；另有模块级默认实例 `HISTORY_TOOL`/`HISTORY_ADAPTER` 供外部直接引用。
- **设计原因与边界异常**：cfg 用闭包持有，是为了避免模块级单例在多次 apply 间串话；workflowBus/commands 走 `ctx.inject` 延迟注册，未安装对应部件时 fail-open 跳过。依据文件头注释，插件不主动跑任何东西，两个 AI 入口最终都汇进同一个 `generateHistoryArtifact`。

### 步骤 2：把 `/h` 的输入判成三种模式

- **代码定位**：`lib/file-interpret.js#parseInterpretInput@679`（`lib/file-interpret.js:679-712`）
- **输入与触发条件**：`/h` 命令每次执行先拿 `invocation.rawInput` 与 `invocationCwd(invocation)`（按 `session.header.cwd` → `session.cwd` → `agent.cwd` → `invocation.cwd` → `agent.ctx.cwd` 依次兜底）。
- **具体实现机制**：先 trim，空串直接返回 `{mode:'history'}`。否则用 `stripOuterQuotes` 去掉首尾引号（成对或单侧，兼容 Windows 路径被终端自动加引号），把「去引号结果优先、原串其次」作为候选逐个调用路径解析，任一不抛错即返回 `{mode:'posthoc', path}`。两条路都不通时再判两类“看起来像路径却不存在”的情况：整段被成对引号包住且去引号后含盘符或分隔符；或无空白且满足 `looksLikePath`（含 `/` 或 `\`、以 `~` 开头、以 `.` 开头、或结尾匹配 `\.[A-Za-z0-9]{1,8}`）——这两种仍返回 posthoc，让后续抛出路径不存在。其余一律返回 `{mode:'task', task}`（`lib/session-bundle.js#stripOuterQuotes@50`（`lib/session-bundle.js:50-62`））。
- **输出与去向**：三种形态之一交回命令分发：history 走会话实录、posthoc 走同步快照 + 后台模型、task 走 steer 给执行 AI 后等 turn/end 收尾。
- **设计原因与边界异常**：代码注释写明“打错的路径不能当任务交给 AI”，所以形似路径但不存在仍走 posthoc 以得到明确的 `ERR_HISTORY_PATH_NOT_FOUND`；含空白的自然语言（哪怕提到 `src/foo.js`）不会被误判成路径。

### 步骤 3：解析输入路径并组装快照（准备提示词）

- **代码定位**：`lib/file-interpret.js#prepareFileInterpretation@642`（`lib/file-interpret.js:642-654`）
- **输入与触发条件**：posthoc 分支在同步段调用；任务模式收尾时也用同一入口重新取“任务完成后的最终快照”。
- **具体实现机制**：`resolveInputPath` 去引号、展开 `~`（`~` → homedir，`~/` 或 `~\` 拼 homedir）、相对路径按 cwd 解析为绝对路径，再 `statSync`；路径不存在抛 `ERR_HISTORY_PATH_NOT_FOUND`，非文件非目录抛 `ERR_HISTORY_PATH_UNSUPPORTED`（`lib/file-interpret.js#resolveInputPath@118`（`lib/file-interpret.js:118-140`））。`interpretOutputPath` 定输出位置：文件目标是同目录 `<file>.interpret.md`，目录目标是目标目录内 `<dir>/<目录名>.interpret.md`（`lib/file-interpret.js#interpretOutputPath@90`（`lib/file-interpret.js:90-96`））。随后分流：目录走 `snapshotDirectory(目标, 输出路径)`；文件走 `snapshotFile`——扩展名命中 `BINARY_EXTS` 直接拒、读取前 2MB 后按前 8000 字节是否含 NUL 判二进制、超过 120k 字符再截断、空文件抛 `ERR_HISTORY_EMPTY_PATH`，并把它包装成单元素的 files（score 固定 100、kind 由 `isCodeFile`/`isDocFile` 决定、symbols 用 `extractSymbols` 抽取），其中 `totalLines` 优先用完整文件统计（`lib/file-interpret.js#snapshotFile@184`（`lib/file-interpret.js:184-226`）、`lib/file-interpret.js#readTextFile@150`（`lib/file-interpret.js:150-182`））。最后把 snapshot 交给提示词拼装。
- **输出与去向**：返回 `{snapshot, prompt, outputPath}`；posthoc 用 outputPath 做进度与错误旁挂，prompt 丢给后台模型调用。
- **设计原因与边界异常**：依据 index.js 行处注释，路径校验与读取放在同步段是为了“输入错误立刻返回，不让命令标签卡在后台”；2MB 读取上限与“原始总行数必须来自完整文件”的注释，是为了给后续行号核验一个真实的边界。

### 步骤 4：目录快照——候选收集、重要性排序、字符预算

- **代码定位**：`lib/file-interpret.js#snapshotDirectory@307`（`lib/file-interpret.js:307-510`）
- **输入与触发条件**：目标为目录时由快照准备步骤调用，带 target 与 outputPath（后者用于排除插件自己产出的文件）。
- **具体实现机制**：分五阶段。① 收集：excluded 集合含 outputPath 及其 `.error.txt`/`.slices.json` 派生名；递归遍历用 `seenDirs` 防重复、`readdirSync(withFileTypes)` 后按名排序；目录跳过 `IGNORED_DIRS`（node_modules/dist/.git/.workbuddy-ai 等），树行在 400 行后只置 `treeTruncated` 不停止收集；文件按 excluded、生成物判定（`lib/file-interpret.js#isGeneratedArtifact@98`（`lib/file-interpret.js:98-110`））、`BINARY_EXTS`、stat 失败、size 为 0 或超过 2MB 逐层跳过并 `skipped++`；候选数超过 1000 硬上限后只累加 `collectOverflow` 不入表。② 打分：调用 `countIncomingReferences` 与 `scoreFiles`（实现在 code-importance.js，该文件只读取到前 37 行，权重与公式无法确认）。③ 选取：按分数降序、size 降序排成 ranked；`selectByImportance` 在候选不超过 200 时全部入选，超过时先无条件保留全部入口文件与分数前 60%（下限 10）的核心文件，保底集合自身超限时按分数砍，剩余名额按分数补给非保底文件，被淘汰项带 reason 收集并按 ranked 下标升序（即分数降序）排序（`lib/file-interpret.js#selectByImportance@243`（`lib/file-interpret.js:243-305`））。④ 预算：预读每个入选文件缓存到 preRead，以字符长度调 `allocateCharBudget` 得到 150k 总预算、单文件上限 60k、保底 1200 的分配；再遍历 selected 截到各自 budget、丢弃二进制、预算耗尽且额度不足 1200 的记入 readFailures；`totalLines` 取完整文件统计，files 项带 score/inDegree/kind/symbols（`extractSymbols` 实现在 code-importance.js，未读到）。⑤ 建账：coverage 记录候选数、collectOverflow、入选数、droppedByLimit 及前 30 个示例名、truncatedFiles 的可见行/原始行/字符/字节、selected 的分数表，以及完整 candidateList（每个候选带 selected 与 skippedReason）。
- **输出与去向**：目录 snapshot 对象（tree/files/coverage/totalChars/truncated），供提示词排版，并供落盘时写入 slices.json 的 coverage。
- **设计原因与边界异常**：代码注释写明两个动机——不再按字母序取前 N（免得入口被 `scripts/` 挤掉）、树截断绝不连带停止候选收集（否则文件既不进 selected 也不进 dropped，从覆盖账本里消失）；目录内没有可读文本文件时抛 `ERR_HISTORY_NO_TEXT_FILES`；单个 readdir 失败只记一次 skipped，不中断整棵树。

### 步骤 5：拼装解读提示词

- **代码定位**：`lib/file-interpret.js#buildFileInterpretPrompt@522`（`lib/file-interpret.js:522-626`）
- **输入与触发条件**：快照准备步骤拿到 snapshot 后调用；纯字符串拼接，不碰文件系统也不调模型。
- **具体实现机制**：先写入固定的 12 条铁律（与本次解读任务收到的规则同源），再写目标信息（路径、类型、名称、已读取文件数、字符数）与截断提示；目录时追加“读取覆盖情况”（候选数、入选数、droppedByLimit 示例、collectOverflow 警告、被截断文件的可见行/原始行/字符/字节明细）与目录树；然后生成“符号索引”段，每个文件取 symbols 前 60 个写成 `相对路径#符号@行号` 顿号分隔；再写“文件内容”段，对每个文件输出 `<<<FILE 相对路径 size= visibleLines= totalLines= [truncated=yes]>>>` 头，正文用 `numberLines` 加右对齐行号（宽度按可见行数位数 `padStart`），末尾 `<<<END FILE>>>`；最后附一段输出前自检清单和“请直接输出 Markdown interpret 文档”。
- **输出与去向**：一整个 prompt 字符串，posthoc 交给 chat 调用；任务模式则走 `buildTaskSelfReportInstruction` 的命令文本（结构同源），通过 steer 注入当前会话。
- **设计原因与边界异常**：覆盖情况、截断与溢出计数被显式写进提示词，是让模型知道哪些没读到、不许脑补；符号索引保留 `@行号` 但要求正文只写 `文件#符号`，方便本地脚本统一回填，不盲信模型自带行号。

### 步骤 6：锚点解析与引文核验

- **代码定位**：`lib/citation-verify.js#verifyDocumentCitations@380`（`lib/citation-verify.js:380-424`）
- **输入与触发条件**：落盘步骤在模型返回被归一化为文本、剥掉整篇围栏、去掉 `semantic-major` 标记且长度不少于 20 字符之后调用它。
- **具体实现机制**：内部分三步。① `buildSnapshotIndex` 为每个快照文件算规范化相对路径、basename、可见行数、原始总行数（优先快照记录的 `totalLines`，否则退回可见行数）、行数组与符号表（`lib/citation-verify.js#buildSnapshotIndex@70`（`lib/citation-verify.js:70-85`））。② `resolveAnchors` 先用 `extractAnchors` 以快照路径变体（长路径优先）匹配 `路径#符号(@数字)?`，把已有 @数字 一并吞进替换区间，再用宽松兜底正则找清单外路径（排除已知路径的后缀片段）；随后倒序替换：`findEntry` 定位文件、在该文件 symbols 里做精确符号名匹配，命中写成 `文件#符号@行号`，不命中记 unresolved 且保留原文、不伪造行号（`lib/citation-verify.js#resolveAnchors@288`（`lib/citation-verify.js:288-319`）、`lib/citation-verify.js#extractAnchors@232`（`lib/citation-verify.js:232-279`））。③ `verifyCitations` 先用 `extractCitations` 以白名单方式扫 `路径:行号(-行号)?`，再用兜底正则补漏，跳过无扩展名、已知路径后缀片段、重复计数与行内反引号里的样例文本；对每条引用做行号判断：文件不在快照 → unverified，行号小于 1 → unverified，结束行超过原始总行数 → unverified，结束行超过可见行数 → unverifiable，否则 verified（`lib/citation-verify.js#verifyCitations@332`（`lib/citation-verify.js:332-368`）、`lib/citation-verify.js#extractCitations@185`（`lib/citation-verify.js:185-224`））。收尾时把未通过的引用从后往前在原文档插入 `[不可见]` 或 `[未核验]`，若位置因锚点替换而偏移则跳过文本打标但统计仍保留。
- **输出与去向**：`{text, stats}`；text 返回落盘步骤写入文件，stats 写进 slices.json 的 citations/anchors/unresolvedAnchors/verification。
- **设计原因与边界异常**：文件头注释说明白名单扫描是为了覆盖无扩展名、带空格、点目录等路径形态，同时避免把 `a.com:80` 当引用；行号边界用原始总行数而非可见行数，避免截断文件的合法行号被误判越界；位置对不上时宁可少打一个标记也不写坏正文。

### 步骤 7：主文档与旁挂核验产物落盘

- **代码定位**：`lib/file-interpret.js#finalizeFileInterpretation@791`（`lib/file-interpret.js:791-898`）
- **输入与触发条件**：拿到模型原始返回（posthoc 是 chat 返回值，任务模式是执行 AI 写下的草稿文本）与 prepared 快照后调用。
- **具体实现机制**：先用 `normalizeChatText` 把返回值归一化为字符串（支持字符串、content 字符串/数组、text、output、message 递归，对象则 JSON.stringify），空文本抛 `ERR_HISTORY_EMPTY_COMPLETION`；`stripWrappingFence` 只剥整篇 markdown 围栏，正则去掉 `<!-- ai-history: semantic-major -->`，短于 20 字符抛 `ERR_HISTORY_EMPTY_INTERPRETATION`（`lib/history.js#normalizeChatText@397`（`lib/history.js:397-414`））。随后调引文核验拿到正文，在文末拼一段“核验口径说明”（声明机械核验只证明引用真实存在，不代表理解正确），用 `writeFileSync` 写 outputPath 并补结尾换行。接着写 `${outputPath}.slices.json`：含 target/kind/generatedAt/outputPath、files 逐项（size/chars/truncated/totalLines/visibleLines/kind/score/inDegree/symbols）、candidates、coverage 摘要、citations、anchors、unresolvedAnchors、verification，以及调用方传入的 extraSlices（如 delta 判据与指纹）。旁挂写失败时先写 `${slicesPath}.error.txt`，再抛 `ERR_HISTORY_SLICES_WRITE_FAILED`（带 code/slicesPath/cause）。
- **输出与去向**：返回 `{target, kind, outputPath, chars, files, slicesPath, verification}`；posthoc 后台任务用它发完成通知并清理旧 `.error.txt`，任务模式还用它决定清理草稿与旧补丁链。
- **设计原因与边界异常**：代码注释写明“旁挂产物是硬契约”，核验结果不可审计必须暴露；但顺序上主文档先写，所以旁挂失败不撤回已写的解读文档，只留错误说明并让调用方提示失败；模型返回空/过短在写盘前抛错，因此已有旧文档不会被覆盖。

### 步骤 8：/h 进度状态发布、HTTP 读取与客户端通知

- **代码定位**：`index.js#publishInterpretStatus@372`（`index.js:372-388`）
- **输入与触发条件**：`/h` 的 started/completed 各阶段由进度写入器包装后调用，发前先用 `sessionIdOf` 按 `session.id`/`sessionId`/`header.id`/`meta.id` 取会话 id。
- **具体实现机制**：按 sid 在模块级 Map 里取或建 `{seq, items}`，追加 `{seq:++seq, time, ...data}`（含 jobId/stage/kind/text/outputPath）；items 超过 50 条 shift 最旧，会话表超过 200 个则删最早插入的 key；无 sid 直接返回 false。读取侧 `readInterpretStatus` 在 since 缺省/非法时返回空 items 且 nextSeq 取最近一条 `stage==='started'` 的 seq（让本次轮询跳过历史与本次 started，又不会漏掉其间抢先落盘的 completed），since 为数字时过滤 `seq > since`、nextSeq 取当前最大 seq（`index.js#readInterpretStatus@396`（`index.js:396-415`））。HTTP 侧把 `/api`、`/ai-history` 前缀逐层剥掉，只认 `/status`，否则 404；缓存头 no-store；异常回 500 JSON（`index.js#handleInterpretStatusRequest@418`（`index.js:418-441`））。客户端侧在 `command/executed` 里只认 `name==='h'`，调 `emitStatusNotice` 按 stage/kind 组织文案并用 `claimNotice` 去重（容量 500），只有文本含“已开始后台生成”或“已把任务交给当前会话的执行 AI”才启动轮询；`pollOnce` 每 1500ms 拉一次、用 nextSeq 更新游标、遇 completed 停止、总时长上限 50 分钟（`client.js#emitStatusNotice@73`（`client.js:73-103`）、`client.js#pollOnce@133`（`client.js:133-174`））。
- **输出与去向**：进程内状态流与浏览器端输入框上方的 `notify('info', …)` 提示，文案为“写入完成：…”或“写入失败：…”。
- **设计原因与边界异常**：依据 index.js 行处注释，状态只放进程内内存而不写 session 日志，是因为当前 harness 的会话恢复器不认未知事件类型，会拒绝解析整份日志导致会话再也打不开；服务端 emit 的 `command/executed` 又到不了浏览器，只能靠客户端轮询。fetch 失败、body `ok:false`、超时都会静默停止轮询，不阻塞用户输入。

## 5. 我没把握 / 在猜的地方

1. **`lib/code-importance.js` 的评分与预算公式我看不到实现**。怀疑线索：该文件只读取到前 37 行（仅常量与 `isCodeFile` 开头），而 `scoreFiles`、`allocateCharBudget`、`countIncomingReferences`、`extractSymbols` 都在被 import 与调用，具体权重只能从文件名与注释推测。如果猜错，影响步骤 4 的选取结果与 coverage 里的 score 语义——“入口文件、被引用次数多优先”我只知道有调用，不知道倍数。
2. **改动量阈值判据的实际实现没读到**。怀疑线索：`lib/interpret-delta.js` 只读取到前 36 行，只看到 `DEFAULT_DELTA_THRESHOLDS`（100 行 / 0.2 / 3 个补丁）与文件头注释列出的五条判据，`decideInterpretOutput` 的实现完全不在已读范围内。如果注释与实现不一致，任务模式下“落成新基线还是单开补丁”的结论会出错，进而影响清理旧补丁链的时机。
3. **`isTurnEndEvent` 把 `data.reason.kind==='completed'` 也算作一轮结束**。怀疑线索：注释说这是为了与 workflow-engine execute-agent 同口径，但代码没有区分事件类型，任何带该字段的事件都会触发 `findTaskReportJob` 去收尾。如果某次会话里这类事件不止一次触发，任务模式的核验时机会提前，草稿还没写完就报 `ERR_HISTORY_TASK_REPORT_MISSING`。
4. **`lib/contracts.js` 的 `validateHistoryOutput` 未读到**。怀疑线索：该文件被截断到前 211 行（`SAFE_RUN_ID_RE` 中途），而 `historyMd` 的固定六节结构、`humanReviewed:false` 是契约硬校验还是仅提示词约束，我只能从 `lib/history.js` 的额外检查与提示词反推。如果实际校验更松或更严，`generateHistoryArtifact` 的 fail-closed 边界就与我理解的不同。
5. **`executeHistoryCommand` 不在符号索引里，我对它的理解只能从 `index.js` 的可见段落拼**。怀疑线索：commands 的 handler 传了 `{ pendingTaskReports }` 给分发函数，但任务模式里 `agent.steer` 失败、超时清理、以及同一会话新任务顶掉旧任务的分支我只能读到任务启动侧，看不到分发函数中是否还有额外兜底。若我漏了什么，任务模式在异常会话里可能留下未清理的 `pendingTaskReports` 表项或超时定时器。

## 6. 补充参考（数据流、配置与使用边界）

- **两条数据流**：会话事件 → `buildHistoryBundleFromEvents`（`lib/session-bundle.js:68-323`）→ `HistoryRunBundle` → `buildHistoryPrompt` → chat → `parseHistoryOutput` + 来源反编造核验（`lib/history.js:423-468`）→ `HistoryOutput`；或文件/目录 → snapshot → prompt → chat/执行 AI 草稿 → `verifyDocumentCitations` → `.interpret.md` + `.slices.json`。
- **配置**：`cordis.patch.yml` 里可设 `enabled`、`historyModel`、`baseUrl`、`historyTimeoutMs`、`gateway`；未注入 `config.chat` 时回退 `lib/llm.js` 的默认网关（该文件只读取到前 41 行，可见环境变量 `DSH_OPENAI_GATEWAY_PORT`/`DSH_OPENAI_GATEWAY_API_KEY`、默认 `127.0.0.1:8326/v1` 与 `~/.dsh/openai-gateway/api-key`，其余调用细节无法确认）。
- **使用边界**：`/h <路径>` 事后解读（同步校验、后台生成）、`/h <任务>` 由执行 AI 当场写自述（turn/end 后核验，按阈值落成基线或补丁）、裸 `/h` 生成当前会话实录；只产草稿，不写正式记忆库、不自动改 pack；引文核验只证明引用存在。WorkBuddy 侧走 `skills/ai-history/scripts/bridge.mjs`（该文件只读取到前 26 行，子命令清单依据 `skills/ai-history/references/modes.md`）。
- **测试把手**：`waitForPendingFileInterpretations`（`index.js:789-793`）可等待后台解读与任务收尾全部落盘；`readInterpretStatus` 供脱离浏览器验证状态流。

---
> **核验口径说明**：文中未标 `[未核验]` / `[不可见]` 的引用，仅表示本地脚本核对过该行号/符号在已读快照中真实存在；这**不代表 AI 对该代码目的或逻辑的理解正确**。请重点阅读第 1 节（AI 自述的目的）、第 2 节（AI 推演的实际运行）与第 5 节（AI 自述的存疑点）来判断它到底懂没懂。
