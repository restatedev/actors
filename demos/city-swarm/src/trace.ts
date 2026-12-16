/**
 * A log of what happened in a run, for the dashboard's counters: each model request as it starts and as it
 * completes, each attempt of an agent's task, each sandbox created. A file per run, so it outlives a killed process.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runDir } from './work.ts';

export const traceFile = (run: string) => join(runDir(run), 'trace.log');

/** Appends a line to the trace of the run that `key` (an actor key, `<run>:<agent>`) belongs to. */
export function trace(kind: string, key: string, ...fields: (string | number)[]) {
  const run = key.slice(0, key.indexOf(':'));
  mkdirSync(runDir(run), { recursive: true });
  appendFileSync(traceFile(run), `${[Date.now(), kind, key, ...fields].join(' ')}\n`);
}
