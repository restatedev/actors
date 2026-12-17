/**
 * The agents' pi tools. Each works in the sandbox of the agent that calls it, found by its key. The tools that finish
 * a task send the board the result and wait for nothing: the board, in a process of its own, takes its messages one
 * at a time. Each send is keyed by `${ctx.key}:${callId}`, the same in every attempt that makes the call again, so
 * Restate drops a repeat.
 */
import { cp, mkdir } from 'node:fs/promises';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import * as restate from '@restatedev/actors';
import type { board as boardDefinition } from './board.ts';
import { sandboxFor, site, volume } from './sandbox.ts';
import { ROLES } from './spec.ts';
import { turns } from './chaos.ts';
import { trace } from './trace.ts';

/** The board, served by another process (`board-main.ts`): named and typed here, its code not loaded. */
export const board = restate.remote.object<typeof boardDefinition>('board');

/** The invocation storage entry that names the task a turn finished: its end then sends no `settle` (`agents.ts`). */
export const FINISHED = 'finished';

/** A run's id is the first part of every agent's key: `<run>:<agent>`. */
export const runOf = (key: string) => key.slice(0, key.indexOf(':'));

const text = (t: string) => ({ output: [{ type: 'text' as const, text: t }] });

/** The sandbox of the agent whose tool this is. */
const sandbox = () => sandboxFor(runOf(restate.ctx.key), restate.ctx.key);

/**
 * The board, to send it the result that finishes `task`. The turn is marked as one that finished its task before the
 * send, so a send made is always marked; a retry marks and sends again, and Restate drops the repeated send.
 */
function finish(task: string, callId: string) {
  const ctx = restate.ctx;
  ctx.invocation.storage.set(FINISHED, task);
  return ctx.send(board, runOf(ctx.key), { idempotencyKey: `${ctx.key}:${callId}` });
}

export const writeFile = defineTool({
  name: 'write_file',
  description: 'Write a file in your sandbox, creating its folders.',
  parameters: obj({ path: str(), content: str() }),
  replay: 'safe',
  execute: async ({ path, content }) => {
    await restate.ctx.working(() => sandbox().write(path, content));
    return text(`wrote ${path} (${content.split('\n').length} lines)`);
  },
});

export const readFile = defineTool({
  name: 'read_file',
  description: 'Read a file in your sandbox.',
  parameters: obj({ path: str() }),
  replay: 'safe',
  execute: async ({ path }) => text(await restate.ctx.working(() => sandbox().read(path))),
});

/** The agents of districts, hundreds of them, post to the board's feed only the commands that fail. */
const quiet = (key: string) => /:(district|inspect):/.test(key);

export const runCommand = defineTool({
  name: 'run',
  description:
    'Run a shell command in your sandbox, such as the tests: `node --test test/mill.test.js`. Answers the exit code ' +
    'and the output.',
  parameters: obj({ command: str() }),
  replay: 'safe',
  execute: async ({ command }, { callId }, { abortSignal }) => {
    const ctx = restate.ctx;
    // Kept alive in ctx.working, and stopped with the turn.
    const { code, output } = await ctx.working(() => sandbox().exec(command, abortSignal));
    if (code !== 0 || !quiet(ctx.key)) {
      const agent = ctx.key.slice(ctx.key.indexOf(':') + 1);
      ctx.send(board, runOf(ctx.key), { idempotencyKey: `${ctx.key}:${callId}` }).note({
        text: `${code === 0 ? '🧪' : '❌'} ${agent}: ${command.replace(/^BUILDING=\S+ /, '')} → exit ${code}`,
      });
    }
    return text(`exit ${code}\n${output}`);
  },
});

/**
 * A builder's step: one building on one tile of its district, written to the district's file in its sandbox. Each
 * building is a tool call of its own, so a builder that crashes halfway keeps the buildings it placed, and its retry
 * places the next one. The trace line is for the dashboard, which draws each building as it is placed.
 */
