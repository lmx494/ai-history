# ai-history interpret

## 1. 我理解的目的（AI 自述）

我认为这份代码首先是一个“草稿生成器”，不是记忆写入器。它把一轮 run 的 `HistoryRunBundle` 或当前会话事件，变成带 `humanReviewed: false`、`status: 'candidate'`、`origin: 'ai_history'` 的 `HistoryOutput`：整体说明、分步实录、摘要、知识卡草稿和可选 pack 草稿，供人复盘与定稿；它明确不写正式记忆库、不自动改 pack（index.js:1-17，lib/history.js:11-16）。代码里还明确写着另一条更重的链路：`/h <文件或目录>` 会读取目标快照，让模型写一份中文 interpret 文档，再由本地脚本做锚点解析与 `file:line` 核验，并旁挂 `.slices.json`。

我推测作者最看重的取舍是“可审查性优先于一次成功”。宁可严格 JSON 解析失败、候选被溯源拒绝、后台任务写错误说明，也不返回半成品或让未审内容进入正式库；目录快照也宁可截断并披露覆盖账本，也不假装读全。最容易被误解的一点是：外人可能以为它是自动沉淀记忆的总结器，但从代码看它实际是“只产草稿 + 人工复核前置”的审阅辅助，而且还承担了 `/h` 深度代码解读这条独立链路。它给两类人用：复盘 run 的人、审查实录或代码解读是否可信的人。

## 2. 它实际跑起来是什么样（一次运行推演）

1. 用户在会话输入 `/h .`，宿主把命令交给 `h` 的 handler；代码去掉首尾引号，确认有可注入或网关 chat，然后同步调用快照准备。若缺 chat 立即返回错误，不进入后台。（`index.js:276-286`）
2. `resolveInputPath` 按当前会话 cwd 把 `.` 解析为项目根，`stat` 判定为目录，输出路径定为 `<根目录>/<目录名>.interpret.md`；随后进入目录快照。（`lib/file-interpret.js:638-650`）
3. 收集阶段递归目录，跳过 `node_modules`、`.git`、二进制扩展名、空文件和超 2MB 文件，忽略旧 interpret/slices 产物；树只展示前 400 行但候选最多收集 1000 个，超出计入溢出。（`lib/file-interpret.js:305-387`）
4. 对候选统计 import/require 被引用次数，按入口 +100、代码 +40、配置 +25、文档 +5、引用每次 +10、体量 log10、深度扣分排序；超过 200 才保底入口和高分核心，其余淘汰并记录原因。（`lib/code-importance.js:147-172`）
5. 预算先给每个入选文件最多 1200 字保底，再按分数从高到低补满到单文件 60k、总 150k；截断文件保留 `totalLines`，抽取符号，最后把覆盖账本和带行号内容装进固定提示词。（`lib/file-interpret.js:520-622`）
6. 命令立即返回“已开始后台生成”，同时后台 job 调 chat；默认网关向 `/chat/completions` 发 POST，模型输出原文返回给 finalize，失败则写 `.error.txt` 并通知“完成但错误”。（`index.js:309-343`）
7. `finalize` 去掉整段围栏，调用 `verifyDocumentCitations` 解析 `file#symbol` 锚点并核验 `file:line`，给未核验引用加标记，追加“核验≠理解正确”说明，写主文档和 `.slices.json`。（`lib/file-interpret.js:661-765`）
8. 主文档与旁挂产物完成后，服务端写 completed 状态事件；客户端收到 `command/executed` 或 `eventSource` 更新，按 seq 水位和去重键只弹一次“写入完成”。（`client.js:177-204`）

## 3. 主链路总览与模块分工

主链路有两条汇入同一个核心的路径：`ai_history` 工具和 workflowBus 的 `history` 槽位都调用 `generateHistoryArtifact`，对 `HistoryRunBundle` 做校验、拼提示词、调 chat、严格解析、反编造溯源；`/h` 不带路径时从当前会话事件构造 bundle 后也走这里。`/h <路径>` 则走另一条深度解读流水线：路径解析 → 文件/目录快照 → 重要性打分与预算 → 解释提示词 → 模型后台生成 → 确定性引文核验与落盘。

