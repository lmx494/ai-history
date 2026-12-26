# ai-history interpret

## 1. 我理解的目的（AI 自述）

我理解这份项目要解决的是「AI 说自己懂了，但人无法判断它当时到底懂没懂」的信任问题。代码里明确写着：它把一次任务或一段代码的解释做成第一人称自述草稿，要求写清目的、运行推演与存疑点，再用 `文件#符号` 锚点和 `文件:行号` 引文做机械核验，旁挂 `.slices.json` 记录读取覆盖与核验结果；它只产草稿，不写正式记忆库、不自动改 pack，也不把核验通过包装成「理解已验证」（`lib/file-interpret.js:809-830`、`lib/history.js:423-468`）。

给谁用：一类是让执行 AI 在任务完成后当场写自述的使用者，另一类是读完后判断 AI 是否理解的「阅卷人」；`/h` 另外保留事后解读与会话实录两条旁路。作者最看重的取舍我读出来是「可审计优先于顺滑」：宁可 fail-closed、宁可显式标注截断与未核验引用，也不接受占位来源、伪来源、跨 run 混证据或来源不可回查的知识卡。

我推测，作者真正针对的是「看起来面面俱到的漂亮总结」带来的误判，所以刻意在文档里逼出 3–5 条真实存疑，并把核验口径说明钉在文末，防止读者把行号存在误当成理解正确。最容易被误解的一点也在这里：它既不是普通代码说明书，也不是审查通过章；自述是否可信最终由人读第 1、2、5 节判断，脚本只保证引用真实存在。我这次的任务就是用它自己的桥，为当前工作区生成这份解释文档。

## 2. 它实际跑起来是什么样（一次运行推演）

1. 用户在支持 `/h` 的宿主里输入任务，命令处理器把原始输入交给输入解析器，解析器按是否存在路径特征判定为任务模式。
2. 任务模式启动器抓下任务前的核心代码指纹，拼出含固定六节与五个加粗标签的自述指令，steer 给当前会话的执行 AI。
3. 执行 AI 在工作区完成任务并当场把自述写进草稿文件，本轮结束时宿主发出 turn/end 事件。
4. 会话事件监听按 sessionId 或 cwd 找到待收尾任务，收尾流程重新快照工作区、按改动量阈值决定完整基线或补丁，核对锚点与引文后写出解释文档及旁挂核验数据。
5. 进程内状态接口与客户端轮询把「写入完成」或「写入失败」提示推到输入框上方。

## 3. 主链路总览与模块分工

项目是「同一份核心 lib + 两套宿主适配」的结构。DSH 侧由 `index.js` 装配，暴露四类入口：`ai_history` 工具、可选 workflowBus 的 `history` 槽位、`/h` 命令、进程内 `/ai-history/status` 查询；`client.js` 在浏览器侧轮询状态并弹通知；`cordis.patch.yml` 与 `package.json` 提供插件声明。WorkBuddy 侧由 `skills/ai-history/SKILL.md` 与 `skills/ai-history/scripts/bridge.mjs` 薄封装同一份核心 lib，再由 `workbuddy/pack.mjs`、`workbuddy/pack-skill.mjs` 分别打成插件包和自包含技能包；`lib/llm.js` 是全仓唯一网络出口，技能包刻意不收它。

`/h` 命令按 `parseInterpretInput` 分三路：`task` 由 `startTaskReportJob` 把任务与自述指令 steer 给执行 AI，`turn/end` 后由 `processTaskReportJob` 收尾；`posthoc` 同步做快照与提示词，后台调模型后落盘；`history` 从会话事件构造 run bundle 回到 `generateHistoryArtifact`。工具与槽位入口也直接汇入 `generateHistoryArtifact`（`index.js:104-163`、`index.js:703-784`）。

模块分工：`lib/file-interpret.js` 承担路径解析、目录快照、提示词拼装、模式判定、自述指令与落盘核验；`lib/code-importance.js` 负责被引用次数统计、重要性打分、字符预算分配与符号锚点提取；`lib/citation-verify.js` 负责锚点行号解析和 `file:line` 机械核验；`lib/interpret-delta.js` 判定新基线还是补丁；`lib/history.js` 负责 history 提示词、输出解析与反编造溯源；`lib/contracts.js` 提供占位词拒绝、契约校验和无损 JSON 清洗；`lib/session-bundle.js` 把会话事件归约成 `HistoryRunBundle`。

