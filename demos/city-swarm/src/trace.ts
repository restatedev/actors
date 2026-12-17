/**
 * The trace of a run: a line for each thing the dashboard counts or draws, appended by the agents to a file per run,
 * so that it outlives a killed process. An agent never reads it: it works from its database and its sandbox.
 *
 *   <time> attempt <agent key> <task>@<round> <invocation> <attempt>   an attempt of an agent's task starts
 *   <time> model   <agent key> start|done <request>                    a model request starts, or its reply comes
 *   <time> crash   <agent key> <retry after, ms>                        chaos crashed the agent's turn
 *   <time> sandbox <agent key>                                         a sandbox was made
 *   <time> place   <agent key> <index> <building> <x> <y>              a builder placed (or moved) a building
 *   <time> reject  <agent key> <x> <y>                                 an inspector sent back the building at x, y
 */
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { runDir } from './work.ts';

const fileOf = (run: string) => join(runDir(run), 'trace.log');

/** Each run's trace, open for appending: hundreds of agents write a line each a few times a second. */
const open = new Map<string, number>();

/** Appends a line to the trace of the run that `key` (an agent key, `<run>:<agent>`) belongs to. */
export function trace(kind: string, key: string, ...fields: (string | number)[]) {
  const run = key.slice(0, key.indexOf(':'));
  let fd = open.get(run);
  if (fd === undefined) {
    mkdirSync(runDir(run), { recursive: true });
    open.set(run, (fd = openSync(fileOf(run), 'a')));
  }
  writeSync(fd, `${[Date.now(), kind, key, ...fields].join(' ')}\n`);
}

/** A building placed, as `[building, x, y]`. */
export type Placement = [string, number, number];

/**
 * What a run's trace tells, read a piece at a time as the agents append to it. Agents are named by their key under
 * the run (`district:d17`), as the board names them.
 *
 * A model request is completed once its agent goes on to its next request: pi stores a reply before it goes on. So a
 * request sent again after a crash is either one cut off (its reply never stored) or a completed one sent again,
 * which pi's storage should make impossible: the dashboard counts both.
 */
export class Trace {
  readonly counters = { requests: 0, repeated: 0, repeatedCompleted: 0, retries: 0, sandboxes: 0, crashed: 0, back: 0 };
  /** Each agent's latest invocation and its attempt. */
  readonly latest = new Map<string, { id: string; attempt: number }>();
  /** The agents crashed and not retried yet, with when Restate retries each. */
  readonly down = new Map<string, number>();
  /** The agents back after a crash, with when, until they start their next task. */
  readonly back = new Map<string, number>();
  /** Each district's buildings, by index as its builder placed them, and the tiles its inspector sent back. */
  readonly sites = new Map<string, { placed: Placement[]; bad: Set<string> }>();

  private offset = 0;
  private rest = '';
  private invocations = new Map<string, Set<string>>();
  private sent = new Set<string>();
  private completed = new Set<string>();
  private replied = new Map<string, string>();

  private readonly run: string;

  constructor(run: string) {
    this.run = run;
  }

  /** How many tasks started in more than one invocation: always none, since the board starts each with one send. */
  startedTwice() {
    return [...this.invocations.values()].filter((s) => s.size > 1).length;
  }

  /** Reads the lines appended since the last read. */
  read() {
    const file = fileOf(this.run);
    const size = existsSync(file) ? statSync(file).size : 0;
    if (size <= this.offset) return;
    const chunk = Buffer.alloc(size - this.offset);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, chunk, 0, chunk.length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset = size;
    const lines = (this.rest + chunk.toString('utf8')).split('\n');
    this.rest = lines.pop()!;
    for (const line of lines) this.take(line);
  }

  private site(d: string) {
    let s = this.sites.get(d);
    if (s === undefined) this.sites.set(d, (s = { placed: [], bad: new Set() }));
    return s;
  }

  private take(line: string) {
    const [time, kind, full, ...f] = line.split(' ');
    if (full === undefined || !full.startsWith(`${this.run}:`)) return;
    const key = full.slice(this.run.length + 1);
    const c = this.counters;
    switch (kind) {
      case 'attempt': {
        const [task, invocation, attempt] = f as [string, string, string];
        if (this.down.delete(key)) (c.back++, this.back.set(key, Number(time)));
        else if (this.latest.get(key)?.id !== invocation) this.back.delete(key);
        const started = `${key} ${task}`;
        this.invocations.set(started, (this.invocations.get(started) ?? new Set()).add(invocation));
        this.latest.set(key, { id: invocation, attempt: Number(attempt) });
        if (Number(attempt) > 1) c.retries++;
        break;
      }
      case 'model': {
        const request = `${key} ${f[1]}`;
        if (f[0] === 'done') {
          this.replied.set(key, request);
          break;
        }
        // The agent's previous reply was stored: it went on to this request.
        const before = this.replied.get(key);
        if (before !== undefined && before !== request) this.completed.add(before);
        this.replied.delete(key);
        c.requests++;
        if (this.sent.has(request)) c.repeated++;
        if (this.completed.has(request)) c.repeatedCompleted++;
        this.sent.add(request);
        break;
      }
      case 'crash':
        c.crashed++;
        this.down.set(key, Number(time) + Number(f[0]));
        break;
      case 'sandbox':
        c.sandboxes++;
        break;
      case 'place': {
        // A building placed again has moved: its old tile is no longer sent back.
        const s = this.site(key.slice('district:'.length));
        const [index, building, x, y] = [Number(f[0]), f[1]!, Number(f[2]), Number(f[3])];
        const before = s.placed[index];
        if (before) s.bad.delete(`${before[1]},${before[2]}`);
        s.placed[index] = [building, x, y];
        break;
      }
      case 'reject':
        this.site(key.slice('inspect:'.length)).bad.add(`${f[0]},${f[1]}`);
        break;
    }
  }
}
