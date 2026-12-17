/**
 * The agents: pi on seven actors, one per role. The board starts an agent by sending a task to `run` at the agent's
 * key (`<run>:build:mill`, say), so every agent is a key with its own conversation, in its own database, and its own
 * sandbox. A task sent to a key that already ran one (the fix of a building, to the coder that built it) reaches an
 * agent that remembers its earlier work.
 */
import * as restate from '@restatedev/actors';
import { pi, type PiAgent } from '@restatedev/agents/pi';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { z } from 'zod';
import type { TaskMessage } from './board.ts';
import { options } from './options.ts';
import type { Role } from './spec.ts';
import { sandboxFor } from './sandbox.ts';
import { scriptedModels } from './scripted/model.ts';
import {
  board,
  deploy,
  FINISHED,
  place,
  postTasks,
  readFile,
  runCommand,
  submit,
  verdict,
  writeFile,
} from './tools.ts';
import { trace } from './trace.ts';

/**
 * The turns under way in this process, by agent key, each with the way to crash it ([`chaos.ts`](./chaos.ts)): a crash
 * fails the turn's attempt, as the death of the agent's machine would, and Restate retries it after the delay that the
 * error names. Only this process's own turns, which is all a crash needs.
 */
export const turns = new Map<string, (error: Error) => void>();

/** The model the agents use: scripted unless REAL_MODEL is set (then pi-ai's provider reads OPENAI_API_KEY). */
const MODEL = 'openai/gpt-6-sol';
const models = process.env.REAL_MODEL ? {} : { models: scriptedModels() };

const Task = z.object({
  run: z.string(),
  id: z.string(),
  title: z.string(),
  brief: z.string().nullish(),
  round: z.number().default(0),
});

const brief = (role: string, task: TaskMessage) =>
  [`Task: ${task.id}`, `Role: ${role}`, '', `${task.title}.`, ...(task.brief ? [task.brief] : [])].join('\n');

/**
 * What of the volume an agent pulls: all of it but the districts' files, of which a builder and an inspector pull their
 * own district's, and the integrator, who simulates the whole land, every one. Were each sandbox to copy every district,
 * the copying would grow with the square of the land.
 */
function keeps(role: Role, key: string): ((path: string) => boolean) | undefined {
  if (role === 'integrator') return undefined;
  const own = /:(?:district|inspect):(d\d+)$/.exec(key)?.[1];
  return (path) => !path.startsWith('districts/') || path === `districts/${own}.json`;
}

function agentActor(role: Exclude<Role, 'person'>, agent: PiAgent) {
  return restate.actor({
    name: role,
    options,
    // The tasks whose start pulled the volume into the sandbox, by invocation id (pi keeps its own tables beside it).
    schema: ['CREATE TABLE pulls (invocation TEXT PRIMARY KEY)'],
    handlers: {
      run: {
        input: restate.serde.schema(Task),
        handler: async (ctx, task) => {
          trace('attempt', ctx.key, `${task.id}@${task.round}`, ctx.invocation.id, ctx.invocation.attempt);
          // The agent's sandbox, with what the other agents have pushed to the volume so far: once per task. A retry
          // keeps what the agent wrote before the crash, since pi does not run a completed tool call again, and a
          // pull would put the volume's older copy of a file back over the agent's newer one.
          const pulled = await ctx.db.get('SELECT 1 FROM pulls WHERE invocation = ?', [ctx.invocation.id]);
          if (role !== 'planner' && pulled === undefined) {
            await ctx.working(() => sandboxFor(task.run, ctx.key).pull(keeps(role, ctx.key)));
            await ctx.db.execute('INSERT INTO pulls (invocation) VALUES (?)', [ctx.invocation.id]);
          }
          let answer: string;
          // The turn, which a crash can end: the attempt fails, and what it was doing stops with it (its model request
          // and its command follow the attempt's abort signal), so nothing waits for the turn's own promise any more.
          const crashed = new Promise<never>((_, crash) => turns.set(ctx.key, crash));
          const asking = agent.ask(ctx, brief(role, { ...task, brief: task.brief ?? null }));
          asking.catch(() => {});
          try {
            answer = await Promise.race([asking, crashed]);
          } catch (error) {
            // A turn that cannot go on (its model failed for good): settle the task as failed, below, rather than
            // leave the board waiting for it. Any other failure, a crash included, is retried.
            if (!(error instanceof restate.TerminalError)) throw error;
            answer = `The turn failed: ${error.message}`;
          } finally {
            turns.delete(ctx.key);
          }
          // A turn that ended without finishing its task (its tools mark the task they finish): the board marks the task
          // failed rather than wait for it. A turn that finished it sends nothing more, so its result, sent earlier,
          // is all the board hears from it.
          if ((await ctx.invocation.storage.get<string>(FINISHED)) !== task.id) {
            ctx.send(board, task.run, { idempotencyKey: `${ctx.invocation.id}:settle` }).settle({
              id: task.id,
              agent: ctx.key,
              answer,
            });
          }
          return answer;
        },
      },
      // A handler, not a view: pi opens its storage with a migration, which a view's read-only database refuses.
      history: (ctx) => agent.transcript(ctx),
    },
  });
}