模块分工：`index.js` 负责 DSH 插件注册、配置解析、三条入口和 `/h` 后台任务；`lib/history.js` 是 HistoryOutput 核心；`lib/contracts.js` 落地数据契约与候选 sink 守卫；`lib/session-bundle.js` 从会话事件构造 bundle；`lib/llm.js` 是唯一的默认网络出口；`lib/file-interpret.js` 负责 `/h` 路径快照、提示词、落盘与错误说明；`lib/code-importance.js` 做文件重要性评分、符号提取和字符预算；`lib/citation-verify.js` 做锚点与引文的确定性核验；`client.js` 只做 `/h` 状态可见反馈。docs 下还有核验脚本，test 下是离线测试，但本次只读取到各文件前若干行。

## 4. 逐步实现详解

### 步骤 1：插件装载与三条入口注册

- **代码定位**：`index.js#apply@157`（`index.js:157-258`）
- **输入与触发条件**：宿主加载 `dsh-ai-history` 插件并调用 `apply(ctx, config)`；`config` 可缺省，可带 `enabled`、`chat`、`gateway` 和网关配置键。
- **具体实现机制**：`apply` 先用 `index.js#mergeConfig@51`（`index.js:51-63`）合并配置，得到 `enabled`、函数型 `chat`、`gateway` 及 `GATEWAY_KEYS` 白名单字段；若 `enabled === false` 直接返回。然后创建 `makeHistoryTool(cfg)` 和 `makeHistoryAdapter(cfg)`，两者在闭包里持有本次配置，执行时通过 `index.js#resolveChat@69`（`index.js:69-73`）按“注入 chat 优先，否则 gateway 开启时走默认网关”解析模型出口。注册分三路：有 `ctx.tools.register` 且 `ctx.effect` 时用 effect 包住工具注册并在清理时 dispose；用 `ctx.inject(['workflowBus'], ...)` 注册 id `ai-history`、slot `history`、能力 `generate_history_artifact` 的适配器，注册异常只 warn；用 `ctx.inject(['commands'], ...)` 注册名 `h` 的命令，handler 调 `executeHistoryCommand`。三路各自 try/catch，缺宿主能力不会阻止插件启动。
- **输出与去向**：向宿主暴露 `ai_history` 工具、workflow history 槽位和 `/h` 命令；工具与槽位最终都调用核心 `generateHistoryArtifact`，命令交给 `/h` 执行器。
- **设计原因与边界异常**：依据文件头注释，作者要让插件在未安装 workflow-engine 或 commands 时仍能独立使用工具，因此采用 fail-open 集成；配置闭包是为了避免模块级单例在多次 apply 间串话。边界上，`gateway=false` 且没有注入 chat 时 `resolveChat` 返回 undefined，后续生成会以 `ERR_HISTORY_NO_CHAT` fail-closed；工具注册 dispose 或槽位 unregister 抛错都被吞掉，不影响卸载流程。

### 步骤 2：`/h` 命令分流与后台任务启动

