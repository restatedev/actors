# Known limits

Each item below describes a current limitation of running agents on actors and what to do about it today. Rule and
assumption ids in parentheses state an item exactly; the specification's
[known limits](../semantics.md#7-known-limits-and-open-decisions) section names the alternative under consideration
for the limits that have one.

## Across the frameworks

- **Cancelling an invocation suspended in a turn does not cancel the call it was suspended on** (S-24, C-7). In both pi
  and LangGraph, the turn ends cancelled while the tool's `ctx.rpc` call runs to completion. Today: if the callee must
  stop with the turn, await its call inside `ctx.working`. Calls awaited while the attempt is kept alive are cancelled
  with the turn (C-6), at the cost of holding the process while waiting.
- **Cancelling an invocation during retry backoff takes effect only when the retry is due** (A-13, C-8). Today: keep
  Restate's retry delays short.
- **A failed model request ends the turn in pi, and in LangGraph only on a model refusal or terminal error** (T-15,
  T-24). pi retries inside the attempt under `settings.retry` and then ends the turn on any model error. LangGraph's
  `ask` ends the turn immediately on a model refusal (an HTTP 4xx status other than 408, 409, 425, and 429),
  LangChain's `ContextOverflowError`, or LangGraph's `GraphRecursionError`, `InvalidUpdateError`, or `EmptyInputError`
  (naming only the error or status), and leaves every other failure (a 5xx, a 429, a network error, or a tool's or
  node's own 4xx) to Restate's retries. Today, in LangGraph: to end the turn on another error, catch it around `ask`
  and throw a `TerminalError` (`ask` passes an existing `TerminalError` through unchanged). Otherwise Restate retries
  according to its retry policy, with no limit set by this package.
- **Slow tool work in pi and LangGraph requires `ctx.working`** (U-1, U-4). In pi and LangGraph, `ask` keeps each model
  request alive, not the tool body, so slow local tool work outside `ctx.working` gets the attempt restarted after
  Restate's inactivity timeout. Today: wrap a tool's slow local work in `ctx.working`
  ([tools](tools.md#what-the-integration-keeps-alive)).
- **A tool's calls and commits appear beside its span, not under it** (T-39, T-40, T-47). Framework telemetry,
  callbacks, and hooks open the spans without running the tool body inside them, so Restate's UI renders a tool's calls
  and commits alongside the `tool` span. Today: wrap work inside the tool in `ctx.span` to nest its actions under a
  span.
- **A view that reads history fails once it outlives the handlers' second checkpoint** (S-6, T-49). A view reads the
  database as of its start; once the handlers have checkpointed twice since, its next read fails ("is gone") and Restate
  retries the view. A view that boots OpenCode takes longer than one that reads pi or LangGraph, so it is the more
  exposed. Today: keep a history view to reading and returning.

## pi

- **During a tool call, `messages` gives the call a placeholder result** (T-49). pi closes a tool call that has no
  result yet with "Tool result unavailable: history ends before this call completed." as it reads; nothing stores it.
  `transcript` shows the call without it. Today: treat that text as "still running".
- **A run left by a killed invocation, or by a cancellation `ask` did not observe, finishes on the next message**
  (T-12, C-7, C-8). If an invocation is killed mid-turn in Restate and never retried, pi finishes that left run when
  the next message is submitted, re-running any `replay: 'safe'` tool call under the same call id in the new
  invocation. If that resumed run fails on a model error, `ask` still answers the new message and leaves the earlier
  message unanswered in the conversation because `ask` sets `afterFailedRun: 'continue'` unless overridden in
  `settings`. A turn is also left, and finished the same way, when it is cancelled while suspended on a tool's call or
  between attempts and the handler runs a `ctx.rpc` or signal read before `ask`. That earlier wait rejects with the
  cancellation, `ask` never runs in that attempt and pi records no abort, so the next message's `ask` finishes the
  cancelled run first (`ctx.db` calls before `ask` never fail on cancellation, so `ask` still runs). Today: build tool
  idempotency keys from `${ctx.key}:${callId}` rather than `ctx.invocation.id`, so a rerun `replay: 'safe'` tool
  reaches one callee invocation. If a turn cancelled while suspended must not finish on the next message, call `ask`
  before any `ctx.rpc` or signal read in the handler.
- **A randomly generated request id turns a retry into a second turn** (T-3). The retry does not find the earlier
  submission, so it keeps the earlier run and submits the message a second time, running any tool calls in both turns.
  Today: use a request id that is identical across attempts (the default `ctx.invocation.id`, or an id derived from it
  or the input).
- **Two concurrent `ask` calls on a key are not supported** (T-3). Each `ask` opens its own Harness on the key's
  database, and pi does not support two writing Harnesses on one storage at once. Today: `await` each `ask` before
  calling the next.
- **A model request cut off four times is never answered** (T-13). pi counts cut-offs (crashes or attempt shutdowns)
  together with model errors under one retry policy, `settings.retry` (3 retries by default). The fourth failure of
  either kind ends the turn with a `TerminalError` that Restate does not retry; `restartLimit: Infinity` does not alter
  this count. Today: `ask` forwards `settings.retry` to pi unchanged, so raising `maxRetries` allows more cut-offs as
  well as more model retries.
- **Background compaction is aborted when `ask` closes the Harness.** When a conversation's context passes
  `contextWindow - reserveTokens - backgroundTokens`, pi starts a background summarization request to the model. When
  `ask` finishes and closes the Harness, any unfinished background compaction is aborted and restarted on the next turn
  until the context passes `contextWindow - reserveTokens`, where pi compacts synchronously inside the turn. Today: set
  `settings: { compaction: { backgroundTokens: 0 } }` to compact only inside the turn.
- **A conversation keeps the agent configuration it was created with** (A-46). The `agent` option applies only when a
  key's first `ask` creates the conversation; deploying a new model or instructions does not update keys that have
  already chatted. Today: open a session with `await using session = await agent.open(ctx)` and call `configure` on
  `await session.root()` ([pi](../integrations/pi.md#the-agent-of-a-conversation)).

## LangGraph

- **A thread's storage grows with the full state of every step.** Like `@langchain/langgraph-checkpoint-sqlite`,
  `SqlCheckpointSaver` retains every checkpoint with its complete state, so storage grows with thread length. Today:
  call `agent.deleteThread(ctx, threadId?)` (or `new SqlCheckpointSaver(ctx.db).deleteThread(threadId)`) when a thread
  is no longer needed.
- **A graph that removes the request's human message asks it again on retry** (T-21). `ask` detects a retry by looking
  for a message whose id matches the request id. Today: keep that message in the graph state throughout the run.
- **A randomly generated request id turns a retry into a second turn** (T-3, T-21). The retry does not find the first
  message, so it appends an error answer for any open tool calls from the cut-off run and inserts the message again,
  running tool calls in both turns. Today: use a request id that stays constant across attempts.
- **Querying an unfinished turn's request id after a later message returns a non-answer** (T-21). Calling `ask` with
  the request id of a turn that was cancelled or left by an invocation never retried, after another message has been
  added, returns the last message before that later message: either the user message itself (if stopped during a
  model request) or the synthetic error answer to its open tool call. Today: when such an id may come back, read the
  thread with `agent.messages(ctx)` (or `messages(ctx)`) and
  check for an AI reply after the request message.
- **A node that appends a `HumanMessage` is mistaken for the end of the turn** (T-21). Because `ask` delimits turns by
  human messages, a graph that appends a `HumanMessage` mid-run and crashes after it will not resume on retry; `ask`
  returns the last message before that node's `HumanMessage` (or the request itself if nothing came between). Today:
  use another message type in graph nodes, or resume such runs directly with `invoke(null, config)`.
- **A callback handler in LangChain's background queue can see another invocation's `restate.ctx`** (A-24). Unless a
  handler sets `awaitHandlers = true`, LangChain runs its callbacks one at a time in a process-wide queue, each in the
  async context of the callback before it. Tools and graph nodes are not affected. Today: set `awaitHandlers = true`
  on a callback handler that reads `restate.ctx`.
- **Two concurrent `ask` calls on one thread run in parallel** (T-3). `ask` does not queue calls inside an attempt: two
  concurrent calls read the same checkpoint and run the graph twice, just like two concurrent `invoke` calls on any
  host. Today: `await` each `ask` before starting the next.
- **Open tool calls from a left turn are marked cancelled even if their effect succeeded** (T-26). When an invocation
  is cancelled or killed during a tool call, the next message prepends an error answer ("This tool call was
  cancelled before it finished.") regardless of what the tool had done. Today: let Restate retry the invocation
  rather than kill it, and when you must kill it, check the callee's state.
- **Open tool calls before the last message receive their error answer at the end of the thread** (T-26). If an open
  tool call precedes the thread's last message, the synthetic error answer is placed after that last message rather
  than immediately after the tool call. Today: no workaround is needed.
- **A second `ctx.rpc` made by a tool or node after a cancellation still issues** (S-19, C-5).
  When no call is pending at cancellation, the first `ctx.rpc` rejects before issuing. However, a tool or node that
  caught `CancelledError` (or ran after a pending call took it) and makes a second `ctx.rpc` will issue that call and
  leave the callee running after the turn ends cancelled (per runtime rule S-19). Today: check `config.signal?.aborted`
  before making a call that must not run after cancellation.

## OpenCode

- **A key keeps the `model` and `agent` from its first turn.** `options.model` and `options.agent` are applied when
  `ses_main` is created on a key's first `ask`; deploying or calling `ask` later with different values does not update
  existing keys.
- **A cut-off tool call is not re-run directly; the model decides whether to call it again** (T-41, U-9, U-10, A-56).
  OpenCode keeps model steps and tool runs alive, so tools do not suspend. After a crash, `SessionRestart` marks the
  cut-off call as interrupted, appends a synthetic restart notice, and makes one model request (`Tool.durable` and
  `Tool.idempotent` do not apply to direct calls). If the model calls the tool again, it emits a new call id, so tools
  must build idempotency keys from `ctx.invocation.id`, the tool name, and the explicit fields identifying the effect
  (with callee-side idempotency where needed). If the model does not retry the tool (observed with `gpt-6-sol` after a
  kill), it answers without knowing the tool's result even though the callee's effect already happened
  ([OpenCode](../integrations/opencode.md#tools)).
- **A refused turn's user message stays in the session unanswered** (T-42, A-55). When a model request is refused (such
  as HTTP 400) and `ask` rejects with `TerminalError("unanswered: failed")`, the user message remains in `ses_main`.
  Resending the same message shows the model both user messages (observed with `gpt-6-sol`: the model called `transfer`
  twice under the same idempotency key — producing one callee effect — and answered as if it had moved the money
  twice). Today: account for the earlier unanswered message when resending, or enforce callee-side idempotency and
  verify the result.
- **Model spans cover the entire step** (T-47). Because `session.step.streamed` carries no status and fires before
  mid-stream failures, each `model <provider>/<model id>` span closes on `session.step.ended`, `session.step.failed`,
  or `session.retry.scheduled`, overlapping its `tool` spans. Today: wrap a tool's work in `ctx.span` to nest its calls
  under a span.
- **Streamed text deltas are batched for about 100 ms** (C-12, C-14). Interrupting a turn mid-stream can lose the last
  ~100 ms of streamed text before it flushes to storage. Today: treat cancelled turns as unanswered.
- **A tool that ignores `signal` delays cancellation for OpenCode's ~5 s grace window** (C-13). OpenCode waits out its
  interrupt grace window before ending the turn, after which the invocation ends with `CancelledError` and the tool's
  promise continues running in the process. Today: pass `signal` to slow work inside tools.
- **A turn left by a killed invocation, or by a cancellation `ask` did not reach, resumes on the next message under the
  new invocation id** (T-48, C-7, C-8). If an invocation is killed mid-turn and never retried — or cancelled between
  attempts when an earlier `ctx.rpc` or signal read rejects before `ask` runs — the turn stays claimed in the
  `opencode` database. On the next invocation, `SessionRestart.sweep()` resumes that left turn before answering the new
  message, marking any cut-off tool call interrupted and asking the model again under the **new** invocation's
  `ctx.invocation.id`. If the model re-calls the tool, it runs under a new call id, and a key built from
  `ctx.invocation.id` (as in the examples) will not match the earlier invocation's key and will call the callee a
  second time (`ctx.db` calls before `ask` never fail on cancellation, so `ask` still runs and sees `cancelSignal`).
  Today: keep `ask` ahead of any `ctx.rpc` or signal read in the handler. For an effect that must happen at most once
  even if its invocation is killed, key it by a caller-supplied id independent of `ctx.invocation.id` or enforce
  idempotency at the callee.
- **Two concurrent `ask` calls (`Promise.all`) boot two hosts on one database** (T-3). Today: `await` each `ask` before
  starting the next.
- **OpenCode touches host credential and XDG paths even with discovery disabled** (T-46, A-54). Discovery of project,
  global, and system config, instructions, skills, and `auth.json` is off without `directory`, and `core/environment` is
  omitted from prompts, yet OpenCode 2.4.5 still probes `~/.aws/*` and `~/.config/gcloud/*` and creates empty XDG and
  temp directories (`~/.local/share/opencode`, `~/.config/opencode`, `~/.local/state/opencode`, `~/.cache/opencode`,
  `/tmp/opencode`). Today: run the service in a container or restricted environment if those paths must not be touched.
- **With `directory`, the shell tool reaches everything the endpoint's process reaches** (T-53). It runs commands as the
  endpoint's user with the endpoint's environment: other keys' directories, every file the process can read or write,
  and every environment variable, a model API key included. OpenCode also tells every key's model to prefer one
  temporary directory, the process's (`<os.tmpdir()>/opencode`). Today: run a coding agent in a container or a sandbox
  ([what the shell can reach](../integrations/opencode.md#what-the-shell-can-reach)).
- **A key's files are on one machine's disk; its conversation is in Restate** (T-50). An attempt on another machine,
  or after the disk is cleaned, finds the directory missing or empty while the conversation refers to its files. Today:
  keep each key's directory on a disk every attempt of the key reaches.
- **A key works only where its directory is configured now** (T-50, T-51). A key whose session was made elsewhere is
  moved to the configured directory before its turn; without `directory`, every built-in tool call fails. A process a
  command left in the background keeps running after the turn (T-52).

## Exactly

[Section 7 of the specification](../semantics.md#7-known-limits-and-open-decisions) lists every limit, including actor
runtime limits, with its governing rule and the alternative under consideration.
