# Changelog

## 1.13.0 — 2026-12-28

### Changes

- The council's Task breakdown now covers the whole design, not only the backend it starts from. Before the preview, every repo or service the design changes, every integration between them and every chosen mockup screen is mapped to Tasks; whatever is left out is listed under 「不在這次 Task」 with its reason, in the preview and in the question on the page, so approving the breakdown shows what will not be built. Previously a design with screens and several services could be split into backend-only Tasks without saying so.
- Forge has a UI layer: a **UI component test** per screen, with the frontend's API calls stubbed at the HTTP boundary, checking the chosen mockup's states (loaded, empty, error, forbidden), the requests user actions send and how server errors are shown. UI Tasks come after the backend Tasks whose API they call, and the chosen mockup in `.maester/mockups/` is their reference.

## 1.12.0 — 2026-12-24

### Features

- When a feature changes what the user sees, each Candidate Design in the council now comes with a static HTML mockup, shown on the workbench right under that candidate (with 「另開視窗看」), so you pick or comment on the screen before any rule is written. Candidates that share one screen get one mockup.
- Mockups stay cheap: the AI reads only the page being changed, copies the project's real CSS next to the mockup instead of retyping styles, reuses the project's class names, draws only the changed area with at most three rows of data, and edits the existing file on feedback instead of rewriting it. After the choice, the chosen mockup is kept as the implementation reference and named in the Final Design Summary.
- Mockups live in `.maester/mockups/` (kept out of git) and are referenced by the optional `mockup` field of a `candidates` item. The page shows them in a sandboxed frame: scripts are blocked and the mockup cannot reach the workbench or its key. The new column is added in place without raising the database version.

## 1.11.0 — 2026-12-12

### Features

- Token observability in the workbench: a new **Token** tab shows where tokens are actually consumed — per-request context and cache hits, per-step cost, what fills the context (content × how often it is reread), anomalies such as cache-expiry rewrites, oversized tool results and repeated reads, and how much the prompt cache, the one-hour TTL and auto-compaction each save. Measured numbers, equivalent-token conversions and counterfactual estimates are labelled separately, so an estimate never poses as a measurement.
- Usage history is recorded locally with no token cost: the existing PostToolUse/Stop hook incrementally parses the Claude Code transcript on your machine and writes only raw counters (input/output/cache read/cache write), timestamps, model and a sanitized content category into `maester.db` — never prompts, tool results or full commands, and never through the AI. Writes are deduplicated by message id, attribution is a snapshot of the database state at write time, and older backfilled history is marked unattributed instead of being guessed into the current step.
- Updating needs no migration step: the usage tables are additive and the database version is not raised, so a session still running the previous version (its background `wait`) and a downgrade keep working on the same `maester.db`. Existing history backfills gradually over subsequent hooks. Codex has no usage source yet, so the tab says so instead of showing a fake zero.

## 1.10.0 — 2026-12-12

### Changes