- **代码定位**：`index.js#executeHistoryCommand@276`（`index.js:276-372`）
- **输入与触发条件**：用户执行 `/h` 命令，宿主传入 `invocation`，其中 `rawInput` 是 `/h` 后的原始文本；`cfg` 是步骤 1 合并后的配置，`logger` 来自 scoped logger。
- **具体实现机制**：函数先把 `rawInput` 规范成字符串，再用 `lib/session-bundle.js#stripOuterQuotes@50`（`lib/session-bundle.js:50-62`）去首尾引号得到 `inputPath`。若 `inputPath` 非空，先 `resolveChat(cfg)`，不是函数就抛 `ERR_HISTORY_NO_CHAT`；然后同步调用 `lib/file-interpret.js#prepareFileInterpretation@638`（`lib/file-interpret.js:638-650`），路径错误会立刻抛出，不进入后台。接着取 `session`、生成 `jobId`（优先 `commandId`，否则 `h-时间戳-随机串`），定义 `notifyStatus`：只有 `session.append` 存在才写 `ai-history/interpret-status` 事件，写失败只 warn。异步 job 中 `await chat(prepared.prompt, { kind: 'file-interpretation' })`，成功则 `finalizeFileInterpretation`，删除旧 `.error.txt`，写 completed/success 状态；失败则 warn，调 `writeFileInterpretationError` 写错误说明，写 completed/error 状态并返回 null。job 加入 `pendingFileInterpretations`，finally 删除；主线程随后拼 `startedText`（输出路径、目标类型、读取文件数、耗时提示、slices 和失败说明），写 started 状态并立即返回 `{ kind: 'success', text: startedText }`。若 `inputPath` 为空，则取 `session.snapshotEvents()`，用 `lib/session-bundle.js#buildHistoryBundleFromEvents@68`（`lib/session-bundle.js:68-323`）构造 bundle（`runId` 用安全生成值，用户输入只作 `text`），再调 `lib/history.js#generateHistoryArtifact@423`（`lib/history.js:423-468`），返回 `index.js#viewOf@75`（`index.js:75-85`）的摘要文本。
- **输出与去向**：带路径时立即返回 started 文本，后台 job 完成后由 finalize 落盘；不带路径时同步返回当前会话实录草稿的概览。状态事件通过 session 日志供客户端订阅。
- **设计原因与边界异常**：依据代码注释，路径校验同步做是为了输入错误立刻返回，不把命令标签卡在后台；模型生成放后台是为了不阻塞输入框 1–2 分钟。异常边界包括：后台失败不覆盖已有 interpret 文档，只写 `.error.txt` 并通知失败；无路径时如果会话没有可生成步骤，`buildHistoryBundleFromEvents` 抛 `ERR_HISTORY_NO_RUN`，外层 catch 返回 `kind: 'error'` 文本；runId 不使用用户输入，避免路径、引号或长文本触发 runId 不一致。

### 步骤 3：路径解析与文件/目录快照准备

- **代码定位**：`lib/file-interpret.js#prepareFileInterpretation@638`（`lib/file-interpret.js:638-650`）
- **输入与触发条件**：`/h` 带路径且通过 chat 检查后调用；输入是 `inputPath` 原始路径字符串和 `cwd`（由 `invocationCwd` 从会话头、agent 或 invocation 多处兜底取得）。
- **具体实现机制**：先调用 `lib/file-interpret.js#resolveInputPath@116`（`lib/file-interpret.js:116-138`）：去引号，空串抛 `ERR_HISTORY_EMPTY_PATH`；`~` 展开到 `os.homedir()`，`~/` 或 `~\` 拼到 home；`cwd` 为空用 `process.cwd()`，绝对路径直接 `path.resolve`，相对路径 `path.resolve(base, raw)`；`fs.statSync` 失败抛 `ERR_HISTORY_PATH_NOT_FOUND`，既非文件也非目录抛 `ERR_HISTORY_PATH_UNSUPPORTED`，返回 `target/kind/stat`。再用 `lib/file-interpret.js#interpretOutputPath@90`（`lib/file-interpret.js:90-96`）定输出：文件目标为 `<target>.interpret.md`，目录目标为 `<target>/<目录名>.interpret.md`。若 `kind === 'directory'` 调 `lib/file-interpret.js#snapshotDirectory@305`（`lib/file-interpret.js:305-508`），否则调 `lib/file-interpret.js#snapshotFile@182`（`lib/file-interpret.js:182-224`）。文件快照会先拒绝 `BINARY_EXTS` 扩展名，再用 `lib/file-interpret.js#readTextFile@148`（`lib/file-interpret.js:148-180`）最多读 2MB，扫描前 8000 字节是否含 0 判二进制；文本超过 `MAX_SINGLE_CHARS=120_000` 时截断并置 `truncated`，空文本抛 `ERR_HISTORY_EMPTY_PATH`；`totalLines` 在截断前取完整文件行数或可见行数；最后用 `lib/code-importance.js#extractSymbols@98`（`lib/code-importance.js:98-133`）抽符号。目录快照交给步骤 4。
- **输出与去向**：返回 `{ snapshot, prompt, outputPath }`；`snapshot` 供后续 finalize 写 slices 和核验，`prompt` 由 `buildFileInterpretPrompt` 生成并交给模型，`outputPath` 决定落盘位置。
- **设计原因与边界异常**：路径和输出规则贴近源文件，便于人复核；同步准备让无效路径或二进制文件在进入后台前就失败。边界上，空文件、二进制文件、不支持的文件类型都有独立错误码；`~` 和 Windows 自动加引号路径被兼容；读取上限、字符截断和目录树截断都会在 snapshot 里保留 `truncated` 与 `totalLines`，避免后续核验把合法后续行误判为越界。

