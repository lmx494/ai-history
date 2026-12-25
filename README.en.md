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

1. **Standalone DSH plugin**: registers the `ai_history` tool and the `/h` command, callable at any
   time; `/h <path>` turns a given file/directory into a Markdown interpret document, `/h <task>` has
   the executing AI complete the task in the current workspace and write its self-report on the spot,
   and `/h` with no arguments generates the current session's run record;
2. **workflow-engine `history` slot**: when `workflowBus` is detected, registers the `history` slot
   (`standaloneCapable: true`, capability `generate_history_artifact`) as the optional tail after the gate
   for `*h` commands (`/srh`, `/wsrh`); commands without `h` (`/sr`, `/wsr`) never trigger it.

In the ecosystem this repository is the `history` part: retrieval comes from [dsh-memory-domains](https://github.com/lmx494/dsh-memory-domains), planning from [whitebox-workflow](https://github.com/lmx494/white_box-work), review from [dsh-ai-review](https://github.com/lmx494/dsh-ai-review), and the lubricant layer that wires them in order is [workflow-engine](https://github.com/lmx494/workflow_engine). Every part installs and works standalone; install them together to get one verifiable pipeline.

## Positioning: the self-report should be written by the executing AI itself; a post-hoc interpretation is just another AI's reading

For the "purpose confession, runtime trace, step-by-step implementation, and code locations" produced
by this tool, **who wrote it determines what it is**:

- **Ideal form — the executor's own self-report (auditable)**: written by the very AI that executed /
  wrote the code, while completing the implementation (or on the spot at the end of the run): what I
  understood the goal to be, how I actually got it running, where each step is implemented
  (`file:line` / `file#symbol` anchors), and where I was uncertain. Only **what the executor itself
  wrote** is a real self-report that can be checked against the code — a human (or cross-source review)
  can compare "you said you understood X, is the code actually X", "you said it's implemented here, is
  that what the code does", and "where were you guessing". The workflow `history` slot (generating
  `historyMd` from this run's `HistoryRunBundle`) is designed toward this direction.
- **Post-hoc interpretation — another AI's reading (must not pose as a self-report)**: `/h <path>` is
  a document written by **a later AI reading existing code**. It is still useful: quickly make sense of
  a file/directory and provide jumpable code-location handles; but its nature is **another AI's reading
  comprehension**, not the executor's real self-report. **It cannot be used to prove "the executing AI
  understood / implemented as required at the time"**; to audit execution, look at the trace and
  self-report left on the spot during the execution phase.

Mechanical verification in the code (whether line numbers / symbols exist) only guarantees "the
location exists" for both forms; it does not change the authorship question of "who wrote it".

`/h` exposes these two forms as **selectable modes**: `/h <path>` is pure post-hoc interpretation;
`/h <task>` first has the current session's executing AI complete the task in its workspace, then write
the same 6-section self-report on the spot — the latter is the auditable executor self-report (see
`/h command` below).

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

## `/h` command

When the Cordis host has `@deepseek-ai/dsh-commands` installed, ai-history registers the `/h` command
with three usages:

1. **`/h <file or directory path>`: generate an "AI understanding self-report + main-chain deep dive" document**
   - **Purpose (a reading AI's self-report, not an authoritative manual, nor the executor's self-report)**:
     generation is fully delegated to the model with no human pre-review gate. The human's role is the
     grader — through the model's own written "what I understand the purpose to be", "a concrete
     runtime trace for one input", "where I'm unsure / guessing", and step-by-step implementation
     details, judge in minutes whether this **reading AI** actually understood, instead of reading the
     code line by line. Per the Positioning section above: `/h <path>` is **a later AI's reading of the
     code**, and cannot serve as the executor's self-report of understanding and implementation (to
     audit execution, use the run record / executor self-report);
   - **Fixed 6-section skeleton**: `1. What I understand the purpose to be (AI self-report)`
     (distinguish code facts from "I infer" intent, call out the most easily misread point) →
     `2. What it looks like when it actually runs (one runtime trace)` (**a minimal route-map only**:
     one typical main path in 3–5 beats, one sentence per beat "who → does what / hands to whom",
     **no code references at all** and no implementation details, ≤600 Chinese chars; no skipped handoffs
     — every artifact must be traceable to who produced it; prompt/instruction construction belongs to
     section 4) → `3. Main-chain overview and
     module responsibilities` → `4. Step-by-step implementation details` (no function-by-function
     catalog; write input / mechanism / output / boundaries per step) → `5. Where I'm unsure / guessing`
     (3–5 concrete doubts) → `6. Additional reference`;
   - **Verification caveat appended to the document**: on write, a "Verification note" is appended —
     absence of `[未核验]` only means the line number / symbol really exists in the read snapshot,
     **not that the AI's understanding is correct**;
   - Target path reading: files are read directly; directories are read recursively for text files
     (auto-skipping `node_modules`, `.git`, `dist`, `build`, etc., plus binary / oversized files), and
     the directory tree plus file contents (with line numbers) are handed to the configured model;
   - **Directory snapshots allocate budget by importance** (`lib/code-importance.js`): entry files
     (index/main/app/cli), files imported/required most often, and large code files get budget first;
     docs are down-weighted; no longer "read alphabetically until 40 files" and no blanket 8k cut on
     core files;
   - **Candidate files are no longer hard-capped**: when candidates ≤ the cap (200), **all participate**
     with none dropped; only above the cap are entry files + top-scoring core files guaranteed, with
     remaining slots filled by descending importance score, and dropped items recorded with reasons in
     `.slices.json`'s candidate list (sorted by importance, closest-to-threshold first for easy review);
   - **Symbol anchors and line locations**: the prompt asks for 2–4 locations per step (mainly
     `file:line-range`, optionally `file#symbol` anchors); even if the model supplies `@line` on an
     anchor, the local index's true line overwrites it wholesale; unresolvable anchors are kept as-is
     and recorded in `unresolvedAnchors`; the fallback scan skips inline-code examples to avoid
     mislabeling literals like `a.com:80` as `[未核验]`;
   - **Three-state citation verification**: every `file:line` citation in the document is checked for
     "file within the read range" and "line out of bounds", yielding `verified`, `[未核验]` (file not
     in snapshot, or line beyond the **original file's total line count**), or `[不可见]` (line within
     the original file but in a truncated section); original total lines are counted on the **complete
     file** (before character truncation and the 2MB read cap), for both single-file and directory
     paths, so valid later lines of a truncated file are not falsely flagged as out of bounds;
   - **Sidecar `.slices.json`**: written alongside the interpret document as `<output>.slices.json`,
     recording participating files, per-file importance score / reference count / symbol index /
     original line count / visible line count, the **full candidate list** (score, reference count,
     selected, drop reason), per-anchor resolution results (success/failure and reason), and
     three-state citation stats;
   - **Write failures are never silent**: a `.slices.json` write failure throws
     `ERR_HISTORY_SLICES_WRITE_FAILED` (with `slicesPath` and original `cause`) and leaves an
     explanation in `<output>.interpret.md.error.txt` without overwriting the existing main document;
   - Generates a Chinese Markdown interpret document: file target → `<file>.interpret.md` in the same
     directory (`demo.js` → `demo.js.interpret.md`); directory target → `<dir>/<dirName>.interpret.md`
     inside the directory (`demo` → `demo\demo.interpret.md`);
   - **Command returns immediately**: path validation and target reading complete synchronously;
     model generation runs in the background (usually 1–2 minutes) while the input box stays usable;
     the `.interpret.md` is written on completion;
   - If background generation fails, an `.interpret.md.error.txt` explains the error, and an existing
     valid interpret document is never overwritten;
   - Paths may be quoted (paired or with a single quote from paste) or relative (resolved against the
     current session cwd); a nonexistent path, binary file, or empty file returns a clear error
     immediately, without calling the model or writing files.
