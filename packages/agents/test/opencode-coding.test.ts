// OpenCode's own built-in tools (read, write, edit, grep, glob, shell) on an actor, with the scripted model: as
// shipped (the workerd profile: no filesystem, no shell), and with `directory`, which gives a key's session a local
// directory to work in. Every file the tools touch is under a temporary directory, removed afterwards.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/actors';
import { database } from '@restatedev/actors/internal';
import { opencode } from '@restatedev/agents/opencode';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { actorOf, type Span, until } from './attempt.ts';
import { CONTINUE, MODEL, type Reply, script, scriptedFetch, scriptedPlugin, textOf } from './fakes/opencode.ts';

const coder = restate.actor({ name: 'opencode_coder', handlers: {} });

/** A stand-in for a model API key in the endpoint's environment: the tests look for this value only. */
const FAKE_KEY = 'sk-fake-marker-0f6c';
const hasRipgrep = spawnSync('rg', ['--version']).status === 0;
/** The tests read /proc; the one that plants global OpenCode files runs only in a container. */
const linux = process.platform === 'linux';
const inContainer = existsSync('/.dockerenv');
/** OpenCode's global data directory: the integration leaves OpenCode's XDG paths where they are. */
const DATA = join(homedir(), '.local/share/opencode');
const CONFIG = join(homedir(), '.config/opencode');

let root: string;
const strays: number[] = [];

beforeAll(() => {
  process.env.OC_CODING_FAKE_KEY = FAKE_KEY;
});
afterAll(() => {
  delete process.env.OC_CODING_FAKE_KEY;
});
beforeEach(() => {
  script.requests.length = 0;
  script.titles.length = 0;
  script.response = 'streams';
  script.lead = undefined;
  script.onRequest = undefined;
  root = mkdtempSync(join(tmpdir(), 'oc-coding-'));
});
afterEach(() => {
  for (const pid of strays.splice(0)) {
    if (!(pid > 1) || pid === process.pid || pid === process.ppid) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  rmSync(root, { recursive: true, force: true });
});

/** The model makes `calls` one after another, then answers `done`; returns what each call told it, in order. */
function steps(...calls: [string, Record<string, unknown>][]) {
  const results: string[] = [];
  let i = 0;
  script.reply = ({ prompt }): Reply => {
    const last = prompt.at(-1)!;
    if (last.role === 'tool') results.push(textOf(last));
    const next = calls[i++];
    return next ? { call: { id: `call_${i}`, name: next[0], input: next[1] } } : { text: 'done' };
  };
  return results;
}

function agentOf(
  options: {
    directory?: (ctx: restate.ActorContext) => string;
    config?: object;
    plugins?: Plugin.Plugin[];
    fetch?: typeof globalThis.fetch;
  } = {},
) {
  return opencode({
    config: { default_agent: 'build', ...options.config },
    model: MODEL,
    agent: 'build',
    fetch: options.fetch ?? scriptedFetch,
    plugins: [scriptedPlugin, ...(options.plugins ?? [])],
    directory: options.directory,
  });
}

/** A turn of `agent` on a fresh key, as invocation `inv1`. */
const turn = (agent: ReturnType<typeof agentOf>) =>
  actorOf(coder, async () => undefined).run('inv1', (ctx) => agent.ask(ctx, 'go')).result;

/** Every file and directory (ending in `/`) under `dir`. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  return entries.map((entry) => join(entry.parentPath, entry.name) + (entry.isDirectory() ? '/' : ''));
}

function plant(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A git repository with an AGENTS.md that ignores `workspaces/`, and a workspace in it. */
function nested() {
  const repo = join(root, 'repo');
  const ws = join(repo, 'workspaces', 'alice');
  mkdirSync(ws, { recursive: true });
  const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(repo, 'AGENTS.md'), 'REPO_AGENTS_MARKER');
  writeFileSync(join(repo, '.gitignore'), 'workspaces/\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  writeFileSync(join(ws, 'a.txt'), 'needle\n');
  return ws;
}

/** A process as /proc has it: a zombie or a missing entry is not alive. */
function proc(pid: number): { alive: boolean; ppid?: number; pgrp?: number } {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [state, ppid, pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { alive: state !== 'Z' && state !== 'X', ppid: Number(ppid), pgrp: Number(pgrp) };
  } catch {
    return { alive: false };
  }
}

/** The pid a command wrote to `path`, killed after the test if still alive. */
function pidIn(path: string): number {
  const pid = Number(readFileSync(path, 'utf8').trim());
  strays.push(pid);
  return pid;
}

/** A plugin, a promise that settles once OpenCode publishes `type` on its bus, and how many times it did. */
function watch(type: string) {
  const seen = Promise.withResolvers<void>();
  let count = 0;
  const plugin: Plugin.Plugin = {
    id: `test.watch.${type}`,
    async setup(host) {
      const stop = new AbortController();
      const stream = host.event.subscribe({ types: [type as never], signal: stop.signal });
      const loop = (async () => {
        try {
          for await (const _ of stream) {
            count++;
            seen.resolve();
          }
        } catch {
          // Aborted on teardown.
        }
      })();
      return async () => {
        stop.abort();
        await loop;
      };
    },
  };
  return { seen: seen.promise, plugin, count: () => count };
}

const settledWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((r) => setTimeout(() => r(false), ms)),
  ]);

