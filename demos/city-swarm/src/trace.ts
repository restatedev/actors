/**
 * A log of what happened in this process, for the dashboard's counters: each model request as it starts and as it
 * completes, each attempt of an agent's task, each sandbox created. A file, so it outlives a killed process.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TRACE = process.env.TRACE ?? fileURLToPath(new URL('../work/trace.log', import.meta.url));

mkdirSync(dirname(TRACE), { recursive: true });

export function trace(...fields: (string | number)[]) {
  appendFileSync(TRACE, `${[Date.now(), ...fields].join(' ')}\n`);
}
