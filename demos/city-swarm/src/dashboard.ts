/**
 * The demo's dashboard: a process of its own, which stays up while the agents' process is killed. It follows each
 * run's board through Restate's ingress, a few rows a poll (the board's view `changes` answers only the rows changed
 * since the version the dashboard has), and the trace the agents write ([`trace.ts`](./trace.ts)). It serves:
 *
 *   /             the city (public/index.html), with the stage (public/stage.html) in the middle
 *   /board        the same run as a task board, with its counters and what happened (public/board.html)
 *   /api/state    what both pages show: counts, the game's tasks, the districts, the counters
 *   /api/stage    what the stage draws: each district at work with its agent and buildings, and the swarm as a tree
 *   /game/<run>/  the game as it is being built: the volume, with a manifest of what is approved so far
 *   /site/<run>/  the game as deployed
 *
 *   node src/dashboard.ts          # http://localhost:3000
 *
 * RESTATE_INGRESS (default http://localhost:8080), SWARM and BOARD (the agents' and the board's processes, default
 * http://localhost:9080 and :9081), and RESTATE_UI (default http://localhost:9070/ui).
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { site, volume } from './sandbox.ts';
import { BUILDINGS, DISTRICTS, GOAL, type Role } from './spec.ts';
import { Trace } from './trace.ts';

const INGRESS = process.env.RESTATE_INGRESS ?? 'http://localhost:8080';
const SWARM = process.env.SWARM ?? 'http://localhost:9080';
const BOARD = process.env.BOARD ?? 'http://localhost:9081';
const RESTATE_UI = process.env.RESTATE_UI ?? 'http://localhost:9070/ui';
const PORT = Number(process.env.DASHBOARD_PORT ?? 3000);

const PAGES: Record<string, URL> = {
  '/': new URL('../public/index.html', import.meta.url),
  '/board': new URL('../public/board.html', import.meta.url),
  '/stage': new URL('../public/stage.html', import.meta.url),
};

/** A task as the board's view answers it. `agent` is the key of its agent under the run. */
interface TaskRow {
  id: string;
  role: Role;
  agent: string;
  status: 'waiting' | 'running' | 'person' | 'done' | 'failed';
  rounds: number;
  result: string | null;
}

type DistrictState = 'waiting' | 'building' | 'fixing' | 'inspecting' | 'approved';

/** What the dashboard works out from a board's tasks: again only when a change came in. */
interface Look {
  total: number;
  done: number;
  running: number;
  /** The tasks of the game, by id: every task but the districts'. */
  game: Record<string, Pick<TaskRow, 'status' | 'rounds' | 'result'>>;
  /** Each district by id, and how many times its inspector sent it back. */
  districts: Map<string, { state: DistrictState; sentBack: number }>;
  /** Each agent by key: its role, and whether it is at work, waiting for a person, or done with all its tasks. */
  agents: Map<string, { role: Role; working: boolean; person: boolean; done: boolean }>;
}

/** A run as the dashboard follows it: a copy of the board's tasks, the trace, and what both tell. */
interface Run {
  version: number;
  event: number;
  tasks: Map<string, TaskRow>;
  events: { id: number; at: number; text: string }[];
  trace: Trace;
  look: Look;
  /** The most agents seen at work at once, while this process has watched. */
  peak: number;
  plots?: { n: number; seed: number };
  /** Whether the board's process answered the last read. */
  boardUp: boolean;
  reading?: Promise<void>;
}

const runs = new Map<string, Run>();

/**
 * A call through Restate's ingress. If the process serving it dies mid-request, Restate holds the call, so each
 * call gives up after `timeout`: the poll of `changes` after 4 s, to poll again; a button's handler (crash runs in
 * the swarm's process, busy with hundreds of turns at a thousand districts) after 30 s.
 */
