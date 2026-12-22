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

1. **独立 DSH 插件**：注册 `ai_history` 工具与 `/h` 命令，agent 或用户可随时调用；`/h <路径>` 可把指定文件/目录生成 Markdown interpret 文档，`/h` 不带路径时生成当前会话的 run 实录；
2. **workflow-engine 的 history 槽位**：检测到 `workflowBus` 时注册 `history` 槽位
   （`standaloneCapable: true`，能力 `generate_history_artifact`），在 `/srh`、`/wsrh`
   这类带 `h` 的命令里作为门禁之后的尾段被调用；不带 `h` 的命令（`/sr`、`/wsr`）不会触发它。

在生态里，本仓库是流水线最后一步的 `history` 零件：检索来自 [dsh-memory-domains](https://github.com/lmx494/dsh-memory-domains)、
规划来自 [whitebox-workflow](https://github.com/lmx494/white_box-work)、审查来自 [dsh-ai-review](https://github.com/lmx494/dsh-ai-review)，
而把它们按顺序接起来的润滑层是 [workflow-engine](https://github.com/lmx494/workflow_engine)。每个零件都能单独安装使用，
装齐后才会在同一命令里协作——实录只基于本次 run 的真实轨迹，不编造过程。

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

在 Cordis 宿主已安装 `@deepseek-ai/dsh-commands` 时，ai-history 注册 `/h` 人命令，有两种用法：

1. **`/h <文件或目录路径>`：生成 interpret 文档**
   - 读取目标路径：文件直接读取；目录递归读取文本文件（自动跳过 `node_modules`、`.git`、`dist`、`build` 等目录以及二进制/超大文件），把目录树与文件内容（带行号）交给当前配置的模型；
   - 生成中文 Markdown interpret 文档：文件目标写入同目录 `<file>.interpret.md`（`demo.js` → `demo.js.interpret.md`）；目录目标写入目录内部 `<dir>/<目录名>.interpret.md`（`demo` → `demo\demo.interpret.md`）；
   - **命令立即返回**：路径校验和目标读取同步完成，模型生成放到后台（通常需要 1–2 分钟），期间输入框可继续使用；完成后再写入对应 `.interpret.md`；
   - 若后台生成失败，会写入对应 `.interpret.md.error.txt` 说明错误，且不会覆盖已存在的有效 interpret 文档；
   - 路径可用引号包裹（成对或粘贴时只带单侧引号也可），也可用相对路径（按当前会话 cwd 解析）；路径不存在、指向二进制文件或空文件时立即返回明确错误，不调用模型，不写文件。
2. **`/h`（不带路径）：生成当前会话实录**
   - 读取当前会话最近一个已结束且有模型步骤的轮次，只提取可见 assistant 文本、工具调用与工具结果，构造 `HistoryRunBundle`，再使用当前配置（`config.chat` 或内置网关）生成一份 `HistoryOutput` 草稿，并返回文本摘要（`runId`、`summary`、`historyMd` 长度、`memoryCandidates` 数量、`packDraft` 等）；
   - 无可用模型步骤时返回明确错误，不调用模型，不生成空草稿；`runId` 始终自动生成为 `ai-history-<时间戳>`。

- 输入方式：直接输入 `/h 路径` 后按一次回车即可执行（`/h` 不声明 `input` 描述符，避免命令标签卡住输入框）；命令会立即在输入框上方显示持久的“AI 正在工作：已开始后台生成 interpret 文档……”状态，由 `client.js` 订阅 `command/executed` 事件后调用 DSH 原生 `conversation.input.for(scope).notify('info', ...)` 实现，在欢迎页(hero)和普通输入框(composer)都可见，专门解决空会话中只有 command 节点、chat 视图未激活导致命令卡片不可见的问题。
- 限制：未安装 `@deepseek-ai/dsh-commands` 时自动跳过注册（fail-open），不影响 `ai_history` 工具与 history 槽位。

### 按回车后的实际流程

1. 输入 `/h C:\path\to\project`，按一次回车即可，不需要再按第二次。
2. 命令会立即返回，输入框上方出现持久提示：`AI 正在工作：已开始后台生成 interpret 文档：<输出路径>`；此时输入框可以继续使用，不需要等待。
3. 模型在后台生成完成后，文件会自动出现在目标文件夹内部：`C:\path\to\project\project.interpret.md`（文件目标则在同目录生成 `<file>.interpret.md`）。不会把整篇文档贴在对话里，也不需要手动保存。
4. 若后台生成失败，同目录会写入 `<...>.interpret.md.error.txt`，提示中会带出错误信息；已存在的有效 interpret 文档不会被覆盖。

### 与 `/wsrh` 的关系

- `/wsrh` 是 workflow-engine 润滑层注册的命令，流程为 `planner(whitebox) → retriever → executor(agent) → reviewer → gate → history`。
- 它通过 `history` 槽位调用本插件的 `generateHistoryArtifact`，把本次 run 生成 `historyMd`/整体说明，并落盘到 `.workflow-run/wsr/<runId>.history.md` 和 `.history.json`。
- `/wsrh` **不会**调用 `/h <路径>` 的 interpret 文档流程，也不接受文件/目录路径参数；`/h <路径>` 是独立的文件/目录 interpret 入口，两者不要混淆。

### 分步记录、interpret 文档与任务交付物的区别

- **`/wsrh` 生成的 `.history.md`（分步记录 / run 实录）**
  - 来源：workflow-engine 的 history 阶段读取本次 run 的 `HistoryRunBundle`（目标、计划、步骤结果、审查结论、检索证据）后生成。
  - 内容：记录这次 run **是怎么做的**，包括一句话结论、目标与决策、分步实录、审查结论、证据来源、遗留问题。
  - 性质：AI 起草的复盘文档，`humanReviewed: false`，不是原始日志；部分内容会被摘要或截断，不是无损记录。
  - 落盘：`.workflow-run/wsr/<runId>.history.md` 和 `.history.json`。
  - 作用：供人复盘或审查本次 run；不替代任务本身产出的代码、README 等交付物。
- **`/h <路径>` 生成的 `.interpret.md`（interpret 文档）**
  - 来源：读取目标文件或目录快照，交给模型生成 interpret 文档。
  - 内容：解释目标文件/目录的结构、职责与实现，不是某次 run 的执行记录。
  - 落盘：文件目标同目录 `<file>.interpret.md`；目录目标内部 `<dir>/<目录名>.interpret.md`。
  - 作用：供人理解该文件或目录，不依赖 workflow run。
- **执行阶段生成的实际文件（如 README、代码等）**
  - 这是 agent 执行任务的结果，是真正的任务交付物。
  - `.history.md` 只记录“这轮 run 做了什么、怎么做的”，不会替代这些交付物，也不会修改它们。

简单说：**`.history.md` 是“这次 run 的复盘记录”，`.interpret.md` 是“目标文件/目录的说明文档”，执行阶段生成的 README/代码才是“任务的实际交付物”**。

```text
/h C:\path\to\file.js
/h C:\path\to\project
/h
```

## 已知边界（如实说明）

- `overallGuideMd`/`historyMd`/`summary`/`packDraft` **没有来源核验**——只有知识卡做了可溯源检查；
  这几块的质量靠 `humanReviewed: false` 挡在人审之前。`historyMd` 的防编造靠提示词约束
  （"只写 bundle 里有记录的内容"），不是机械校验。
- 证据引文允许引用证据的 `title`（提示词里展示过的原文），引用标题不等于引用正文，人工审核时留意。
- 本插件零运行时依赖：HistoryOutput / 知识卡草稿的契约校验内置在 `lib/contracts.js`
  （与 `@lmxzsa/contracts` 规范保持一致，规范变更需手动同步）。
- ai-history 槽位 adapter 仅在宿主以第二个参数传入 `signal` 时透传；宿主未传时无法取消在途模型调用。

## 开发

```bash
npm test   # node test/run.mjs，43 项离线测试，模型调用全部 mock，零网络
```

契约字段/校验内置于 `lib/contracts.js`，与 `@lmxzsa/contracts` 的规范保持一致；
插件间靠数据格式连接，不共享代码。

## DSH Plugin 收录

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

安装：

```bash
dsh plugin --profile web add dsh-ai-history
```