读取边界：桥生成的快照共入选 34 个文本文件，其中 20 个因目录字符预算只保留可见前缀（如 `lib/contracts.js` 可见 172/443 行、`lib/code-importance.js` 37/224 行、`lib/interpret-delta.js` 36/404 行、`lib/llm.js` 41/110 行、`skills/ai-history/scripts/bridge.mjs` 26/349 行）。下文引用行号时只落在可见范围内，不把截断文件不可见部分当作已核验事实。

## 4. 逐步实现详解

### 步骤 1：插件装配与四类入口注册

- **代码定位**：`index.js#apply@173`（`index.js:173-324`）
- **输入与触发条件**：宿主加载插件时调用 `apply(ctx, config)`，配置经 `mergeConfig`（`index.js:67-79`）归一化：`enabled` 默认 true、`chat` 仅接受函数、`gateway` 默认 true，并拷贝 `baseUrl/apiKeyFile/apiKey/historyModel/historyTimeoutMs` 五个网关键；`enabled === false` 时不注册任何东西。
- **具体实现机制**：每次 apply 在自己的闭包里建 `pendingTaskReports` 与工具、槽位实例，避免多次 apply 串配置。先挂 `session/event` 监听，仅在 `isTurnEndEvent`（`index.js:442-446`）为真时查找待收尾任务；再向 `ctx.webServer` 注册 `/ai-history` 前缀路由，只响应 `/status`；随后通过 `ctx.effect` 注册 `ai_history` 工具，经 `ctx.inject(['workflowBus'])` 注册 `id=ai-history`、`slot=history`、`standaloneCapable=true`、能力 `generate_history_artifact` 的槽位，经 `ctx.inject(['commands'])` 注册 `/h` 命令并把 `{ pendingTaskReports }` 传给 handler。模型出口由 `resolveChat`（`index.js:85-89`）决定：`config.chat` 注入优先，否则 `gateway !== false` 时创建默认网关 chat，都没有则返回 undefined 让生成核心 fail-closed。webServer、workflowBus、commands、session 监听各自 try/catch，失败只 warn 并跳过。
- **输出与去向**：四类入口就绪；工具经 `makeHistoryTool`（`index.js:104-151`）把 `HistoryOutput` 序列化后附 `viewOf` 摘要，槽位经 `makeHistoryAdapter`（`index.js:154-163`）直接返回对象，`/h` 交给 `executeHistoryCommand`（`index.js:703-784`）。
- **设计原因与边界异常**：按 apply 实例隔离状态是为了测试与重复加载不串话。依据 `index.js:53-57` 行注释，进度只放进程内内存而不写 session 日志，因为自定义事件类型会让 harness 拒绝恢复整份会话日志；`dispose` 时注销路由与注入以保持 fail-open。

### 步骤 2：输入解析与三种模式分流

- **代码定位**：`lib/file-interpret.js#parseInterpretInput@682`（`lib/file-interpret.js:682-715`）
- **输入与触发条件**：`/h` handler 调 `executeHistoryCommand`，后者先取 `invocation.rawInput` 和 `invocationCwd(invocation)`（`index.js:326-335`），在 `index.js:706` 调用本函数判定模式。
- **具体实现机制**：空输入直接返回 `{ mode: 'history' }`；非空时先 `stripOuterQuotes` 去成对或单侧引号，再对原串与去引号串依次试 `resolveInputPath`（`lib/file-interpret.js:118-140`，去引号、展开 `~`、相对路径按 cwd 解析并 `fs.statSync`），命中存在的文件或目录即返回 `{ mode: 'posthoc', path }`。若路径不存在，再看是否被引号包住且含盘符/分隔符，或满足 `looksLikePath`（`lib/file-interpret.js:660-667`：无空白且含分隔符、以 `~` 或点开头、带短扩展名），是则仍归 posthoc，让后续 `prepareFileInterpretation` 抛「路径不存在」；含空白的普通任务文本即使提到 `src/foo.js` 也不会被误判成路径。其余输入一律返回 `{ mode: 'task', task: raw }`。
- **输出与去向**：`executeHistoryCommand` 据 `mode` 分别调用 `startTaskReportJob`、posthoc 后台分支或会话实录分支（`index.js:707-777`）。
- **设计原因与边界异常**：把「打错的路径」与「真实任务」分开处理，避免把路径拼写错误喂给模型当任务执行；兼容 Windows 资源管理器粘贴出的带单侧引号路径。

