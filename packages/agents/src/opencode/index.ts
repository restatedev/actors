import { mkdir } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Bus } from '@opencode/core/bus';
import type { Session } from '@opencode/core/session';
import { SessionEvent } from '@opencode/core/session/event';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/actors';
import { database, runWithContext, unwrapContext, withSessionWrites } from '@restatedev/actors/internal';
import { Effect, Option, Queue, Stream } from 'effect';
import { type BootedHost, bootOpenCode } from './host.ts';
import { SpanTracker } from './spans.ts';
import type { TranscriptEntry } from '../transcript.ts';

export type { TranscriptEntry };

const DATABASE_NAME = 'opencode';
const SESSION_ID = 'ses_main' as Session.ID;
// Without `directory`: a neutral POSIX root. workerd sets EnvironmentHost.unavailableLayer so no host filesystem is
// read, and Session.create stores this path instead of the process's working directory.
const SESSION_DIRECTORY = '/';

export type OpenCodeMessage = SessionMessage.Info;

export interface OpenCodeOptions {
  /** OpenCode's config (`opencode.json`), inline. */
  config?: Record<string, unknown>;
  /** The session's model. */
  model?: { providerID: string; id: string };
  /** The session's agent. */
  agent?: string;
  /** OpenCode plugins (models, tools, agents). A function receives the invocation's `ctx`. */
  plugins?: Plugin.Plugin[] | ((ctx: restate.ActorContext) => Plugin.Plugin[]);
  /**
   * Fetch for OpenCode's HTTP requests (default `globalThis.fetch`). A provider on a WebSocket transport, which
   * OpenCode's OpenAI provider uses by default, does not go through it.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * The running key's directory, an absolute path on the machine the endpoint runs on, created if missing: OpenCode's
   * built-in tools (read, write, edit, grep, glob, shell) work there, and the key's session moves there if it was
   * elsewhere. Without it, every built-in tool call fails. The shell tool runs commands as the endpoint's user, with
   * the endpoint's environment.
   */
  directory?: (ctx: restate.ActorContext) => string;
}

export interface AskOptions {
  /** Message id (`msg_` + `requestId`). Default: `ctx.invocation.id`. */
  requestId?: string;
}

