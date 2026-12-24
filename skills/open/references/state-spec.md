# Maester data spec

Council and TDD records (spec, plan, progress, council documents, decisions, page events, step → commit bindings) live **only in the repo's `.maester/maester.db`** (SQLite; the whole `.maester/` folder is listed in `.git/info/exclude` and never committed). No markdown plans, no `plan.json`, no `state.json`.

The AI never touches the database directly; everything goes through the CLI, written below as `maester` (the real command is `node <plugin-root>/bin/maester.mjs`). Write commands read JSON from stdin; on success they exit 0 and print a JSON result; when a rule rejects the write they exit 1, print the reason on stderr, and leave the database unchanged.

## Terms

Feature (one is current; others can be viewed on the page), Task, test (an immutable id assigned by the database), step (one test's red/green/refactor), binding (step → commit, explicit or inferred), event (a button pressed on the page).

## Server and setup

| Command | Use |
|---|---|
| `maester open` | Prepare the repo, start the server if needed, open the page and print its URL |
| `maester url` | Print the page URL without opening it |
| `maester stop` | Stop every `maester wait` of this repo: each exits on its next poll printing `{ "stopped": true }`. A `wait` started later listens again |
| `maester ensure` | Start the server if it is not running (or is an outdated version); `--hook` is silent and never fails |

## Reading

| Command | Use |
|---|---|
| `maester show` | **Read first when resuming**: current feature, the user's way (latest `adapt` per topic: every `repo` habit plus the current feature's `feature` decisions, minus merged topics; marked when the list is long), council stage, decisions, latest council document of each kind, Tasks and test ids with completion, current step, open events |
| `maester progress` | One-line progress for a statusline |
| `maester agent` | Reads Claude Code's statusline JSON from stdin and forwards model, context, 5-hour/weekly usage and cost to the page; kept only in server memory, never in `maester.db`; prints nothing. `--hook` (PostToolUse/Stop, async) reads the context tokens from the transcript instead, and incrementally records raw usage counters (never prompts or tool results) into `maester.db` for the workbench Token tab; local only, prints nothing, costs no tokens |
| `maester statusline` | Claude Code's statusline, set automatically by the first SessionStart (or the page's 「顯示用量」 button): forwards the JSON like `agent`, then runs the user's original statusline (or prints `progress`). `--uninstall` restores the original and it is never set automatically again, nor after the user replaces it. SessionStart re-points it after a plugin update |
| `maester wait` | Claim the next pending event of the current feature and print it (marked processing); waits when there is none, also before any feature exists (the page can start one). Prints `{ "stopped": true }` and exits after `maester stop` |

## Features

| Command | Input | Rule |
|---|---|---|
| `maester start` | `{ "name": "客戶訂閱", "scale": "標準" }` | The new feature becomes current, council at DISCOVER; the previous current feature keeps its step |
| `maester switch <feature id>` | — | Switch back to an unfinished feature; finished ones are rejected |

A finished feature rejects every write. When a repo has old `state.json`/`plan.json` but no database, every write is rejected until `maester migrate` runs.

## Council