### 步骤 3：任务模式启动与自述指令拼装

- **代码定位**：`index.js#startTaskReportJob@608`（`index.js:608-693`）
- **输入与触发条件**：`parsed.mode === 'task'`；会话来自 `invocation.agent.session`，要求 `agent.steer` 为函数且 `deps.pendingTaskReports` 是 Map，否则抛 `ERR_HISTORY_STEER_UNAVAILABLE` 或 `ERR_HISTORY_TASK_MODE_UNAVAILABLE`。
- **具体实现机制**：`resolveTaskWorkspace`（`lib/file-interpret.js:727-753`）把会话 cwd 解析成 `workspace`、基线 `outputPath` 与草稿 `draftPath`，缺失、不存在或非目录分别抛错，绝不回退 `process.cwd()`。接着 `snapshotCoreFingerprint` 抓任务前核心代码逐行指纹、删掉上次残留草稿，再调用 `buildTaskSelfReportInstruction`（`lib/file-interpret.js:762-797`）拼 steer 指令：包含「先完成用户任务、再把自述写到草稿绝对路径」两步、当前基线对照说明、`semantic-major` 标记规则、固定 6 节标题与 5 个加粗标签、`文件#符号` 与 `文件:行号区间` 双轨定位规则、第 2 节极简路线图约束、第 5 节 3–5 条存疑硬要求，以及「不写审查通过结论、不改无关文件」的边界。`loadCreateUserMessage`（`index.js:484-495`）懒加载宿主 `@deepseek-ai/dsh-llm`，缺依赖时用 `node:crypto` 的 `randomUUID` 兜底构造最小 user 消息。以 `sid:<id>` 或 `cwd:<workspace>` 为 key 写入 `pendingTaskReports`，顶掉同 key 旧任务，设 `TASK_REPORT_TIMEOUT_MS = 45 * 60 * 1000` 的定时器并 `unref()`，最后 `agent.steer` 发送 `source: { kind: 'user' }` 的消息。
- **输出与去向**：`notifyStatus` 发布 `started` 文本并返回给命令行；执行 AI 按指令完成任务并当场写出草稿，等待 turn/end 收尾。
- **设计原因与边界异常**：`source.kind='user'` 是依据 `index.js:671-673` 行注释对宿主 v4 会话格式的适配；超时只告警并删 job，不伪造文档；steer 抛错时回滚定时器与 pending 项。

### 步骤 4：turn/end 侦测与任务自述收尾

- **代码定位**：`index.js#processTaskReportJob@503`（`index.js:503-581`）
- **输入与触发条件**：`session/event` 收到事件，`isTurnEndEvent`（`index.js:442-446`）判定 `event.type === 'turn/end'` 或 `event.data.reason.kind === 'completed'`，再由 `findTaskReportJob`（`index.js:456-477`）优先按 `sid:<id>`、无 id 时按规范化 cwd 匹配待收尾 job。
- **具体实现机制**：命中后立刻从 Map 删除并清定时器，把收尾 promise 加入 `pendingFileInterpretations` 便于测试等待。先 `prepareFileInterpretation(job.workspace, job.workspace)` 重新快照任务完成后的最终代码，再读 `job.draftPath`；空内容抛 `ERR_HISTORY_TASK_REPORT_MISSING`。随后把 `beforeFingerprint`、当前快照、旧基线 `slices.json` 与草稿交 `decideInterpretOutput`，按核心改动行数 >100、锚点失效率 >20%、`semantic-major` 标记、补丁累计 ≥3、缺少任务前指纹或旧 slices 损坏等条件决定落成完整基线还是 `interpret.patch-NN.md`；调 `finalizeFileInterpretation` 做锚点解析与引文核验，`cleanupDraftAndPatches`（`index.js:584-600`）清草稿、错误说明，完整基线压实则清旧补丁链。
- **输出与去向**：返回带 `delta` 判据的结果并 `notifyStatus('completed', 'success' | 'error')`；结果写明落成的是完整基线还是补丁及字符数。
- **设计原因与边界异常**：核验针对「任务完成后的最终代码」而非旧代码；失败时只写 `.error.txt`，不覆盖已有有效文档；错误说明写在本次真正目标路径旁（补丁失败写补丁路径旁，不误报基线）。