/** A scoped, Restate-wired OpenCode host (`await using session = await agent.open(ctx)`). */
export interface OpenCodeSession extends AsyncDisposable {
  /** OpenCode's native `Session.Interface` on the booted embedded host. */
  readonly session: Session.Interface;
  /** Run one retry-safe turn on `ses_main` and return the text of its final reply. */
  ask(message: string, options?: AskOptions): Promise<string>;
  /** Read `ses_main`'s stored messages oldest first without sweeping (`[]` before the first turn). */
  messages(): Promise<OpenCodeMessage[]>;
  /** Read `ses_main` as plain `{ role, text }` transcript rows without sweeping (`[]` before the first turn). */
  transcript(): Promise<TranscriptEntry[]>;
  /** Tear down the OpenCode host and close open spans / keep-alive scopes. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** An OpenCode agent configured once at module scope and used inside actor handlers. */
export interface OpenCodeAgent {
  /** Run one retry-safe OpenCode turn on `ses_main` and return the text of its final reply. */
  ask(ctx: restate.ActorContext, message: string, options?: AskOptions): Promise<string>;
  /** Boot a scoped, Restate-wired OpenCode host (`await using session = await agent.open(ctx)`). */
  open(ctx: restate.ActorContext): Promise<OpenCodeSession>;
  /** Read `ses_main`'s stored messages oldest first without sweeping (`[]` before the first turn), in a handler or a view. */
  messages(ctx: restate.ActorContext | restate.ViewContext): Promise<OpenCodeMessage[]>;
  /** Read `ses_main` as plain `{ role, text }` transcript rows without sweeping (`[]` before the first turn), in a handler or a view. */
  transcript(ctx: restate.ActorContext | restate.ViewContext): Promise<TranscriptEntry[]>;
}

const hasTag = (err: unknown, tag: string) =>
  typeof err === 'object' && err !== null && Reflect.get(err, '_tag') === tag;
const isNotFound = (err: unknown) => hasTag(err, 'Session.NotFoundError');
const isConflict = (err: unknown) =>
  hasTag(err, 'Session.InboxConflictError') || hasTag(err, 'Session.PromptConflictError');

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const aborted = Promise.withResolvers<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([promise.catch(() => undefined), aborted.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
}

/**
 * `Session.interrupt` returns false when nothing runs in this process (a retry that started cancelled).
 * End any claimed turn with OpenCode's own events and release its claim atomically so no later sweep resumes it.
 */
async function interruptClaimed(host: BootedHost, ended: { signal: AbortSignal }): Promise<void> {
  const suspended = await host.run(host.store.listSuspended(), ended);
  if (!suspended.includes(SESSION_ID)) return;
  const all = await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }), ended);
  const events: Bus.PublishInput[] = [];
  for (const m of all) {
    if (m.type !== 'assistant' || m.time.completed !== undefined) continue;
    for (const part of m.content) {
      if (part.type !== 'tool') continue;
      if (part.state.status !== 'streaming' && part.state.status !== 'running') continue;
      events.push([
        SessionEvent.Tool.Failed,
        {
          sessionID: SESSION_ID,
          assistantMessageID: m.id,
          id: part.id,
          error: { type: 'aborted', message: `Tool execution interrupted: ${part.name}` },
          executed: part.executed === true,
        },
      ]);
    }
    events.push([
      SessionEvent.Step.Failed,
      { sessionID: SESSION_ID, assistantMessageID: m.id, error: { type: 'aborted', message: 'Step interrupted' } },
    ]);
  }
  events.push([
    SessionEvent.Execution.Interrupted,
    { sessionID: SESSION_ID, reason: 'user' },
    { commit: (seq) => host.store.release(SESSION_ID, seq) },
  ]);
  await host.run(host.bus.publishAll(events as [Bus.PublishInput, ...Bus.PublishInput[]]), ended);
}

/** Read the answer for prompt `id` by position: up to the next user or idle message. */
function extractAnswer(all: readonly SessionMessage.Info[], id: string): string | undefined {
  const at = all.findIndex((m) => m.id === id);
  if (at < 0) return undefined;
  const after = all.slice(at + 1);
  const stop = after.findIndex((m) => m.type === 'user' || m.type === 'idle');
  if (stop < 0) return undefined;
  const boundary = after[stop]!;
  if (boundary.type === 'idle' && boundary.outcome !== 'succeeded') {
    throw new restate.TerminalError(`unanswered: ${boundary.outcome}`);
  }
  const reply = after.slice(0, stop).findLast((m): m is SessionMessage.Assistant => m.type === 'assistant');
  return reply ? reply.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') : '';
}

/** Create `ses_main`, or move it to `directory` if it is set and the session is elsewhere. */
function ensureSession(host: BootedHost, options: OpenCodeOptions, directory: string | undefined) {
  return host.session.get(SESSION_ID).pipe(
    Effect.flatMap((session) =>
      directory === undefined || session.location.directory === directory
        ? Effect.void
        : host.session.move({ sessionID: SESSION_ID, directory: directory as never }),
    ),
    Effect.catchIf(isNotFound, () =>
      host.session.create({
        id: SESSION_ID,
        location: { directory: (directory ?? SESSION_DIRECTORY) as never },
        ...(options.model && { model: options.model as never }),
        ...(options.agent && { agent: options.agent as never }),
      }),
    ),
    Effect.asVoid,
  );
}