async function ingress(path: string, body: unknown, timeout = 30_000): Promise<any> {
  const response = await fetch(`${INGRESS}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
  // A handler that returns nothing answers with no body.
  return text === '' ? null : JSON.parse(text);
}

/** Whether a process at `address` accepts connections (it speaks HTTP/2 without TLS, so a connect is the test). */
function listening(address: string): Promise<boolean> {
  const { hostname, port } = new URL(address);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port), timeout: 500 });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
  });
}

/**
 * The run, brought up to date: the board's tasks changed since the version we have (none while the board's process
 * is down: the run keeps what it had), and the lines the agents added to the trace.
 */
async function follow(name: string): Promise<Run> {
  let run = runs.get(name);
  if (run === undefined) {
    run = {
      version: 0,
      event: 0,
      tasks: new Map(),
      events: [],
      trace: new Trace(name),
      look: see([]),
      peak: 0,
      boardUp: false,
    };
    runs.set(name, run);
  }
  const r = run;
  r.trace.read();
  // Requests that come in together share one read.
  r.reading ??= (async () => {
    r.boardUp = await listening(BOARD);
    if (!r.boardUp) return;
    // A read that fails (the board busy past the timeout) leaves the run as it was, for the next poll to catch up.
    const since = { since: r.version, event: r.event };
    const changes = await ingress(`board/${name}/changes`, since, 4_000).catch(() => null);
    if (changes === null) return;
    for (const t of changes.tasks as TaskRow[]) r.tasks.set(t.id, t);
    r.events = [...r.events, ...changes.events].slice(-60);
    r.event = r.events.at(-1)?.id ?? r.event;
    if (changes.version !== r.version) r.look = see([...r.tasks.values()]);
    r.version = changes.version;
    r.peak = Math.max(r.peak, r.look.running);
  })().finally(() => (r.reading = undefined));
  await r.reading;
  return r;
}

/** Works out the counts, each district's state and each agent's from the tasks. */
function see(tasks: TaskRow[]): Look {
  const look: Look = { total: tasks.length, done: 0, running: 0, game: {}, districts: new Map(), agents: new Map() };
  const parts = new Map<string, { build?: TaskRow; inspect?: TaskRow; fixing: boolean; sentBack: number }>();
  for (const t of tasks) {
    if (t.status === 'done') look.done++;
    if (t.status === 'running') look.running++;
    const a = look.agents.get(t.agent) ?? { role: t.role, working: false, person: false, done: true };
    a.working ||= t.status === 'running';
    a.person ||= t.status === 'person';
    a.done &&= t.status === 'done';
    look.agents.set(t.agent, a);
    // `district:d17` its builder's, `inspect:d17` its inspector's, `fix:d17#1` its builder's fix.
    const [, kind, d] = /^(district|inspect|fix):(d\d+)/.exec(t.id) ?? [];
    if (d === undefined) {
      look.game[t.id] = { status: t.status, rounds: t.rounds, result: t.result };
      continue;
    }
    const p = parts.get(d) ?? { fixing: false, sentBack: 0 };
    if (kind === 'district') p.build = t;
    else if (kind === 'inspect') p.inspect = t;
    else (p.sentBack++, (p.fixing ||= t.status === 'running'));
    parts.set(d, p);
  }
  for (const [d, p] of parts) {
    const state: DistrictState =
      p.inspect?.status === 'done'
        ? 'approved'
        : p.fixing
          ? 'fixing'
          : p.inspect?.status === 'running'
            ? 'inspecting'
            : p.build?.status === 'running'
              ? 'building'
              : 'waiting';
    look.districts.set(d, { state, sentBack: p.sentBack });
  }
  return look;
}

/** The agent at work on a district, by key under the run: its builder (building or fixing), or its inspector. */
const atWork = (d: string, state: DistrictState) =>
  state === 'inspecting' ? `inspect:${d}` : state === 'building' || state === 'fixing' ? `district:${d}` : undefined;