### 步骤 5：目录快照与按重要性分配预算

- **代码定位**：`lib/file-interpret.js#snapshotDirectory@307`（`lib/file-interpret.js:307-510`）
- **输入与触发条件**：posthoc 分支或步骤 4 收尾调用 `prepareFileInterpretation`（`lib/file-interpret.js:645-657`），先由 `resolveInputPath` 校验路径，目录目标进入本函数，并传入要排除的自身输出路径。
- **具体实现机制**：分四阶段。阶段一 `collect`（`lib/file-interpret.js:334-384`）递归收集候选与目录树，排除 `IGNORED_DIRS`（`lib/file-interpret.js:55-72`）、`BINARY_EXTS`（`lib/file-interpret.js:74-81`）、`isGeneratedArtifact`（`lib/file-interpret.js:98-110`）及自身输出；候选上限 1000、深度 6、树 400 行，树截断不停止候选收集。阶段二用 `countIncomingReferences` 与 `scoreFiles` 统计被引用次数并打分，入口文件、代码/配置类别、被引用次数与体量加分，文档类与深层目录、test 目录降权。阶段三按分数降序，`selectByImportance`（`lib/file-interpret.js:243-305`）在候选 ≤200 时全部入选，超限时保底全部入口与最高分核心文件后按分数淘汰，并为每项记录 `skippedReason`。阶段四预读候选真实字符长度，用 `allocateCharBudget` 两轮分配预算（先按 `minPerFile` 保底，再按分数依次补满至 `maxPerFile`）；`readTextFile`（`lib/file-interpret.js:150-182`）只在前 2MB 内检测 NUL 字节判二进制，并从**完整文件**统计 `totalLines` 供引行号边界核验，最后构造 `coverage` 账本（候选清单、分数、被引用次数、淘汰原因、截断文件可见/总行数）。
- **输出与去向**：返回 `{ kind: 'directory', tree, files, totalChars, coverage }` 组成的快照，给步骤 6 的提示词与步骤 7 的核验共用。
- **设计原因与边界异常**：不再按字母序读到固定文件数就停，避免入口文件被后面的目录挤掉；`totalLines` 取完整文件行数，避免截断文件后半段合法行号被误判越界；无可读文本抛 `ERR_HISTORY_NO_TEXT_FILES`。

### 步骤 6：解读提示词构造与后台模型调用

