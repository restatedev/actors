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
import { type ChildProcess, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, rename, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import type { RunRequest, RunResult } from './runner.ts';
import { trace } from './trace.ts';
import { runDir, safe } from './work.ts';

/** The run's shared files. */
export const volume = (run: string) => join(runDir(run), 'volume');

/** Where a run is deployed: here a folder the dashboard serves; on Modal, a web endpoint. */
export const site = (run: string) => join(runDir(run), 'site');

export interface Sandbox {
  readonly name: string;
  /** Runs a shell command in the sandbox; the output is cut to its last 4,000 characters. */
  exec(command: string, signal?: AbortSignal): Promise<{ code: number; output: string }>;
  write(path: string, content: string): Promise<void>;
  read(path: string): Promise<string>;
  /**
   * Copies the run's volume into the sandbox: all of it but the folders `except` names, then the files `plus` names
   * (those on the volume).
   */
  pull(except?: string[], plus?: string[]): Promise<void>;
  /** Copies files, or folders, of the sandbox to the run's volume. */
  push(paths: string[]): Promise<void>;
}

/** A path quoted for the shell. */
const quote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

/** The process that runs the sandboxes' commands ([`runner.ts`](./runner.ts)), started with the first command. */
let runner: ChildProcess | undefined;
let next = 0;
const waiting = new Map<
  number,
  { done: (result: { code: number; output: string }) => void; failed: (e: Error) => void }
>();

function execute(command: string, cwd: string, signal?: AbortSignal): Promise<{ code: number; output: string }> {
  signal?.throwIfAborted();
  if (runner === undefined) {
    const started = fork(new URL('./runner.ts', import.meta.url), { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    started.on('message', (result: RunResult) => {
      const w = waiting.get(result.id);
      waiting.delete(result.id);
      if ('error' in result) w?.failed(new Error(result.error));
      else w?.done({ code: result.code, output: result.output });
    });
    started.on('exit', () => {
      runner = undefined;
      for (const w of waiting.values()) w.failed(new Error('the command runner stopped'));
      waiting.clear();
    });
    runner = started;
  }
  const id = next++;
  const to = runner;
  return new Promise((done, failed) => {
    waiting.set(id, { done, failed });
    to.send({ id, command, cwd } satisfies RunRequest);
    signal?.addEventListener(
      'abort',
      () => {
        if (!waiting.delete(id)) return;
        to.send({ id, kill: true } satisfies RunRequest);
        failed(signal.reason);
      },
      { once: true },
    );
  });
}

/** The sandbox of the agent `agent` (an actor key) in run `run`: created the first time, found again after. */
export function sandboxFor(run: string, agent: string): Sandbox {
  const root = join(runDir(run), 'sandboxes', safe(agent));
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
  const sandbox: Sandbox = {
    name: agent,
    exec: (command, signal) => execute(command, root, signal),
    write: async (path, content) => {
      mkdirSync(dirname(inside(path)), { recursive: true });
      writeFileSync(inside(path), content);
    },
    read: async (path) => readFileSync(inside(path), 'utf8'),
    // One `cp` in the runner's process, off the swarm's thread, which hundreds of agents starting at once share. A
    // folder left out is never listed: at 1000 districts, `districts/` and `plots/` hold a thousand files each.
    pull: async (except = [], plus = []) => {
      if (!existsSync(shared)) return;
      const skip = [...except, '*.part'].join('|');
      const copies = plus.map((path) => {
        const [from, to] = [quote(join(shared, path)), quote(join(root, path))];
        return `if [ -f ${from} ]; then mkdir -p ${quote(dirname(join(root, path)))} && cp ${from} ${to}; fi`;
      });
      const command = [
        `cd ${quote(shared)} && set -- && for e in *; do case "$e" in ${skip}) ;; *) set -- "$@" "$e" ;; esac; done`,
        `cp -R "$@" ${quote(root)}/`,
        ...copies,
      ].join(' && ');
      const { code, output } = await execute(command, root);
      if (code !== 0) throw new Error(`the pull into ${agent} failed: ${output}`);
    },
    // Each file is copied beside its place and renamed into it: a sandbox pulling at that moment gets the old file or
    // the new one, never a missing or half-written one.
    push: async (paths) => {
      for (const path of paths) {
        if ((await stat(inside(path))).isDirectory()) {
          const files = await readdir(inside(path), { recursive: true, withFileTypes: true });
          await sandbox.push(files.filter((f) => f.isFile()).map((f) => relative(root, join(f.parentPath, f.name))));
          continue;
        }
        const to = join(shared, path);
        await mkdir(dirname(to), { recursive: true });
        const part = `${to}.${randomUUID()}.part`;
        await copyFile(inside(path), part);
        await rename(part, to);
      }
    },
  };
  return sandbox;
}
