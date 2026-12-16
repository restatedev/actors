/**
 * The offsite's data: who is coming, from where, what each of them prefers, and what Lisbon has to offer. Plain
 * constants, the same in every process: the actors' state lives in their databases, not here.
 */

export const OFFSITE = {
  city: 'Lisbon',
  dates: 'March 15–18, 2027',
  budget: 60_000,
} as const;

export type Cabin = 'economy' | 'business';

/** Return fares to Lisbon, in euros. */
export const FARES: Record<string, Record<Cabin, number>> = {
  Berlin: { economy: 190, business: 780 },
  London: { economy: 160, business: 690 },
  Paris: { economy: 150, business: 640 },
  Amsterdam: { economy: 170, business: 720 },
  Madrid: { economy: 110, business: 480 },
  'Tel Aviv': { economy: 340, business: 1450 },
  'New York': { economy: 720, business: 3100 },
  'San Francisco': { economy: 860, business: 3900 },
  Zurich: { economy: 210, business: 850 },
  Stockholm: { economy: 260, business: 990 },
};

/** What the inventory actors sell: one key per item, each with a fixed number of places. */
export interface Item {
  name: string;
  kind: 'hotel' | 'activity';
  capacity: number;
  /** Euros per person: three nights for a hotel. */
  price: number;
}

export const CATALOG = {
  alfama: { name: 'Hotel Alfama', kind: 'hotel', capacity: 30, price: 540 },
  baixa: { name: 'Casa Baixa', kind: 'hotel', capacity: 20, price: 420 },
  kayak: { name: 'Kayak on the Tagus', kind: 'activity', capacity: 12, price: 60 },
  surf: { name: 'Surf at Carcavelos', kind: 'activity', capacity: 10, price: 70 },
  food: { name: 'Alfama food tour', kind: 'activity', capacity: 16, price: 55 },
  sintra: { name: 'Sintra hike', kind: 'activity', capacity: 14, price: 45 },
  tiles: { name: 'Azulejo workshop', kind: 'activity', capacity: 8, price: 50 },
} as const satisfies Record<string, Item>;

export type ItemId = keyof typeof CATALOG;
export const HOTELS = ['alfama', 'baixa'] as const satisfies readonly ItemId[];
export const ACTIVITIES = ['kayak', 'surf', 'food', 'sintra', 'tiles'] as const satisfies readonly ItemId[];

export interface Person {
  id: string;
  name: string;
  from: string;
  cabin: Cabin;
  /** Hotels, most wanted first. */
  hotels: ItemId[];
  /** Activities, most wanted first. */
  activities: ItemId[];
}

const NAMES = [
  'Ana', 'Ben', 'Chen', 'Dara', 'Elif', 'Farah', 'Gabe', 'Hana', 'Ivan', 'Jonas',
  'Kai', 'Lena', 'Mateo', 'Nadia', 'Omar', 'Priya', 'Quinn', 'Rosa', 'Sven', 'Tariq',
  'Uma', 'Vera', 'Wen', 'Xavi', 'Yara', 'Zane', 'Aiko', 'Bruno', 'Clara', 'Dmitri',
  'Esme', 'Felix', 'Gita', 'Hugo', 'Inés', 'Jakob', 'Kofi', 'Lior', 'Mira', 'Noor',
]; // prettier-ignore

const CITIES = Object.keys(FARES);

// Seven tastes, in turn: 18 of the 40 want the kayak tour first, and it has 12 places.
const TASTES: ItemId[][] = [
  ['kayak', 'food', 'sintra'],
  ['kayak', 'surf', 'tiles'],
  ['surf', 'kayak', 'food'],
  ['food', 'sintra', 'tiles'],
  ['kayak', 'sintra', 'surf'],
  ['sintra', 'food', 'kayak'],
  ['tiles', 'food', 'surf'],
];

/** Two of them ask for business class, which needs a manager's approval. */
const BUSINESS = new Set(['Gabe', 'Rosa']);

export const ROSTER: Person[] = NAMES.map((name, i) => ({
  id: name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase(),
  name,
  from: CITIES[i % CITIES.length]!,
  cabin: BUSINESS.has(name) ? 'business' : 'economy',
  // 35 want Hotel Alfama first, and it has 30 rooms.
  hotels: i % 8 === 5 ? ['baixa', 'alfama'] : ['alfama', 'baixa'],
  activities: TASTES[i % TASTES.length]!,
}));

const byId = new Map(ROSTER.map((p) => [p.id, p]));

/** An attendee's key is `<offsite>:<person>`, so every run of the demo starts from empty databases. */
export const attendeeKey = (offsite: string, person: string) => `${offsite}:${person}`;

/** An inventory key is `<offsite>:<item>`. */
export const itemKey = (offsite: string, item: ItemId) => `${offsite}:${item}`;

/** The offsite and the last part of a key made by `attendeeKey` or `itemKey`. */
export function splitKey(key: string): [offsite: string, rest: string] {
  const at = key.lastIndexOf(':');
  return [key.slice(0, at), key.slice(at + 1)];
}

export function person(id: string): Person {
  const found = byId.get(id);
  if (found === undefined) throw new Error(`no one called ${id} is coming`);
  return found;
}

export function item(id: string): Item {
  const found = (CATALOG as Record<string, Item>)[id];
  if (found === undefined) throw new Error(`Lisbon has no ${id}`);
  return found;
}