- **代码定位**：`lib/file-interpret.js#buildFileInterpretPrompt@522`（`lib/file-interpret.js:522-629`）
- **输入与触发条件**：`prepareFileInterpretation` 拿到快照后同步拼出 prompt；posthoc 分支（`index.js:710-760`）先完成路径校验与快照，确认 `resolveChat(cfg)` 是函数（否则 `ERR_HISTORY_NO_CHAT`），再把模型调用放后台。
- **具体实现机制**：提示词按块拼装：角色与读者定位（读者要用几分钟判断 AI 是否真懂）、12 条铁律（只依据快照、直接输出 Markdown、固定 6 节标题、第 1 节 300–600 汉字且区分代码事实与「我推测」、第 2 节 3–5 拍路线图且零代码引用、第 4 节每步 5 个加粗标签与主入口双轨定位、符号锚点不带 `@行号`、第 5 节 3–5 条带代码线索的存疑、非审查报告）、目标信息（路径/类型/入选文件数/字符数/截断提醒）、读取覆盖情况（候选数、入选数、淘汰与截断清单）、目录树、符号索引（每文件前 60 个符号带 `@行号` 仅供定位参考）、`numberLines`（`lib/file-interpret.js:512-516`）加行号的文件正文、输出前自检清单。后台 `chat(prepared.prompt, { kind: 'file-interpretation' })` 由 `resolveChat` 选出的出口执行，`pendingFileInterpretations` 追踪该 promise，`notifyStatus` 发布 started/completed。
- **输出与去向**：prompt 字符串交给模型出口，拿回 `rawResult` 后交步骤 7 的 `finalizeFileInterpretation`。
- **设计原因与边界异常**：同步 prepare 让路径错误立刻反馈、不把命令标签卡在后台；提示词显式告知截断与覆盖，禁止脑补未读内容；后台失败写 `.error.txt` 并通知「写入失败」，不覆盖已有有效文档。

### 步骤 7：锚点解析、引文机械核验与产物落盘

- **代码定位**：`lib/file-interpret.js#finalizeFileInterpretation@809`（`lib/file-interpret.js:809-916`）
- **输入与触发条件**：模型 `rawResult` 或执行 AI 写下的草稿文本，连同 `prepared` 快照（任务模式另带 `deltaSlicesMeta`）进入本函数。
- **具体实现机制**：`normalizeChatText` 归一化文本，`stripWrappingFence`（`lib/file-interpret.js:631-636`）剥整篇围栏并剔除 `semantic-major` 机器标记，内容不足 20 字符抛 `ERR_HISTORY_EMPTY_INTERPRETATION`。随后 `verifyDocumentCitations`（`lib/citation-verify.js:380-424`）先 `buildSnapshotIndex` 建索引，再 `resolveAnchors`（`lib/citation-verify.js:288-319`）以快照路径白名单扫描 `文件#符号` 并用本地符号索引覆盖行号写回 `文件#符号@行号`；`verifyCitations`（`lib/citation-verify.js:332-368`）先用白名单、再用宽松正则兜底抽 `file:line[-line]`，按原始 `totalLines` 判越界、按可见行数判 `[不可见]`、清单外判 `[未核验]`，并从后往前给未通过项打标。`isInsideInlineCode`（`lib/citation-verify.js:160-176`）排除行内代码字面量。文末追加不可删的「核验口径说明」，写入主文档与 `<输出>.slices.json`（files、candidates、coverage、citations、anchors、verification 及 delta 元数据）；旁挂产物写失败抛 `ERR_HISTORY_SLICES_WRITE_FAILED` 并留 `.error.txt`。
- **输出与去向**：返回 `{ outputPath, chars, files, slicesPath, verification }`，调用方据此发布完成提示。
- **设计原因与边界异常**：白名单扫描覆盖无扩展名、带空格、点目录路径，避免把 `a.com:80` 误当引用；锚点覆盖行号使解释抗代码漂移；机械核验只证明引用真实存在，不代表理解正确。

### 步骤 8：history 主链路——从会话事件到反编造草稿

