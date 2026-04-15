# Tool Output Distillation

Tool output distillation is a capability that allows the LLM to compress the raw output of any tool call before it is written into the session context. The main session never sees the raw output — it sees only the distilled result. This reduces token consumption on long-running sessions where many tool calls produce verbose output that is only partially relevant.

## Background

This feature is inspired by [`distill`](https://github.com/samuelfaj/distill) by [@samuelfaj](https://github.com/samuelfaj), which demonstrated the value of running a lightweight compression model against tool output before it enters the main LLM context.

Agent sessions accumulate token cost through two channels: assistant turns and tool result turns. Assistant turns are already compressed by compaction. Tool result turns are not — a `bash` call that produces 300 lines of compiler output, a `grep` that returns 80 matches, or an MCP tool that returns a large JSON blob all write their full content into context, most of which the LLM ignores on the next turn.

Distillation addresses this directly: the LLM signals, at call time, that it only needs a subset of the output, and describes that subset in a short prompt. A lightweight model processes the raw output against that prompt and returns a condensed result. The condensed result is what enters the context.

This is not summarization of the session — that is compaction's job. Distillation operates at the individual tool call level, before the result is committed to context.

## What changes

### New fields on tool call schemas

When distillation is enabled, two optional fields are injected into every tool schema sent to the LLM (identical mechanism to `_i` / intent tracing):

```
_distill?: string
```
A compression prompt. When present, the raw tool output is processed by the distill model using this prompt before being written into context. The LLM sees only the distilled result. If absent, the tool result passes through unchanged.

```
_distill_on_error?: false | true | string
```
Controls whether distillation applies when the tool returns an error. Default is `false`. When `true`, the `_distill` prompt is used on the error output. When a string, that string is used as the distill prompt for the error specifically.

Both fields are stripped from the arguments before the tool executes. The tool implementation never receives them.

### New model role

A `distill` model role is added alongside `smol`, `commit`, `task`, etc. This role should be assigned a fast, low-cost model — distill calls are frequent, synchronous with tool execution, and their latency adds directly to tool round-trip time. The distill model does not need reasoning capability; it needs instruction-following and compression fidelity.

### New settings

| Key | Type | Default | Description |
|---|---|---|---|
| `distill.enabled` | `boolean` | `false` | Master switch. When false, `_distill` fields are not injected and no distill calls are made. |
| `distill.display` | `"raw" \| "distilled" \| "both"` | `"distilled"` | Controls what the human sees in the TUI. Does not affect what the LLM sees. |
| `distill.templates` | `string[]` | `[]` | User-defined example prompts shown in the system prompt. Teaches the LLM effective distill patterns. |
| `distill.errorPrompt` | `string` | `"Summarize this error: what failed, why, and any relevant context."` | Fallback prompt used when `_distill_on_error: true` but `_distill` is absent. |
| `distill.minLength` | `number` | `0` | Minimum raw output character count before distillation is applied. Outputs shorter than this threshold pass through unchanged even if `_distill` is set. Prevents distill overhead on small outputs that would not meaningfully reduce context size. |

### System prompt addition

When `distill.enabled` is true, the system prompt gains a conditional section that explains the fields and provides the configured templates. This section is omitted entirely when distillation is disabled, so there is zero prompt overhead in the default configuration.

The section teaches by example, not by rule. Templates show the LLM what effective distill prompts look like for common tools. The LLM is free to construct its own prompts for cases not covered by templates.

### UI display modes

The `distill.display` setting controls the TUI only. The LLM context is always the distilled version when `_distill` is active.

- **`"distilled"`** (default): The TUI shows the distilled result with a `[distilled]` indicator. Cleanest experience; hides verbosity from both LLM and human.
- **`"raw"`**: The TUI shows the original raw output. Useful when debugging whether a distill prompt is producing correct output. The LLM still receives the distilled version.
- **`"both"`**: The TUI shows the distilled result followed by the raw output below. Intended for authoring distill templates and debugging prompt quality.

Raw content for `"raw"` and `"both"` modes is carried on the `tool_execution_end` event stream entry as an optional `rawContent` field. It is never written into `ToolResultMessage` and never persisted in session history.

### Token usage tracking

Distill calls are made via `completeSimple()` and are not part of the main session's LLM turn. Their token cost does not appear in the session's usage accounting unless explicitly tracked.

The `tool_execution_end` event carries an optional `distillUsage` field containing the input and output token counts of the distill call. In this initial implementation, that metadata is emitted on the event stream for consumers that want it, but it is not yet accumulated into the session stats UI.

This accounting gap is explicit and intentional for the first implementation pass.

---

## Behavioral specification

### Happy path

1. LLM emits a tool call with `_distill: "extract exit code and any error lines"`.
2. Agent loop extracts `_distill` from arguments; tool receives clean args.
3. Tool executes normally; raw result is captured.
4. Raw result character count is checked against `distill.minLength`. If below threshold, distill is skipped and raw result is emitted unchanged.
5. Distill model is called with the raw result as user content and `_distill` as the compression prompt.
6. Distilled result replaces the raw result content.
7. `ToolResultMessage` is built with distilled content; raw content is emitted on the event only.
8. LLM receives distilled content on the next turn.

### Error path — `_distill_on_error: false` (default)

Tool returns an error. `_distill_on_error` is false (or absent). Distill is skipped. LLM receives the raw error output unchanged. This is the correct default — errors are usually short and require full context for the LLM to react correctly.

### Error path — `_distill_on_error: true`

Tool returns an error. `_distill_on_error` is true. The prompt used is `_distill` if present, otherwise `distill.errorPrompt`. If neither is set, the behavior is identical to `false` (skip distill, log a warning). Distilled error replaces raw error in context.

### Error path — `_distill_on_error: "string"`

Tool returns an error. The provided string is used as the distill prompt regardless of what `_distill` contains. Useful for tools that produce verbose errors (compiler output, stack traces) where a different compression strategy is appropriate for the error case.

### Distill model not configured

`distill.enabled` is true but no model is assigned to the `distill` role and no default is available. The distill pass is skipped with a warning logged. The raw result passes through. The session continues normally. This is a degraded-but-safe fallback.

### Tool interrupted or skipped

When the agent loop skips a tool call due to interrupt (`interruptState.triggered`), the distill pass does not run. The skipped result is emitted immediately without distillation.

### Concurrent tool calls

The agent loop already executes concurrent tool calls (shared concurrency). Each distill call is serial within its own `runTool()` invocation but independent from other concurrent tool executions. Multiple distill calls may run simultaneously. This is desirable and requires no special handling.

### `_distill` present but output below `minLength`

The distill pass is skipped silently. The raw result is used. No warning is emitted — this is the expected outcome of the threshold guard. If `distill.display` is `"both"`, there is no raw/distilled split to show; the result renders normally.

---

## Invariants — what must not change

- `ToolResultMessage.content` always contains what the LLM sees. When distill runs, this is the distilled content. When distill does not run, this is the raw content. There is no third state.
- `ToolResultMessage` in `packages/ai/src/types.ts` gains no new fields. Raw content and distill usage are event-stream concerns, not message-history concerns.
- Tool implementations (`tool.execute()`) receive no knowledge of `_distill`. The fields are stripped before execution. Tools are not responsible for distillation.
- MCP tools require zero changes. They are `AgentTool` instances and pass through `runTool()` identically to native tools.
- When `distill.enabled` is false, the system behaves identically to before this feature existed. No schema overhead, no prompt overhead, no conditional branches in the hot path.
- Errors with `_distill_on_error: false` (default) always pass raw to the LLM. Distilling errors by default would make it harder for the LLM to understand and react to failures.
- The distill call is always synchronous with tool execution. The result is committed to context only after distillation completes. There is no async patch-after-commit design.

---

## Edge cases

| Scenario | Expected behavior |
|---|---|
| `_distill` is an empty string | Treated as absent; distill skipped; raw result used |
| `_distill` is present, tool returns empty output | Distill called with empty content; model likely returns empty or minimal output; no special handling needed |
| Distill model call fails (network error, timeout) | Raw result is used; error logged; session continues; no propagation to main session |
| `_distill_on_error: true` with no `_distill` and no `distill.errorPrompt` configured | Distill skipped; raw error used; warning logged |
| Distilled output is longer than raw output | Used as-is; no re-distill; the model made a poor choice; this is not an error condition |
| Image content in tool result | Distill applies only to text content; image content passes through unchanged |
| Tool result is entirely image content (no text) | Distill skipped; result passes through unchanged |
| `distill.minLength` set, output just below threshold | Distill skipped; no indicator shown; renders as normal result |
| Session resumed from disk | Raw content is not persisted; on resume, `distill.display: "raw"` and `"both"` show only distilled (raw is gone); this is documented behavior |

---

## Testing strategy

### Contract being tested

The core contract: when `_distill` is set, the `ToolResultMessage.content` written to context is the distilled output, not the raw output. Everything else (MCP compatibility, display modes, threshold guard) is behavioral extension of this core contract.

### Unit tests — `packages/agent`

**Distill prompt resolution**
- Given a tool result with `_distill` set, the distill model is called with the correct prompt and raw content.
- Given `_distill_on_error: true` and an error result with `_distill` set, the distill model is called with `_distill`.
- Given `_distill_on_error: true` and an error result without `_distill`, the distill model is called with `distill.errorPrompt`.
- Given `_distill_on_error: false` (default) and an error result, the distill model is not called.
- Given `_distill_on_error: "custom"` and an error result, the distill model is called with `"custom"`.

**Threshold guard**
- Given `distill.minLength: 100` and a raw output of 50 characters with `_distill` set, distill is skipped and raw content is used.
- Given `distill.minLength: 100` and a raw output of 101 characters, distill runs.

**Schema injection**
- When `distill.enabled` is true, `_distill` and `_distill_on_error` appear in the schema of every tool passed to the LLM.
- When `distill.enabled` is false, neither field appears in any schema.
- Both fields are absent from the arguments received by `tool.execute()` regardless of what the LLM sent.

**Distill model failure**
- When the distill model call throws, the raw result is used and no error propagates to the main session.

**Empty and degenerate inputs**
- `_distill: ""` → treated as absent.
- Result with only image content → distill skipped.
- Result with empty text content → distill called; result used as-is.

### Integration tests — `packages/coding-agent`

**End-to-end with mock distill model**
- A tool call with `_distill` set produces a `ToolResultMessage` whose `content` matches the mock distill model's output, not the tool's raw output.
- The `tool_execution_end` event carries `rawContent` equal to the tool's raw output.
- A tool call without `_distill` produces a `ToolResultMessage` whose `content` equals the raw output and no `rawContent` on the event.

**Settings wire-through**
- `distill.enabled: false` → no `_distill` in schemas, no distill calls made.
- `distill.enabled: true`, `distill.minLength: 500` → outputs below 500 chars pass through unchanged.

### What is explicitly not tested

- That a specific distill model produces better output than another — this is a model quality concern, not a platform contract.
- That the LLM chooses to use `_distill` at all — this is a prompt engineering concern, not a testable platform behavior.
- Display mode rendering pixel/character accuracy — covered by existing TUI snapshot tests if any; otherwise manual verification.

---

## Deliverables

1. **This document** — the authoritative specification for the feature.
2. **`packages/agent` changes** — runtime distill pass, schema injection, event extensions.
3. **`packages/coding-agent` config changes** — model role, settings schema, system prompt section.
4. **`packages/coding-agent` wiring** — sdk.ts wire-through, system-prompt.ts data passing.
5. **`packages/coding-agent` UI changes** — display mode support in tool-execution.ts.
6. **Unit tests** — covering the contracts listed above.
7. **CHANGELOG entries** — in `packages/agent/CHANGELOG.md` and `packages/coding-agent/CHANGELOG.md`.

---

## Build plan

All phases are sequential. Each phase must pass `bun check:ts` before the next begins.

### Phase 1 — Agent runtime types

**Files:** `packages/agent/src/types.ts`

Add `DistillConfig` interface and `distill?: DistillConfig` to `AgentLoopConfig`. Add optional `rawContent` and `distillUsage` fields to the `tool_execution_end` AgentEvent entry. No logic yet.

**Done when:** `bun check:ts` passes. No behavioral change.

### Phase 2 — Schema injection and extraction

**Files:** `packages/agent/src/agent-loop.ts`

Extend `injectIntentIntoSchema()` (or create a parallel `injectDistillIntoSchema()`) to inject `_distill` and `_distill_on_error` when `distillConfig` is present. Extend `extractIntent()` pattern to also extract both distill fields. Strip them from args before tool execution. No distill call yet — just the field handling.

**Done when:** `_distill` and `_distill_on_error` are absent from args received by tools when injected by the LLM. `bun check:ts` passes.

### Phase 3 — Distill pass in `runTool()`

**Files:** `packages/agent/src/agent-loop.ts`

Implement the distill pass between `result = await tool.execute()` and `emitToolResult()`. Resolve the correct distill prompt based on `isError` and the three `_distill_on_error` states. Apply `minLength` threshold. Call `completeSimple()` with the distill model. Replace `result.content` with distilled content. Emit `rawContent` on `tool_execution_end` event. Handle distill model failure (log, fall back to raw). Log distill usage via `logger.debug()`.

**Done when:** Unit tests for distill prompt resolution and threshold guard pass. `bun check:ts` passes.

### Phase 4 — Model role and settings

**Files:** `packages/coding-agent/src/config/model-registry.ts`, `packages/coding-agent/src/config/settings-schema.ts`

Add `"distill"` to `MODEL_ROLES` and `MODEL_ROLE_IDS`. Add all `distill.*` settings to the schema with correct types, defaults, and display metadata.

**Done when:** `bun check:ts` passes. Settings are accessible via `settings.get("distill.enabled")` etc.

### Phase 5 — Wiring and system prompt

**Files:** `packages/coding-agent/src/sdk.ts`, `packages/coding-agent/src/system-prompt.ts`, `packages/coding-agent/src/prompts/system/system-prompt.md`

Wire `distill.*` settings into `AgentLoopConfig.distill` in sdk.ts. Pass `distillEnabled` and `distillTemplates` into `buildSystemPromptData()`. Add the conditional `{{#if distillEnabled}}` section to `system-prompt.md` with the instruction text and template loop.

**Done when:** With `distill.enabled: true`, the system prompt contains the distill section. With `distill.enabled: false`, it does not. `bun check:ts` passes.

### Phase 6 — UI display modes

**Files:** `packages/coding-agent/src/modes/components/tool-execution.ts`

Add `#rawResult?` field to `ToolExecutionComponent`. Update `updateResult()` to accept and store raw content from the event. Update `#formatToolExecution()` to branch on `distill.display` setting. Render `[distilled]` indicator when applicable. Render both distilled and raw output in sequence in `"both"` mode.

**Done when:** All three display modes render correctly for tool calls with and without distillation. `bun check:ts` passes.

### Phase 7 — Tests

**Files:** `packages/agent/src/__tests__/distill.test.ts`, `packages/coding-agent/src/__tests__/distill-integration.test.ts`

Implement the unit and integration tests described in the testing strategy section. No new tests for display mode rendering (manual verification only for this PR).

**Done when:** All tests pass. No existing tests regress.

### Phase 8 — Changelog and cleanup

**Files:** `packages/agent/CHANGELOG.md`, `packages/coding-agent/CHANGELOG.md`

Add entries under `[Unreleased]` in both packages.

**Done when:** Entries are accurate and reflect the actual changes made.

---

## Future work (out of scope for this PR)

- **Event-based distill usage accumulation:** Replace `logger.debug()` logging with a `distillUsage` counter in session stats, surfaced via the stats view.
- **Per-tool static distill config:** Operator-defined default distill prompts per tool name, used when the LLM omits `_distill`. Hybrid fallback behavior.
- **Streaming distill:** For very large tool outputs, stream the raw result into the distill model rather than buffering the full output first.
- **Distill quality feedback:** A mechanism for the LLM to signal that a distilled result was insufficient and request the raw output retroactively.
