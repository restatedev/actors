/**
 * A scripted stand-in for `openai/gpt-6-sol`: the agents' code names the real model, and this provider answers in
 * its place, so the demo runs without a key and the same way every time. It reads the conversation pi sends it and
 * answers as each role would. Its replies are scripted; the tools they call are real, so the files are really
 * written, the tests really run in the sandboxes, and the reviewer's verdict follows their real exit code.
 *
 * Each answer takes a moment, as a real model's would (`THINK_MS`).
 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AssistantMessage, Message, ToolCall, TranscriptContext } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import * as restate from '@restatedev/actors';
import { building, taskGraph } from '../spec.ts';
import { trace } from '../trace.ts';
import { filesFor } from './files.ts';

const THINK_MS = Number(process.env.THINK_MS ?? 2000);

const textOf = (content: Message['content']): string =>
  typeof content === 'string'
    ? content
    : content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('');

const say = (text: string) => fauxAssistantMessage(fauxText(text));

const call = (calls: [string, ToolCall['arguments']][], text?: string) =>
  fauxAssistantMessage([...(text ? [fauxText(text)] : []), ...calls.map(([name, args]) => fauxToolCall(name, args))], {
    stopReason: 'toolUse',
  });

/** The current task's brief (the last message from the user) and the tool calls made since, with their results. */
function turn(context: TranscriptContext) {
  const messages = context.messages;
  const start = messages.findLastIndex((m) => m.role === 'user');
  const brief = textOf(messages[start]!.content);
  const results = new Map<string, string>();
  for (const m of messages.slice(start)) if (m.role === 'toolResult') results.set(m.toolCallId, textOf(m.content));
  const calls: { name: string; args: Record<string, unknown>; result: string | undefined }[] = [];
  for (const m of messages.slice(start)) {
    if (m.role !== 'assistant') continue;
    for (const c of m.content) {
      if (c.type === 'toolCall') calls.push({ name: c.name, args: c.arguments, result: results.get(c.id) });
    }
  }
  const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(brief)?.[1] ?? '';
  return {
    brief,
    task: field('Task'),
    role: field('Role'),
    calls,
    last: (name: string) => calls.findLast((c) => c.name === name),
  };
}

const exitOf = (result: string | undefined) => Number(/^exit (\d+)/.exec(result ?? '')?.[1] ?? 1);

function planner(t: ReturnType<typeof turn>): AssistantMessage {
  if (!t.last('post_tasks')) {
    // As JSON, the form a model's tool call has.
    const tasks = JSON.parse(JSON.stringify(taskGraph())) as ToolCall['arguments'][];
    return call(
      [['post_tasks', { task: t.task, tasks }]],
      `An engine first, then each of the 16 buildings on top of the ones it takes from, each reviewed: ${tasks.length} tasks.`,
    );
  }
  return say(
    'The plan is on the board. The engine starts now; each building starts when what it takes from is reviewed.',
  );
}

function coder(t: ReturnType<typeof turn>): AssistantMessage {
  const files = filesFor(t.task.replace(/#\d+$/, ''));
  const paths = Object.keys(files);
  const [kind, id] = t.task.replace(/#\d+$/, '').split(':') as [string, string | undefined];
  const test =
    kind === 'engine'
      ? `node -e "import('./engine.js').then((e) => { const c = e.newCity(); console.log('a ' + c.w + 'x' + c.h + ' map, stock ' + JSON.stringify(c.stock)); })"`
      : kind === 'fix'
        ? `BUILDING=${id} node --test test/conformance.test.js test/${id}.test.js`
        : `node --test test/${id}.test.js`;
  const summary =
    kind === 'engine'
      ? 'The engine: a 22×13 map, the stock, the tick, the renderer, and the building contract test.'
      : kind === 'fix'
        ? `Fixed the ${building(id!).name}: it takes its inputs with take(), so it never spends what is not there.`
        : `The ${building(id!).name}, with a test that runs it on top of what it takes from.`;
  if (t.calls.length === 0) {
    return call(
      paths.map((path) => ['write_file', { path, content: files[path]! }]),
      kind === 'fix' ? `The reviewer is right. ${t.brief.split('\n').at(-1)}` : `Writing ${paths.join(' and ')}.`,
    );
  }
  const ran = t.last('run');
  if (ran === undefined) return call([['run', { command: test }]]);
  if (exitOf(ran.result) !== 0) return say(`The tests fail:\n${ran.result}`);
  if (!t.last('submit')) return call([['submit', { task: t.task, files: paths, summary }]]);
  return say(summary);
}

function reviewer(t: ReturnType<typeof turn>): AssistantMessage {
  const id = t.task.slice('review:'.length);
  const ran = t.last('run');
  if (ran === undefined) {
    return call([
      ['read_file', { path: `buildings/${id}.js` }],
      ['run', { command: `BUILDING=${id} node --test test/conformance.test.js test/${id}.test.js` }],
    ]);
  }
  if (!t.last('verdict')) {
    if (exitOf(ran.result) === 0) {
      return call([['verdict', { task: t.task, approve: true, notes: 'Its test and the building contract pass.' }]]);
    }
    const failure = /AssertionError[^:]*: (.*)/.exec(ran.result ?? '')?.[1] ?? 'the tests fail';
    return call([
      [
        'verdict',
        {
          task: t.task,
          approve: false,
          notes: `${failure}. Take the inputs with take(), which takes nothing unless all of it is there.`,
        },
      ],
    ]);
  }
  return say(t.last('verdict')!.args.approve ? 'Approved.' : 'Sent back to its coder.');
}

function integrator(t: ReturnType<typeof turn>): AssistantMessage {
  if (t.task === 'deploy') {
    const deployed = t.last('deploy');
    if (deployed === undefined) return call([['deploy', { task: t.task }]], 'Approved: publishing the game.');
    return say(`Swarm City is ${deployed.result}.`);
  }
  const ran = t.last('run');
  if (ran === undefined)
    return call([['run', { command: 'node sim.js 300' }]], 'All 16 buildings are in: running the release check.');
  if (exitOf(ran.result) !== 0) return say(`The release check fails:\n${ran.result}`);
  const line = ran.result!.split('\n')[1] ?? '';
  if (!t.last('submit')) return call([['submit', { task: t.task, files: ['manifest.json'], summary: line }]]);
  return say(`Ready to release. ${line}`);
}

const ROLES: Record<string, (t: ReturnType<typeof turn>) => AssistantMessage> = {
  planner,
  coder,
  reviewer,
  integrator,
};

/** pi-ai models in which the provider `openai`, model `gpt-6-sol`, is this script. */
export function scriptedModels() {
  const faux = fauxProvider({ provider: 'openai', models: [{ id: 'gpt-6-sol' }] });
  const reply = async (context: TranscriptContext, options: { signal?: AbortSignal } | undefined) => {
    // The provider takes a reply from its queue as each request starts: keep the queue full.
    faux.appendResponses([reply]);
    // The request's fingerprint: the same conversation sent again has the same one.
    const request = createHash('sha1').update(JSON.stringify(context.messages)).digest('hex').slice(0, 12);
    const key = restate.ctx.key;
    trace('model', 'start', key, request);
    await sleep(THINK_MS * (0.6 + Math.random() * 0.8), undefined, { signal: options?.signal });
    const t = turn(context);
    const answer = ROLES[t.role]!(t);
    trace('model', 'done', key, request);
    return answer;
  };
  faux.setResponses(Array.from({ length: 1000 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}
