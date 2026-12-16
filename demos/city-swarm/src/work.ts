/** Where this machine keeps each run's files: `work/<run>/` holds its volume, its sandboxes, its site and its trace. */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORK = process.env.WORK ?? fileURLToPath(new URL('../work/', import.meta.url));

/** A run's folder. */
export const runDir = (run: string) => join(WORK, safe(run));

/** A name made safe for a folder: an actor key such as `city-1:build:mill` becomes `city-1_build_mill`. */
export const safe = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_');
