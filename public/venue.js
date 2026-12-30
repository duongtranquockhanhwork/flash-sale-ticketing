/**
 * The venue seen from above. Every ticket is a light, and it goes on when the
 * ticket is sold. Tickets have no seats, so each zone fills up from left to right.
 */
import { svg } from './svg.js';

const WIDTH = 640;
const CENTER_Y = -86;
const SPREAD = 0.82; // radians to either side of the middle
const FIRST_ROW = 128;
const LAST_ROW = 452;
const AISLE = 40; // holds the name of the zone

export class Venue {
  #zones;

  /** `text` returns the name of a tier; `onPick` is called with a tier id. */
  constructor(root, tiers, onPick) {
    const { rows, pitch } = arrange(tiers);
    this.stage = svg('text', { x: WIDTH / 2, y: 23, class: 'stage-name' });
    this.#zones = tiers.map((tier, i) => {
      const radii = rows[i];
      const seats = place(tier.capacity, radii).map(({ angle, radius }) => {
        const [cx, cy] = point(angle, radius);
        return svg('circle', { cx, cy, r: (pitch * 0.36).toFixed(2), class: 'dot' });
      });
      const label = svg('textPath', { href: `#aisle-${tier.id}`, startOffset: '50%' });
      const middle = (radii[0] + radii.at(-1)) / 2;
      const group = svg(
        'g',
        { class: 'zone' },
        svg('path', {
          class: 'floor',
          d: arc(middle, SPREAD + 0.03),
          'stroke-width': radii.at(-1) - radii[0] + pitch * 1.5,
        }),
        svg('path', { id: `aisle-${tier.id}`, class: 'aisle', d: arc(radii[0] - 14, SPREAD) }),
        svg('text', { class: 'zone-name' }, label),
        ...seats,
      );
      group.addEventListener('click', () => onPick(tier.id));
      return { id: tier.id, group, label, seats };
    });
    root.replaceChildren(
      svg('path', { class: 'stage', d: `M${WIDTH / 2 - 96} 2h192l-16 32h-160z` }),
      this.stage,
      ...this.#zones.map((zone) => zone.group),
    );
  }

  /** Draws the counts of { tierId: { sold, processing, held } }. */
  update(counts) {
    for (const { id, seats } of this.#zones) {
      const { sold, processing, held } = counts[id];
      seats.forEach((seat, i) => {
        const state =
          i < sold
            ? 'dot sold'
            : i < sold + processing
              ? 'dot processing'
              : i < sold + processing + held
                ? 'dot held'
                : 'dot';
        if (seat.getAttribute('class') !== state) seat.setAttribute('class', state);
      });
    }
  }

  label(tierId, text) {
    const { label } = this.#zones.find((zone) => zone.id === tierId);
    if (label.textContent !== text) label.textContent = text;
  }

  select(tierId) {
    for (const { id, group } of this.#zones) group.classList.toggle('chosen', id === tierId);
  }
}

/** Finds the widest spacing at which all rows of all zones still fit. */
function arrange(tiers) {
  for (let pitch = 18; ; pitch *= 0.98) {
    let radius = FIRST_ROW;
    const rows = tiers.map((tier) => {
      const radii = [];
      radius += AISLE - pitch;
      for (let seats = 0; seats < tier.capacity; seats += (2 * SPREAD * radius) / pitch) {
        radius += pitch;
        radii.push(radius);
      }
      return radii;
    });
    if (radius <= LAST_ROW || pitch < 3) return { rows, pitch };
  }
}

/** Shares the seats out over the rows, the longer the row the more, from left to right. */
function place(capacity, radii) {
  const total = radii.reduce((sum, radius) => sum + radius, 0);
  let left = capacity;
  const seats = radii.flatMap((radius, i) => {
    const count = i === radii.length - 1 ? left : Math.round((capacity * radius) / total);
    left -= count;
    return Array.from({ length: count }, (_, n) => ({
      radius,
      angle: SPREAD * ((2 * n + 1) / count - 1),
    }));
  });
  return seats.sort((a, b) => a.angle - b.angle);
}

function point(angle, radius) {
  return [
    (WIDTH / 2 + radius * Math.sin(angle)).toFixed(1),
    (CENTER_Y + radius * Math.cos(angle)).toFixed(1),
  ];
}

function arc(radius, spread) {
  return `M${point(-spread, radius)}A${radius} ${radius} 0 0 0 ${point(spread, radius)}`;
}