/** What the city and the task board show. */
async function state(name: string) {
  const [agentsUp, run] = await Promise.all([listening(SWARM), follow(name)]);
  const { look, trace } = run;
  // Those of the agents at work that are down after a crash.
  const down = [...trace.down.keys()].filter((key) => look.agents.get(key)?.working).length;
  const counters = { ...trace.counters, startedTwice: trace.startedTwice(), down };
  if (!agentsUp || !run.boardUp) return { run: name, up: false, counters, peak: run.peak };
  const districts = { posted: look.districts.size, sentBack: 0 } as Record<
    DistrictState | 'posted' | 'sentBack',
    number
  >;
  for (const s of ['waiting', 'building', 'fixing', 'inspecting', 'approved'] as const) districts[s] = 0;
  let crashable = 0;
  for (const [d, { state, sentBack }] of look.districts) {
    districts[state]++;
    districts.sentBack += sentBack;
    const key = atWork(d, state);
    if (key !== undefined && !trace.down.has(key)) crashable++;
  }
  return {
    run: name,
    up: true,
    counters,
    peak: run.peak,
    tasks: look.total,
    done: look.done,
    working: look.running - down,
    crashable,
    districts,
    game: look.game,
    events: run.events,
  };
}

/** The land, once the surveyor has pushed it: the number of districts and the seed it was made with. */
function plotsOf(name: string, run: Run) {
  const file = join(volume(name), 'plots.json');
  if (run.plots === undefined && existsSync(file)) {
    const { n, seed } = JSON.parse(readFileSync(file, 'utf8')) as { n: number; seed: number };
    run.plots = { n, seed };
  }
  return run.plots;
}

/** The buildings approved so far: each whose review is done. */
const approved = (look: Look) =>
  BUILDINGS.filter((b) => look.game[`review:${b.id}`]?.status === 'done').map((b) => b.id);

/** The districts approved so far. */
const settled = (look: Look) => [...look.districts].filter(([, d]) => d.state === 'approved').map(([d]) => d);

/** What the stage draws. */
async function stage(name: string) {
  const run = await follow(name);
  const { look, trace } = run;
  // What a coder, a reviewer or a fix is doing on each building not approved yet.
  const work: Record<string, string> = {};
  for (const [id, t] of Object.entries(look.game)) {
    const [, kind, b] = /^(build|review|fix):([a-z]+)/.exec(id) ?? [];
    if (b !== undefined && t.status === 'running') work[b] = kind!;
  }
  // Each district at work: what it is going through, its agent and that agent's latest attempt, and the buildings
  // placed so far. `crashed` is when Restate retries an agent that is down (the crash gave Restate that delay);
  // `back`, when a crashed agent came back.
  const sites: Record<string, unknown> = {};
  for (const [d, { state }] of look.districts) {
    const key = atWork(d, state);
    if (key === undefined) continue;
    const latest = trace.latest.get(key);
    const placed = trace.sites.get(d);
    sites[d] = {
      state,
      agent: state === 'inspecting' ? 'inspector' : 'builder',
      crashed: trace.down.get(key),
      back: trace.back.get(key),
      invocation: latest?.id,
      attempt: latest?.attempt,
      placed: placed?.placed ?? [],
      bad: [...(placed?.bad ?? [])].map((xy) => xy.split(',').map(Number)),
    };
  }
  return {
    // Whether the engine's coder is done: the game's engine and renderer are on the volume.
    engine: look.game.engine?.status === 'done',
    approved: approved(look),
    work,
    swarm: swarm(run),
    surveyed: plotsOf(name, run),
    settled: settled(look),
    sites,
    ui: RESTATE_UI,
    now: Date.now(),
  };
}

/**
 * The swarm by role, for the stage's tree: how many agents each role has, how many are at work, down after a crash,
 * back after one, waiting for a person, or done; and how many tasks the planner and the surveyor posted.
 */