### 步骤 4：目录快照的四段式收集、打分、筛选与预算

- **代码定位**：`lib/file-interpret.js#snapshotDirectory@305`（`lib/file-interpret.js:305-508`）
- **输入与触发条件**：`/h` 目标是目录，且 `prepareFileInterpretation` 已解析出绝对 `target` 和 `outputPath`；需要生成一份既能覆盖核心代码、又能审计未读文件的目录快照。
- **具体实现机制**：阶段一递归收集。先把 `outputPath`、其 `.error.txt`、`.slices.json`、`.slices.json.error.txt` 放入排除集；`collect(dir, rel, depth)` 用 `readdirSync(withFileTypes)` 并按名称排序，`seenDirs` 防循环；跳过排除集、`isGeneratedArtifact` 生成物、`IGNORED_DIRS` 目录、`BINARY_EXTS` 文件、stat 失败文件、空文件和超过 2MB 文件。目录行压入树，深度小于 6 才继续递归；文件在候选数未满 1000 时加入 `candidates`，否则 `collectOverflow++`，树行只保留前 400 行并标记 `treeTruncated`。候选为 0 抛 `ERR_HISTORY_NO_TEXT_FILES`。阶段二打分：对候选相对路径调用 `lib/code-importance.js#countIncomingReferences@60`（`lib/code-importance.js:60-91`），只读每个候选文本并筛 import/export from/require 行，按被引用文件 basename 的带引号匹配计数；再调 `lib/code-importance.js#scoreFiles@147`（`lib/code-importance.js:147-172`），入口 +100、代码 +40、配置 +25、文档 +5、被引用次数每次 +10 封顶 30、体量 `log10` 封顶 30、目录深度每层减 4 封顶 12，test/spec 减 15、scripts 减 5。阶段三排序与筛选：按分数降序、同分 size 降序得到 `ranked`；调用 `lib/file-interpret.js#selectByImportance@241`（`lib/file-interpret.js:241-303`），候选不超过 200 时全部入选，超过时先收集全部入口名和分数最高的 `max(10, floor(200*0.6))=120` 个核心文件作为保底，保底集合若超 200 按 ranked 顺序截到 200，其余按 ranked 补足剩余名额，超出的记 `dropped`，最后 `dropped` 按 rank 升序排列让最接近入选门槛的在前。阶段四预算与读取：先对入选文件调用 `readTextFile` 预读并缓存，用真实 `charLength`（二进制记 0）构造预算输入；调 `lib/code-importance.js#allocateCharBudget@187`（`lib/code-importance.js:187-223`），按分数降序，第一轮每个文件给 `min(剩余预算, min(真实长度, floorUnit))`，`floorUnit=min(1200, floor(150_000/文件数))`；第二轮按同一顺序补到 `min(真实长度, 60_000)`，总预算 150k。随后逐个取预算并截断文本，保留 `read.totalLines` 作为完整文件行数，抽取符号；写 `coverage`：候选数、收集溢出、入选数、淘汰数与前 30 名单、截断文件的可见/总行数和字符/字节、分数、完整 `candidateList`（含 selected 与 skippedReason）。
- **输出与去向**：返回目录 snapshot，包含目录树字符串、入选 `files`（relative/content/truncated/size/totalLines/score/inDegree/kind/symbols）、`totalChars`、`truncated`、`skippedCount` 和 `coverage`；供提示词展示、最终核验和 `.slices.json` 审计。
- **设计原因与边界异常**：代码注释明确说旧实现按字母序截到 40 个会挤掉入口，现在改为先全量收集再按重要性筛选，并让核心文件优先吃满预算；覆盖账本把“没读什么、为什么没读”显式留给人工复核。边界上，目录无文本文件抛错；候选超 1000 的记录为溢出，树超 400 只截树不静默丢候选；候选超 200 时淘汰项与原因可查；预算用尽时后续文件记“目录字符预算已用尽”；二进制、空、超大文件在收集阶段或读取阶段被跳过并记录。

