/**
 * A scripted stand-in for `openai/gpt-6-sol`: the agents' code names the real model, and this provider answers in
 * its place, so the demo runs without a key and the same way every time. It reads the conversation pi sends it and
 * answers as each role would. Its replies are scripted; the tools they call are real, so the files are really
 * written, the tests really run in the sandboxes, and the reviewer's verdict follows their real exit code.
 *
 * Each answer takes a moment, as a real model's would (`THINK_MS`, shorter for some roles: see `PACE`).
 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AssistantMessage, Message, ToolCall, TranscriptContext } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import * as restate from '@restatedev/actors';
import { building, DISTRICTS, type Task, taskGraph } from '../spec.ts';
import { trace } from '../trace.ts';
import { filesFor, surveyFiles } from './files.ts';

const THINK_MS = Number(process.env.THINK_MS ?? 2000);

/**
 * How long each role thinks, as a share of `THINK_MS`. The agents that write the game the districts wait for (the
 * planner, the coders and reviewers, whose chain of four tiers of buildings is the run's longest path) and the
 * surveyor and the integrator think quicker, so that the land opens and the release comes sooner; the builders and
 * inspectors, whom the city shows at work, at the full pace, and a builder's next building at half.
 */
const PACE: Record<string, number> = { planner: 0.6, coder: 0.6, reviewer: 0.6, surveyor: 0.6, integrator: 0.6 };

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

/** A tool call's arguments, as JSON: the form a model's tool call has. */
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as ToolCall['arguments'];

/** What a command printed, after the `exit N` line the run tool puts first. */
const printed = (result: string | undefined) => (result ?? '').slice((result ?? '').indexOf('\n') + 1);

function planner(t: ReturnType<typeof turn>): AssistantMessage {
  if (!t.last('post_tasks')) {
    const districts = Number(/^Districts: (\d+)$/m.exec(t.brief)?.[1] ?? DISTRICTS);
    const tasks = taskGraph(districts);
    return call(
      [['post_tasks', { task: t.task, tasks: tasks.map(json) }]],
      `An engine first, then each of the 16 buildings on top of the ones it takes from, each reviewed, and a survey ` +
        `of the land into ${districts} districts: ${tasks.length} tasks.`,
    );
  }
  return say(
    'The plan is on the board. The engine starts now; each building starts when what it takes from is reviewed.',
  );
}

interface Plot {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  zone: string;
  buildings: string[];
}

function surveyor(t: ReturnType<typeof turn>): AssistantMessage {
  const districts = Number(/into (\d+) districts/.exec(t.brief)?.[1] ?? DISTRICTS);
  if (t.calls.length === 0) {
    const files = surveyFiles();
    return call(
      Object.entries(files).map(([path, content]) => ['write_file', { path, content }]),
      'Writing the survey, which zones each district by its ground, and the zoning rules for the inspectors.',
    );
  }
  const ran = t.last('run');
  if (ran === undefined) return call([['run', { command: `node survey.js ${districts}` }]]);
  if (exitOf(ran.result) !== 0) return say(`The survey fails:\n${ran.result}`);
  const read = t.last('read_file');
  if (read === undefined) return call([['read_file', { path: 'zones.txt' }]], printed(ran.result).trim());
  if (!t.last('post_tasks')) {
    // `forestry (lumberjack, lumberjack, sawmill, carpenter, house): d3 d7 d9`, a line per zone.
    const plots: Pick<Plot, 'id' | 'zone' | 'buildings'>[] = [];
    for (const line of read.result!.split('\n')) {
      const [, zone, buildings, ids] = /^(\w+) \(([^)]*)\): ?(.*)$/.exec(line) ?? [];
      if (zone === undefined) continue;
      for (const id of ids!.split(' ').filter(Boolean)) plots.push({ id, zone, buildings: buildings!.split(', ') });
    }
    plots.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    const tasks = plots.flatMap((p): Task[] => {
      const n = p.id.slice(1);
      return [
        {
          id: `district:${p.id}`,
          role: 'builder',
          title: `Build district ${n}`,
          // It starts once every building it uses is reviewed.
          deps: [...new Set(p.buildings)].map((b) => `review:${b}`),
          brief: `District ${p.id}, ${p.zone}: ${p.buildings.join(', ')}.`,
        },
        {
          id: `inspect:${p.id}`,
          role: 'inspector',
          title: `Inspect district ${n}`,
          deps: [`district:${p.id}`],
          blocks: ['integrate'],
        },
      ];
    });
    return call(
      [['post_tasks', { task: t.task, tasks: tasks.map(json), files: ['survey.js', 'inspect.js', 'plots.json'] }]],
      `${plots.length} districts: a builder and an inspector for each, ${tasks.length} tasks.`,
    );
  }
  return say('The districts are on the board: each starts when the buildings it uses are reviewed.');
}