| Command | Input |
|---|---|
| `maester stage` | `{ "state": "CODEX_REVIEW", "note": "一句話", "scale": "標準" }`; state is one of DISCOVER, ROUND, CODEX_REVIEW, CANDIDATE_DESIGNS, USER_DIRECTION, DECISION_TABLE, OPEN_QUESTIONS, FINAL_CODEX_REVIEW, USER_APPROVAL, TASK_BREAKDOWN (`CODEX_REVIEW` and `FINAL_CODEX_REVIEW` are the Skeptic reviews) |
| `maester doc` | A council document; append-only; the page shows the latest document of each kind (see below) |
| `maester ask` | `{ "code": "d1", "question": "…？", "options": [{ "label": "回傳既有結果", "by": "Fowler" }], "freeText": true }` |
| `maester answer` | `{ "code": "d1", "value": "…" }`; written by the AI when the user answers in the terminal; the latest answer wins |
| `maester approve` | No input; run only when the user explicitly approves the design in the terminal (the page's 「設計確定」 button records the same approval) |
| `maester design` | Final design `{ "summary": "…", "decisions": [{ "topic": "…", "decision": "…", "reason": "…" }], "rejected": ["…"], "risks": ["…"], "followups": ["…"] }` |

Document kinds for `doc`:

```json
{ "kind": "discover", "summary": "multi-line plain text" }
{ "kind": "round", "n": 1, "items": [{ "who": "Uncle Bob", "text": "…" }] }
{ "kind": "codex", "n": 1, "points": [{ "text": "counterexample", "why": "why it deserves doubt", "responses": [{ "who": "Fowler", "verdict": "accept" }] }] }
{ "kind": "candidates", "items": [{ "name": "方案 B", "summary": "…", "chosen": true, "mockup": "3/b.html" }] }
{ "kind": "decisionTable", "conditions": ["門市狀態"], "rules": [{ "id": "R2", "values": ["停用"], "action": "拒絕", "gwt": { "given": "…", "when": "…", "then": "…" } }] }
```

`kind: "codex"` is the Skeptic review (the stored name is kept for compatibility). `verdict` is `accept`, `reject` or `ask`. `mockup` (optional) is a path under `.maester/mockups/`; the page shows it in a sandboxed frame with scripts blocked.

## TDD

| Command | Input | Rule |
|---|---|---|
| `maester plan` | `{ "feature": 1, "tasks": [{ "code": "02", "title": "…", "layer": "use case", "tests": [{ "id": 17, "name": "R10_…", "rule": "R10" }, { "name": "新的測試" }] }] }` | Replaces the whole plan; existing tests carry their `id` (see `show`), new ones do not. Tests up to and including the current step keep their id, name and order |
| `maester tdd` | — | Only once, from the council stage at `TASK_BREAKDOWN`, after the user approved the design (page or `maester approve`), every decision is answered and a `decisionTable` and `design` document exist; the current step becomes the first test 🔴 |
| `maester phase` | `{ "test": 17, "phase": "green", "title", "story", "layer", "ruleRef", "testCode": { "file", "lang", "code" }, "failure", "greenExample": { "file", "lang", "code", "added": [3, 4], "removed": [2] }, "refactor", "refactorExample": [{ "file", "lang", "code", "added" }], "hint", "problem": { "title", "why", "fix", "output" } }` | Only red→green→refactor, or the same phase to update content; omitted fields keep their value, except `problem`, which a phase change clears |
| `maester complete <test id> <sha>` | — | After the refactor commit (or a skipped refactor): binds explicitly, archives the step, moves to the next test 🔴 (after the last one the feature is done). The sha must be HEAD or an ancestor; red cannot complete; repeating the same sha for the same test does nothing, while a sha already bound to another test is rejected (each test needs its own commit; use `git commit --allow-empty` when a step changed nothing) |

**Who writes the red test** is a per-repo setting (`meta.red_by` in `maester.db`, toggled on the page with 「AI 自動寫紅燈」; `show` prints it on the Task heading, `progress` and the page's stepper reflect it). Unset means `ai`. Read it every time a red step starts; a toggle never changes a red step already under way.

- `ai` (default): the AI writes the red test to disk, runs it, and records it in **one** `maester phase` call with `phase` green (test code, failure, green example together), so the page moves straight to green. Never leave an AI-written step at red.
- `user`: the AI writes **no files**. It records `phase` red with `title` (the test name), `story` (the behavior the test verifies), `testCode` as a snippet (`{ "lang", "code" }`, no `file`) and the expected `failure`, then waits for `red_written`.

`testCode`, `greenExample` and `refactorExample` may be a single file `{ file, lang, code }` or an array (one block per file on the page). When the code is already on disk (the red test, code the AI wrote for 「幫我 green」), send only `{ "file": "repo/relative/path" }`: `maester` reads the file and stores a snapshot, and `lang` defaults to the extension. Add `"lines": [start, end]` to keep only those lines (for example just the new test); `added` then uses the file's line numbers. Write `code` only for examples that exist nowhere else. Every file of `greenExample` must carry `added` (the new or changed lines; every line for a new file), or `phase` rejects it; give `added` in `refactorExample` the same way. When the change deletes or replaces existing lines, keep those old lines in `code` where they were and list them in `removed`: the page shows them red with −, `added` green with +, and 「複製」 leaves the removed lines out. A line is never in both.

`lesson` (optional) teaches the framework syntax and concepts of the step, shown under the selected test:
`{ "intro": "一句話", "topics": [{ "name": "Hono", "points": [{ "term": "app.post(path, handler)", "analog": "C#：[HttpPost]", "text": "說明，可用 `行內程式碼`", "code": { "lang": "ts", "code": "…" } }] }] }`. `analog` compares with a language the user already knows and names that language; `code` is optional.

`problem` (optional) is what blocks the step and needs the user to change something, shown as a red card at the top of the page with the primary button reading 「我改好了，再跑一次測試」: `title` one sentence naming it (for example 「回歸測試失敗：OrderTest 的 2 個測試變紅」), `why` the cause in business terms and which earlier behavior broke, `fix` what the user should change and where (no full answer), `output` just the failing lines of the test run. Write it whenever an event cannot move the step forward (tests not green after `tests_ran` or `refactor_done`, a regression in an earlier test, red for the wrong reason after `red_written`); send `"problem": null` once resolved within the same phase. A phase change clears it.

`layer`: `契約`, `use case`, `整合`. Code is always raw text plus a Shiki language id in `lang`.

## Adapting to the user's way

| Command | Input | Rule |
|---|---|---|
| `maester adapt` | `{ "topic": "測試命名", "stage": "green", "test": 17, "maester": "what Maester wrote or prescribed", "user": "what the user wrote instead", "why": "the user's reasoning", "council": [{ "who": "Uncle Bob", "text": "…" }], "scope": "repo", "replaces": ["an older topic merged into this one"] }` | Append-only, so a topic adapted again keeps its history. `topic`, `maester` and `user` are required; `council` is optional (the 臨時動議). `scope`: `repo` (default) is a habit kept across features, `feature` a decision loaded only while the feature it was recorded in is current. `replaces` merges older topics into this one: they stop being loaded until adapted again. `feature` (optional, defaults to the current feature) files the entry under another feature, for re-recording an older feature's decision as `scope: "feature"` when tidying. `show` prints each active topic as `topic：user（因為 why）`; what Maester did stays in the database and on the page |

`show` prints the latest entry of each topic under 「使用者的寫法」; every later test, example and council document follows it.

## Page events

The page sends the current feature and context (stage, test, phase); a mismatch is rejected. `maester wait` prints:

```json
{ "id": "mvlduxzq-3z8m", "type": "answer", "status": "processing", "feature": 1,
  "payload": { "answers": [{ "decision": "d1", "value": "…", "free": true }] },
  "ctx": { "stage": "tdd", "test": 17, "phase": "refactor" } }
```

Always finish with `maester done <event id>`; until then the page shows the event as unfinished. An event whose context has passed (for example a repeated 「下一輪」 for a round already completed) is still delivered; the AI decides and then marks it done.

| `type` | What the AI does |
|---|---|
| `answer` | The server already recorded the answers; continue the council accordingly |
| `approve_design` | Same as the user saying 「設計確定」 |
| `red_written` | Run the tests (normally sent when the user wrote red; with `ai` it means the AI stopped at red). Red for the right reason (the behavior is missing, or the first compile error of a new contract) → record the user's test with `phase` red `testCode: { "file", "lines" }`, then `phase` green with the green example. Passing, or red for the wrong reason → write a `problem` saying what is wrong and stay in red; never edit the user's test |
| `tests_ran` | Run the tests; when all green, commit the green (`feat:`/`test:`, `Green-By: user`) and enter refactor. Otherwise (this test still red, or an earlier test regressed) write a `problem` and stay in green |
| `hint` | Write a `hint` in the same phase without giving away the full answer |
| `help_green` | Same as 「幫我 green」: the AI writes the green, runs the tests, commits (`Green-By: ai`), then enters refactor |
| `help_refactor` | Same as 「幫我重構」: the AI applies this round's refactoring direction to the files, then continues as `refactor_done` (the refactor commit repeats the round's `Green-By`) |
| `refactor_done` | Run the tests; anything red → write a `problem` and stay in refactor. Otherwise commit any changes (`refactor:`), `complete` bound to HEAD, write the next red test |
| `refactor_skip` | No commit; `complete` bound to the green commit, write the next red test |
| `next_round` | Older button, same as `refactor_done` |
| `start_council` | The user started a new meeting on the page; the server already created it as the current feature at DISCOVER, named after the first line of `payload.text`. `payload.text` is what the user wants to discuss: treat it as the requirement and run the council from Discover |
| `resume` | The user chose an unfinished meeting on the page; the server already made it current. `show`, then continue its council or TDD where it stopped. While the current feature has an unfinished event, the page cannot start or resume a meeting, so the current feature never changes under the AI |
| `prompt` | `payload.text` is a message from the page; treat it as if typed in the terminal. Not tied to a step; accepted even when the page is stale |

`tests_ran`, `refactor_done`, `red_written`, `help_green` and `help_refactor` may carry `"payload": { "scope": "test" | "task" | "all" }`, the test scope picked on the page: only the current test, the tests of the current Task, or the whole suite (missing means `all`). Run that scope; commits and `complete` require that scope to be green.

`maester ask` works in every stage; open questions show on the page during TDD too, and their `answer` event carries the context of the current step.

From sending an event until the AI marks it done, the page locks its buttons and shows a working indicator; if the AI was interrupted the user can press 「解除鎖定」, which marks those events done so no later session redelivers them. So every event, `prompt` included, must end with `done`.

To wait for the user, run `maester wait` with `run_in_background: true` and the longest timeout the harness allows (Claude Code: 7200000 ms); waiting costs no tokens. A Claude Code session the user works in locally (terminal, desktop app, IDE) has no time limit on background commands; only unattended sessions (`-p`, Agent SDK, CI, cloud) stop them, and `BASH_MAX_TIMEOUT_MS` raises that limit. A `wait` stopped at its time limit has claimed nothing, so when it is stopped while the feature is not done, start it again. When a new session process starts (SessionStart `startup`, `resume` or `clear`, not `compact`), the hook returns events left processing by the previous session to pending, and prints the unfinished events so the new session starts a `wait` and picks them up. After a compaction (`compact`) the background `wait` keeps running; the hook prints the current step and which skill to follow, and a PreCompact hook tells the summary to drop what `maester.db` already holds. In a Maester repo the hook also sets `promptCacheTtl: "1h"` and `autoCompactWindow: 200000` in `.claude/settings.local.json` unless the user set them at any level, so long sessions compact on their own instead of rereading hundreds of thousands of tokens on every request. Two sessions working one repo at the same time is not supported: a second session starting would hand the first one's event out again. If the user answers in the terminal instead, handle it as usual and stop the background task.

## Migrating old json records

| Command | Use |
|---|---|
| `maester migrate` | Import old `state.json`/`plan.json`/markdown progress into `maester.db`; old files are untouched; refuses when a database already exists |

## Computed by the server (never written)

- Commit subject, `Green-By`, changed files and line counts: read live from git; a missing sha shows 「commit 已不存在」. `Green-By: claude` from older commits counts as AI.
- Files changed in the current round: git.