export const place = defineTool({
  name: 'place',
  description:
    'Put one building of your district on a tile: sets entry `index` of the placements in districts/<district>.json ' +
    'in your sandbox (placing an index again moves that building). Answers how many are placed.',
  parameters: obj({ district: str(), index: int(), building: str(), x: int(), y: int() }),
  replay: 'safe',
  execute: async ({ district, index, building, x, y }) => {
    const path = `districts/${district}.json`;
    const placed = await restate.ctx.working(async () => {
      const box = sandbox();
      const file = await box.read(path).then(
        (t) => JSON.parse(t) as { placements: unknown[] },
        () => ({ id: district, placements: [] as unknown[] }),
      );
      file.placements[index] = { building, x, y };
      await box.write(path, JSON.stringify(file, null, 2));
      return file.placements.filter(Boolean).length;
    });
    trace('place', restate.ctx.key, index, building, x, y);
    // For chaos, which crashes builders halfway first.
    const turn = turns.get(restate.ctx.key);
    if (turn) turn.placed = index + 1;
    return text(`placed the ${building} at (${x}, ${y}): ${placed} placed`);
  },
});

export const submit = defineTool({
  name: 'submit',
  description:
    'Finish your task: copy the files you made to the shared volume, where the other agents find them, and tell ' +
    'the board the task is done.',
  parameters: obj({ task: str(), files: arr(str()), summary: str() }),
  replay: 'safe',
  execute: async ({ task, files, summary }, { callId }) => {
    await restate.ctx.working(() => sandbox().push(files));
    finish(task, callId).complete({ id: task, agent: restate.ctx.key, summary });
    return text(`${task}: submitted, ${files.length} files on the volume`);
  },
});

export const verdict = defineTool({
  name: 'verdict',
  description:
    'Finish your review or inspection: approve the work, or send it back to the agent that did it, with notes that ' +
    'say what to change and, for a district, `at`: the tile of the building to move.',
  parameters: obj({ task: str(), approve: bool(), notes: str(), at: opt(obj({ x: int(), y: int() })) }),
  replay: 'safe',
  execute: async ({ task, approve, notes, at }, { callId }) => {
    // For the dashboard, which crosses out the tile until the builder moves its building.
    if (!approve && at) trace('reject', restate.ctx.key, at.x, at.y);
    finish(task, callId).review({ id: task, agent: restate.ctx.key, approve, notes });
    return text(approve ? `${task}: approved` : `${task}: changes requested`);
  },
});

export const postTasks = defineTool({
  name: 'post_tasks',
  description:
    'Post tasks to the board, and finish your task. Each task names its role and the ids of the tasks it depends on ' +
    '(a review depends first on the work it checks); `agent` sends it to the agent of an earlier task instead of a ' +
    'new one, `blocks` names earlier tasks that must also wait for it. `files` are copied to the shared volume ' +
    'first, for the agents of the tasks to find.',
  parameters: obj({
    task: str(),
    tasks: arr(
      obj({
        id: str(),
        role: oneOf(ROLES.filter((r) => r !== 'planner')),
        title: str(),
        deps: arr(str()),
        agent: opt(str()),
        brief: opt(str()),
        blocks: opt(arr(str())),
      }),
    ),
    files: opt(arr(str())),
  }),
  replay: 'safe',
  execute: async ({ task, tasks, files }, { callId }) => {
    if (files) await restate.ctx.working(() => sandbox().push(files));
    finish(task, callId).plan({ id: task, agent: restate.ctx.key, tasks });
    return text(`posted ${tasks.length} tasks`);
  },
});

export const deploy = defineTool({
  name: 'deploy',
  description: 'Publish the game in the shared volume, and finish the deploy task. Answers where it is live.',
  parameters: obj({ task: str() }),
  replay: 'safe',
  execute: async ({ task }, { callId }) => {
    const run = runOf(restate.ctx.key);
    await restate.ctx.working(async () => {
      await mkdir(site(run), { recursive: true });
      await cp(volume(run), site(run), { recursive: true });
    });
    const url = `http://localhost:${process.env.DASHBOARD_PORT ?? 3000}/site/${run}/`;
    finish(task, callId).complete({ id: task, agent: restate.ctx.key, summary: `live at ${url}` });
    return text(`live at ${url}`);
  },
});