const GROUND: Record<string, string[]> = { grass: ['g', 's'], shore: ['s'], forest: ['f'], rock: ['r'] };

/** A district as `node survey.js --plot` prints it: with the ground each building needs, and the ground of each tile. */
type Survey = Plot & { on: Record<string, string>; ground: string[] };
type Placement = { building: string; x: number; y: number };

/** The district's tiles, nearest first to the middle its builder builds around: each builder has its own taste. */
function tilesOf(plot: Survey) {
  const taste = createHash('sha1').update(`taste:${plot.id}`).digest();
  const [cx, cy] = [(plot.w - 1) / 2 + (taste[0]! % 3) - 1, (plot.h - 1) / 2 + (taste[1]! % 3) - 1];
  const tiles: { x: number; y: number; ground: string; d: number }[] = [];
  for (let dy = 0; dy < plot.h; dy++)
    for (let dx = 0; dx < plot.w; dx++) {
      const d = Math.hypot(dx - cx, dy - cy) + ((dx * 7 + dy * 13 + taste[2]!) % 5) * 0.11;
      tiles.push({ x: plot.x + dx, y: plot.y + dy, ground: plot.ground[dy]![dx]!, d });
    }
  return tiles.sort((a, b) => a.d - b.d);
}

/**
 * Where a district's buildings go: those that need ground of their own first, then the rest, each on the free tile
 * nearest the district's middle that suits it. A first try that forgets puts one of the first kind on open grass.
 */
function layout(plot: Survey, forgets: boolean): Placement[] {
  const tiles = tilesOf(plot);
  const used = new Set<string>();
  const order = [...plot.buildings].sort((a, b) => Number(plot.on[a] === 'grass') - Number(plot.on[b] === 'grass'));
  let forgot = false;
  return order.map((b) => {
    let suits = GROUND[plot.on[b]!]!;
    if (forgets && !forgot && plot.on[b] !== 'grass') [suits, forgot] = [['g'], true];
    const free = (t: (typeof tiles)[number]) => !used.has(`${t.x},${t.y}`);
    const tile =
      tiles.find((t) => free(t) && suits.includes(t.ground)) ?? tiles.find((t) => free(t) && t.ground !== 'w')!;
    used.add(`${tile.x},${tile.y}`);
    return { building: b, x: tile.x, y: tile.y };
  });
}

/**
 * The fix of a layout: each building on ground that does not suit it moves to the nearest free tile that does, or, with
 * none free, trades tiles with a building of open grass that stands on one (which can stand where it was).
 */
function moves(plot: Survey, placements: Placement[]): ({ index: number } & Placement)[] {
  const tiles = tilesOf(plot);
  const at = new Map(placements.map((p, i) => [`${p.x},${p.y}`, i]));
  const groundOf = (x: number, y: number) => plot.ground[y - plot.y]![x - plot.x]!;
  const suits = (b: string, x: number, y: number) => GROUND[plot.on[b]!]!.includes(groundOf(x, y));
  const steps: ({ index: number } & Placement)[] = [];
  const move = (index: number, x: number, y: number) => {
    const p = placements[index]!;
    if (at.get(`${p.x},${p.y}`) === index) at.delete(`${p.x},${p.y}`);
    placements[index] = { building: p.building, x, y };
    at.set(`${x},${y}`, index);
    steps.push({ index, building: p.building, x, y });
  };
  placements.forEach((p, i) => {
    if (suits(p.building, p.x, p.y)) return;
    const free = tiles.find((t) => !at.has(`${t.x},${t.y}`) && suits(p.building, t.x, t.y));
    if (free) return move(i, free.x, free.y);
    const trade = tiles.find((t) => {
      const other = at.get(`${t.x},${t.y}`);
      return other !== undefined && plot.on[placements[other]!.building] === 'grass' && suits(p.building, t.x, t.y);
    });
    if (trade === undefined) return;
    const [other, from] = [at.get(`${trade.x},${trade.y}`)!, { x: p.x, y: p.y }];
    move(i, trade.x, trade.y);
    move(other, from.x, from.y);
  });
  return steps;
}

/** The districts whose builder, the first time, forgets that some buildings need ground of their own: about one in 12. */
const forgets = (plot: Plot) =>
  plot.zone !== 'farmland' && plot.zone !== 'center' && createHash('sha1').update(plot.id).digest()[0]! % 12 === 0;