2. **`/h <task>`: complete the task first, then the executing AI writes its self-report on the spot
   (executor self-report)**
   - **Purpose**: the concrete realization of the "ideal form" in the Positioning section — a task is
     just a task, **no extra path needed**: the instruction is delivered via `agent.steer` to the
     **current session's executing AI**, which uses tools to genuinely complete the task in the
     session's current workspace (cwd) (editing code, creating new files if needed), then **immediately
     uses a file-write tool** to write the self-report draft to
     `<workspace>/<workspaceName>.interpret.draft.md`. It does not call `config.chat`; no second model
     participates;
   - **Fixed 6 sections and format unchanged**: purpose confession / one runtime trace (minimal
     route-map: 3–5 beats, one sentence each, **no code references**, no implementation details,
     ≤600 Chinese chars) / main-chain
     overview / step-by-step implementation details (5 bold items per step + dual-track `code location`:
     `file#symbol` and `file:line-range`, paths relative to the current workspace, lines per the final
     files after the task) / uncertainties / additional reference;
   - **Change-size threshold for iterative self-reports (`lib/interpret-delta.js`, shared by both hosts)**:
     when the workspace already has a baseline self-report and is later modified, the new explanation is
     **never appended to the original file**; instead a mechanical decision (any one triggers `full`) picks
     where it lands: ① core code changed by > 100 lines (line-level diff, added + deleted; excludes
     tests/docs/lock files/generated artifacts); ② old baseline anchor staleness > 20%; ③ semantic
     skeleton hit (executing AI declares `<!-- ai-history: semantic-major -->` on the draft's first line;
     this marker **only upgrades, never downgrades**); ④ accumulated patches ≥ 3 (compaction). If none
     apply, a **separate patch file** `<workspace>/<workspaceName>.interpret.patch-NN.md` is written
     (baseline untouched). A new full baseline always clears the old patch chain (patches are increments
     relative to the previous baseline). Thresholds are mechanical; semantic skeleton can only push toward
     a full baseline, never force a downgrade to a patch;
   - **Automatic verification at turn end**: when the executing AI finishes its turn (`turn/end`), the
     plugin re-snapshots the **final code after the task**, reads back the draft, uses the pre-task core
     code fingerprint to route it to the baseline or a patch file per the threshold above, then runs the
     same `finalizeFileInterpretation` as post-hoc interpretation (anchor resolution, three-state
     `file:line` verification, "Verification note" appended, `.slices.json` sidecar, `delta` metadata
     with reasons and metrics), and pops a "write complete" notification; if the draft is missing or
     verification fails, it writes a `.error.txt` next to the actual target (the patch path when a patch
     write failed) and shows "write failed" (never silently passes);
   - **Input parsing rules**: a whole input that is an existing path → post-hoc interpretation;
     something that looks like a path (single token with separators / `~` / leading dot / extension, or
     the whole input wrapped in quotes) but does not exist → still errors as a path, not misread as a
     task; all other input (including ordinary task text and tasks that mention paths) → task mode;
     quote paths containing spaces (`"C:\my dir"`);
   - **Progress and timeout**: the command returns immediately with an "AI is working" prompt; the
     timeout waiting for the executing AI to finish is 45 minutes, after which the pending job is
     removed and an error is shown; starting again in the same session replaces the old job (avoiding
     `turn/end` matching the wrong job);
   - Limitation: relies on the executing AI following the instruction to write the document; if it asks
     the user a question mid-way and ends the turn early, that is treated as turn end and verified
     immediately (the document is likely missing, falling to `.error.txt`).