- **代码定位**：`lib/history.js#generateHistoryArtifact@423`（`lib/history.js:423-468`）
- **输入与触发条件**：`ai_history` 工具、workflowBus history 槽位与裸 `/h` 都汇入这里。裸 `/h` 先从 `session.snapshotEvents()` 取事件，交 `buildHistoryBundleFromEvents`（`lib/session-bundle.js:68-323`）选最近一个已结束且有模型步骤的 turn，抽出 assistant 文本、工具调用与结果摘要（分别截断 800/160/240 字符，单步合计 1500），`retrievedEvidence` 与 `reviewVerdicts` 固定为空数组，runId 由调用方安全生成而非取自用户输入。
- **具体实现机制**：`validateHistoryRunBundle`（`lib/history.js:51-108`）聚合校验 bundle 结构，尤其要求 `checkpoint.runId` 与 `bundle.runId` 一致以防跨 run 混证据，失败抛 `ERR_HISTORY_INVALID_BUNDLE`；`deps.chat` 非函数抛 `ERR_HISTORY_NO_CHAT`。`buildHistoryPrompt`（`lib/history.js:216-343`）用 `collectUsableEvidence` 和 `collectReviewFindings` 过滤占位词、`GENERIC_SOURCES` 与 `session_search` 伪来源，拼出 9 条铁律、HistoryOutput JSON 格式、外层 `humanReviewed=false` 与知识卡 `human_reviewed=false/status='candidate'/origin='ai_history'`、9 条 `historyMd` 固定结构、Run 信息、步骤执行结果（摘要截 2000、错误截 800）、审查 findings、检索证据与无来源强提醒；模型返回经 `normalizeChatText`（`lib/history.js:397-414`）归一化后，`parseHistoryOutput`（`lib/history.js:370-394`）严格 JSON 解析并走契约校验、runId 一致与 origin 铁律。最后 `buildSourceIndex`（`lib/history.js:179-209`）只登记进入提示词的 evidence `content/title` 与 finding `msg/hint`，逐卡检查 `source` 与 `evidence` 是否为该来源原文连续子串。
- **输出与去向**：返回通过契约与溯源校验的 `HistoryOutput` 草稿；工具入口经 `toLosslessJson` 序列化并附 `viewOf` 摘要，槽位入口直接交 workflow-engine。
- **设计原因与边界异常**：严格纯 JSON 不剥围栏、不截取前后解释，宁可解析失败也不猜结构；无来源却出卡抛 `ERR_HISTORY_NO_SOURCE_CANDIDATE`，来源或引文不可回查抛 `ERR_HISTORY_UNTRACEABLE_CANDIDATE`；只产草稿，不写正式记忆库。

### 步骤 9：进程内进度状态与客户端轮询闭环

- **代码定位**：`index.js#publishInterpretStatus@370`（`index.js:370-386`）
- **输入与触发条件**：posthoc 与 task 分支共用 `makeNotifyStatus`（`index.js:350-359`）发布 `started`/`completed`；客户端只监听 `/h` 命令执行事件，并只对后台任务启动轮询。
- **具体实现机制**：服务端用 `sessionIdOf`（`index.js:362-364`）取 sid，按会话维护 `{ seq, items }` 环形缓冲（每会话最多 `STATUS_RING_MAX=50` 条，总会话最多 200），不写 session 日志；`readInterpretStatus`（`index.js:394-413`）在 `since` 缺省时回水位到最近一条 `started` 的 seq，避免漏掉抢先落盘的 `completed`；`handleInterpretStatusRequest`（`index.js:416-439`）逐层剥 `/api` 与 `/ai-history` 前缀，仅响应 `/status`。浏览器侧 `client.js#apply@183`（`client.js:183-216`）监听 `command/executed` 的 `h` 命令，文本含「已开始后台生成」或「已把任务交给当前会话的执行 AI」时调 `ensurePolling`（`client.js:176-181`）；`pollOnce`（`client.js:133-174`）每 1500ms 请求 `/ai-history/status?session=&since=`，按 `nextSeq` 推进，见 `completed` 停止，最长 50 分钟；`emitStatusNotice`（`client.js:73-103`）用 `claimNotice` 去重后调宿主 `conversation.input.for(scope).notify('info', ...)` 展示「写入完成/写入失败」。
- **输出与去向**：输入框上方持久提示，用户不必盯后台任务；状态仅是进程内瞬时数据，重启即失。
- **设计原因与边界异常**：依据 `index.js:53-57` 与 `client.js:5-12` 行注释，自定义 session 事件会让 harness 拒绝恢复会话日志，且服务端 `ctx.emit('command/executed')` 是浏览器本地事件跨不到客户端，故采用内存态加 HTTP 轮询；两端均 fail-open，状态或轮询失败只影响提示，不影响文档落盘。

## 5. 我没把握 / 在猜的地方

