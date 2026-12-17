/**
 * Runs the sandboxes' commands, in a small process of its own that the swarm starts.
 *
 * Here a sandbox is a directory on this machine and its commands are child processes. Started by the swarm itself,
 * each would fork the swarm's whole memory (gigabytes, with hundreds of agents), which takes tens of milliseconds of
 * its only thread; this process forks in a millisecond or two. The sandboxes share this machine's cores, so it runs as
 * many commands at once as there are cores, and the rest in the order they came: hundreds started at once would each
 * finish only when all do. On Modal a command runs in the agent's own sandbox.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';

export type RunRequest = { id: number; command: string; cwd: string } | { id: number; kill: true };
export type RunResult = { id: number; code: number; output: string } | { id: number; error: string };

const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, NO_COLOR: '1' };
const SLOTS = availableParallelism();
const queued: Extract<RunRequest, { command: string }>[] = [];
const running = new Map<number, ChildProcess>();
const reply = (result: RunResult) => process.send?.(result);

function start(request: Extract<RunRequest, { command: string }>) {
  const child = spawn('sh', ['-c', request.command], { cwd: request.cwd, env });
  running.set(request.id, child);
  let output = '';
  const collect = (data: Buffer) => (output = (output + data).slice(-4000));
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const done = (result: RunResult) => {
    running.delete(request.id);
    reply(result);
    next();
  };
  child.on('error', (error) => done({ id: request.id, error: error.message }));
  child.on('close', (code) => done({ id: request.id, code: code ?? 1, output }));
}

function next() {
  while (running.size < SLOTS && queued.length > 0) start(queued.shift()!);
}

process.on('message', (request: RunRequest) => {
  if ('kill' in request) {
    // A command stopped with its turn: dropped if it waits, killed if it runs.
    const waiting = queued.findIndex((q) => q.id === request.id);
    if (waiting !== -1) queued.splice(waiting, 1);
    running.get(request.id)?.kill('SIGKILL');
    return;
  }
  queued.push(request);
  next();
});

// The swarm is gone (stopped, or killed): so are its commands.
process.on('disconnect', () => {
  for (const child of running.values()) child.kill('SIGKILL');
  process.exit(0);
});