function builder(t: ReturnType<typeof turn>): AssistantMessage {
  const fix = t.task.startsWith('fix:');
  const id = fix ? t.task.slice('fix:'.length).replace(/#\d+$/, '') : t.task.slice('district:'.length);
  const path = `districts/${id}.json`;
  const looked = t.calls.find((c) => c.name === 'run' && String(c.args.command).startsWith('node survey.js'));
  if (looked === undefined) {
    // Sent back, the builder looks at the layout it made too.
    return fix
      ? call(
          [
            ['run', { command: `node survey.js --plot ${id}` }],
            ['run', { command: `cat ${path}` }],
          ],
          `The inspector is right. ${t.brief.split('\n').at(-1)}`,
        )
      : call([['run', { command: `node survey.js --plot ${id}` }]], `Looking at the ground of district ${id}.`);
  }
  if (exitOf(looked.result) !== 0) return say(`I cannot read the district:\n${looked.result}`);
  const plot = JSON.parse(printed(looked.result)) as Survey;
  const summary = `District ${id}, ${plot.zone}: ${plot.buildings.length} buildings, each on ground that suits it.`;
  // One building at a time, each a tool call of its own: those that need ground of their own first.
  const steps = fix ? moves(plot, layoutIn(t, path)) : layout(plot, forgets(plot)).map((p, index) => ({ index, ...p }));
  const placed = t.calls.filter((c) => c.name === 'place').length;
  if (placed < steps.length) {
    const { index, building, x, y } = steps[placed]!;
    const why =
      placed === 0 && !fix ? `${steps.length} buildings: those that need ground of their own first.` : undefined;
    return call([['place', { district: id, index, building, x, y }]], why);
  }
  // Sent back once, the builder checks its fix against the zoning rules before it submits.
  if (fix) {
    const checked = t.calls.find((c) => c.name === 'run' && String(c.args.command).startsWith('node inspect.js'));
    if (checked === undefined) return call([['run', { command: `node inspect.js ${id}` }]]);
    if (exitOf(checked.result) !== 0) return say(`The district still breaks the rules:\n${checked.result}`);
  }
  if (!t.last('submit')) return call([['submit', { task: t.task, files: [path], summary }]]);
  return say(summary);
}

/** The placements in the district's file, as `cat` printed them. */
function layoutIn(t: ReturnType<typeof turn>, path: string): Placement[] {
  const shown = t.calls.find((c) => c.name === 'run' && c.args.command === `cat ${path}`);
  return (JSON.parse(printed(shown?.result)) as { placements: Placement[] }).placements;
}

function inspector(t: ReturnType<typeof turn>): AssistantMessage {
  const id = t.task.slice('inspect:'.length);
  const ran = t.last('run');
  if (ran === undefined) {
    return call([
      ['read_file', { path: `districts/${id}.json` }],
      ['run', { command: `node inspect.js ${id}` }],
    ]);
  }
  if (!t.last('verdict')) {
    if (exitOf(ran.result) === 0) {
      return call([['verdict', { task: t.task, approve: true, notes: 'Every building on ground that suits it.' }]]);
    }
    const failure = /FAIL: (.*)/.exec(ran.result ?? '')?.[1] ?? 'the district breaks the zoning rules';
    const ground = /must stand on (\w+)/.exec(failure)?.[1];
    const move = ground ? ` Move it onto ${ground} in the district.` : '';
    const [, x, y] = /at \((\d+), (\d+)\)/.exec(failure) ?? [];
    const notes = `${failure[0]!.toUpperCase()}${failure.slice(1)}.${move}`;
    const verdict: ToolCall['arguments'] = { task: t.task, approve: false, notes };
    if (x !== undefined) verdict.at = { x: Number(x), y: Number(y) };
    return call([['verdict', verdict]]);
  }
  return say(t.last('verdict')!.args.approve ? 'Approved.' : 'Sent back to its builder.');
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
      ? 'The engine: a 22×13 city, the land for the districts, the stock, the tick, the renderer, and the building contract test.'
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
    return say(`SwarmCity2000 is ${deployed.result}.`);
  }
  const ran = t.last('run');
  if (ran === undefined)
    return call(
      [['run', { command: 'node sim.js 300' }]],
      'Every building and every district is in: running the release check.',
    );
  if (exitOf(ran.result) !== 0) return say(`The release check fails:\n${ran.result}`);
  const line = ran.result!.split('\n')[1] ?? '';
  if (!t.last('submit')) return call([['submit', { task: t.task, files: ['manifest.json'], summary: line }]]);
  return say(`Ready to release. ${line}`);
}

const ROLES: Record<string, (t: ReturnType<typeof turn>) => AssistantMessage> = {
  planner,
  coder,
  reviewer,
  surveyor,
  builder,
  inspector,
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
    trace('model', key, 'start', request);
    const t = turn(context);
    const answer = ROLES[t.role]!(t);
    // A builder's next building is a quicker thought than the rest.
    const placing = answer.content.some((c) => c.type === 'toolCall' && c.name === 'place');
    const pace = placing ? 0.5 : (PACE[t.role] ?? 1);
    await sleep(THINK_MS * pace * (0.6 + Math.random() * 0.8), undefined, { signal: options?.signal });
    trace('model', key, 'done', request);
    return answer;
  };
  faux.setResponses(Array.from({ length: 1000 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}
