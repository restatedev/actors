/**
 * What the swarm builds: a browser city-builder with 16 kinds of buildings, in production chains. A building takes
 * what the buildings it `requires` make (the mill grinds the farm's wheat), so its code is written and tested on top
 * of theirs: the game's tech tree is the swarm's task graph.
 */

export interface Building {
  id: string;
  name: string;
  icon: string;
  tier: 0 | 1 | 2 | 3;
  requires: string[];
}

export const BUILDINGS: Building[] = [
  { id: 'farm', name: 'Farm', icon: '🌾', tier: 0, requires: [] },
  { id: 'lumberjack', name: 'Lumberjack', icon: '🪓', tier: 0, requires: [] },
  { id: 'quarry', name: 'Quarry', icon: '🪨', tier: 0, requires: [] },
  { id: 'mine', name: 'Mine', icon: '⛏️', tier: 0, requires: [] },
  { id: 'well', name: 'Well', icon: '💧', tier: 0, requires: [] },
  { id: 'house', name: 'House', icon: '🏠', tier: 0, requires: [] },
  { id: 'mill', name: 'Mill', icon: '🌀', tier: 1, requires: ['farm'] },
  { id: 'sawmill', name: 'Sawmill', icon: '🪚', tier: 1, requires: ['lumberjack'] },
  { id: 'mason', name: 'Mason', icon: '🧱', tier: 1, requires: ['quarry'] },
  { id: 'smelter', name: 'Smelter', icon: '🔥', tier: 1, requires: ['mine', 'lumberjack'] },
  { id: 'bakery', name: 'Bakery', icon: '🥖', tier: 2, requires: ['mill', 'well'] },
  { id: 'carpenter', name: 'Carpenter', icon: '🪑', tier: 2, requires: ['sawmill'] },
  { id: 'blacksmith', name: 'Blacksmith', icon: '⚒️', tier: 2, requires: ['smelter'] },
  { id: 'brewery', name: 'Brewery', icon: '🍺', tier: 2, requires: ['farm', 'well'] },
  { id: 'market', name: 'Market', icon: '🏪', tier: 3, requires: ['bakery', 'carpenter', 'brewery'] },
  { id: 'monument', name: 'Monument', icon: '🗿', tier: 3, requires: ['mason', 'blacksmith', 'house'] },
];

export const building = (id: string): Building => {
  const found = BUILDINGS.find((b) => b.id === id);
  if (found === undefined) throw new Error(`the game has no building ${id}`);
  return found;
};

/** The buildings `id` takes from, directly or not, then `id` itself: an order in which each comes after its inputs. */
export function chain(id: string): string[] {
  const order: string[] = [];
  const visit = (b: string) => {
    for (const r of building(b).requires) visit(r);
    if (!order.includes(b)) order.push(b);
  };
  visit(id);
  return order;
}

export const ROLES = [
  'planner',
  'coder',
  'reviewer',
  'surveyor',
  'builder',
  'inspector',
  'integrator',
  'person',
] as const;
export type Role = (typeof ROLES)[number];

/** The roles whose verdict can send work back to the agent that did it (the board's `review`). */
export const REVIEWERS: readonly Role[] = ['reviewer', 'inspector'];

/**
 * A task on the board. `agent` names the agent that runs it, an actor key under the run: `<run>:<agent>`, by default
 * `<run>:<id>`, a new agent. A task given an existing agent goes to that agent, which remembers its earlier tasks.
 */
export interface Task {
  id: string;
  role: Role;
  title: string;
  deps: string[];
  agent?: string;
  brief?: string;
  /** Tasks posted earlier that must also wait for this one (an inspection blocks the integration). */
  blocks?: string[];
}

export const GOAL =
  'Build a browser city-builder with 16 kinds of buildings in production chains, and settle its land.';

/** How many districts a run settles, unless its start says otherwise. */
export const DISTRICTS = 200;

/**
 * The graph a planner makes of the goal: an engine, then each building on top of those it takes from, and a survey
 * of the land, whose surveyor posts a builder and an inspector for each district.
 */
export function taskGraph(districts: number): Task[] {
  return [
    { id: 'engine', role: 'coder', title: 'Engine', deps: [], brief: 'The map, the tick, the stock, the renderer.' },
    {
      id: 'survey',
      role: 'surveyor',
      title: 'Survey the land',
      deps: ['engine'],
      brief: `Split the land into ${districts} districts, zone each by its ground, and post a builder and an inspector for each.`,
    },
    ...BUILDINGS.flatMap((b): Task[] => [
      {
        id: `build:${b.id}`,
        role: 'coder',
        title: `Build the ${b.name}`,
        // On top of the engine and of the reviewed code of what it takes from.
        deps: ['engine', ...b.requires.map((r) => `review:${r}`)],
      },
      { id: `review:${b.id}`, role: 'reviewer', title: `Review the ${b.name}`, deps: [`build:${b.id}`] },
    ]),
    {
      id: 'integrate',
      role: 'integrator',
      title: 'Integrate and simulate',
      // And every district's inspection, which the surveyor adds when it posts them.
      deps: [...BUILDINGS.map((b) => `review:${b.id}`), 'survey'],
    },
    { id: 'approve', role: 'person', title: 'Approve the release', deps: ['integrate'] },
    { id: 'deploy', role: 'integrator', title: 'Deploy', deps: ['approve'], agent: 'integrate' },
  ];
}
