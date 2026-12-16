/**
 * A sandbox per agent, named by its actor key: where the agent's commands run and its files live. A retried turn
 * finds the same sandbox by name, with the files the earlier attempt wrote.
 *
 * Here a sandbox is a directory on this machine. On Modal it becomes a Modal Sandbox named by the agent's key, and
 * the volume a Modal Volume: the `Sandbox` interface stays the same.
 *
 * The volume is what the agents share: each coder pushes the files of its task there, and every sandbox pulls it
 * when its agent starts a task, so a building is written and tested on top of the code of those it takes from.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trace } from './trace.ts';

export const WORK = process.env.WORK ?? fileURLToPath(new URL('../work/', import.meta.url));

const safe = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_');

/** The run's shared files. */
export const volume = (run: string) => join(WORK, safe(run), 'volume');

/** Where a run is deployed: here a folder the dashboard serves; on Modal, a web endpoint. */
export const site = (run: string) => join(WORK, safe(run), 'site');

export interface Sandbox {
  readonly name: string;
  /** Runs a shell command in the sandbox; the output is cut to its last 4,000 characters. */
  exec(command: string, signal?: AbortSignal): Promise<{ code: number; output: string }>;
  write(path: string, content: string): Promise<void>;
  read(path: string): Promise<string>;
  /** Copies the run's volume into the sandbox. */
  pull(): Promise<void>;
  /** Copies files of the sandbox to the run's volume. */
  push(paths: string[]): Promise<void>;
}

/** The sandbox of the agent `agent` (an actor key) in run `run`: created the first time, found again after. */
export function sandboxFor(run: string, agent: string): Sandbox {
  const root = join(WORK, safe(run), 'sandboxes', safe(agent));
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true });
    trace('sandbox', agent);
  }
  const inside = (path: string) => {
    const full = resolve(root, path);
    if (relative(root, full).startsWith('..')) throw new Error(`${path} is outside the sandbox`);
    return full;
  };
  const shared = volume(run);
  return {
    name: agent,
    exec: (command, signal) =>
      new Promise((done, failed) => {
        const child = spawn('sh', ['-c', command], {
          cwd: root,
          signal,
          env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, NO_COLOR: '1' },
        });
        let output = '';
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
        child.on('error', failed);
        child.on('close', (code) => done({ code: code ?? 1, output: output.slice(-4000) }));
      }),
    write: async (path, content) => {
      mkdirSync(dirname(inside(path)), { recursive: true });
      writeFileSync(inside(path), content);
    },
    read: async (path) => readFileSync(inside(path), 'utf8'),
    pull: async () => {
      if (existsSync(shared)) cpSync(shared, root, { recursive: true });
    },
    push: async (paths) => {
      for (const path of paths) {
        mkdirSync(dirname(join(shared, path)), { recursive: true });
        cpSync(inside(path), join(shared, path));
      }
    },
  };
}