### 步骤 5：装配深度解读提示词

- **代码定位**：`lib/file-interpret.js#buildFileInterpretPrompt@520`（`lib/file-interpret.js:520-622`）
- **输入与触发条件**：`prepareFileInterpretation` 已得到文件或目录 snapshot，需要把快照变成给模型的受限提示词；目标可以是单文件，也可以是目录。
- **具体实现机制**：函数用字符串数组逐段拼装。开头写角色、读者和“把理解外化、暴露不确定”的目标；随后列铁律：只依据下方快照、直接输出 Markdown、固定 6 节骨架、第 1 节 300–600 字、第 2 节 6–8 拍、第 4 节每个步骤固定 5 个加粗标签和双轨代码定位、禁止函数说明书、第 5 节必须 3–5 条存疑、输出前自检。目标信息段写路径、类型、名称、已读文件数、字符数，快照被截断时加提示。目录快照额外写读取覆盖情况：候选数、实际参与数、淘汰数与示例名单、收集溢出数、每个截断文件的可见/原始行数字符字节；随后写目录树。符号索引段遍历 `snapshot.files`，每个文件取 `symbols.slice(0, 60)` 输出 `相对路径#符号@行号`，没有符号时提示只用行号引用。文件内容段对每个文件输出 `<<<FILE 相对路径 size= visibleLines= totalLines= truncated=>>>`，用 `numberLines` 给每行加行号，再输出 `<<<END FILE>>>`。最后附“输出前自检”清单和“请直接输出 Markdown interpret 文档”。
- **输出与去向**：返回完整 prompt 字符串，作为 `prepared.prompt` 交给 `/h` 后台模型调用；符号索引同时为后续 `citation-verify` 的本地锚点解析提供白名单。
- **设计原因与边界异常**：固定骨架和覆盖披露把“不确定”写进提示词，而不是让模型自由补全；截断文件标明可见/总行数，淘汰文件要求写“未读取，无法确认”，防止脑补。边界上，没有符号时降级为行号引用；文件很多时提示词体积靠步骤 4 的预算控制，但本函数自身不做二次截断；`numberLines` 按可见行数编号，截断后的文件不会伪造后续行内容。

### 步骤 6：后台模型调用、超时取消与状态事件

- **代码定位**：`lib/llm.js#createGatewayChat@50`（`lib/llm.js:50-109`）
- **输入与触发条件**：`/h` 后台 job 拿到 `prepared.prompt` 后调用 `chat(prompt, { kind: 'file-interpretation' })`；`chat` 可能是宿主注入函数，也可能是 `resolveChat` 创建的默认网关函数。`/h` 不带路径生成 HistoryOutput 时也走同一个 `resolveChat`。
- **具体实现机制**：`createGatewayChat(cfg)` 先合并 `GATEWAY_DEFAULTS`：`baseUrl` 为 `http://127.0.0.1:${readGatewayPort()}/v1`（端口可由 `DSH_OPENAI_GATEWAY_PORT` 覆盖，默认 8326），`apiKeyFile` 为 `~/.dsh/openai-gateway/api-key`，`historyModel` 默认 `deepseek-account/deepseek-flash`，超时 180000ms。每次调用先用 `readApiKey` 按环境变量 `DSH_OPENAI_GATEWAY_API_KEY`、配置 `apiKey`、`apiKeyFile` 文件内容顺序取 key。然后新建 `AbortController` 和超时定时器，超时用 `LlmFail('timeout')` abort；若外部 `opts.signal` 已 aborted 立即 relay，否则监听一次 abort。请求 URL 为去掉尾斜杠的 `baseUrl + '/chat/completions'`，POST JSON：`{ model, messages: [{ role: 'user', content: prompt }], stream: false, temperature: 0.2 }`，有 key 时加 `Authorization: Bearer`。响应先 `res.text()` 再尝试 JSON.parse；`!res.ok` 时取 `json.error.message` 或响应文本截 200，按 429→rate、401/403→auth、其他→http 抛 `LlmFail`；成功则取 `choices[0].message.content`，非字符串或空抛 `LlmFail('empty')`。catch 中 `LlmFail` 透传，`AbortError` 转成超时或调用方取消，其他转 `network`；finally 清定时器和移除 abort 监听。上层 `index.js#executeHistoryCommand@276`（`index.js:276-372`）负责把结果交给 finalize，并在成功时删除旧 `.error.txt`、写 completed/success，失败时调用 `lib/file-interpret.js#writeFileInterpretationError@772`（`lib/file-interpret.js:772-781`）并写 completed/error。
- **输出与去向**：默认网关返回模型 content 字符串；注入 chat 可返回字符串或对象，最终由 `normalizeChatText` 归一化后交给 `finalizeFileInterpretation`。后台状态事件写入 session，供客户端显示。
- **设计原因与边界异常**：代码注释明确说网络只允许从 `lib/llm.js` 一个出口出去，测试和嵌入场景可通过 `config.chat` 整体替换；后台调用避免阻塞 UI。边界上，`gateway=false` 且没有注入 chat 时不会创建网关函数，上层直接报 `ERR_HISTORY_NO_CHAT`；HTTP 错误、空内容、超时、外部取消都转成 `LlmFail`；状态事件写失败只 warn，不影响主生成；超时和取消会 abort fetch 并清定时器。

