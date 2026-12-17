/**
 * The demo's dashboard, a process of its own so that it stays up while the swarm's process is killed. It serves
 * `public/index.html`, reads the board's view through Restate's ingress (the board has a process of its own too, which
 * stays up), and serves the game twice: as it is being built (`/game/<run>/`: the shared volume, with only the
 * buildings whose review is done) and as deployed (`/site/<run>/`).
 *
 *   node src/dashboard.ts          # http://localhost:3000
 *
 * RESTATE_INGRESS (default http://localhost:8080), SWARM (the agents' process, default http://localhost:9080), BOARD
 * (the board's process, default http://localhost:9081), RESTATE_UI (default http://localhost:9070/ui).
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { site, volume } from './sandbox.ts';
import { BUILDINGS, DISTRICTS, GOAL } from './spec.ts';
import { traceFile } from './trace.ts';

const INGRESS = process.env.RESTATE_INGRESS ?? 'http://localhost:8080';
const SWARM = process.env.SWARM ?? 'http://localhost:9080';
const BOARD = process.env.BOARD ?? 'http://localhost:9081';
const PORT = Number(process.env.DASHBOARD_PORT ?? 3000);
// Where the game links an agent's invocation: Restate's UI.
const RESTATE_UI = process.env.RESTATE_UI ?? 'http://localhost:9070/ui';
// The city, and the details: the task board, the counters and what happened.
const PAGES: Record<string, URL> = {
  '/': new URL('../public/index.html', import.meta.url),
  '/board': new URL('../public/board.html', import.meta.url),
};

interface TaskRow {
  id: string;
  role: string;
  status: string;
  /** The agent's key without the run, when it is not the task's own id: a fix's, the deploy's. */
  agent: string | null;
}

interface Board {
  tasks: TaskRow[];
  events: { at: number; text: string }[];
}