3. **`/h` (no path): generate the current session's run record**
   - Reads the most recent finished turn with model steps in the current session, extracts only visible
     assistant text, tool calls, and tool results, constructs a `HistoryRunBundle`, then uses the
     current configuration (`config.chat` or built-in gateway) to generate a `HistoryOutput` draft and
     returns a text summary (`runId`, `summary`, `historyMd` length, `memoryCandidates` count,
     `packDraft`, etc.);
   - When no usable model steps exist, returns a clear error without calling the model or generating an
     empty draft; `runId` is always auto-generated as `ai-history-<timestamp>`.

- Input: type `/h <path>` and press Enter once to execute; the command immediately shows a persistent
  "AI is working: started background interpret generation..." status above the input box, and a
  "write complete" prompt ("write failed" on failure) once done. Notifications are shown by
  `client.js` calling DSH's native `conversation.input.for(scope).notify('info', ...)`, visible both on
  the welcome (hero) page and in the normal composer — specifically solving the issue where an empty
  session with only a command node and no active chat view hides the command card.
  - Progress mechanism: DSH's `command/executed` is a browser-local one-shot receipt (a server-side
    `ctx.emit` cannot reach the browser), so background progress (`started` / `completed`) is kept by
    the server **in process memory** (never appended to the session log — custom session event types are
    rejected by the current harness session restorer, which corrupts that session log and makes it
    impossible to open/create), and the client polls the read-only same-origin
    `GET /ai-history/status?session=<id>[&since=<seq>]` endpoint (registered via `ctx.webServer`) after
    `/h`, merged with `command/executed` deduplication so "started" and "completed" each appear once.
