# Subscription-backed AI agents in Endless Editor

## User workflow

From a SQL Editor, Endless Console or Database Modeling workspace, open **Agents** and choose **Open Codex** or **Open Claude Code**. Use the user's existing eligible provider subscription. Each provider can run alone. Opening the second creates a separate tab and keeps the first conversation and any pending proposal available. Label each tab with its provider and target document. The user can keep editing while a turn is running.

The first release should support three concrete workflows:

- In SQL Editor, select a query, ask for a rewrite, review the SQL diff and apply it to that query document. The user can undo it or run it with the editor’s existing Run action.
- In Endless Console, ask about the last error and insert a corrected statement into the input. Preserve the console history and let the user execute the statement.
- In Database Modeling, open an offline model, ask an agent to add a table and a foreign key, review the affected objects, apply the proposal as one undoable edit, and inspect the target plugin’s validation or generated SQL. This workflow must work with zero saved database connections.

## What to reuse from mStitch

Reference checkout: `D:\develop\industry\mstitch`, inspected at `991d934`. Start with the implementation and tests. Some phase-status documents describe earlier authentication work.

| Reference paths relative to mStitch | Behavior to carry over |
|---|---|
| `backend/desktop/assistant/{contract,stream,calls,service}.go` and `testdata/*.jsonl` | Typed requests, ordered session events, one running turn per session, correlated tool calls, proposal decisions and terminal outcomes. |
| `backend/desktop/assistant/codex.go` and `jsonrpc.go` | One local Codex app-server process per session, provider-owned sign-in, JSON-RPC over stdio, ephemeral thread and application-defined tools. |
| `backend/desktop/assistant/claude.go` and `claude_sidecar.mjs` | Runtime discovery, setup feedback, process cleanup and a bounded set of application tools. Inspect the SDK sidecar as a reference for tool exchange. Use the Claude subscription route in milestone 3. |
| `web/src/components/Assistant/{AssistantPanel.tsx,useAssistant.ts}` and `web/src/app-logic/assistant/` | Streamed replies, tool activity, per-session state, cancellation, review and stale-proposal handling. Adapt the provider switch so both sessions can stay open. |
| `web/e2e/assistant-{panel,codex,claude}.spec.ts` and provider integration tests | Separate deterministic UI/contract checks from opt-in checks using an actual signed-in account. |

## Implementation milestones

### 1. Define the editor tool contract and host transport

- [x] Use the shared React frontend and a local Python 3.10+ assistant helper. Have the native host own the helper process and use private stdio for requests and events. Add an allowlisted assistant channel to the trusted webview bridge on Windows, macOS and Linux. Keep database connectivity and dialect-specific behavior in the existing Python connectors.
- [x] Define shared JSON fixtures and validated Python/TypeScript messages for provider availability, sign-in, session open/close, turn cancellation, tool requests/results and proposal resolution. Include independent assistant session, turn, call and proposal IDs. Give events a monotonically increasing sequence per session. Bound payloads, outstanding calls and cancellation time.
- [x] Bind each session to a host window, workspace and stable query/model/console target. Give each editable target a change counter that advances on edits, undo and redo. A saved model revision alone misses unsaved changes. Closing the target releases its sessions. Switching tabs preserves their original targets.
- [x] Restrict the editor bridge to calls issued for that session and target. Keep provider processes, account handling and process arguments out of React. A standalone browser without a desktop bridge should report that local agents require the desktop app.

**Acceptance.** A fake provider completes a read, proposes an edit and cancels a turn. Replay duplicate, missing and out-of-order events. A second window cannot answer the first window’s tool call. Closing the host releases helper processes and pending requests.

**Verification.** Python and TypeScript tests replay the same fixture and cover invalid messages, stale revisions and session isolation. Windows host tests run two real helper processes. Linux host sources passed a syntax check against WebKitGTK 6 headers. Launch testing on Linux and build and launch testing on macOS are pending.

### 2. Integrate Codex with ChatGPT sign-in