function swarm({ look, trace }: Run) {
  const roles: Record<string, Record<'agents' | 'working' | 'down' | 'back' | 'person' | 'done', number>> = {};
  for (const [key, a] of look.agents) {
    const r = (roles[a.role] ??= { agents: 0, working: 0, down: 0, back: 0, person: 0, done: 0 });
    r.agents++;
    if (a.working && trace.down.has(key)) r.down++;
    else if (a.working) (r.working++, trace.back.has(key) && r.back++);
    else if (a.person) r.person++;
    else if (a.done) r.done++;
  }
  // A plan's result says how many tasks it posted.
  const posted = (id: string) => Number.parseInt(look.game[id]?.result ?? '') || 0;
  return { tasks: look.total, roles, posted: { planner: posted('plan'), surveyor: posted('survey') } };
}

/** The game's own manifest while it is built: the buildings approved so far, and the land once districts are under way. */
async function manifest(name: string) {
  const run = await follow(name);
  const plots = plotsOf(name, run);
  const started = [...run.look.districts.values()].some((d) => d.state !== 'waiting');
  return { buildings: approved(run.look), ...(plots && started ? { land: plots, districts: settled(run.look) } : {}) };
}

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };

// Reloads itself until the engine's coder has pushed the game's page to the volume.
const WAITING = `<!DOCTYPE html><meta http-equiv="refresh" content="2"><body style="margin:0;height:100vh;display:grid;
  place-items:center;background:#14171d;color:#6c7386;font:14px system-ui">Waiting for the engine…</body>`;

async function files(res: ServerResponse, root: string, path: string, built: string | undefined) {
  if (built && path === 'manifest.json') return send(res, 200, TYPES['.json']!, JSON.stringify(await manifest(built)));
  const file = normalize(join(root, path || 'index.html'));
  if (!file.startsWith(root)) return send(res, 403, 'text/plain', 'no');
  if (existsSync(file)) return send(res, 200, TYPES[extname(file)] ?? 'application/octet-stream', readFileSync(file));
  if (path === '' || path === 'index.html') return send(res, 200, 'text/html', WAITING);
  send(res, 404, 'text/plain', '');
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text === '' ? {} : JSON.parse(text);
}

function send(res: ServerResponse, status: number, type: string, data: string | Buffer) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(data);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const run = url.searchParams.get('run') ?? '';
  try {
    const served = /^\/(game|site)\/([\w-]+)\/(.*)$/.exec(url.pathname);
    if (served) {
      const [, kind, name, path] = served as unknown as [string, string, string, string];
      return await files(res, kind === 'game' ? volume(name) : site(name), path, kind === 'game' ? name : undefined);
    }
    const page = PAGES[url.pathname];
    if (req.method === 'GET' && page) return send(res, 200, 'text/html', readFileSync(page));
    const route = `${req.method} ${url.pathname}`;
    let answer: unknown;
    if (route === 'GET /api/setup') answer = { goal: GOAL, buildings: BUILDINGS, districts: DISTRICTS };
    else if (route === 'GET /api/state') answer = await state(run);
    else if (route === 'GET /api/stage') answer = await stage(run);
    else if (route === 'POST /api/start') {
      const { run, districts } = await body(req);
      answer = await ingress(`board/${run}/start`, { districts: Number(districts ?? DISTRICTS) });
    } else if (route === 'POST /api/crash') {
      const { run, count } = await body(req);
      answer = await ingress(`chaos/${run}/crash`, { count: Number(count ?? 10) });
    } else if (route === 'POST /api/decide') {
      const { run, id, approve } = await body(req);
      answer = await ingress(`board/${run}/decide`, { id, approve });
    } else return send(res, 404, 'text/plain', 'not found');
    send(res, 200, 'application/json', JSON.stringify(answer ?? null));
  } catch (error) {
    send(res, 502, 'application/json', JSON.stringify({ error: String(error) }));
  }
}).listen(PORT, () => console.log(`dashboard on http://localhost:${PORT}`));