- Limitation: when `@deepseek-ai/dsh-commands` is not installed, registration is skipped (fail-open),
  without affecting the `ai_history` tool or the history slot.

### Actual flow after pressing Enter

1. Type `/h C:\path\to\project` and press Enter once — no second Enter needed.
2. The command returns immediately and a persistent prompt appears above the input box:
   `AI is working: started background interpret generation: <output path>`; the input box stays
   usable without waiting.
3. Once the model finishes in the background, the file appears inside the target folder:
   `C:\path\to\project\project.interpret.md` (for a file target, `<file>.interpret.md` in the same
   directory), along with a `write complete: interpret document written: ...` notification. The full
   document is never pasted into the conversation, and no manual saving is needed.
4. If background generation fails, `<...>.interpret.md.error.txt` is written in the same directory
   with a `write failed: ...` notification; an existing valid interpret document is not overwritten.

### Relationship with `/wsrh`

- `/wsrh` is a command registered by the workflow-engine lubricant layer, with flow
  `planner(whitebox) → retriever → executor(agent) → reviewer → gate → history`.
- It calls this plugin's `generateHistoryArtifact` via the `history` slot, generating `historyMd` /
  overall guide for this run and writing to `.workflow-run/wsr/<runId>.history.md` and `.history.json`.
- `/wsrh` **never** calls the `/h <path>` interpret document flow, nor accepts file/directory path
  arguments; `/h <path>` is an independent file/directory interpret entry — do not confuse the two.

### Three layers of deep interpretation (against "quick summaries" and "fabrication")

| Layer | Location | Role |
| --- | --- | --- |
| Snapshot | `lib/code-importance.js` | Decides **what to read**: full candidate set → importance scoring (entry / references / code / docs / size / depth) → all candidates when ≤ 200, otherwise guarantee entry + top core files and drop the rest by score (drop items + reasons archived) → allocate character budget by score (core files read whole, edge files compressed rather than dropped) |
| Prompt | `lib/file-interpret.js` `buildFileInterpretPrompt` | Decides **how to write**: fixed 6-section self-report skeleton (purpose confession → one runtime trace → main-chain overview → step-by-step details → uncertainties → additional reference); steps use `file:line-range` + `file#symbol` anchors; explicitly tells the model which files were truncated / dropped and unread |
| Verification | `lib/citation-verify.js` | Decides **what to trust**: anchors resolve back to line numbers; citations tagged in three states — `verified` / `[未核验]` (file missing or beyond original total lines) / `[不可见]` (line in a truncated section), written into `.slices.json` for manual review |

None of the three layers relies on model self-discipline: the model only writes prose; read range,
anchors, and line numbers are decided by local code.

### Difference between step-by-step records, interpret documents, and task deliverables

- **`.history.md` generated by `/wsrh` (step-by-step record / run record)**
  - Source: generated after workflow-engine's history stage reads this run's `HistoryRunBundle` (goal,
    plan, step results, review verdicts, retrieved evidence).
  - Content: records **how this run was done**, including one-line conclusion, goal & decisions,
    step-by-step record, review verdicts, evidence sources, open issues.
  - Nature: an AI-drafted retrospective, `humanReviewed: false`, not a raw log; parts are summarized
    or truncated, not a lossless record.
  - Location: `.workflow-run/wsr/<runId>.history.md` and `.history.json`.
  - Role: for people to review or audit this run; does not replace the code, README, or other
    deliverables produced by the task itself.
