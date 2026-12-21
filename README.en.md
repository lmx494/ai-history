# ai-history: run trace → step-by-step record & learning draft (history slot part)

> A DSH plugin / workflow-engine part that summarizes one run's execution trace (`HistoryRunBundle`)
> into a `HistoryOutput` draft: **`historyMd`** (a markdown document in which the AI itself records
> how it completed the run step by step), an overall delivery guide, a summary, knowledge-card
> candidates, and an optional pack draft.
> **Drafts only: it never writes to the formal memory store, never auto-edits packs, and always keeps
> `humanReviewed: false` — a human must finalize the output.**

[中文版本](./README.md)

---

## In one sentence

After workflow-engine finishes a multi-step run, ai-history handles the "last mile":
it reads the trace, review verdicts, and retrieved evidence, then drafts what happened this run,
how the AI got it done step by step, and which items are worth promoting to knowledge cards.

`historyMd` has two readers: **people who want to review how the run went**, and **people who want
to check whether the record itself is accurate** — so it may only contain what the bundle actually
records; no imagined process.

It has two usages, **one codebase and the same hard rules**:

1. **Standalone DSH plugin**: registers the `ai_history` tool and the `/h` command, callable at any time;
2. **workflow-engine `history` slot**: when `workflowBus` is detected, registers the `history` slot
   (`standaloneCapable: true`, capability `generate_history_artifact`) as the optional tail after the gate
   for `*h` commands (`/srh`, `/wsrh`); commands without `h` (`/sr`, `/wsr`) never trigger it.

In the ecosystem this repository is the `history` part: retrieval comes from [dsh-memory-domains](https://github.com/lmx494/dsh-memory-domains), planning from [whitebox-workflow](https://github.com/lmx494/white_box-work), review from [dsh-ai-review](https://github.com/lmx494/dsh-ai-review), and the lubricant layer that wires them in order is [workflow-engine](https://github.com/lmx494/workflow_engine). Every part installs and works standalone; install them together to get one verifiable pipeline.

## Input / output

- **Input `HistoryRunBundle`**: `{ runId, goal, checkpoint, whiteboxDecisionsSummary, stepResults, reviewVerdicts, retrievedEvidence }`.
  `checkpoint.runId` must equal `bundle.runId` (same-run snapshot, prevents cross-run evidence mixing).
- **Output `HistoryOutput`**: `{ runId, overallGuideMd, historyMd, summary, memoryCandidates[], packDraft?, humanReviewed: false }`.
  - `historyMd`: the step-by-step record markdown, with a fixed section structure
    (conclusion / goal & locked decisions / step-by-step record / review verdicts / evidence & sources / open issues);
  - Every card is forced to `origin: 'ai_history'`, `status: 'candidate'`, `human_reviewed: false`.

## Hard rules (fail-closed — violations throw)

- **Evidence only**: a card's `source` must be the exact `source` value of a retrieved-evidence item,
  or `review:<reviewId>#<findingId>` for a review finding; `evidence` must be a contiguous excerpt of
  that source's original text. Fabricated sources or quotes → `ERR_HISTORY_UNTRACEABLE_CANDIDATE`.
- **No source, no candidate**: if no usable evidence/findings exist, `memoryCandidates` must be empty;
  otherwise → `ERR_HISTORY_NO_SOURCE_CANDIDATE`.
- **Placeholders stay out**: placeholder sources (`TBD`, `待定`, `待确认`, ...) and placeholder finding
  messages enter neither the prompt nor the candidate source set.
- **Drafts only**: `humanReviewed`/`human_reviewed: true`, `status` other than `candidate`, or `origin`
  other than `ai_history` are all rejected.
- **Strict JSON**: model output must be plain JSON — no Markdown fences, no surrounding text.
- **runId reconciliation**: output `runId` must equal input `runId`.
- **`historyMd` is required**: missing or too short (<20 chars) is rejected by contract validation.

## Model calls

Network code lives in exactly one place: `lib/llm.js` (OpenAI-compatible `chat/completions`).

- **Default**: DSH built-in gateway `http://127.0.0.1:8326/v1` (override the port with
  `DSH_OPENAI_GATEWAY_PORT`). API key resolution order: `DSH_OPENAI_GATEWAY_API_KEY` environment
  variable → `config.apiKey` → `~/.dsh/openai-gateway/api-key`.
- **Injected**: `config.chat` (a function) takes highest priority and replaces the whole call path —
  used by tests and workflow-engine embedding.
- **Disabled**: with `config.gateway: false` and no injected `chat`, the plugin fails closed
  (`ERR_HISTORY_NO_CHAT`), suitable for offline environments.

Options: `historyModel` (default `deepseek-account/deepseek-flash`), `baseUrl`, `apiKeyFile`, `apiKey`,
`historyTimeoutMs` (default 180s).

## Configuration (`cordis.patch.yml`)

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

## Known boundaries (stated honestly)

- `overallGuideMd`, `historyMd`, `summary`, and `packDraft` have **no source verification** — only
  knowledge cards are checked for traceability. Their quality is gated by `humanReviewed: false`
  before human review. `historyMd`'s anti-fabrication relies on prompt constraints
  ("only write what the bundle records"), not mechanical checks.
- Evidence quotes may cite an evidence `title` (shown in the prompt). Quoting a title is not the same
  as quoting the body; keep this in mind during manual review.
- This plugin has zero runtime dependencies: HistoryOutput / knowledge-card-draft contract
  validation is vendored in `lib/contracts.js` (kept in sync manually with the
  `@lmx-ecosystem/contracts` spec).
- The ai-history slot adapter forwards `signal` only when the host passes it as the second argument
  (`adapter.generateHistoryArtifact(bundle, { signal })`). If the host does not pass one, an in-flight
  model call cannot be cancelled on workflow interruption.

## Development

```bash
npm test   # node test/run.mjs — 40 offline tests, all model calls mocked, zero network
```

Contract fields and validation are vendored in `lib/contracts.js`, kept in sync with the
`@lmx-ecosystem/contracts` spec. Plugins connect via data formats, not shared code.

## DSH Plugin Listing

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to index this repository
and display its plugin information on that site.

Install:

```bash
dsh plugin --profile web add dsh-ai-history
```