/** Ensure `ses_main` at its directory, sweep cut-off turns, submit `id` unless stored, and wait for its answer. */
function turn(
  host: BootedHost,
  id: SessionMessage.ID,
  message: string,
  options: OpenCodeOptions,
  directory: string | undefined,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const done = yield* Queue.unbounded<void>();
      // Subscribe synchronously before sweeping/prompting so fast settlements cannot miss their bus wakeup.
      yield* host.bus
        .subscribe([
          SessionEvent.Execution.Succeeded,
          SessionEvent.Execution.Failed,
          SessionEvent.Execution.Interrupted,
        ])
        .pipe(
          Stream.filter((e) => e.data.sessionID === SESSION_ID),
          Stream.runForEach(() => Queue.offer(done, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      // Before the sweep, so that a resumed turn works in the configured directory too.
      yield* ensureSession(host, options, directory);
      yield* host.sweep;
      if ((yield* host.session.message({ sessionID: SESSION_ID, messageID: id })) === undefined) {
        yield* host.session
          .prompt({ sessionID: SESSION_ID, id, text: message, delivery: 'queue', resume: true })
          .pipe(Effect.catchIf(isConflict, () => Effect.void));
      }
      for (;;) {
        yield* host.session.wait(SESSION_ID);
        const answer = extractAnswer(yield* host.session.messages({ sessionID: SESSION_ID, order: 'asc' }), id);
        if (answer !== undefined) return answer;
        const active = yield* host.session.active;
        const inbox = yield* host.session.inbox(SESSION_ID);
        const suspended = yield* host.store.listSuspended();
        if (!active.has(SESSION_ID) && inbox.length === 0 && !suspended.includes(SESSION_ID)) {
          const retry = extractAnswer(yield* host.session.messages({ sessionID: SESSION_ID, order: 'asc' }), id);
          if (retry !== undefined) return retry;
          if (Option.isSome(yield* Queue.poll(done))) continue;
          if ((yield* host.session.active).has(SESSION_ID)) continue;
          throw new restate.TerminalError('unanswered: no active execution');
        }
        yield* Queue.take(done);
      }
    }),
  );
}

function toTranscript(session: readonly OpenCodeMessage[]): TranscriptEntry[] {
  const rows: TranscriptEntry[] = [];
  for (const message of session) {
    if (message.type === 'user') {
      rows.push({ role: 'user', text: message.text });
      continue;
    }
    if (message.type !== 'assistant') continue;
    let text = '';
    const toolNames: string[] = [];
    for (const part of message.content) {
      if (part.type === 'text') text += part.text;
      else if (part.type === 'tool') toolNames.push(part.name);
    }
    if (text !== '') {
      rows.push({ role: 'assistant', text });
    }
    for (const name of toolNames) {
      rows.push({ role: 'tool call', text: name });
    }
  }
  return rows;
}

/**
 * Read the session's stored messages oldest first without resuming any cut-off turn; `[]` if never written. In a
 * view, what booting OpenCode writes (its migrations) stays in the view's session and is never stored.
 */
export async function messages(
  ctx: restate.ActorContext | restate.ViewContext,
  options: Pick<OpenCodeOptions, 'config' | 'fetch'> = {},
): Promise<OpenCodeMessage[]> {
  const ocDb = database(ctx.db, DATABASE_NAME);
  const existing = await ocDb.get("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1");
  if (existing === undefined) return [];
  const host = await withSessionWrites(ocDb, (db) =>
    bootOpenCode(db, { config: options.config, fetch: options.fetch }),
  );
  try {
    return await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }));
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  } finally {
    await host.close().catch(() => undefined);
  }
}

/** Read the session as plain `{ role, text }` transcript rows without resuming any cut-off turn; `[]` if never written. */
export async function transcript(
  ctx: restate.ActorContext | restate.ViewContext,
  options: Pick<OpenCodeOptions, 'config' | 'fetch'> = {},
): Promise<TranscriptEntry[]> {
  return toTranscript(await messages(ctx, options));
}