- **`.interpret.md` generated by `/h <path>` (post-hoc reading AI's self-report + implementation deep dive)**
  - Source: reads a snapshot of the target file/directory and hands it to the model; the author is the
    **AI that read the code**, not the executing AI that wrote it (see Positioning).
  - Content: the model's self-reported purpose, runtime trace of one concrete input, step-by-step
    implementation deep dive, and uncertainties — not a record of any run, not an authoritative manual,
    and not the executor's self-report.
  - Location: file target → `<file>.interpret.md` in the same directory; directory target →
    `<dir>/<dirName>.interpret.md` inside the directory.
  - Role: lets people quickly judge whether the AI's understanding of the target is correct and follow
    verified code locations to cross-check, without depending on a workflow run.
- **`.interpret.md` / `.interpret.patch-NN.md` generated by `/h <task>` (executor's on-the-spot self-report)**
  - Source: the executing AI completes the task then writes its self-report on the spot; the author is
    the very executor who just changed the code, so it can be checked against the code.
  - Content and location follow `.interpret.md` (6-section skeleton + verification note + `.slices.json`);
    verification is based on the final workspace code after the task.
  - On iteration the change-size threshold routes to either a new full baseline `<name>.interpret.md`
    (replaces the old baseline and clears the old patch chain) or a separate patch
    `<name>.interpret.patch-NN.md` (baseline untouched); the new explanation is never appended to the
    original file, and verification failures never overwrite an existing valid document.
  - Limitation: still cannot mechanically prove "understood correctly" or "will always write"; missing
    writes / verification failures fall to `.error.txt` with a "write failed" prompt.
- **Actual files generated during the execution phase (e.g. README, code)**
  - These are the result of the agent executing the task — the real task deliverables.
  - `.history.md` only records "what this run did and how", and never replaces or modifies them.

In short: **`.history.md` is "this run's retrospective record", `.interpret.md` is "the AI's
understanding self-report and implementation deep dive of a target", and the README/code generated
during execution are "the task's actual deliverables"**.

```text
/h C:\path\to\file.js
/h C:\path\to\project
/h add input validation to foo and write tests
/h
```

## Known boundaries (stated honestly)

- `overallGuideMd`, `historyMd`, `summary`, and `packDraft` have **no source verification** — only
  knowledge cards are checked for traceability. Their quality is gated by `humanReviewed: false`
  before human review. `historyMd`'s anti-fabrication relies on prompt constraints
  ("only write what the bundle records"), not mechanical checks.
- The `/h <path>` interpret document's **body prose has no sentence-by-sentence source verification,
  and purpose / logic understanding cannot be mechanically proven correct**: mechanical verification
  only covers whether `file:line` citations and `文件#symbol` anchors exist; deviations in the model's
  purpose confession, runtime trace, and "why it's designed this way" must be judged by the reader
  against their real intent and the code (section 5's uncertainties are only clues — the model may still
  turn "self-reflection" into boilerplate); `.slices.json`'s `verification` section is a location
  verification basis, not a proof of understanding correctness (also noted at the end of the document).
- `/h <directory>` still has read limits (200 candidate files / 150k total directory chars / 60k per
  file): **when candidate count is within the cap, all participate**; files dropped above the cap are
  explicitly reported to the model as "unread, cannot confirm", but the model may still occasionally
  over-assert — see `.slices.json`'s `coverage.candidateList` (per-file selection and drop reason).
- Evidence quotes may cite an evidence `title` (shown in the prompt). Quoting a title is not the same
  as quoting the body; keep this in mind during manual review.
- This plugin has zero runtime dependencies: HistoryOutput / knowledge-card-draft contract
  validation is vendored in `lib/contracts.js` (kept in sync manually with the
  `@lmxzsa/contracts` spec).
- `/h <task>` relies on the executing AI following the instruction to write the document, and "executor
  self-report" only resolves authorship — it does not prove the AI truly understood correctly or
  honestly reported doubts; the `history` slot is still generated by an independent `historyModel` call,
  not written by the same-session model itself.
- The ai-history slot adapter forwards `signal` only when the host passes it as the second argument. If
  the host does not pass one, an in-flight model call cannot be cancelled.

## Dual-host adaptation: works on both DSH and WorkBuddy (one core, two adapters)

`ai-history` is **one repository, two host adapters, one core** — not a reskin of one host for another:

```
ai-history/
├── lib/*.js                                    ← core layer (single source of truth, zero external deps)
├── index.js / client.js / cordis.patch.yml     ← DSH adapter (kept as-is, unchanged)
├── .workbuddy-plugin/plugin.json               ← WorkBuddy manifest
├── ai.workbuddy/assets/icon.svg                ← WorkBuddy marketplace icon
├── skills/ai-history/                          ← WorkBuddy adapter (skill + deterministic bridge)
│   ├── SKILL.md
│   ├── scripts/bridge.mjs
│   └── references/modes.md
└── workbuddy/pack.mjs                          ← packages into an installable WorkBuddy plugin
```

- **Core shared**: `parseInterpretInput`, `prepareFileInterpretation`,
  `finalizeFileInterpretation`, `buildTaskSelfReportInstruction`, `decideInterpretOutput` (iterative
  change-size threshold), citation verification, `.slices.json` / `.error.txt` and verification note —
  shared by both hosts from one implementation.
- **DSH adapter unchanged**: `index.js` (`apply(ctx)` / `/h` command / `agent.steer` / `session/event`),
  `client.js` (browser progress notifications), `cordis.patch.yml`, and `package.json`'s `dsh.*` and
  `workflowSlot` fields all stay as-is; the deployed `~/.dsh/local-plugins/dsh-ai-history` behaves
  identically.
- **WorkBuddy adapter is purely additive**: WorkBuddy's plugin component model only has "skill /
  connector / CLI tool", and does not support DSH's `commands.register` or browser `client.js`. So
  `SKILL.md` carries the three-mode routing and "executor self-report" positioning, and
  `scripts/bridge.mjs` wraps `lib/*.js` as CLI subcommands (zero external deps, zero network code),
  producing the exact same output and verification artifacts as DSH's `finalizeFileInterpretation` /
  `processTaskReportJob`.

### WorkBuddy installation and usage

**Runtime prerequisite**: Node.js `>=20` must be installed locally (`package.json` `engines`) so the
skill bridge `skills/ai-history/scripts/bridge.mjs` can call core `lib/*.js`. The plugin itself has zero
external npm dependencies and zero network code.

```bash
npm run workbuddy:pack   # generates a self-contained plugin package into the local marketplace
```

After packing, validate against the WorkBuddy plugin spec and register to install from the local plugin
marketplace; `skills/ai-history/references/modes.md` lists every bridge subcommand and its DSH
counterpart. The three-mode semantics match DSH: path = post-hoc interpretation, task = executor's
on-the-spot self-report, empty = session record. The only difference is the trigger: WorkBuddy activates
the skill through natural language (no `/h` input-box command or browser notification), with the
executing AI following `SKILL.md`.

### Publishing on WorkBuddy (open-platform Skill zip / third-party plugin marketplace)

Two distribution channels use different package shapes; do not mix them:

1. **WorkBuddy Open Platform (`open.workbuddy.cn`) — Skill**: the upload categories are Skill, Expert, Connector, and Buddy App; there is no `.workbuddy-plugin` upload entry. Use the dedicated packer to produce the official Skill zip (single top-level directory `ai-history/` containing `SKILL.md`, `scripts/`, `references/`, plus bundled core `lib/*.js` and a `{"type":"module"}` `package.json` so it runs standalone after installation):
   ```bash
   npm run workbuddy:pack-skill   # produces dist/ai-history-skill-1.0.0.zip
   ```
   - The version lives in `version` in the `skills/ai-history/SKILL.md` frontmatter (`1.0.0` initially). `SKILL.md` carries all marketplace frontmatter required by `/docs/skill` (`display_name`, `display_name_en`, `description_zh`, `description_en`, `version`, `author`, `examples_zh`, `examples_en`).
   - Submission flow: log in to the Open Platform and finish developer verification → open Skills creation/upload → upload the zip → submit for review after parsing succeeds → click Publish once approved. Bump `version` before each update.
   - Prerequisite for end users: Node.js `>=20` installed locally (required by the local bridge scripts).

2. **Third-party plugin marketplace (zip / git market index)**: uses the `.workbuddy-plugin/plugin.json` shape:
   - Version lives in `version` in `.workbuddy-plugin/plugin.json` (`1.0.0`); **only a version change triggers an update**.
   - Local validation and packing commands:

   ```bash
   # Use WorkBuddy's built-in validator (path varies by installed version)
   python "<WorkBuddy>/resources/app.asar.unpacked/resources/plugins/workbuddy-builtin/skills/plugin-creator/scripts/validate_plugin.py" .
   npm run workbuddy:pack
   ```

## Development

```bash
npm test   # node test/run.mjs + node test/workbuddy-adapter.mjs, 111 offline tests, all model calls mocked, zero network
node docs/verify-logic-claims.cjs   # 55/55 logic assertions
node docs/cross-check-doc.cjs       # document anchor cross-check
node docs/mutation-check.cjs        # 9/9 mutation checks
```

Contract fields and validation are vendored in `lib/contracts.js`, kept in sync with the
`@lmxzsa/contracts` spec. Plugins connect via data formats, not shared code.

## DSH Plugin Listing

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to index this repository
and display its plugin information on that site.

Install:

```bash
dsh plugin --profile web add dsh-ai-history
```
