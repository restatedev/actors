/**
 * The demo's dashboard, a process of its own so that it stays up while the swarm's process is killed. It serves
 * `public/index.html`, reads the board's view through Restate's ingress, and serves the game twice: as it is being
 * built (`/game/<run>/`: the shared volume, with only the buildings whose review is done) and as deployed
 * (`/site/<run>/`).
 *
 *   node src/dashboard.ts          # http://localhost:3000
 *
 * RESTATE_INGRESS (default http://localhost:8080), SWARM (the swarm's address, default http://localhost:9080).
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { site, volume } from './sandbox.ts';
import { BUILDINGS, DISTRICTS, GOAL } from './spec.ts';
import { traceFile } from './trace.ts';

const INGRESS = process.env.RESTATE_INGRESS ?? 'http://localhost:8080';
const SWARM = process.env.SWARM ?? 'http://localhost:9080';
const PORT = Number(process.env.DASHBOARD_PORT ?? 3000);
// The city, and the details: the task board, the counters and what happened.
const PAGES: Record<string, URL> = {
  '/': new URL('../public/index.html', import.meta.url),
  '/board': new URL('../public/board.html', import.meta.url),
};

interface TaskRow {
  id: string;
  status: string;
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
    // The board's view runs in the swarm's process: if it dies mid-request, Restate holds the call.
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

/** Whether the swarm's process accepts connections (it speaks HTTP/2 without TLS, so a connect is the test). */
function swarmUp(): Promise<boolean> {
  const { hostname, port } = new URL(SWARM);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port), timeout: 500 });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
  });
}

/** How long a district shows that its crashed agent is back. */
const BACK_MS = 3000;

/**
 * The run's counters, from the trace the swarm writes: model requests (and how many a crash made us send again,
 * and how many completed ones were sent again: always none), the attempts of each task, the sandboxes made, and the
 * agents crashed on purpose ([`chaos.ts`](./chaos.ts)): those still down, and those just back.
 *
 * A request is completed once its agent goes on to its next request: pi stores a reply before it goes on. A reply
 * that came back the moment the process was killed, before pi stored it, was cut off like any other.
 */
function traced(run: string) {
  const prefix = `${run}:`;
  const started = new Set<string>();
  const completed = new Set<string>();
  const answered = new Map<string, string>();
  const invocations = new Map<string, Set<string>>();
  const c = { requests: 0, repeated: 0, repeatedCompleted: 0, retries: 0, startedTwice: 0, sandboxes: 0 };
  // An agent crashed on purpose is down until its next attempt starts.
  const down = new Map<string, number>();
  const back = new Map<string, number>();
  const crashes = { crashed: 0, back: 0 };
  const file = traceFile(run);
  if (!existsSync(file)) return { counters: { ...c, ...crashes, down: 0 }, down: [], back: [] };
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    // `<time> <kind> <agent key> ...`: model start|done <request>, attempt <task> <invocation> <n>, sandbox, crash.
    const [time, kind, ...f] = line.split(' ');
    if (kind === 'crash' && f[0]?.startsWith(prefix)) {
      crashes.crashed++;
      down.set(f[0], Number(time));
      continue;
    }
    if (kind === 'attempt' && f[0] && down.delete(f[0])) {
      crashes.back++;
      back.set(f[0], Number(time));
    }
    if (kind === 'model' && f[0]?.startsWith(prefix)) {
      const id = `${f[0]} ${f[2]}`;
      if (f[1] === 'start') {
        const before = answered.get(f[0]);
        if (before !== undefined && before !== id) completed.add(before);
        answered.delete(f[0]);
        c.requests++;
        if (started.has(id)) c.repeated++;
        if (completed.has(id)) c.repeatedCompleted++;
        started.add(id);
      } else answered.set(f[0], id);
    } else if (kind === 'attempt' && f[0]?.startsWith(prefix)) {
      const task = `${f[0]} ${f[1]}`;
      invocations.set(task, (invocations.get(task) ?? new Set()).add(f[2]!));
      if (Number(f[3]) > 1) c.retries++;
    } else if (kind === 'sandbox' && f[0]?.startsWith(prefix)) c.sandboxes++;
  }
  c.startedTwice = [...invocations.values()].filter((s) => s.size > 1).length;
  return {
    counters: { ...c, ...crashes, down: down.size },
    down: [...down.keys()],
    back: [...back].filter(([, at]) => Date.now() - at < BACK_MS).map(([key]) => key),
  };
}

/** The most agents seen working at once in each run, while this process has watched it. */
const peaks = new Map<string, number>();

async function state(run: string) {
  // While the swarm's process is down nothing can answer the view: the page keeps what it showed last.
  if (!(await swarmUp())) return { run, up: false, counters: traced(run).counters, peak: peaks.get(run) ?? 0 };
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
  const manifest: Record<string, unknown> = {
    buildings: approved,
    all: BUILDINGS.map((b) => b.id),
    kinds: BUILDINGS.map(({ id, name, icon }) => ({ id, name, icon })),
    work,
    version: done.size,
  };
  const fixing = new Set(
    board.tasks
      .filter((t) => t.status === 'running' && /^fix:d\d+#/.test(t.id))
      .map((t) => /^fix:(d\d+)/.exec(t.id)![1]),
  );
  // A district whose builder or inspector was crashed: down until Restate retries it, then back for a moment.
  const { down, back } = traced(run);
  const of = (keys: string[]) => new Set(keys.map((key) => /:(?:district|inspect):(d\d+)$/.exec(key)?.[1]));
  const [crashed, returned] = [of(down), of(back)];
  const districts: string[] = [];
  const status: Record<string, string> = {};
  for (const t of board.tasks) {
    if (!t.id.startsWith('district:')) continue;
    const d = t.id.slice('district:'.length);
    if (by.get(`inspect:${d}`)?.status === 'done') districts.push(d);
    else if (crashed.has(d)) status[d] = 'crashed';
    else if (returned.has(d)) status[d] = 'back';
    else if (fixing.has(d)) status[d] = 'fixing';
    else if (by.get(`inspect:${d}`)?.status === 'running') status[d] = 'inspecting';
    else if (t.status === 'running') status[d] = 'building';
  }
  const plots = join(volume(run), 'plots.json');
  if (existsSync(plots)) {
    const { n, seed } = JSON.parse(readFileSync(plots, 'utf8')) as { n: number; seed: number };
    Object.assign(manifest, { surveyed: { n, seed }, districts, status });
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