- [x] Discover the installed Codex runtime and check protocol compatibility. Start `codex app-server` over stdio, initialize it, query `account/read` and use provider-managed ChatGPT sign-in when required. Recheck account state after login. Distinguish missing runtime, signed out, unsupported account, quota reached and ready. Never silently switch to metered API billing. [Codex App Server](https://developers.openai.com/codex/app-server)
- [x] Start an ephemeral thread in an isolated working directory. Register only the editor tools for the target. Stream text and tool events, interrupt turns, handle process exit and close the child process tree. Verify the effective configuration excludes general shell/file tools and inherited external tool servers.

**Acceptance.** Using a signed-in test account, complete a turn that reads the selected SQL and proposes a replacement. Cancel a second turn. A missing login or exhausted subscription produces an actionable status while the editor stays usable.

**Verification.** On Windows, Codex CLI 0.173.0 initialized with a fresh profile, reported signed out, listed zero MCP servers and opened an ephemeral thread with environment access disabled, zero workspace roots and a read-only sandbox. Scripted stdio and frontend tests cover login, selection reads, proposal review, interruption and process exit. The live subscription acceptance test is opt-in and awaits a signed-in test profile. Native macOS and Linux launch checks are pending.

### 3. Integrate Claude Code with the user's Claude subscription

- [x] Host the published, unmodified Claude Code CLI in an interactive terminal tab. The user interacts directly with Claude Code, including its own sign-in and account controls. Use the applicable hosting terms for distribution. Keep built-in authentication choices intact. Endless Editor must neither collect Claude credentials nor route SDK inference through a user’s consumer subscription. [Claude Code hosting and authentication guidance](https://code.claude.com/docs/en/legal-and-compliance)
- [x] Connect Claude Code to the same typed editor tools through a session-scoped local MCP server. Give that server access only to its bound editor target. Use supported runtime controls to limit tools to the editor integration, and verify isolation with the supported CLI version. Keep SQL/model proposal review in the editor alongside the terminal. Use a PTY suitable for each supported OS and handle resize, input, interrupt and teardown. Keep authentication prompts inside the provider UI and out of application logs.
- [x] Show setup instructions when the binary is absent and a clear retry path when it exits. The subscription workflow must work without entering an API key in Endless Editor. Exercise each provider independently so a missing Claude installation cannot prevent Codex from opening.

**Acceptance.** A user signs in directly to Claude Code, asks it to describe the selected model table and receives an editor proposal over MCP. Closing Claude ends its process and tool access while an open Codex turn continues.

**Verification.** Claude Code 2.1.334 rendered its onboarding in a real Windows ConPTY. An offline model-request probe with that CLI exposed the two editor MCP tools and no shell or file tools. Windows and Ubuntu PTY tests exercised input, output, resize and teardown. Loopback MCP and frontend tests cover scoped reads, proposal review, stale revisions, and closing Claude during a separate Codex turn. A live subscription conversation and native macOS launch remain unverified.

**Change (2026-12-04).** At the user's request, the Claude Code tab is now a chat like mStitch's Assistant instead of a terminal. Each conversation runs the unmodified CLI in its stream-json print mode with the user's own Claude Code sign-in (`claude auth login --claudeai` from the tab when signed out), no built-in tools, no user settings, hooks or MCP servers, no saved session, and only the target's editor tools allowed. Endless Editor still never sees credentials and uses no SDK. This replaces the interactive-terminal requirement above. Review Anthropic's terms for running Claude Code this way on a consumer subscription before distribution. Verified with Claude Code 2.1.336 on a Claude Pro subscription: `ENDLESS_CLAUDE_LIVE_TEST=1` read a model over MCP, proposed the rename, completed the turn with a reply, and closing left no process.

### 4. Implement tools against existing editor commands

| Target | Context the user can share | Proposed changes and integration points |
|---|---|---|
| SQL Editor | Selected SQL or current statement, dialect, active schema and bounded schema metadata | Preview a replacement or new query document. Apply using the existing CodeMirror history and `SqlWorkspaceSession` document state. Resolve the original selection and revision before applying. |
| Endless Console | Current input, dialect and a bounded summary of the last execution or error | Propose a statement for the input buffer. Preserve cursor, existing history and the normal execute/cancel controls. |
| Database Modeling | Model target engine/version, schema/table/column IDs, keys, selected diagram and placements | Propose table and column edits, relationships and diagram layout through `web/src/modeling/` commands. Validate with the offline Python plugin. Commit a compound proposal only after all steps succeed, as one `ModelingContext` history entry. Reuse the existing engineering path for SQL preview. |

- [x] Define a schema, input limits, error cases and example for each tool. Return structured metadata and stable IDs. Share only context relevant to the bound target. Keep passwords, connection strings and full result rows out of automatic context. Make any explicit sharing of result samples visible and bounded.
- [x] Show a SQL diff or an object-level model change list before Apply. Reject and Cancel must leave the target intact. If either the user or the other provider edits the target, revalidate the revision and mark the outdated proposal stale. Retried tool calls or repeated clicks must never apply a change twice.
- [x] Keep live SQL execution on the existing user-operated Run/Apply path and its existing database session. Generating SQL, accepting text into a buffer, validating a model and previewing DDL must never execute that SQL as a side effect.

**Acceptance.** Exercise all three workflows above. Include a composite foreign key, a failed model validation, an edit after a SQL selection was shared, and undo after an accepted proposal. Verify the preview-only flows send zero live execution requests.

**Verification.** `backend/assistant_tools.json` is the single tool catalog. It defines eight tools, two to three per target, with their schemas, limits, error codes and examples. The Python helper validates provider calls against it for Codex and for Claude's MCP endpoint, and the web client re-validates everything it receives. Python and TypeScript tests replay `tests/fixtures/assistant-tool-inputs.json` and the updated session fixture. Simulated tests cover all three workflows:
- **SQL Editor:** the statement at the caret is shared, the diff is reviewed, and the edit is applied once despite a double click. An edit after the SQL was shared makes the proposal stale. A CodeMirror change made by the apply is reverted by Undo.
- **Console:** the last error is shared without rows, and the sample is opt-in and bounded. The corrected input keeps the history.
- **Model:** a composite foreign key is added with its table and placement as one undoable edit, and undo restores the original model. Failed offline validation and failed steps leave the model unchanged. Edits after a proposal make it stale.

The SQL, console and model tests confirm that no SQL execution or database session request is made. Live Codex and Claude Code runs, and the installed desktop hosts, were not exercised for this milestone. The dialog is still modal, so in-app edits during review come from another agent or undo until the milestone 5 panel exists.

### 5. Deliver the panel and verify simultaneous use

- [x] Add a resizable, keyboard-accessible Agents panel that opens alongside the editor or model canvas. Keep both agent tabs mounted while switching between them. Show the target name, status, active tool or proposal, Stop, Close and appropriate setup/retry actions. Keep the two conversations separate, including their provider-side history.
- [x] Test two providers addressing the same document. Have both propose edits to the same revision, apply one, and verify the other becomes stale. Repeat with different documents, switch workspaces mid-turn, cancel one provider, disconnect a database session and close a model with a proposal pending.
- [ ] Run frontend typecheck, unit tests and production build. Run backend unittest, contract fixture replay and browser tests with simulated host/provider events. Exercise installed desktop hosts and opt-in real subscription sessions separately. Document exact runtime versions, supported platforms, account setup, available tools and any unverified combinations. Report simulated and live results separately.

**Verification (simulated, Windows 11, 2026-12-04).**
- Frontend: typecheck, production build and 229 unit tests pass. `web/tests/agents-panel.test.tsx` drives the panel against a scripted host that holds Codex and Claude sessions at once. It covers both providers on one query, where applying one proposal makes the other stale and the agent is told. It also covers different documents, switching documents mid-turn, stopping one provider while the other keeps polling, and hiding the panel without ending sessions. Further cases: an unreachable database (edits still apply, nothing executes), a closed workspace, a model closed with a proposal pending (nothing applied or reported), the opt-in console sample, keyboard tabs and the resizer, and the standalone-browser message.
- Backend: 137 unittest cases pass, 12 skipped as opt-in, including the shared contract fixture and the tool-input fixture. Closing a Windows Claude terminal now waits until the process tree has exited, so no terminal outlives its session.
- Windows host: `dotnet run --project hosts/windows.tests/HostTests.csproj` passes, including two real helper processes that cannot answer each other's calls. The host project builds with .NET SDK 10.0.403 and copies the helper and tool catalog.

**Runtime versions and setup.** Codex CLI 0.173.0 or newer, signed in with a ChatGPT subscription through the dedicated Endless Editor profile. Claude Code 2.1.334 or newer, signed in inside its terminal. Python 3.10 or newer for the helper (3.14.4 tested), with `pywinpty` on Windows. The available tools are those in `backend/assistant_tools.json`, per target.

**Live results (Windows 11, 2026-12-04).** 
- **Claude Code 2.1.334, Claude Pro subscription:** `ENDLESS_CLAUDE_LIVE_TEST=1` passes through the real helper. Claude called `read_model` over the session's MCP endpoint, proposed `rename_table t1 → products` with `propose_model_changes`, and received the rejection. Closing the session left no Claude process.
- The live runs found that every terminal opened in a new random folder, so Claude Code asked to trust a folder for every tab, and its default answer exits. Terminals now share one empty folder of the profile, so the question comes once. A second run confirmed it was not asked again.
- **Codex CLI 0.173.0:** the Endless Editor profile is signed in but reports `quota_reached`, so `ENDLESS_CODEX_LIVE_TEST=1` could not run; it remains to be run after the limit resets.

**Not yet verified.** A manual run of the installed desktop app with both providers (the release check below), macOS build and launch, and Linux launch.

**Release check.** Demonstrate Codex alone, Claude Code alone and both open at once in the desktop app. Capture one SQL diff and one offline model proposal. Verify that accepted edits survive save/reopen, rejected edits leave the document intact, and closing the application leaves no agent process running.