### 步骤 7：机械核验、口径说明与主文档/旁挂落盘

- **代码定位**：`lib/file-interpret.js#finalizeFileInterpretation@661`（`lib/file-interpret.js:661-765`）
- **输入与触发条件**：后台模型调用返回 `rawResult`，`prepared` 里已有 snapshot、prompt 和 outputPath；需要把模型输出校验后写成 interpret 文档和 `.slices.json`。
- **具体实现机制**：先用 `lib/history.js#normalizeChatText@397`（`lib/history.js:397-414`）归一化模型返回值：字符串直接返回；对象取 `content` 字符串或 text 片段拼接，或 `text`、`output`、`message` 递归，否则 JSON.stringify；归一化后空内容抛 `ERR_HISTORY_EMPTY_COMPLETION`。然后剥掉 BOM、trim，若整段被 ` ```markdown ` 或 ` ```md ` 围栏包住则取内部；结果短于 20 字符抛 `ERR_HISTORY_EMPTY_INTERPRETATION`，不写文件。接着调用 `lib/citation-verify.js#verifyDocumentCitations@380`（`lib/citation-verify.js:380-424`）：内部先用 `lib/citation-verify.js#buildSnapshotIndex@70`（`lib/citation-verify.js:70-85`）把快照文件按行切分，记录 `lineCount` 可见行数、`totalLines` 原始总行数、符号；再用 `lib/citation-verify.js#resolveAnchors@288`（`lib/citation-verify.js:288-319`）调 `extractAnchors` 白名单扫描 `路径#符号(@数字)?` 和兜底正则，从后往前把可解析锚点替换成 `路径#符号@真实行号`，解析不到记 unresolved；再用 `lib/citation-verify.js#verifyCitations@332`（`lib/citation-verify.js:332-368`）调 `extractCitations`（`lib/citation-verify.js:185-224`）抽 `file:start(-end)`，按文件是否存在、start 是否正整数、end 是否超 `totalLines`、是否超可见 `lineCount` 分三态；最后从后往前给不通过引用追加 `[不可见]` 或 `[未核验]`，位置因锚点替换偏移时放弃精确打标但保留统计。finalize 在文档末尾追加“核验口径说明”：未标记只表示本地核对了行号/符号存在，不代表 AI 理解正确，请重点读第 1、2、5 节。随后写主文档 `outputPath`；再构造 `slices`：目标信息、生成时间、文件清单（size/chars/truncated/totalLines/visibleLines/kind/score/inDegree/symbols）、完整候选清单、覆盖摘要、citations 三态、anchors（resolved/unresolved 带 reason）、verification 计数；写 `${outputPath}.slices.json`。若 slices 写失败，尝试写 `${slicesPath}.error.txt`，然后抛带 `code`、`slicesPath`、`cause` 的 `ERR_HISTORY_SLICES_WRITE_FAILED`，明确主文档已写入。
- **输出与去向**：返回 `{ target, kind, outputPath, chars, files, slicesPath, verification }`；上层成功通知 completed/success，失败通知 completed/error 并写 `.error.txt`。主文档和旁挂 JSON 是最终落盘结果。
- **设计原因与边界异常**：锚点解析把 `file#symbol` 变成当前行号，抗代码漂移；引文核验是确定性脚本，不依赖模型自证；口径说明显式区分“引用存在”与“理解正确”。边界上，空内容和过短内容不写文件；截断文件的合法后续行用 `totalLines` 判，不误报越界但标 `[不可见]`；slices 是硬契约，写失败必须暴露而不是静默；失败时不会把已经生成的主文档当成生成失败覆盖掉。