/** Configure an OpenCode agent once at module scope for use in Restate actor handlers. */
export function opencode(options: OpenCodeOptions = {}): OpenCodeAgent {
  async function open(rawCtx: restate.ActorContext): Promise<OpenCodeSession> {
    const ctx = unwrapContext(rawCtx);
    const signal = ctx.invocation.cancelSignal;
    if (signal.aborted && !(signal.reason instanceof restate.CancelledError)) throw signal.reason;
    const ocDb = database(ctx.db, DATABASE_NAME);
    if (signal.aborted) {
      // Fresh-cancelled key with no OpenCode tables yet: nothing is claimed or queued to interrupt.
      const existing = await ocDb.get("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1");
      if (existing === undefined) throw signal.reason;
    }
    const plugins = typeof options.plugins === 'function' ? options.plugins(ctx) : (options.plugins ?? []);
    // An attempt that starts cancelled boots only to end a claimed turn: no tool runs, so it needs no directory.
    const configured = signal.aborted ? undefined : options.directory?.(ctx);
    if (configured !== undefined && !isAbsolute(configured)) {
      throw new restate.TerminalError(`directory must be an absolute path: ${configured}`);
    }
    const directory = configured && resolve(configured);
    if (directory !== undefined) await mkdir(directory, { recursive: true });
    const spans = new SpanTracker(ctx, signal);
    const host = await runWithContext(ctx, () =>
      bootOpenCode(ocDb, {
        config: options.config,
        plugins: [...plugins, spans.plugin()],
        fetch: options.fetch,
        signal,
        local: directory !== undefined,
      }),
    );

    let closed = false;
    let closingHost: Promise<void> | undefined;
    const closeHost = () => (closingHost ??= host.close().catch(() => undefined));

    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        if (!signal.aborted) {
          await closeHost();
        } else if (signal.reason instanceof restate.CancelledError) {
          await raceWithAbort(closeHost(), ctx.invocation.abortSignal);
        } else {
          void closeHost();
        }
      } finally {
        await spans.close();
      }
    };

    const askInSession = async (message: string, askOptions?: AskOptions): Promise<string> => {
      const id = `msg_${askOptions?.requestId ?? ctx.invocation.id}` as SessionMessage.ID;
      const stopped = Promise.withResolvers<never>();
      const onAbort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      let running: Promise<string> | undefined;
      try {
        if (signal.aborted) throw signal.reason;
        running = runWithContext(ctx, () => host.run(turn(host, id, message, options, directory), { signal }));
        running.catch(() => undefined);
        return await Promise.race([running, stopped.promise]);
      } catch (error) {
        if (!signal.aborted) throw error;
        if (signal.reason instanceof restate.CancelledError) {
          const endedSignal = ctx.invocation.abortSignal;
          const ended = { signal: endedSignal };
          // Wait for an in-flight turn() to finish any DB commit before interrupting/releasing claims.
          if (running !== undefined) {
            await raceWithAbort(
              running.catch(() => undefined),
              endedSignal,
            );
          }
          if (!endedSignal.aborted) {
            // Take this turn's queued prompt back first so an attempt end between steps can only leave an earlier turn
            // (which the next sweep handles), then interrupt a running turn or end a claimed one.
            try {
              await host.run(
                host.session.cancelInbox({ sessionID: SESSION_ID, inboxID: id }).pipe(
                  Effect.catchIf(
                    (err) => isNotFound(err) || hasTag(err, 'Session.InboxConflictError'),
                    () => Effect.void,
                  ),
                ),
                ended,
              );
              if (await host.run(host.session.interrupt(SESSION_ID), ended)) {
                await host.run(host.session.wait(SESSION_ID), ended);
              } else {
                await interruptClaimed(host, ended);
              }
            } catch {
              // Attempt ended while interrupting, or the session was already gone.
            }
          }
        } else {
          // Attempt ended: store nothing, close without waiting, reject at once.
          void closeHost();
        }
        throw signal.reason;
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const messagesInSession = async (): Promise<OpenCodeMessage[]> => {
      try {
        return await host.run(host.session.messages({ sessionID: SESSION_ID, order: 'asc' }));
      } catch (err) {
        if (isNotFound(err)) return [];
        throw err;
      }
    };

    return {
      session: host.session,
      ask: askInSession,
      messages: messagesInSession,
      transcript: async () => toTranscript(await messagesInSession()),
      close,
      [Symbol.asyncDispose]: close,
    };
  }

  return {
    open,
    async ask(ctx, message, askOptions) {
      await using session = await open(ctx);
      return await session.ask(message, askOptions);
    },
    messages: (ctx) => messages(ctx, options),
    transcript: (ctx) => transcript(ctx, options),
  };
}