- In a Maester repo, the SessionStart hook sets two session defaults in `.claude/settings.local.json` (kept out of git), each only when you have not set it at any level: `promptCacheTtl: "1h"`, so the cache does not expire while you write the green code (subscriptions already default to one hour), and `autoCompactWindow: 200000`, so a long session compacts on its own. On 21 real sessions, compacting at 200k would have saved about 47% of the tokens (counting the rewrite of the new context after each compaction), more than clearing by hand after every test (45%), with nothing for you to do.
- Before a compaction, a PreCompact hook tells the summary to keep only what `maester.db` does not hold (the event being handled, the background `wait`, unsaved requests and uncommitted files); after it, the SessionStart hook tells the AI the current step and which skill to follow. The background `wait` keeps running through a compaction.
- The user's way stays short as it grows. Each `adapt` has a `scope`: `repo` for a habit that holds in any feature (the default, and what existing entries become), `feature` for a decision about one feature, loaded only while that feature is current. `replaces` merges older topics into one, and `feature` files a re-recorded decision under the feature it came from. `show` and the post-compaction note print only `topic：user's way（because …）`; what Maester did before stays in the database and on the page, which now marks feature-only and merged topics. When more than 15 entries are active, `show` asks the AI to tidy them at the next Task boundary. The two new columns are added in place without raising the database version, so a session still running the previous version (its background `wait`) and a downgrade keep working on the same `maester.db`. On JewelCloud's 42 entries this cuts what every request rereads from 19.6KB to 3.6KB (11 entries while working on feature 12).
- - `node scripts/token-report.ts` reads your Claude Code transcripts and reports the cost per Maester event, what fills the context, and how much a one-hour cache, auto-compaction and `/clear` would save on those same sessions (`--sessions`, `--since`, `--project`, `--detail <category>`).

### Fixes

- The page no longer gets stuck when the AI asks a question while it is still handling an event: the question's options, text box and 「送出裁決」 stay usable while the AI is working, instead of waiting for an event that waits for your answer. The server already recorded such answers; only the page locked them.
- The Skeptic review through the Codex CLI no longer hangs before it starts: the skill now gives the exact `codex exec … < /dev/null` command, because `codex exec` waits for piped stdin to end and Claude Code's stdin never does.

## 1.9.1 — 2026-12-01

### Fixes

- A long meeting name in the top bar's picker no longer pushes the dropdown over the Task button and metro line; the picker is capped in width and the full name shows when you open it.

## 1.9.0 — 2026-11-08

### Features

- The TDD workbench has a new layout: the Task's tests run as a metro line in the top bar (click a finished station to look back, the end squares switch Tasks), the current step takes the full width, and 「這一步學什麼」 and the rule's Given/When/Then open in a modal from the top bar. The chain moved to the side drawer.
- Red, green and refactor are separate tabs, each showing two columns side by side (test and run output, test and green example, refactor direction and refactor example); the page switches to the tab of the new phase by itself, with a short transition.
- The bottom bar is one row: the message box to the AI on the left, this step's actions and the 「AI 自動寫紅燈」 switch on the right.
- Green and refactor examples can mark the old lines they delete or replace with `removed`: the page shows them red with −, next to the green + lines, and 「複製」 leaves them out.

### Fixes

- Code blocks no longer leave a gap under every line, so about a third more code fits on screen.

## 1.8.0 — 2026-11-08

### Features

- `maester approve` records a design approval given in the terminal, the same as the page's 「設計確定」 button.

### Fixes

- The council's Hard Gates are enforced by the CLI: `maester tdd` refuses until the council is at `TASK_BREAKDOWN`, the user approved the design, every decision is answered, and a Decision Table and final design exist.
- `maester complete` with a commit already bound to another test is rejected with a hint to use `git commit --allow-empty`, instead of answering `already` while the step stayed put.
- While the AI is handling an event, the page cannot start or resume another meeting, so the current feature never changes under the AI.
- 「解除鎖定」 ends the stuck events on the server, so a new session no longer redelivers them and repeats the action.
- The workbench no longer redraws the whole page while the AI works: usage updates only touch the usage chip, highlighted code is cached so it no longer flickers, a text selection holds off redraws, and the meeting list keeps its scroll position.

## 1.7.1 — 2026-11-06

### Fixes

- Test doubles are mocks: contract and use case tests stub ports with the project's mocking library instead of hand-written in-memory Fakes, and a Fake found during refactor is replaced by a mock.
- Repositories and gateways never return null: absence is a domain exception (for example `NotFoundOrderException`), and mocks stub a real object or throw that exception instead of returning null.
- The refactor step centralizes shared test doubles: mocks, SUT dependencies and business-named `Given…` stubs move into one test base, and saved values are captured through a callback.

## 1.7.0 — 2026-11-04

### Features

- 「直接幫我重構」 in the refactor step: the AI applies this round's refactoring direction, runs the chosen test scope, commits `refactor:` and writes the next red test.

### Fixes

- Green examples always mark their new lines: `maester phase` rejects a `greenExample` file without `added`, so the AI can no longer leave the highlight out.
- An older session no longer replaces a newer Maester server or points the statusline back at an older install.

## 1.6.1 — 2026-11-02

### Fixes

- The refactor step reviews the whole test file the round touched, not only the new test: a class mixing several scenarios past about eight tests is split into nested classes, drifting names get one style, reversed `expected`/`actual` are swapped. 「測試碼：檢視過」 now names what was looked at.
- Rounds that skip refactoring (characterization tests, passing guards, 「跳過重構」, tests marked skipped) no longer skip the test-code review: it carries to the next refactor step, and the last test of every Task reviews the whole test file before it completes.
- Temporary decisions expire: an adaptation whose reason is a present condition (「目前測試少，先不引入 Fixtures」) is re-checked at each Task boundary and re-raised on the page once the condition no longer holds.

## 1.6.0 — 2026-10-30

### Features

- Choices are made on the page: open questions now show at the top of the step panel in every TDD phase, not only during the council, and the AI puts every choice (a 臨時動議, two ways to fix something) there with `maester ask`.
- Pick which tests to run: above the 「跑測試」 button choose 「這一個」, 「這個 Task」 or 「全部」 (remembered in your browser). The AI runs only that scope; commits then require that scope to be green, so switch back to 「全部」 now and then.
- The refactoring direction reads in blocks: 「產品碼」 and 「測試碼」 each get their own card, `- ` lines become lists, and every other line is its own paragraph.

## 1.5.1 — 2026-10-28

### Fixes

- 「新建會議」opens a large centered editor instead of a small field in the drawer: the same editor as the message box, Vim included. The first line names the meeting and the whole text goes to the AI as the requirement for Discover.
- `:w` in Vim sends only the editor you are typing in, now that the page has two.

## 1.5.0 — 2026-10-28

### Features

- Two commands instead of three: `/maester:open` opens the workbench, where you pick a past meeting or start a new one, and the AI runs the council or TDD as the meeting needs; `/maester:stop` stops every Maester listener in the repo. `/maester:council`, `/maester:forge` and `/maester:chain` are gone from the command menu (the AI still uses council and forge on its own).
- The workbench home and drawer list every meeting: open one to read it, 「繼續這個會議」 to pick an unfinished one back up, or start a new meeting by naming the feature.
- Clicking a council stage in the drawer shows only that stage's record instead of one long scroll; the final design now shows on 「你同意設計」 and 「拆 Task」.
- New names on the page and in replies: the Small Council is 「臨時動議」, a Round is 「圓桌會議」, a Skeptic review is 「對抗式審查」.

## 1.4.0 — 2026-10-28

### Features

- Maester follows your way: when your green, refactor, own red test or council wording differs from what Maester wrote or prescribed and the tests are green, the AI adopts it for every later test and example instead of asking you to redo it. Each adjustment is recorded with `maester adapt` (what Maester did, what you did, and why), kept per repo across features with its full history, so the next session understands how you think.
- `maester show` starts with 「使用者的寫法」, the latest adjustment of each topic, and the workbench drawer shows the same under 「你的寫法」 with earlier versions folded underneath.
- Asking from the page or terminal to change how Maester works opens a 臨時動議: each master gives one sentence and the Skeptic one counterexample, you decide, and their sentences are saved with the adjustment.

## 1.3.2 — 2026-10-27

### Fixes

- On Windows, your own statusline keeps working after turning on 「顯示用量」: Maester now runs it with Git Bash, the same way Claude Code does, instead of cmd.exe.

## 1.3.1 — 2026-10-27

### Fixes

- On Windows, the workbench no longer flashes a console window every second: git runs started by the background server are now hidden.
- The workbench no longer re-runs git every second. It watches the repo and refreshes only when a file or `maester.db` changes, so an idle page costs nothing and edits still show up at once.

## 1.3.0 — 2026-10-26

### Features

- The workbench follows the current step: when the AI moves to a new test, phase or Task, the page switches to it instead of staying where you were.
- When a step is blocked (tests still red after 「跑測試」, a regression in an earlier test, a red test failing for the wrong reason), the page shows a red 「需要你調整」 card at the top with the cause, how to fix it and the failing output, and the main button reads 「我改好了，再跑一次測試」.
- The right-hand step panel is wider.

## 1.2.3 — 2026-10-26

### Fixes

- With 「AI 自動寫紅燈」 on, the AI now records the red test and enters green in one step, so the round no longer stalls at red. If it still stops at red, the page shows 「測試寫好了，跑測試」 instead of making you turn the switch off.

## 1.2.2 — 2026-10-25

### Fixes

- Long file paths on code blocks no longer break the header: the path stays on one line and is shortened from the left so the file name stays visible, the full path shows on hover, and 「複製」 stays in place.

## 1.2.1 — 2026-10-25

### Fixes

- The workbench no longer stalls on repos with many finished steps: commit details are cached by sha instead of re-running git for every step each second, so buttons and the red-test toggle respond at once.
- The AI keeps `maester wait` running for as long as the feature is not done, so messages sent from the page and 🔴 steps written by the user are never left without a listener.

### Workbench

- 「AI 自動寫紅燈」 is a switch and flips as soon as you press it.

## 1.2.0 — 2026-10-25

### Forge

- Choose who writes the red test, per repo: the workbench's 「AI 自動寫紅燈」 toggle is stored in `.maester/maester.db` and takes effect from the next red step. Unset repos keep the AI writing it.
- With the toggle off, the AI writes no file: it gives the test name, the behaviour to verify and a snippet, then waits for 「測試寫好了，跑測試」 (`red_written`). It runs the tests and moves to green only when the red fails for the right reason; otherwise it leaves a hint and stays in red without touching your test.
- `maester show`, `maester progress` and the workbench stepper show who writes the red test.

## 1.1.2 — 2026-10-25

### Workbench

- Usage reads like the statusline: 5-hour and weekly usage have small bars coloured green, amber and red at 50% and 80%, with the time until reset beside them.
- Sessions without a statusline (Agent SDK / stream-json hosts) borrow the account's 5-hour and weekly usage from any session's statusline, marked with `~` and the age of the reading; windows that have already reset are not borrowed.
- Context shown only as tokens reads `68k tokens`, so it is not mistaken for a percentage.
- On narrow screens the bars and context step aside so usage and reset times still fit.

## 1.1.1 — 2026-10-25

### Fixes

- Sessions without a statusline (Agent SDK / stream-json hosts) now show the model and context on the workbench. The hook always reports from the transcript; the server ignores it while the statusline reported in the last five minutes. 5-hour/weekly usage and cost still need the statusline.
- Note: these hosts count as unattended, so a background `wait` there stops after at most two hours and is started again.

## 1.1.0 — 2026-10-25

### Fewer tokens

- The AI writes each piece of code once: `maester phase` takes `{ "file" }` for code already on disk (the red test, code written for 「幫我 green」) and stores a snapshot, optionally only `lines: [start, end]`.
- Forge no longer repeats test code or examples in the terminal reply; the workbench shows them.
- Documented that local Claude Code sessions have no time limit on the background `wait`, so it is not restarted every two hours.

### Workbench

- Refactoring directions can carry example code, one block per file with copy.
- The TDD view follows the current step and phase to the matching tab.
- Shows the agent's context and 5-hour/weekly usage, keeping your own statusline output.

## 1.0.0 — 2026-10-24

First public release.

### Small Council (`/maester:council`)

- Uncle Bob, Martin Fowler and Eric Evans review a feature from different angles; an independent Skeptic builds concrete counterexamples.
- Business rules and trade-offs are always decided by you; the agreed design becomes a Decision Table with Given/When/Then and is split into TDD tasks.
- The Skeptic is platform-neutral: Codex when available in Claude Code, a fresh subagent otherwise.

### Forge (`/maester:forge`)

- Outside-in TDD: contract tests first, then use-case tests drive out the domain.
- The AI writes one failing test at a time; you write the code that makes it pass, and every round reviews the test code.
- Commits carry `Green-By: user` or `Green-By: ai`.

### Chain (`/maester:chain`)

- A local workbench that shows the council and a chain with one link per test; links you forged yourself are solid.
- Answer council questions and press the next step from the page.
- New sessions hand back events left in progress by an interrupted session.

### Platform

- Installs from one repository into both Claude Code and Codex.
- Strict TypeScript run directly by Node 22.18+; no build step and no runtime dependencies.
- CI on Windows, macOS and Linux.
- Security: key-gated local API, Host and Origin checks, Content-Security-Policy, escaped rendering.
- Responses default to Traditional Chinese.