const agent = (instructions: string, tools: ToolRegistration[]) => pi({ ...models, model: MODEL, instructions, tools });

export const planner = agentActor(
  'planner',
  agent(
    'You plan software for a swarm of agents. Break the goal into tasks with post_tasks: an engine, then each ' +
      'building of the game as a coder task followed by a reviewer task. A building depends on the engine and on ' +
      'the reviews of the buildings it takes resources from. After all reviews, an integrator integrates; then a ' +
      'person approves the release; then the integrator deploys.',
    [postTasks],
  ),
);

export const coder = agentActor(
  'coder',
  agent(
    'You write one part of a browser city-builder game, in your own sandbox, which holds the code the other agents ' +
      'have finished. A building is a module in buildings/<id>.js that exports { id, name, icon, color, on, cost, ' +
      'tick(stock) }, using take() and give() from engine.js. Write the module and a test in test/<id>.test.js, run ' +
      'the test, and when it passes, submit your task with the files you wrote. When a reviewer sends notes, fix ' +
      'the code, run the tests again, and submit the fix task.',
    [writeFile, readFile, runCommand, submit],
  ),
);

export const reviewer = agentActor(
  'reviewer',
  agent(
    "You review one building of a city-builder game. Read its module, and run its test with the engine's building " +
      'contract: BUILDING=<id> node --test test/conformance.test.js test/<id>.test.js. Then give your verdict: ' +
      'approve it if both pass; otherwise ask for changes, with notes that quote the failure and say what to change.',
    [readFile, runCommand, verdict],
  ),
);

export const integrator = agentActor(
  'integrator',
  agent(
    'You release a city-builder game. To integrate, run the release check (node sim.js 300) over all the buildings, ' +
      'and submit manifest.json when it passes. To deploy, call deploy.',
    [runCommand, submit, deploy],
  ),
);

export const surveyor = agentActor(
  'surveyor',
  agent(
    'You survey the land of a city-builder game for a swarm of agents. Write survey.js and inspect.js, run ' +
      'node survey.js <n> to split the land into the districts asked for, read plots.json, and post a builder task ' +
      'and an inspector task for each district with post_tasks, pushing survey.js, inspect.js and plots.json. A ' +
      'district depends on the reviews of the buildings it uses, and each inspection blocks the integration.',
    [writeFile, runCommand, readFile, postTasks],
  ),
);

export const builder = agentActor(
  'builder',
  agent(
    'You lay out one district of a city-builder game. Look at its ground with node survey.js --plot <id>, then put ' +
      'its buildings one at a time with place, each on a tile of the ground it stands on, and submit ' +
      'districts/<id>.json. When an inspector sends notes, move the building they name with place, check the ' +
      'district with node inspect.js <id>, and submit the fix task.',
    [runCommand, place, submit],
  ),
);

export const inspector = agentActor(
  'inspector',
  agent(
    'You inspect one district of a city-builder game against the zoning rules: run node inspect.js <id>. Approve ' +
      'it if it passes; otherwise send it back with notes that quote the rule it breaks and say what to move.',
    [readFile, runCommand, verdict],
  ),
);