1. **宿主 `turn/end` 事件形态与 sessionId 取值优先级**：我不确定各版本宿主是否稳定提供 `event.type === 'turn/end'` 或 `data.reason.kind === 'completed'`，以及 `session.id/sessionId/header.id/meta.id` 的优先顺序是否有例外。代码线索是 `isTurnEndEvent`（`index.js:442-446`）与 `findTaskReportJob`（`index.js:456-477`）的多路兼容加 cwd 退化匹配。若猜错，任务模式可能收不到收尾触发，或按 cwd 错配到别的 job。
2. **45 分钟任务等待与 50 分钟轮询上限的取舍依据**：我不确定这两个时长是按什么样本估算的。代码线索是 `TASK_REPORT_TIMEOUT_MS = 45 * 60 * 1000`（`index.js:65`）与 `POLL_MAX_MS = 50 * 60 * 1000`（`client.js:22`），前者超时只告警删 job，后者超时只停轮询。若真实长任务超过窗口，服务端仍可能落盘，但用户会看不到「写入完成」提示。
3. **默认网关端点与超时是否仍匹配当前宿主**：我不确定 `deepseek-account/deepseek-flash`、`127.0.0.1:8326`、180000ms 这组默认值在当前环境是否可用，且桥快照对 `lib/llm.js` 仅可见前 41 行。代码线索是 `GATEWAY_DEFAULTS`（`lib/llm.js:26-32`）与 `readGatewayPort`（`lib/llm.js:21-24`）。若默认网关变动，history 与 posthoc 后台调用会直接失败，除非显式注入 `config.chat`。
4. **重要性评分常量与预算分配对所有仓库的泛化效果**：我不确定入口 +100、文档 +5、深度扣分这类权重是否只对当前这种小仓库合理，且桥快照对 `lib/code-importance.js` 仅可见前 37 行。代码线索是 `CODE_EXTS/ENTRY_NAMES`（`lib/code-importance.js:15-34`）与目录快照里 20 个文件被预算截断的覆盖账本。若权重偏向失当，换仓库后入选集合与截断边界会改变，模型可见材料与解释覆盖度随之漂移。
5. **`packDraft` 在下游 workflow-engine 中的真实消费方式**：我不确定下游是否只把它当展示草稿，还是会进一步应用。代码线索是 `generateHistoryArtifact` 原样返回 `output`（`lib/history.js:423-468`），而桥快照对 `lib/contracts.js` 仅可见前 172 行，看不到契约后段对 `packDraft` 的完整约束。若下游自动应用，就会与「不自动修改 pack」的声明冲突。

## 6. 补充参考（数据流、配置与使用边界）

- **两条数据流**：history 链是 `HistoryRunBundle → validateHistoryRunBundle → buildHistoryPrompt → deps.chat → normalizeChatText/extractJsonValue → validateHistoryOutput → parseHistoryOutput → buildSourceIndex 逐卡溯源 → HistoryOutput`；文件解读链是 `resolveInputPath → snapshotDirectory/snapshotFile → buildFileInterpretPrompt → chat 或执行 AI 草稿 → finalizeFileInterpretation → verifyDocumentCitations → .interpret.md + .slices.json`。
- **配置与模型出口**：`cordis.patch.yml` 默认 `enabled: true`；`config.chat` 注入优先，未注入且 `gateway !== false` 时走 `lib/llm.js` 默认网关，`gateway: false` 且无注入时 fail-closed。WorkBuddy 桥零网络代码，由执行 AI 本人完成写作与模型调用。
- **使用边界**：`ai_history` 工具与 history 槽位只产草稿；`/h <路径>` 事后解读不能证明原执行者当时是否理解，只有 `/h <任务>` 的执行者当场自述具备被对照审查的资格；所有解释文档均旁挂 `.slices.json`，失败写 `.error.txt` 且不覆盖已有有效文档。

---
> **核验口径说明**：文中未标 `[未核验]` / `[不可见]` 的引用，仅表示本地脚本核对过该行号/符号在已读快照中真实存在；这**不代表 AI 对该代码目的或逻辑的理解正确**。请重点阅读第 1 节（AI 自述的目的）、第 2 节（AI 推演的实际运行）与第 5 节（AI 自述的存疑点）来判断它到底懂没懂。