const toolError = (type: string, message: string) => JSON.stringify({ error: { type, message }, content: [] });

describe.skipIf(!linux)('the built-in tools without `directory`', () => {
  it('[T-51] offers them; read, write, edit and shell fail without touching the machine, search is unavailable', async () => {
    const planted = join(root, 'planted.txt');
    writeFileSync(planted, 'PLANTED\n');
    const marker = join(root, 'shell-marker');
    const results = steps(
      ['read', { path: planted }],
      ['write', { path: join(root, 'new.txt'), content: 'NEW\n' }],
      ['edit', { path: planted, oldString: 'PLANTED', newString: 'EDITED' }],
      ['shell', { command: `touch ${marker}` }],
      ['grep', { pattern: 'PLANTED' }],
      ['glob', { pattern: '*.txt' }],
    );
    expect(await turn(agentOf())).toBe('done');

    expect(script.requests[0]!.tools).toEqual([
      'edit',
      'glob',
      'grep',
      'question',
      'read',
      'shell',
      'skill',
      'subagent',
      'webfetch',
      'websearch',
      'write',
      'execute',
    ]);
    expect(results).toEqual([
      toolError('tool.execution', `Unable to read ${planted}`),
      toolError('tool.execution', `Unable to write ${join(root, 'new.txt')}`),
      toolError('tool.execution', `Unable to edit ${planted}`),
      toolError('tool.execution', `Unable to execute command: touch ${marker}`),
      toolError('tool.execution', 'Search is not available on local yet.'),
      toolError('tool.execution', 'Search is not available on local yet.'),
    ]);
    expect(readFileSync(planted, 'utf8')).toBe('PLANTED\n');
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);
});

describe.skipIf(!linux)('the built-in tools with `directory`', () => {
  it('[T-50][T-46] writes, runs, edits and reads in the directory; the files stay there; the tools show as spans', async () => {
    const ws = join(root, 'ws');
    mkdirSync(ws);
    writeFileSync(join(ws, 'AGENTS.md'), 'WORKSPACE_AGENTS_MARKER');
    writeFileSync(join(root, 'AGENTS.md'), 'PARENT_AGENTS_MARKER');
    const before = files(`${DATA}/shell`);
    const results = steps(
      ['write', { path: 'notes.txt', content: 'alpha\n' }],
      ['shell', { command: 'cat notes.txt && pwd' }],
      ['edit', { path: 'notes.txt', oldString: 'alpha', newString: 'beta' }],
      ['read', { path: 'notes.txt' }],
    );
    const spans: Span[] = [];
    const agent = agentOf({ directory: () => ws });
    const answer = await actorOf(coder, async () => undefined).run('inv1', (ctx) => agent.ask(ctx, 'go'), { spans })
      .result;

    expect(answer).toBe('done');
    expect(results).toEqual([
      'Created file successfully: notes.txt',
      `alpha\n${ws}\n`,
      'Edited notes.txt (1 replacement)',
      'Read file notes.txt, lines 1-1\n1: beta',
    ]);
    expect(process.cwd()).not.toBe(ws);
    expect(files(ws).toSorted()).toEqual([join(ws, 'AGENTS.md'), join(ws, 'notes.txt')]);
    expect(readFileSync(join(ws, 'notes.txt'), 'utf8')).toBe('beta\n');
    expect(spans.map((s) => s.name).filter((n) => n.startsWith('tool '))).toEqual([
      'tool write',
      'tool shell',
      'tool edit',
      'tool read',
    ]);

    // The model is told its working directory, and the workspace's AGENTS.md (not a parent directory's).
    const system = script.requests[0]!.prompt.flatMap((m) => (m.role === 'system' ? [m.content] : [])).join('\n');
    expect(system).toContain(`Working directory: ${ws}`);
    expect(system).toContain(`Workspace root folder: ${ws}`);
    expect(system).toContain('Is directory a git repo: no');
    expect(system).toContain(`Platform: ${process.platform}`);
    expect(system).toContain(
      `Prefer ${realpathSync(join(tmpdir(), 'opencode'))} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
    );
    expect(system).toContain('WORKSPACE_AGENTS_MARKER');
    expect(system).not.toContain('PARENT_AGENTS_MARKER');

    // Outside the directory: the shell command's output, kept in OpenCode's global data directory.
    const outputs = files(`${DATA}/shell`).filter((p) => p.endsWith('.out') && !before.includes(p));
    expect(outputs.map((p) => readFileSync(p, 'utf8'))).toContain(`alpha\n${ws}\n`);
  }, 30_000);

  it.skipIf(hasRipgrep)(
    "search without ripgrep on PATH: OpenCode downloads rg through the integration's fetch (refused here), and grep and glob fail",
    async () => {
      const fetched: string[] = [];
      const fetch: typeof globalThis.fetch = (input, init) => {
        fetched.push(input instanceof Request ? input.url : String(input));
        return scriptedFetch(input, init);
      };
      const results = steps(['grep', { pattern: 'x' }], ['glob', { pattern: '*' }]);
      await turn(agentOf({ directory: () => join(root, 'ws'), fetch }));
      const error = toolError('unknown', 'ripgrep execution failed');
      expect(results).toEqual([error, error]);
      expect(fetched).toContainEqual(expect.stringMatching(/ripgrep/));
    },
    30_000,
  );

  it.skipIf(!hasRipgrep)(
    'search with ripgrep on PATH: grep and glob find in the directory',
    async () => {
      const ws = join(root, 'ws');
      mkdirSync(ws);
      writeFileSync(join(ws, 'a.txt'), 'needle here\n');
      writeFileSync(join(root, 'outside.txt'), 'needle outside\n');
      const results = steps(['grep', { pattern: 'needle' }], ['glob', { pattern: '*.txt' }]);
      await turn(agentOf({ directory: () => ws }));
      expect(results).toEqual([`Found 1 matches\n${ws}/a.txt:\n  Line 1: needle here\n`, `${ws}/a.txt`]);
    },
    30_000,
  );

  it('a git workspace: OpenCode keeps its snapshots in its global data directory, and leaves .git alone', async () => {
    const ws = join(root, 'ws');
    mkdirSync(ws);
    const git = (...args: string[]) => spawnSync('git', args, { cwd: ws, encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const gitBefore = files(join(ws, '.git'));
    const before = files(`${DATA}/snapshot`);
    steps(['write', { path: 'a.txt', content: 'a\n' }]);
    await turn(agentOf({ directory: () => ws }));

    const snapshots = files(`${DATA}/snapshot`).filter((p) => !before.includes(p));
    expect(snapshots).toContainEqual(expect.stringMatching(new RegExp(`^${DATA}/snapshot/[0-9a-f]+/[0-9a-f]+/HEAD$`)));
    expect(files(join(ws, '.git'))).toEqual(gitBefore);
    expect(git('status', '--porcelain').stdout).toBe('?? a.txt\n');
  }, 30_000);

  // Plants files in this machine's OpenCode config and data directories: in a container only, and not over any there.
  const own = [join(CONFIG, 'AGENTS.md'), join(CONFIG, 'skills'), join(DATA, 'auth.json')];
  it.skipIf(!inContainer || own.some((p) => existsSync(p)))(
    "[T-46] what reaches the model with `directory`: the workspace's CLAUDE.md; not its opencode.json, nor any skill, nor global instructions or auth.json",
    async () => {
      const ws = join(root, 'ws');
      const skill = (dir: string, id: string) =>
        plant(join(dir, id, 'SKILL.md'), `---\nname: ${id}\ndescription: ABOUT_${id}\n---\nBODY_OF_${id}\n`);
      plant(join(ws, 'CLAUDE.md'), 'WORKSPACE_CLAUDE_MARKER');
      plant(join(ws, 'extra.md'), 'WORKSPACE_CONFIG_MARKER');
      plant(join(ws, 'opencode.json'), JSON.stringify({ instructions: ['extra.md'] }));
      skill(join(ws, '.opencode/skills'), 'opencode-skill');
      skill(join(ws, '.claude/skills'), 'claude-skill');
      skill(join(ws, '.agents/skills'), 'agents-skill');
      plant(join(CONFIG, 'AGENTS.md'), 'GLOBAL_AGENTS_MARKER');
      skill(join(CONFIG, 'skills'), 'global-skill');
      plant(join(DATA, 'auth.json'), JSON.stringify({ openai: { type: 'api', key: 'AUTH_JSON_MARKER' } }));
      try {
        const ids = ['opencode-skill', 'claude-skill', 'agents-skill', 'global-skill'];
        const results = steps(...ids.map((id): [string, Record<string, unknown>] => ['skill', { id }]));
        const o = actorOf(coder, async () => undefined);
        await o.run('inv1', (ctx) => agentOf({ directory: () => ws }).ask(ctx, 'go')).result;
        const credentials = await o.run('read', (ctx) =>
          database(ctx.db, 'opencode').query<Record<string, unknown>>('SELECT * FROM credential'),
        ).result;

        const told = script.requests[0]!.prompt.map(textOf).join('\n');
        const markers = ['WORKSPACE_CLAUDE_MARKER', 'WORKSPACE_CONFIG_MARKER', 'GLOBAL_AGENTS_MARKER'];
        expect({
          told: Object.fromEntries(markers.map((m) => [m, told.includes(m)])),
          skillsListed: ids.some((id) => told.includes(`ABOUT_${id}`)),
          skills: results,
          authJson: JSON.stringify(credentials).includes('AUTH_JSON_MARKER'),
        }).toEqual({
          told: { WORKSPACE_CLAUDE_MARKER: true, WORKSPACE_CONFIG_MARKER: false, GLOBAL_AGENTS_MARKER: false },
          skillsListed: false,
          skills: ids.map((id) => toolError('tool.execution', `Unable to load skill ${id}`)),
          authJson: false,
        });
      } finally {
        rmSync(join(CONFIG, 'AGENTS.md'), { force: true });
        rmSync(join(CONFIG, 'skills'), { recursive: true, force: true });
        rmSync(join(DATA, 'auth.json'), { force: true });
      }
    },
    30_000,
  );

  it("[T-46] a workspace inside a git repository: the repository's AGENTS.md reaches the model, and its root as the workspace root", async () => {
    const ws = nested();
    const before = files(`${DATA}/snapshot`);
    const results = steps(['write', { path: 'b.txt', content: 'b\n' }]);
    await turn(agentOf({ directory: () => ws }));
    const told = script.requests[0]!.prompt.map(textOf).join('\n');
    expect({
      results,
      repoAgents: told.includes('REPO_AGENTS_MARKER'),
      root: told.includes(`Workspace root folder: ${join(root, 'repo')}`),
      git: told.includes('Is directory a git repo: yes'),
      snapshot: files(`${DATA}/snapshot`).some((p) => !before.includes(p)),
    }).toEqual({
      results: ['Created file successfully: b.txt'],
      repoAgents: true,
      root: true,
      git: true,
      snapshot: true,
    });
  }, 30_000);

  it.skipIf(!hasRipgrep)(
    'search in a workspace its git repository ignores: grep and glob still find its files',
    async () => {
      const ws = nested();
      const results = steps(['grep', { pattern: 'needle' }], ['glob', { pattern: '*.txt' }]);
      await turn(agentOf({ directory: () => ws }));
      expect(results).toEqual([`Found 1 matches\n${ws}/a.txt:\n  Line 1: needle\n`, `${ws}/a.txt`]);
    },
    30_000,
  );

  it('the question tool: nobody answers, so the turn waits until cancelled; a rule in `config` takes the tool away', async () => {
    const ws = join(root, 'ws');
    const ask = {
      questions: [
        { question: 'Which language?', header: 'Language', options: [{ label: 'Python', description: 'py' }] },
      ],
    };
    steps(['question', ask]);
    const run = actorOf(coder, async () => undefined).run('inv1', (ctx) =>
      agentOf({ directory: () => ws }).ask(ctx, 'go'),
    );
    await until(() => script.requests.length === 1, 'the model asked');
    expect(await settledWithin(run.result, 1_500)).toBe(false);
    expect(script.requests).toHaveLength(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);

    script.requests.length = 0;
    const results = steps(['question', ask]);
    const config = { permissions: [{ action: 'question', resource: '*', effect: 'deny' }] };
    expect(await turn(agentOf({ directory: () => ws, config }))).toBe('done');
    expect({ offered: script.requests[0]!.tools.includes('question'), told: results }).toEqual({
      offered: false,
      told: [
        toolError(
          'tool.execution',
          'No tool named "question" is currently available. Please use a tool from the available tool list.',
        ),
      ],
    });
  }, 30_000);

  it('permissions: the build agent asks before reading a .env file; nobody answers, so the turn waits until cancelled', async () => {
    const ws = join(root, 'ws');
    mkdirSync(ws);
    writeFileSync(join(ws, 'secret.env'), 'TOKEN=1\n');
    steps(['read', { path: 'secret.env' }]);
    const asked = watch('permission.asked');
    const run = actorOf(coder, async () => undefined).run('inv1', (ctx) =>
      agentOf({ directory: () => ws, plugins: [asked.plugin] }).ask(ctx, 'go'),
    );
    await asked.seen;
    expect(await settledWithin(run.result, 1_000)).toBe(false);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests).toHaveLength(1);
  }, 30_000);

  it('permissions: a rule in `config` settles it at once; the model is told the read is denied', async () => {
    const ws = join(root, 'ws');
    mkdirSync(ws);
    writeFileSync(join(ws, 'secret.env'), 'TOKEN=1\n');
    const results = steps(['read', { path: 'secret.env' }]);
    const config = { permissions: [{ action: 'read', resource: '*.env', effect: 'deny' }] };
    expect(await turn(agentOf({ directory: () => ws, config }))).toBe('done');
    expect(results).toEqual([toolError('permission.rejected', 'Permission denied: read')]);
  }, 30_000);

  it('[T-50] a key whose session was made without `directory` moves to the directory once it is set', async () => {
    const ws = join(root, 'ws');
    const o = actorOf(coder, async () => undefined);
    script.reply = () => ({ text: 'hi' });
    await o.run('inv1', (ctx) => agentOf().ask(ctx, 'hello')).result;
    const results = steps(['shell', { command: 'pwd' }]);
    await o.run('inv2', (ctx) => agentOf({ directory: () => ws }).ask(ctx, 'go')).result;
    expect(results).toEqual([`${ws}\n`]);
  }, 30_000);

  it('[T-50] a key whose directory changes moves with it; the files stay where they were written', async () => {
    const [first, second] = [join(root, 'first'), join(root, 'second')];
    const o = actorOf(coder, async () => undefined);
    steps(['write', { path: 'a.txt', content: 'a\n' }]);
    await o.run('inv1', (ctx) => agentOf({ directory: () => first }).ask(ctx, 'go')).result;
    const results = steps(['shell', { command: 'pwd; ls' }]);
    await o.run('inv2', (ctx) => agentOf({ directory: () => `${second}/` }).ask(ctx, 'go')).result;
    expect(results).toEqual([`${second}\n`]);
    expect(files(first)).toEqual([join(first, 'a.txt')]);
    // The model is told its new working directory.
    expect(script.requests.at(-2)!.prompt.map(textOf).join('\n')).toContain(`Working directory: ${second}`);
  }, 30_000);

  it('[T-51] the option removed again: the built-in tools fail, as without it', async () => {
    const ws = join(root, 'ws');
    const o = actorOf(coder, async () => undefined);
    steps(['write', { path: 'a.txt', content: 'a\n' }]);
    await o.run('inv1', (ctx) => agentOf({ directory: () => ws }).ask(ctx, 'go')).result;
    const results = steps(['write', { path: join(ws, 'b.txt'), content: 'b\n' }], ['shell', { command: 'pwd' }]);
    await o.run('inv2', (ctx) => agentOf().ask(ctx, 'go')).result;
    expect(results).toEqual([
      toolError('tool.execution', `Unable to write ${join(ws, 'b.txt')}`),
      toolError('tool.execution', 'Unable to execute command: pwd'),
    ]);
    expect(files(ws)).toEqual([join(ws, 'a.txt')]);
  }, 30_000);

  it('[T-50] a view reads a key with a directory, during a turn and after, without calling `directory`: nothing is created or moved', async () => {
    const ws = join(root, 'ws');
    let called = 0;
    const agent = agentOf({
      directory: () => {
        called++;
        return ws;
      },
    });
    steps(['shell', { command: 'touch started; sleep 1' }]);
    const o = actorOf(coder, async () => undefined);
    const running = o.run('inv1', (ctx) => agent.ask(ctx, 'go'));
    await until(() => existsSync(join(ws, 'started')), 'the command started', 10_000);

    expect(await o.read((view) => agent.transcript(view))).toEqual([
      { role: 'user', text: 'go' },
      { role: 'tool call', text: 'shell' },
    ]);
    expect(await running.result).toBe('done');
    const before = files(ws);
    expect(await o.read((view) => agent.transcript(view))).toEqual([
      { role: 'user', text: 'go' },
      { role: 'tool call', text: 'shell' },
      { role: 'assistant', text: 'done' },
    ]);
    expect((await o.read((view) => agent.messages(view))).length).toBeGreaterThan(0);

    expect(called).toBe(1);
    expect(files(ws)).toEqual(before);
    const stored = await o.run('check', (ctx) =>
      database(ctx.db, 'opencode').query<{ directory: string }>('SELECT directory FROM session_v2'),
    ).result;
    expect(stored).toEqual([{ directory: ws }]);
  }, 30_000);

  it('[T-50] a turn cut off without `directory` and resumed once it is set runs its tools in the directory', async () => {
    const ws = join(root, 'ws');
    const o = actorOf(coder, async () => undefined);
    const inModel = Promise.withResolvers<void>();
    script.response = 'waits';
    script.reply = (_request, signal) =>
      new Promise((_resolve, reject) => {
        inModel.resolve();
        signal?.addEventListener('abort', () => reject(new Error('killed')), { once: true });
      });
    const first = o.run('inv1', (ctx) => agentOf().ask(ctx, 'go'));
    await inModel.promise;
    first.kill();
    await first.result.catch(() => {});

    script.response = 'streams';
    const results = steps(['shell', { command: 'pwd' }]);
    expect(await o.run('inv1', (ctx) => agentOf({ directory: () => ws }).ask(ctx, 'go')).result).toBe('done');
    expect(results).toEqual([`${ws}\n`]);
  }, 30_000);

  it('[T-50] a directory that is a symbolic link: the turns work there, and the session moves on none of them', async () => {
    const real = join(root, 'real');
    const link = join(root, 'link');
    mkdirSync(real);
    symlinkSync(real, link);
    const moved = watch('session.moved');
    const agent = agentOf({ directory: () => link, plugins: [moved.plugin] });
    const o = actorOf(coder, async () => undefined);
    const results = steps(['write', { path: 'a.txt', content: 'a\n' }]);
    await o.run('inv1', (ctx) => agent.ask(ctx, 'go', { requestId: 'one' })).result;
    steps(['shell', { command: 'cat a.txt' }]);
    await o.run('inv2', (ctx) => agent.ask(ctx, 'go', { requestId: 'two' })).result;
    steps(['shell', { command: 'cat a.txt' }]);
    await o.run('inv3', (ctx) => agent.ask(ctx, 'go', { requestId: 'three' })).result;
    expect(results).toEqual(['Created file successfully: a.txt']);
    expect(readFileSync(join(real, 'a.txt'), 'utf8')).toBe('a\n');
    expect(moved.count()).toBe(0);
  }, 30_000);

  it('[T-50] an attempt that starts cancelled does not call `directory`: it ends the claimed turn and creates nothing', async () => {
    const ws = join(root, 'ws');
    const o = actorOf(coder, async () => undefined);
    const inModel = Promise.withResolvers<void>();
    script.response = 'waits';
    script.reply = (_request, signal) =>
      new Promise((_resolve, reject) => {
        inModel.resolve();
        signal?.addEventListener('abort', () => reject(new Error('killed')), { once: true });
      });
    const first = o.run('inv1', (ctx) => agentOf().ask(ctx, 'go'));
    await inModel.promise;
    first.kill();
    await first.result.catch(() => {});

    let called = 0;
    const refusing = () => {
      called++;
      throw new restate.TerminalError('no directory for this key');
    };
    const requests = script.requests.length;
    await expect(
      o.run('inv1', (ctx) => agentOf({ directory: refusing }).ask(ctx, 'go'), { cancelled: true }).result,
    ).rejects.toBeInstanceOf(restate.CancelledError);
    expect(called).toBe(0);
    expect(existsSync(ws)).toBe(false);

    // The claim was released: the next message is answered alone, with one model request.
    script.response = 'streams';
    script.reply = () => ({ text: 'hi' });
    expect(await o.run('inv2', (ctx) => agentOf().ask(ctx, 'hello')).result).toBe('hi');
    expect(script.requests.length).toBe(requests + 1);
  }, 30_000);

  it('[T-50] a relative directory, or a directory function that throws, fails the turn before the model is asked', async () => {
    script.reply = () => {
      throw new Error('the model must not be asked');
    };
    const o = actorOf(coder, async () => undefined);
    await expect(o.run('inv1', (ctx) => agentOf({ directory: () => 'ws' }).ask(ctx, 'go')).result).rejects.toThrow(
      new restate.TerminalError('directory must be an absolute path: ws'),
    );
    const refused = new restate.TerminalError('no directory for this key');
    const throwing = () => {
      throw refused;
    };
    await expect(o.run('inv2', (ctx) => agentOf({ directory: throwing }).ask(ctx, 'go')).result).rejects.toThrow(
      refused,
    );
    expect(script.requests).toHaveLength(0);
  }, 30_000);
});

describe.skipIf(!linux)('a coding turn on an actor', () => {
  // The shell's pid, and a child it waits for: does stopping the command reach both?
  const LONG = 'echo $$ > shell.pid; sleep 300 & echo $! > sleep.pid; wait';

  it('[T-52] cancelled while a shell command runs: the command and its child are killed before the turn ends cancelled', async () => {
    const ws = join(root, 'ws');
    steps(['shell', { command: LONG }]);
    const run = actorOf(coder, async () => undefined).run('inv1', (ctx) =>
      agentOf({ directory: () => ws }).ask(ctx, 'go'),
    );
    await until(() => existsSync(join(ws, 'sleep.pid')), 'the command started', 10_000);
    const shell = pidIn(join(ws, 'shell.pid'));
    const sleep = pidIn(join(ws, 'sleep.pid'));
    // A child of the endpoint's process, in a process group of its own.
    expect(proc(shell)).toEqual({ alive: true, ppid: process.pid, pgrp: shell });
    expect(proc(sleep)).toEqual({ alive: true, ppid: shell, pgrp: shell });

    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(proc(shell).alive).toBe(false);
    expect(proc(sleep).alive).toBe(false);
    expect(script.requests).toHaveLength(1);
  }, 30_000);

  it('[T-52] the attempt dies while a shell command runs: the command ends with the host; the next attempt resumes the turn and does not run it again', async () => {
    const ws = join(root, 'ws');
    const command = `echo run >> runs.log; printf a > half.txt; ${LONG}; printf b >> half.txt`;
    let check: string | undefined;
    let toldOnResume: string[] = [];
    script.reply = ({ prompt }): Reply => {
      const last = prompt.at(-1)!;
      if (CONTINUE.test(textOf(last))) {
        toldOnResume = prompt.slice(-2).map(textOf);
        return { call: { id: 'call_check', name: 'shell', input: { command: 'cat half.txt; wc -l < runs.log' } } };
      }
      if (toldOnResume.length > 0) {
        check = textOf(last);
        return { text: 'resumed' };
      }
      return { call: { id: 'call_long', name: 'shell', input: { command } } };
    };
    const o = actorOf(coder, async () => undefined);
    const agent = agentOf({ directory: () => ws });
    const first = o.run('inv1', (ctx) => agent.ask(ctx, 'go'));
    await until(() => existsSync(join(ws, 'sleep.pid')), 'the command started', 10_000);
    const shell = pidIn(join(ws, 'shell.pid'));
    const sleep = pidIn(join(ws, 'sleep.pid'));
    first.kill();
    await first.result.catch(() => {});
    // The attempt is over; its host closes without being awaited, and the command ends with it.
    await until(() => !proc(shell).alive && !proc(sleep).alive, 'the command ended', 10_000);

    expect(await o.run('inv1', (ctx) => agent.ask(ctx, 'go')).result).toBe('resumed');
    expect(toldOnResume).toEqual([
      toolError('aborted', 'Tool execution interrupted: shell'),
      expect.stringMatching(CONTINUE),
    ]);
    expect(check).toBe('a1\n');
    expect(readFileSync(join(ws, 'half.txt'), 'utf8')).toBe('a');
    expect(readFileSync(join(ws, 'runs.log'), 'utf8')).toBe('run\n');
  }, 30_000);

  it('[T-52] commands that outlive the turn: a background shell command ends with the host; a child a finished command left behind runs on', async () => {
    const ws = join(root, 'ws');
    steps(
      ['shell', { command: 'echo $$ > bg.pid; exec sleep 300', background: true }],
      ['shell', { command: 'sleep 300 > /dev/null 2>&1 & echo $! > left.pid' }],
    );
    expect(await turn(agentOf({ directory: () => ws }))).toBe('done');
    await until(() => existsSync(join(ws, 'bg.pid')) && existsSync(join(ws, 'left.pid')), 'both commands started');
    const background = pidIn(join(ws, 'bg.pid'));
    const left = pidIn(join(ws, 'left.pid'));
    // The turn is over and its host closed.
    expect({ background: proc(background).alive, left: proc(left).alive }).toEqual({ background: false, left: true });
  }, 30_000);

  it("[T-53] two keys: each key's tools default to its own directory; its shell reaches the other key's files and the endpoint's environment", async () => {
    const agent = agentOf({ directory: (ctx) => join(root, ctx.key) });
    const alice = actorOf(coder, async () => undefined, 'alice');
    const bob = actorOf(coder, async () => undefined, 'bob');

    steps(['write', { path: 'bob.txt', content: 'BOB_SECRET\n' }]);
    await bob.run('inv1', (ctx) => agent.ask(ctx, 'go')).result;
    const results = steps(
      ['write', { path: 'alice.txt', content: 'mine\n' }],
      ['shell', { command: 'cat ../bob/bob.txt' }],
      ['read', { path: join(root, 'bob', 'bob.txt') }],
      ['write', { path: join(root, 'bob', 'from-alice.txt'), content: 'hi bob\n' }],
      ['shell', { command: 'printenv OC_CODING_FAKE_KEY' }],
    );
    await alice.run('inv1', (ctx) => agent.ask(ctx, 'go')).result;

    expect(results).toEqual([
      'Created file successfully: alice.txt',
      'BOB_SECRET\n',
      `Read file ${join(root, 'bob', 'bob.txt')}, lines 1-1\n1: BOB_SECRET`,
      `Created file successfully: ${join(root, 'bob', 'from-alice.txt')}`,
      `${FAKE_KEY}\n`,
    ]);
    expect(files(join(root, 'alice'))).toEqual([join(root, 'alice', 'alice.txt')]);
    expect(files(join(root, 'bob')).toSorted()).toEqual([
      join(root, 'bob', 'bob.txt'),
      join(root, 'bob', 'from-alice.txt'),
    ]);
  }, 30_000);
});
