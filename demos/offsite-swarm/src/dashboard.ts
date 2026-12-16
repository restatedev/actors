/**
 * The demo's dashboard, a process of its own so that it stays up while the swarm's process is killed. It serves
 * `public/index.html` and reads the actors' views through Restate's ingress: the board, the budget, the inventory.
 *
 *   node src/dashboard.ts          # http://localhost:3000
 *
 * RESTATE_INGRESS (default http://localhost:8080), SWARM (the swarm's address, default http://localhost:9080).
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { CATALOG, itemKey, OFFSITE, ROSTER, type ItemId } from './roster.ts';
import { REQUESTS_LOG } from './scripted.ts';

const INGRESS = process.env.RESTATE_INGRESS ?? 'http://localhost:8080';
const SWARM = process.env.SWARM ?? 'http://localhost:9080';
const PORT = Number(process.env.DASHBOARD_PORT ?? 3000);
const PAGE = new URL('../public/index.html', import.meta.url);

export const REQUEST = `Plan the team offsite in ${OFFSITE.city}, ${OFFSITE.dates}: ${ROSTER.length} people, €${OFFSITE.budget.toLocaleString('en')} budget.`;

async function view(path: string): Promise<unknown> {
  // Views run in the swarm's process: if it dies mid-request, Restate holds the call until it is back.
  const response = await fetch(`${INGRESS}/${path}`, { signal: AbortSignal.timeout(2_000) });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

async function call(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(`${INGRESS}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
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
 * The model requests of one run, from the log the scripted model writes: how many started, how many were sent again
 * after a crash cut them off, and how many were sent again although they had completed (always zero).
 */
function requests(offsite: string) {
  if (!existsSync(REQUESTS_LOG)) return null;
  const started = new Map<string, number>();
  const completed = new Set<string>();
  let total = 0;
  let repeated = 0;
  let repeatedCompleted = 0;
  for (const line of readFileSync(REQUESTS_LOG, 'utf8').split('\n')) {
    const [what, , who, request] = line.split(' ');
    if (who === undefined || (who !== offsite && !who.startsWith(`${offsite}:`))) continue;
    const id = `${who} ${request}`;
    if (what === 'start') {
      total++;
      if (started.has(id)) repeated++;
      if (completed.has(id)) repeatedCompleted++;
      started.set(id, (started.get(id) ?? 0) + 1);
    } else if (what === 'done') {
      completed.add(id);
    }
  }
  return { total, completed: completed.size, repeated, repeatedCompleted };
}

async function state(offsite: string) {
  // While the swarm's process is down nothing can answer a view: the page keeps what it showed last.
  if (!(await swarmUp())) return { offsite, up: false, requests: requests(offsite) };
  const [board, budget, ...items] = await Promise.all([
    view(`board/${offsite}/state`),
    view(`budget/${offsite}/status`),
    ...Object.keys(CATALOG).map((i) => view(`inventory/${itemKey(offsite, i as ItemId)}/status`)),
  ]);
  return { offsite, up: true, board, budget, items, requests: requests(offsite) };
}

async function body(req: IncomingMessage): Promise<Record<string, string>> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text === '' ? {} : JSON.parse(text);
}

const routes: Record<string, (req: IncomingMessage, url: URL) => Promise<unknown>> = {
  'GET /api/setup': async () => ({ offsite: OFFSITE, roster: ROSTER, catalog: CATALOG, request: REQUEST }),
  'GET /api/state': async (_req, url) => state(url.searchParams.get('offsite') ?? 'lisbon'),
  // A send: answers at once with the coordinator's invocation id.
  'POST /api/start': async (req) => {
    const { offsite } = await body(req);
    return call(`coordinator/${encodeURIComponent(offsite!)}/plan/send`, REQUEST);
  },
  'POST /api/decide': async (req) => {
    const { key, decision } = await body(req);
    return call(`approvals/${encodeURIComponent(key!)}/decide`, decision);
  },
};

function send(res: ServerResponse, status: number, type: string, data: string | Buffer) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(data);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, 'text/html', readFileSync(PAGE));
    const route = routes[`${req.method} ${url.pathname}`];
    if (route === undefined) return send(res, 404, 'text/plain', 'not found');
    send(res, 200, 'application/json', JSON.stringify(await route(req, url)));
  } catch (error) {
    send(res, 502, 'application/json', JSON.stringify({ error: String(error) }));
  }
}).listen(PORT, () => console.log(`dashboard on http://localhost:${PORT}`));