async function ingress(path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${INGRESS}/${path}`, {
    // `null`: a POST without a body, for a handler that takes no input.
    method: body === undefined ? 'GET' : 'POST',
    headers: body == null ? {} : { 'content-type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
    // The board's view runs in the board's process: if it dies mid-request, Restate holds the call.
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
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

/** How long a district shows that its crashed agent is back. */
const BACK_MS = 5000;

/** What the trace tells of a run so far: read a piece at a time, as the swarm appends to it. */
interface Traced {
  read: number;
  rest: string;
  c: {
    requests: number;
    repeated: number;
    repeatedCompleted: number;
    retries: number;
    startedTwice: number;
    sandboxes: number;
  };
  crashes: { crashed: number; back: number };
  started: Set<string>;
  completed: Set<string>;
  answered: Map<string, string>;
  invocations: Map<string, Set<string>>;
  /** Each agent's latest invocation and its attempt. */
  latest: Map<string, { id: string; attempt: number }>;
  /** The agents crashed and not retried yet, each with when Restate retries it. */
  down: Map<string, number>;
  back: Map<string, number>;
  /** Each district's buildings as its builder placed them, by index, and the tiles its inspector sent back. */
  sites: Map<string, { placed: Map<number, [string, number, number]>; bad: Set<string> }>;
}

const runs = new Map<string, Traced>();

/**
 * The run's counters, from the trace the swarm writes: model requests (and how many a crash made us send again,
 * and how many completed ones were sent again: always none), the attempts of each task, the sandboxes made, and the
 * agents crashed on purpose ([`chaos.ts`](./chaos.ts)): those still down, and those just back. And what the game
 * draws on each district: the buildings placed so far, the tiles sent back, the latest invocation of each agent.
 *
 * A request is completed once its agent goes on to its next request: pi stores a reply before it goes on. A reply
 * that came back the moment the process was killed, before pi stored it, was cut off like any other.
 */
function traced(run: string) {
  const file = traceFile(run);
  let t = runs.get(run);
  const size = existsSync(file) ? statSync(file).size : 0;
  if (t === undefined || size < t.read) {
    t = {
      read: 0,
      rest: '',
      c: { requests: 0, repeated: 0, repeatedCompleted: 0, retries: 0, startedTwice: 0, sandboxes: 0 },
      crashes: { crashed: 0, back: 0 },
      started: new Set(),
      completed: new Set(),
      answered: new Map(),
      invocations: new Map(),
      latest: new Map(),
      down: new Map(),
      back: new Map(),
      sites: new Map(),
    };
    runs.set(run, t);
  }
  if (size > t.read) {
    const chunk = Buffer.alloc(size - t.read);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, chunk, 0, chunk.length, t.read);
    } finally {
      closeSync(fd);
    }
    t.read = size;
    const lines = (t.rest + chunk.toString('utf8')).split('\n');
    t.rest = lines.pop()!;
    for (const line of lines) take(t, run, line);
  }
  const { c, crashes } = t;
  c.startedTwice = [...t.invocations.values()].filter((s) => s.size > 1).length;
  return {
    counters: { ...c, ...crashes, down: t.down.size },
    down: [...t.down.keys()],
    retries: t.down,
    back: [...t.back].filter(([, at]) => Date.now() - at < BACK_MS).map(([key]) => key),
    latest: t.latest,
    sites: t.sites,
  };
}

/** One line of the trace: `<time> <kind> <agent key> ...`. */
function take(t: Traced, run: string, line: string) {
  const [time, kind, key, ...f] = line.split(' ');
  if (key === undefined || !key.startsWith(`${run}:`)) return;
  const { c } = t;
  const site = (d: string) => {
    let s = t.sites.get(d);
    if (s === undefined) t.sites.set(d, (s = { placed: new Map(), bad: new Set() }));
    return s;
  };
  switch (kind) {
    case 'crash':
      // crash <retry after, ms>
      t.crashes.crashed++;
      t.down.set(key, Number(time) + Number(f[0] ?? 0));
      break;
    case 'attempt': {
      // attempt <task> <invocation> <n>
      if (t.down.delete(key)) {
        t.crashes.back++;
        t.back.set(key, Number(time));
      }
      const task = `${key} ${f[0]}`;
      t.invocations.set(task, (t.invocations.get(task) ?? new Set()).add(f[1]!));
      t.latest.set(key, { id: f[1]!, attempt: Number(f[2]) });
      if (Number(f[2]) > 1) c.retries++;
      break;
    }
    case 'model': {
      // model start|done <request>
      const id = `${key} ${f[1]}`;
      if (f[0] === 'start') {
        const before = t.answered.get(key);
        if (before !== undefined && before !== id) t.completed.add(before);
        t.answered.delete(key);
        c.requests++;
        if (t.started.has(id)) c.repeated++;
        if (t.completed.has(id)) c.repeatedCompleted++;
        t.started.add(id);
      } else t.answered.set(key, id);
      break;
    }
    case 'sandbox':
      c.sandboxes++;
      break;
    case 'place': {
      // place <index> <building> <x> <y>, by a district's builder: a building placed again has moved.
      const d = /:district:(d\d+)$/.exec(key)?.[1];
      if (d === undefined) break;
      const s = site(d);
      const before = s.placed.get(Number(f[0]));
      if (before) s.bad.delete(`${before[1]},${before[2]}`);
      s.placed.set(Number(f[0]), [f[1]!, Number(f[2]), Number(f[3])]);
      break;
    }
    case 'reject': {
      // reject <x> <y>, by a district's inspector: the tile of the building to move.
      const d = /:inspect:(d\d+)$/.exec(key)?.[1];
      if (d !== undefined) site(d).bad.add(`${f[0]},${f[1]}`);
      break;
    }
  }
}

/**
 * The swarm by role, for the stage's tree: each role's agents (keys; a fix goes to the agent of the work), how many are
 * at work, down after a crash, just back, waiting for a person, done; and how many tasks the planner and the surveyor
 * posted.
 */
function swarm(run: string, tasks: TaskRow[], down: Set<string>, back: Set<string>) {
  const agents = new Map<string, { role: string; statuses: Set<string> }>();
  for (const t of tasks) {
    const key = `${run}:${t.agent ?? t.id}`;
    let a = agents.get(key);
    if (a === undefined) agents.set(key, (a = { role: t.role, statuses: new Set() }));
    a.statuses.add(t.status);
  }
  const roles: Record<string, Record<'agents' | 'working' | 'down' | 'back' | 'person' | 'done', number>> = {};
  for (const [key, a] of agents) {
    const r = (roles[a.role] ??= { agents: 0, working: 0, down: 0, back: 0, person: 0, done: 0 });
    r.agents++;
    if (a.statuses.has('running')) {
      if (down.has(key)) r.down++;
      else r.working++;
      if (back.has(key)) r.back++;
    } else if (a.statuses.has('person')) r.person++;
    else if ([...a.statuses].every((s) => s === 'done')) r.done++;
  }
  const bySurveyor = tasks.filter((t) => /^(district|inspect):/.test(t.id)).length;
  const fixes = tasks.filter((t) => t.id.startsWith('fix:')).length;
  const planned = tasks.length > 0 ? tasks.length - 1 - bySurveyor - fixes : 0;
  return { tasks: tasks.length, roles, posted: { planner: planned, surveyor: bySurveyor } };
}

/** The most agents seen working at once in each run, while this process has watched it. */
const peaks = new Map<string, number>();

async function state(run: string) {
  // While the agents' process is down the run stands still, and the page keeps what it showed last; while the board's
  // is, nothing answers the view.
  const [agentsUp, boardUp] = await Promise.all([listening(SWARM), listening(BOARD)]);
  if (!agentsUp || !boardUp) return { run, up: false, counters: traced(run).counters, peak: peaks.get(run) ?? 0 };
  const board = (await ingress(`board/${run}/state`)) as Board;
  const working = board.tasks.filter((t) => t.status === 'running').length;
  peaks.set(run, Math.max(peaks.get(run) ?? 0, working));
  return { run, up: true, board, counters: traced(run).counters, peak: peaks.get(run) };
}

/**
 * The game as it is being built: the volume, with a manifest of the buildings whose review is done and of what is
 * under way on the others. Once the land is surveyed, it adds the districts whose inspection is done and what each
 * other district is going through, which the game shows on its plot (`surveyed`, and `land` once districts are under
 * way, for the game's small city to give way to the land).
 */
async function manifest(run: string) {
  const board = (await ingress(`board/${run}/state`)) as Board;
  const by = new Map(board.tasks.map((t) => [t.id, t]));
  const done = new Set(board.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const approved = BUILDINGS.filter((b) => done.has(`review:${b.id}`)).map((b) => b.id);
  // What a coder, a reviewer or a fix is doing on each building that is not approved yet.
  const work: Record<string, string> = {};
  for (const t of board.tasks) {
    const m = /^(build|review|fix):([a-z]+)(?:#\d+)?$/.exec(t.id);
    if (t.status === 'running' && m) work[m[2]!] = m[1]!;
  }
  const { down, back, latest, sites, retries } = traced(run);
  const [isDown, isBack] = [new Set(down), new Set(back)];
  const manifest: Record<string, unknown> = {
    buildings: approved,
    all: BUILDINGS.map((b) => b.id),
    kinds: BUILDINGS.map(({ id, name, icon }) => ({ id, name, icon })),
    work,
    version: done.size,
    swarm: swarm(run, board.tasks, isDown, isBack),
  };
  const fixing = new Set(
    board.tasks
      .filter((t) => t.status === 'running' && /^fix:d\d+#/.test(t.id))
      .map((t) => /^fix:(d\d+)/.exec(t.id)![1]),
  );
  const districts: string[] = [];
  const status: Record<string, string> = {};
  // What the game draws on each district under way: the buildings placed so far (by index), the tiles its inspector
  // sent back, and the agent at work, with its latest invocation, for the Restate UI.
  const site: Record<string, unknown> = {};
  for (const t of board.tasks) {
    if (!t.id.startsWith('district:')) continue;
    const d = t.id.slice('district:'.length);
    const inspection = by.get(`inspect:${d}`)?.status;
    if (inspection === 'done') {
      districts.push(d);
      continue;
    }
    // The district's agent at work: its builder (building, or fixing what its inspector sent back), or its inspector.
    // Crashed: down until Restate retries it; then back for a moment, while it is still the one at work.
    let key: string;
    if (fixing.has(d) || t.status === 'running') key = `${run}:district:${d}`;
    else if (inspection === 'running') key = `${run}:inspect:${d}`;
    else continue;
    if (isDown.has(key)) status[d] = 'crashed';
    else if (isBack.has(key)) status[d] = 'back';
    else if (fixing.has(d)) status[d] = 'fixing';
    else status[d] = t.status === 'running' ? 'building' : 'inspecting';
    const placed = sites.get(d)?.placed ?? new Map();
    site[d] = {
      agent: key.includes(':inspect:') ? 'inspector' : 'builder',
      placed: [...placed.keys()].sort((a, b) => a - b).map((i) => placed.get(i)),
      bad: [...(sites.get(d)?.bad ?? [])].map((xy) => xy.split(',').map(Number)),
      invocation: latest.get(key)?.id,
      attempt: latest.get(key)?.attempt,
      retry: retries.get(key),
    };
  }
  const plots = join(volume(run), 'plots.json');
  if (existsSync(plots)) {
    const { n, seed } = JSON.parse(readFileSync(plots, 'utf8')) as { n: number; seed: number };
    Object.assign(manifest, { surveyed: { n, seed }, districts, status, sites: site, ui: RESTATE_UI, now: Date.now() });
    if (districts.length > 0 || Object.keys(status).length > 0) manifest.land = { n, seed };
  }
  return manifest;
}

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };

// Reloads itself until the engine's coder has pushed the game's page to the volume.
const WAITING = `<!DOCTYPE html><meta http-equiv="refresh" content="2"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#14171d;
  color:#6c7386;font:14px system-ui"><span id="w">Waiting for the engine…</span><script>if (/stage/.test(location.search)) w.remove();</script></body>`;

async function files(res: ServerResponse, root: string, path: string, run: string, live: boolean) {
  if (live && path === 'manifest.json') return send(res, 200, TYPES['.json']!, JSON.stringify(await manifest(run)));
  const file = normalize(join(root, path || 'index.html'));
  if (!file.startsWith(root)) return send(res, 403, 'text/plain', 'no');
  if (!existsSync(file)) {
    return path === '' || path === 'index.html'
      ? send(res, 200, 'text/html', WAITING)
      : send(res, 404, 'text/plain', '');
  }
  send(res, 200, TYPES[extname(file)] ?? 'application/octet-stream', readFileSync(file));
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
  const served = /^\/(game|site)\/([\w-]+)\/(.*)$/.exec(url.pathname);
  try {
    if (served) {
      const [, kind, run, path] = served as unknown as [string, string, string, string];
      return await files(res, kind === 'game' ? volume(run) : site(run), path, run, kind === 'game');
    }
    const page = PAGES[url.pathname];
    if (req.method === 'GET' && page) return send(res, 200, 'text/html', readFileSync(page));
    let answer: unknown;
    if (req.method === 'GET' && url.pathname === '/api/setup') {
      answer = { goal: GOAL, buildings: BUILDINGS, districts: DISTRICTS };
    } else if (req.method === 'GET' && url.pathname === '/api/state')
      answer = await state(url.searchParams.get('run')!);
    else if (req.method === 'POST' && url.pathname === '/api/start') {
      const { run, districts } = await body(req);
      answer = await ingress(`board/${run}/start`, { districts: Number(districts ?? DISTRICTS) });
    } else if (req.method === 'POST' && url.pathname === '/api/crash') {
      const { run, count } = await body(req);
      answer = await ingress(`chaos/${run}/crash`, { count: Number(count ?? 10) });
    } else if (req.method === 'POST' && url.pathname === '/api/decide') {
      const { run, id, approve } = await body(req);
      answer = await ingress(`board/${run}/decide`, { id, approve });
    } else return send(res, 404, 'text/plain', 'not found');
    send(res, 200, 'application/json', JSON.stringify(answer ?? null));
  } catch (error) {
    send(res, 502, 'application/json', JSON.stringify({ error: String(error) }));
  }
}).listen(PORT, () => console.log(`dashboard on http://localhost:${PORT}`));
