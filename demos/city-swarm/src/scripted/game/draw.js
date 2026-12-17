// The renderer: a tile of ground, a building, an emoji, on a 2D canvas. The game draws with it, and so does the
// dashboard's stage, which draws the city as the agents build it.
import { TERRAIN } from './engine.js';

/** Tile (x, y) of the map `terrain`, at `S` pixels a tile: its ground, with trees on forest and a stone on rock. */
export function drawTile(o, terrain, x, y, S) {
  const t = terrain[y][x];
  o.fillStyle = TERRAIN[t];
  o.fillRect(x * S, y * S, S, S);
  if (t === 'forest') {
    o.fillStyle = '#1f4420';
    o.beginPath();
    o.arc(x * S + S * 0.35, y * S + S * 0.45, S * 0.22, 0, 7);
    o.arc(x * S + S * 0.68, y * S + S * 0.62, S * 0.18, 0, 7);
    o.fill();
  }
  if (t === 'rock') {
    o.fillStyle = '#5f5c55';
    o.fillRect(x * S + S * 0.2, y * S + S * 0.5, S * 0.35, S * 0.25);
  }
}

/**
 * Building `b` on tile (x, y): a square of its color with its icon. `pending`, while it is built: see-through, in a
 * dashed frame. `grow` scales it, as it pops up; `icons: false` leaves the icon out, where a tile is too small for it.
 */
export function drawBuilding(o, b, x, y, S, { pending = false, grow = 1, icons = true, round = S * 0.12 } = {}) {
  const s = S * 0.86 * grow;
  const [cx, cy] = [x * S + S / 2, y * S + S / 2];
  o.globalAlpha = pending ? 0.82 : 1;
  o.fillStyle = b.color;
  o.beginPath();
  o.roundRect(cx - s / 2, cy - s / 2, s, s, Math.max(2, round));
  o.fill();
  if (pending) {
    o.setLineDash([Math.max(2, S * 0.16), Math.max(2, S * 0.1)]);
    o.strokeStyle = 'rgba(255,255,255,0.95)';
    o.lineWidth = Math.max(1, S * 0.06);
    o.stroke();
    o.setLineDash([]);
  }
  o.globalAlpha = 1;
  if (icons) emoji(o, b.icon, cx, cy + 1, s * 0.62);
}

const sprites = new Map();

/** An emoji `px` pixels wide, centered on (x, y): drawn once into a canvas of its own, then copied, which is quicker. */
export function emoji(o, ch, x, y, px) {
  const size = Math.max(8, Math.ceil((px * (globalThis.devicePixelRatio || 1)) / 6) * 6);
  let sprite = sprites.get(ch + size);
  if (sprite === undefined) {
    sprite = document.createElement('canvas');
    sprite.width = sprite.height = Math.ceil(size * 1.3);
    const e = sprite.getContext('2d');
    e.font = `${size}px serif`;
    e.textAlign = 'center';
    e.textBaseline = 'middle';
    e.fillText(ch, sprite.width / 2, sprite.height / 2 + size * 0.05);
    sprites.set(ch + size, sprite);
  }
  o.drawImage(sprite, x - px * 0.65, y - px * 0.65, px * 1.3, px * 1.3);
}
