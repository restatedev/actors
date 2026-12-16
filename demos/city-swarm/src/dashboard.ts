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
import { BUILDINGS, GOAL } from './spec.ts';
import { TRACE } from './trace.ts';

const INGRESS = process.env.RESTATE_INGRESS ?? 'http://localhost:8080';
const SWARM = process.env.SWARM ?? 'http://localhost:9080';
const PORT = Number(process.env.DASHBOARD_PORT ?? 3000);
const PAGE = new URL('../public/index.html', import.meta.url);

interface TaskRow {
  id: string;
  status: string;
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

/**
 * The run's counters, from the trace the swarm writes: model requests (and how many a crash made us send again,
 * and how many completed ones were sent again: always none), the attempts of each task, the sandboxes made.
 */
function counters(run: string) {
  const prefix = `${run}:`;
  const started = new Set<string>();
  const completed = new Set<string>();
  const invocations = new Map<string, Set<string>>();
  const c = { requests: 0, repeated: 0, repeatedCompleted: 0, retries: 0, startedTwice: 0, sandboxes: 0 };
  if (!existsSync(TRACE)) return c;
  for (const line of readFileSync(TRACE, 'utf8').split('\n')) {
    const [, kind, ...f] = line.split(' ');
    if (kind === 'model' && f[1]?.startsWith(prefix)) {
      const id = `${f[1]} ${f[2]}`;
      if (f[0] === 'start') {
        c.requests++;
        if (started.has(id)) c.repeated++;
        if (completed.has(id)) c.repeatedCompleted++;
        started.add(id);
      } else completed.add(id);
    } else if (kind === 'attempt' && f[0]?.startsWith(prefix)) {
      const task = `${f[0]} ${f[1]}`;
      invocations.set(task, (invocations.get(task) ?? new Set()).add(f[2]!));
      if (Number(f[3]) > 1) c.retries++;
    } else if (kind === 'sandbox' && f[0]?.startsWith(prefix)) c.sandboxes++;
  }
  c.startedTwice = [...invocations.values()].filter((s) => s.size > 1).length;
  return c;
}

async function state(run: string) {
  // While the swarm's process is down nothing can answer the view: the page keeps what it showed last.
  if (!(await swarmUp())) return { run, up: false, counters: counters(run) };
  return { run, up: true, board: await ingress(`board/${run}/state`), counters: counters(run) };
}

/** The game as it is being built: the volume, with a manifest of the buildings whose review is done. */
async function manifest(run: string) {
  const board = (await ingress(`board/${run}/state`)) as { tasks: TaskRow[] };
  const done = new Set(board.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const approved = BUILDINGS.filter((b) => done.has(`review:${b.id}`)).map((b) => b.id);
  return { buildings: approved, all: BUILDINGS.map((b) => b.id), version: done.size };
}

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };

// Reloads itself until the engine's coder has pushed the game's page to the volume.
const WAITING = `<!DOCTYPE html><meta http-equiv="refresh" content="2"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#14171d;
  color:#6c7386;font:14px system-ui">Waiting for the engine…</body>`;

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
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, 'text/html', readFileSync(PAGE));
    let answer: unknown;
    if (req.method === 'GET' && url.pathname === '/api/setup') answer = { goal: GOAL, buildings: BUILDINGS };
    else if (req.method === 'GET' && url.pathname === '/api/state') answer = await state(url.searchParams.get('run')!);
    else if (req.method === 'POST' && url.pathname === '/api/start') {
      answer = await ingress(`board/${(await body(req)).run}/start`, null);
    } else if (req.method === 'POST' && url.pathname === '/api/decide') {
      const { run, id, approve } = await body(req);
      answer = await ingress(`board/${run}/decide`, { id, approve });
    } else return send(res, 404, 'text/plain', 'not found');
    send(res, 200, 'application/json', JSON.stringify(answer ?? null));
  } catch (error) {
    send(res, 502, 'application/json', JSON.stringify({ error: String(error) }));
  }
}).listen(PORT, () => console.log(`dashboard on http://localhost:${PORT}`));