### 步骤 8：客户端状态订阅与用户可见通知

- **代码定位**：`client.js#apply@177`（`client.js:177-204`）
- **输入与触发条件**：浏览器端加载 `dsh-ai-history` 客户端模块并执行 `apply(ctx)`；宿主会触发 `command/executed` 事件，服务端的 `ai-history/interpret-status` 会话事件会经 `eventSource` 流式同步到客户端。
- **具体实现机制**：模块顶部维护 `latest`、`hostCtx`、`lastSeqBySession`、`subscribedSourceBySession`、`disposers`、`notifiedKeys/notifiedOrder`。`apply` 保存 `hostCtx`，用 `ctx.effect` 注册清理函数，卸载时遍历调用 `disposers`。监听 `command/executed`：只处理 `name === 'h'`，先 `ensureSessionSubscription(sessionId)`，再用返回的 `result.kind`、`result.text`、`result.stage` 调 `emitStatusNotice`。`ensureSessionSubscription` 通过 `sessionsService` 取 `sessions`，用 `resolveEventSource` 从 `sessions.binding(sessionId)` 或 `sessions.get`、`sessions.scope(sessionId)` 找 `eventSource`；要求有 `subscribe` 和 `getSnapshot`；首次订阅或换代时以当前窗口最大 seq 为水位，避免历史完成事件重放；订阅回调里 `handleWindow(sessionId, source.getSnapshot())`。`handleWindow` 优先读 `win.change` 的 append/replace entries，否则读 `win.entries`；只处理 `event.seq > prevSeq` 的事件，更新水位，把 `type === 'ai-history/interpret-status'` 的 data 收集后逐个 `emitStatusNotice`。`emitStatusNotice` 按 stage/kind 生成去重 key 和通知文本：completed 用 `写入完成：` 或 `写入失败：`；错误用原文；started 或文本含“已开始后台生成”用 `AI 正在工作：`；其他非后台路径用 `ai-history 已完成：`；经 `claimNotice` 去重（最多 500 条，超了删最旧）后调 `notify`。`notify` 通过 `sessions.scope(sessionId)` 取 `actx`，再取 `conversation.input.for(actx).notify(level, text)`，在输入框上方展示。
- **输出与去向**：用户看到 started 和 completed/失败通知；不修改会话内容、不触发模型。`latest` 和 `__test.latest` 可供测试观察最近一次通知。
- **设计原因与边界异常**：代码注释明确说 `command/executed` 是浏览器本地事件，服务端只能通过 session 日志事件跨端，因此双链路监听并用 seq 水位和去重键保证“开始/完成”各弹一次。边界上，缺 sessions、scope、conversation、input.for 或 notify 都返回 false，不抛异常；订阅或事件处理异常被 catch；非 `h` 命令直接忽略；通知键容量 500，避免无限增长。

## 5. 我没把握 / 在猜的地方

