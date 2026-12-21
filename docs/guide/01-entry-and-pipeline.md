# 01 入口与流水线：HistoryRunBundle 怎么变成 HistoryOutput 草稿

> 本章只回答一件事：**一份 run 轨迹 bundle，是怎么变成一份"待人审"的实录与学习草稿的？**
> 顺带回答：两个入口谁调用谁、模型在这一刻能看见什么、铁律是怎么落地的。

---

## 1.1 一句话结论

插件本身**不主动跑任何东西**。它只提供两个入口——`ai_history` 工具和 workflow-engine 的 `history` 槽位——
两条路最终汇进同一个 `generateHistoryArtifact`：校验 bundle → 拼提示词 → 调 chat → 严格解析 → 反编造溯源 → 返回草稿。
全程 fail-closed，任何一步不合格就抛错，绝不返回半成品。

因果链：

```
入口A：模型调用 ai_history 工具      入口B：workflow-engine 调 history 槽位
        ↓                                   ↓
   execute(args.bundle)              adapter.generateHistoryArtifact(bundle)
        └──────────┬────────────────────────┘
                   ↓
   generateHistoryArtifact：validate → prompt → chat → parse → 溯源核验 → HistoryOutput
```

---

## 1.2 两条入口路径，先分清

| 路径 | 入口 | 谁决定调用 | 代码 |
| --- | --- | --- | --- |
| A 独立工具 | `ctx.tools.register(historyTool)` | 模型自己判断（工具清单里的 `ai_history`） | [index.js L150-L161](../../index.js#L150-L161) |
| B history 槽位 | `workflowBus.register(manifest, adapter)` | workflow-engine 流水线（不是模型） | [index.js L163-L203](../../index.js#L163-L203) |

- **A 路径靠文案引导**。工具描述写清"接收 HistoryRunBundle、产 HistoryOutput 草稿，
  historyMd 是 AI 自述分步实录"（[L77-L81](../../index.js#L77-L81)），调不调看模型心情。
- **B 路径是确定性调用**。workflow-engine 检测到 `history` 槽位后直接调
  `adapter.generateHistoryArtifact(bundle, { signal })`（[L124-L133](../../index.js#L124-L133)），
  中间没有模型做决定。manifest 声明 `standaloneCapable: true`、能力 `generate_history_artifact`
  （[L31-L33](../../index.js#L31-L33)、[L176-L185](../../index.js#L176-L185)）。
- **汇合点**：两条路调的都是同一个 `generateHistoryArtifact`（[history.js L423](../../lib/history.js#L423)），
  区别只在 `chat` 来源和 `signal` 透传（见 1.3 第 4 步）。

---

## 1.3 从入口到草稿，逐步走一遍

以 A 路径（工具调用）为例，B 路径从第 5 步汇合：

1. **装配** — [apply L143-L147](../../index.js#L143-L147)
   `mergeConfig(config)` 归一化配置 → `enabled === false` 直接返回 →
   `makeHistoryTool(cfg)` / `makeHistoryAdapter(cfg)` 各造一个实例。
   cfg 走闭包持有（[L73](../../index.js#L73) 注释），**故意不用模块级单例**——
   两次 `apply` 用不同 `chat` 也不会串话（有测试锁定，见 1.8）。

2. **注册工具** — [L150-L161](../../index.js#L150-L161)
   `ctx.effect(() => ctx.tools.register(historyTool), ...)`，返回 dispose 做清理。
   宿主没有 `tools.register` 或 `effect` 时整段跳过，不报错。

3. **可选注册槽位** — [L163-L203](../../index.js#L163-L203)
   `ctx.inject(['workflowBus'], ...)` **fail-open**：宿主没装 workflow-engine 时静默跳过；
   `register` 抛错只 `logger.warn` 不炸宿主（[L186-L191](../../index.js#L186-L191)）；
   effect 清理时 `unregister(SLOT_ID)`（[L192-L198](../../index.js#L192-L198)）。

4. **解析 chat 来源** — [resolveChat L55-L59](../../index.js#L55-L59)
   优先级：`config.chat`（函数注入，测试/宿主用）> `createGatewayChat(cfg)`（内置网关）；
   `gateway: false` 且未注入时返回 `undefined`，留给下游 fail-closed。

5. **execute → generateHistoryArtifact** — [L97-L103](../../index.js#L97-L103) → [history.js L423-L468](../../lib/history.js#L423-L468)
   五步流水线，全部失败即抛错：

   | 步 | 干什么 | 代码 |
   | --- | --- | --- |
   | a 校验 bundle | 结构 + `checkpoint.runId` 与 `bundle.runId` 对账（防串 run） | [validateHistoryRunBundle L51-L108](../../lib/history.js#L51-L108)，对账在 [L64-L72](../../lib/history.js#L64-L72) |
   | b 检查 chat | 无 `deps.chat` → `ERR_HISTORY_NO_CHAT` | [L425-L427](../../lib/history.js#L425-L427) |
   | c 拼提示词 | `buildHistoryPrompt`，只放可溯源证据和合格 findings | [L216-L343](../../lib/history.js#L216-L343) |
   | d 调模型 + 解析 | `deps.chat(prompt)` → `normalizeChatText` → `parseHistoryOutput` | [L429-L439](../../lib/history.js#L429-L439)、[L346-L394](../../lib/history.js#L346-L394) |
   | e 溯源核验 | `buildSourceIndex` 逐卡反查 source + evidence 原文片段 | [L441-L466](../../lib/history.js#L441-L466) |

6. **回传** — [L102](../../index.js#L102)
   `JSON.stringify(toLosslessJson(output), null, 2)` 作为工具结果返回。
   `render`（[L104-L116](../../index.js#L104-L116)）和 `presentCall`（[L117-L119](../../index.js#L117-L119)）
   **只影响 UI 卡片展示，不影响产出内容**——`viewOf` 里多了一行 `historyMd` 字符数展示（[L66](../../index.js#L66)）。

---

## 1.4 模型在这一刻能看见什么

`buildHistoryPrompt` 拼出的提示词（[history.js L216-L343](../../lib/history.js#L216-L343)）是模型的全部输入：

| 能看见 | 来源 |
| --- | --- |
| 9 条铁律 + HistoryOutput 字段模板（含 `historyMd` 结构要求、`origin/status/human_reviewed` 强制值） | [L225-L271](../../lib/history.js#L225-L271) |
| runId、goal、白盒决策摘要、completedSteps、reviewIds 数量 | [L272-L279](../../lib/history.js#L272-L279) |
| 每步 stepId/ok/model/summary/deliverables/undefinedClaims/error（截断 2000/800 字符） | [L281-L298](../../lib/history.js#L281-L298)，上限常量 [L30-L31](../../lib/history.js#L30-L31) |
| 每条 verdict 的 reviewId/verdict/pass/summary，findings 逐条带 `source=review:<id>#<fid>` 提示 | [L300-L325](../../lib/history.js#L300-L325) |
| 通过 `isUsableEvidence` 的检索证据（title/content/source 原值） | [L327-L341](../../lib/history.js#L327-L341)、[L114-L124](../../lib/history.js#L114-L124) |

**看不见**：bundle 里没进 prompt 的原始字段、checkpoint 全量内容、契约校验源码（`lib/contracts.js`）、
finding 的 `evidence` 字段（故意不展示，见 [L202-L203](../../lib/history.js#L202-L203) 注释）、本教材。

> 易误解 1：模型输出的 `memoryCandidates` 不是"建议"，是**待核验的主张**——
> source 必须是证据 `source` 原值或 `review:<reviewId>#<findingId>`，evidence 必须是该来源原文的连续片段，
> 对不上直接 `ERR_HISTORY_UNTRACEABLE_CANDIDATE`（[L450-L466](../../lib/history.js#L450-L466)）。
>
> 易误解 2：`historyMd` **没有机械溯源核验**——它和 `overallGuideMd`/`packDraft` 同等待遇，
> 防编造只靠提示词约束（铁律 9："只写 bundle 里有记录的内容"），质量由 `humanReviewed: false` + 人审兜底。
> 这和知识卡的待遇不同，是有意的取舍：实录是叙述文档，逐句机械核验成本高、收益低。

---

## 1.5 铁律：软硬两层

| 层 | 位置 | 作用 |
| --- | --- | --- |
| 软（提示词） | [buildHistoryPrompt L225-L271](../../lib/history.js#L225-L271) | 告诉模型"只准基于证据/findings、只输出纯 JSON、占位来源不写、无来源则空数组、historyMd 固定章节结构" |
| 硬（代码） | `validateHistoryRunBundle` / `parseHistoryOutput` / 溯源核验 | 不合格直接抛错，实录不返回 |

三个容易记混的点：

- **"无来源不产候选"是双层的**：提示词要求空数组（[L258](../../lib/history.js#L258)、[L337-L339](../../lib/history.js#L337-L339)），
  代码再查一遍——有候选但 `sourceIndex` 为空 → `ERR_HISTORY_NO_SOURCE_CANDIDATE`（[L444-L448](../../lib/history.js#L444-L448)）。
- **占位词在进门前就被拦**：`isUsableEvidence`（[L114-L124](../../lib/history.js#L114-L124)）和
  `collectReviewFindings`（[L144-L167](../../lib/history.js#L144-L167)）先过滤，
  占位 source/msg 既不进提示词也不能当候选来源。
- **finding 可引用口径只有一份**：`reviewFindingRef`（[L136-L141](../../lib/history.js#L136-L141)）
  同时被提示词展示、来源索引、可用 finding 判定三处复用——不会出现"展示了但引用不了"的情况。
- **`historyMd` 的硬约束只有一条**：契约要求非空字符串 ≥20 字符（`lib/contracts.js` 的 `validateHistoryOutput`）。
  章节结构、"不许脑补"都是软约束——模型不听话不会被代码拦，只能靠人审发现。

---

## 1.6 可改旋钮

| 想改什么 | 改哪 | 改完怎么验 |
| --- | --- | --- |
| 工具描述（模型看到的说明书） | [index.js L77-L81](../../index.js#L77-L81) | 让 agent 自主说"总结这轮 run"，看是否调用 `ai_history` |
| 提示词措辞 / 铁律条数 | [history.js L225-L271](../../lib/history.js#L225-L271) | `npm test`；重点看占位/无来源相关断言 |
| historyMd 的章节结构 | [history.js L260-L271](../../lib/history.js#L260-L271) | 真实跑一次，看产出文档结构是否如要求 |
| 截断长度 | `MAX_EVIDENCE_CHARS` / `MAX_FINDING_CHARS` [L30-L31](../../lib/history.js#L30-L31) | 看长 stepResults 是否被截、模型是否漏信息 |
| 模型 / 端点 / 超时 | `cordis.patch.yml` 或 `GATEWAY_DEFAULTS` [llm.js L26-L32](../../lib/llm.js#L26-L32) | 改 `historyModel` 后跑一次真实调用 |
| 整个 chat 实现 | `config.chat` 注入（[resolveChat L55-L59](../../index.js#L55-L59)） | 测试已覆盖注入路径；换实现不影响核心校验 |
| 网络出口细节 | [lib/llm.js](../../lib/llm.js)（唯一允许有网络的文件） | mock fetch 或注入 chat 验证 |

---

## 1.7 不要动

- **错误码前缀 `ERR_HISTORY_*`**：35 项测试逐条锁定，改文案要同步测试。
- **`humanReviewed: false` / `status: 'candidate'` / `origin: 'ai_history'`**：
  提示词强制（[L252-L257](../../lib/history.js#L252-L257)）+ 契约校验 + `parseHistoryOutput` 的 origin 复查（[L385-L392](../../lib/history.js#L385-L392)）三层；
  任何一层放水都会让"草稿"变成"事实"。
- **`buildSourceIndex` 只登记 prompt 展示过的字段**（[L202-L203](../../lib/history.js#L202-L203)）：
  登记 `f.evidence` 会让模型引用一段它从没见过的原文，口径就漏了。
- **网络代码只允许在 `lib/llm.js`**：核心文件保持零网络是可测试性的前提。
- **`checkpoint.runId` 对账**（[L64-L72](../../lib/history.js#L64-L72)）：拆掉等于允许把别的 run 的证据混进本次实录。
- **`source` 格式 `review:<reviewId>#<findingId>`**：`reviewFindingRef` 是唯一生成处，三处共用。
- **槽位/工具/契约三处命名必须一致**：`history` 槽位 ↔ `generateHistoryArtifact` 方法 ↔
  `generate_history_artifact` 能力 ↔ `ai_history` 工具 ↔ `ai_history` origin——
  workflow-engine 侧 contracts 的 `WORKFLOW_SLOTS`/`REQUIRED_ADAPTER_METHOD` 是注册时的硬校验，改一处忘另一处会注册失败。

---

## 1.8 验收

```bash
npm test   # node test/run.mjs，35 项离线测试，模型调用全部 mock，零网络
```

实测三条：

1. 工具路径：让 agent 调 `ai_history`，传一个带 `retrievedEvidence` 的 bundle →
   应返回合法 HistoryOutput JSON，`historyMd` 是带固定章节的 markdown，
   `memoryCandidates` 每张卡 `origin: 'ai_history'`。
2. 篡改路径：把某张卡的 `source` 改成证据里不存在的值 → 应抛 `ERR_HISTORY_UNTRACEABLE_CANDIDATE`，不返回结果。
3. 缺实录路径：模型输出里删掉 `historyMd` → 应抛 `ERR_HISTORY_VALIDATION`（契约层拦截）。

---

## 1.9 自测（先自己讲，再展开）

<details>
<summary>Q1：工具路径和槽位路径为什么共用同一个 generateHistoryArtifact，而不是各写一份？</summary>

因为它们产出的是同一种东西、守同一套铁律。槽位只是换了个"快递员"——workflow-engine 直接把 bundle
递进来；工具路径则是模型自己决定调用。核心逻辑（校验→提示词→解析→溯源）一份代码一份测试，
两条路不可能各自漂移出不同的质量下限。

</details>

<details>
<summary>Q2：render 和 presentCall 改坏了，会让 HistoryOutput 变差吗？</summary>

不会。它们只决定工具卡片在 UI 上怎么显示（标题、折叠视图），`execute` 返回的 JSON 字符串才是
产出本体。反过来说，UI 再好看也不能替代 1.5 的硬校验——质量由 fail-closed 保证，不由展示层保证。

</details>

<details>
<summary>Q3：historyMd 没有来源核验，为什么还敢让它进输出？</summary>

因为它的定位是"草稿"不是"事实"：外层 `humanReviewed: false` 意味着它必须经过人审才能被当真。
知识卡做机械核验是因为它以后要进记忆库、影响后续所有 run；实录只是这次 run 的复盘文档，
核验成本和收益不成比例。防编造靠提示词约束 + 人审兜底，两层都写在 README 的已知边界里。

</details>

---

## 下一章

02 提示词与证据：buildHistoryPrompt 怎么把 bundle 翻成受限提示词（待写）