1. `selectByImportance` 注释说保底“全部入口文件”，但代码里入口先加入 `keep`，随后 `keepFiles` 来自按分数降序的 `ranked`，并用 `keepBudget = Math.min(keepFiles.length, MAX_CANDIDATE_FILES)` 截断；如果入口文件数量超过 200，低分入口可能被切掉。我不确定作者是否认为入口数量不会超过上限，还是“全部入口”只是近似说法。如果我猜错，步骤 4 里关于入口保底的描述需要更精确，目录候选淘汰账本的解释也会变。
2. `readTextFile` 对超过 2MB 的文件仍可能在 `stat.size > bytes` 时用 `fs.readFileSync(file, 'utf8')` 读全文来统计 `totalLines`；目录收集阶段会跳过超 2MB 文件，但 `snapshotFile` 单文件路径没有按大小跳过。我不确定这是为了引文行号边界的刻意取舍，还是只考虑了目录场景。若猜错，`/h` 直接解读超大文本文件时的内存/耗时和 `totalLines` 行为需要重新评估。
3. 客户端去重 key 不含 `jobId`，`emitStatusNotice` 用 stage/kind/text 生成 key，`claimNotice` 最多保留 500 条；同一会话连续两次 `/h` 若 startedText 或完成文本完全相同，第二次通知可能被当成重复而拦掉。我不确定这是否是作者有意的“跨任务同文案去重”，还是只防 `command/executed` 与 session 事件双路径重复。若猜错，步骤 8 的用户反馈语义会变。
4. `buildHistoryBundleFromEvents` 处理 `user/message` 时用 `activeTurn || ensureTurn(undefined)`，没有使用 `data.turn`；如果某条用户消息带显式 turn 但不在 `turn/start` 之后，它会被归到 unknown turn。我不确定宿主事件是否保证 `user/message` 总在 activeTurn 之内；若猜错，无路径 `/h` 的 goal 归属和 turn 选择可能受影响。
5. `extractCitations` 的兜底正则要求路径带扩展名，且会跳过已知路径后缀碎片；清单外的无扩展名路径（例如 `Makefile:10`）不会进入 citations，也就不会被标 `[未核验]`。我不确定作者是否只打算核验快照白名单内的无扩展名文件；若猜错，编造路径检测的覆盖范围会比我描述的更窄。

## 6. 补充参考（数据流、配置与使用边界）

- 配置：`enabled` 控制插件启停；`chat` 可注入函数替换模型；`gateway=false` 且无 `chat` 时 fail-closed；网关键包括 `baseUrl`、`apiKeyFile`、`apiKey`、`historyModel`、`historyTimeoutMs`，端口可由 `DSH_OPENAI_GATEWAY_PORT` 覆盖，默认模型 `deepseek-account/deepseek-flash`、超时 180000ms（直接读取内容，`cordis.patch.yml` 只给启用配置与注释示例）。
- 使用方式：`ai_history` 工具接收 `bundle` 返回 HistoryOutput JSON 文本；workflowBus 注册 `ai-history`/`history` 槽位；`/h <路径>` 生成 `<目标>.interpret.md` 或 `<目录>/<目录名>.interpret.md` 及 `.slices.json`；`/h` 空输入从当前会话事件生成 HistoryOutput 概览。输出始终 `humanReviewed=false`，知识卡 `candidate`、`origin='ai_history'`。
- 状态与清理：`/h` 后台任务写 `ai-history/interpret-status` log-only 事件；`waitForPendingFileInterpretations` 等待后台任务；失败写 `.error.txt`，旁挂写入失败抛 `ERR_HISTORY_SLICES_WRITE_FAILED`。
- 读取边界：本次 `docs/verify-logic-claims.cjs` 只读取到前 433 行，`docs/cross-check-doc.cjs` 只读取到前 39 行，`docs/mutation-check.cjs` 只读取到前 42 行，`test/run.mjs` 只读取到前 45 行，`README.md` 只读取到前 29 行，`README.en.md` 只读取到前 25 行，`docs/guide/01-entry-and-pipeline.md` 只读取到前 36 行；这些文件的其余内容未读取，不能据此假设更多行为。

---
> **核验口径说明**：文中未标 `[未核验]` / `[不可见]` 的引用，仅表示本地脚本核对过该行号/符号在已读快照中真实存在；这**不代表 AI 对该代码目的或逻辑的理解正确**。请重点阅读第 1 节（AI 自述的目的）、第 2 节（AI 推演的实际运行）与第 5 节（AI 自述的存疑点）来判断它到底懂没懂。
