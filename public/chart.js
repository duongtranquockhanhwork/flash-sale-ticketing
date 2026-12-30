/** Tickets over time as stacked areas, with a numbered line for everything that broke. */
import { clock, number, t } from './i18n.js';
import { html, svg } from './svg.js';

const HEIGHT = 250;
const TOP = 22;
const RIGHT = 16;
const BOTTOM = 24;
const LEFT = 38;
const SHORTEST_MS = 30_000;
const LONGEST_MS = 120_000;
const STACK = ['sold', 'processing', 'held'];

export class Chart {
  #opensAt = 0;
  #capacity = 0;
  #points = []; // { at, sold, processing, held }
  #marks = []; // { at, until }
  #hover = null; // the point under the mouse
  #frame = 0;
  #plot = svg('svg', { height: HEIGHT, 'aria-hidden': 'true' });
  #tip = html('div', { className: 'tip', hidden: true });
  #body = html('tbody');
  #head = html('tr');
  #summary = html('summary');
  #empty = html('p', { className: 'fine' });
  #details = html(
    'details',
    {},
    this.#summary,
    html(
      'div',
      { className: 'scroll' },
      html('table', {}, html('thead', {}, this.#head), this.#body),
    ),
  );

  constructor(root) {
    root.append(
      html('div', { className: 'plot' }, this.#plot, this.#tip),
      this.#empty,
      this.#details,
    );
    new ResizeObserver(() => this.draw()).observe(root);
    this.#details.addEventListener('toggle', () => this.draw());
    this.#plot.addEventListener('pointermove', (event) => this.#point(event));
    this.#plot.addEventListener('pointerdown', (event) => this.#point(event));
    this.#plot.addEventListener('pointerleave', () => {
      this.#hover = null;
      this.draw();
    });
  }

  start(sale) {
    this.#opensAt = Date.parse(sale.opensAt);
    this.#capacity = sale.tiers.reduce((sum, tier) => sum + tier.capacity, 0);
    this.#points = [];
    this.#marks = [];
    this.#hover = null;
    this.draw();
  }

  add(point) {
    if (point.at < this.#opensAt) return;
    const last = this.#points.at(-1);
    // Counts only arrive when they change, so the time in between was flat.
    if (last && point.at - last.at > 500) this.#points.push({ ...last, at: point.at - 200 });
    this.#points.push(point);
    if (this.#points.length > 3_000) this.#points.shift(); // ten busy minutes
    this.draw();
  }

  /** Marks are numbered in this order. */
  mark(marks) {
    this.#marks = marks;
    this.draw();
  }

  draw() {
    this.#frame ||= requestAnimationFrame(() => {
      this.#frame = 0;
      this.#draw();
    });
  }

  /** What part of the sale is shown, and where a moment or an amount is on it. */
  #scale() {
    const width = this.#plot.parentNode.clientWidth;
    const first = this.#points[0]?.at ?? this.#opensAt;
    const last = this.#points.at(-1)?.at ?? first;
    const end = Math.max(first + SHORTEST_MS, last + 2_000);
    const start = Math.max(first, end - LONGEST_MS);
    const right = width - RIGHT;
    const bottom = HEIGHT - BOTTOM;
    return {
      ...{ width, start, end, right, bottom, last },
      x: (at) => LEFT + ((at - start) / (end - start)) * (right - LEFT),
      y: (tickets) => bottom - (tickets / this.#capacity) * (bottom - TOP),
      at: (x) => start + ((x - LEFT) / (right - LEFT)) * (end - start),
    };
  }

  #draw() {
    const scale = this.#scale();
    if (scale.width === 0 || this.#capacity === 0) return;
    const { x, y, width, start, end, right, bottom } = scale;
    const f = (n) => n.toFixed(1);
    this.#empty.hidden = this.#points.length > 0;
    this.#empty.textContent = t('nothingYet');
    this.#plot.setAttribute('viewBox', `0 0 ${width} ${HEIGHT}`);

    const shapes = [];
    for (let i = 0; i <= 3; i++) {
      const tickets = Math.round((this.#capacity * i) / 3);
      shapes.push(
        svg('path', { class: 'grid', d: `M${LEFT} ${f(y(tickets))}H${right}` }),
        svg('text', { x: LEFT - 8, y: y(tickets) + 4, class: 'y' }, number(tickets)),
      );
    }
    const step = [5, 10, 20, 30].find((s) => (end - start) / s / 1000 <= width / 70) * 1000;
    for (
      let s = Math.ceil((start - this.#opensAt) / step) * step;
      this.#opensAt + s <= end;
      s += step
    ) {
      const at = x(this.#opensAt + s);
      shapes.push(svg('text', { x: f(at), y: HEIGHT - 6, class: 'x' }, clock(s)));
    }

    const visible = this.#marks.filter(({ at }) => at >= start && at <= end);
    const hidden = this.#marks.findIndex(({ at }) => at >= start); // too long ago to be shown
    for (const { at, until } of visible) {
      if (!until) continue;
      const width = f(x(Math.min(until, end)) - x(at));
      const height = bottom - TOP;
      shapes.push(svg('rect', { class: 'outage', x: f(x(at)), y: TOP, width, height }));
    }

    // One point before the visible part keeps the areas joined to the left edge.
    const from = Math.max(0, this.#points.findIndex((p) => p.at >= start) - 1);
    const points = this.#points.slice(from).map((p) => ({ ...p, at: Math.max(p.at, start) }));
    if (points.length > 0) {
      points.push({ ...points.at(-1), at: Math.min(scale.last + 1_000, end) });
      let floor = points.map(() => 0);
      for (const name of STACK) {
        const ceiling = points.map((p, i) => floor[i] + p[name]);
        const edge = (values) => points.map((p, i) => `${f(x(p.at))} ${f(y(values[i]))}`);
        const d = `M${edge(ceiling).join('L')}L${edge(floor).reverse().join('L')}z`;
        shapes.push(svg('path', { class: `area ${name}`, d }));
        floor = ceiling;
      }
    }

    for (const [i, { at }] of visible.entries()) {
      const left = f(x(at));
      shapes.push(
        svg('path', { class: 'mark', d: `M${left} ${TOP}V${bottom}` }),
        svg('circle', { class: 'mark', cx: left, cy: 12, r: 9 }),
        svg('text', { class: 'mark-number', x: left, y: 16 }, String(i + hidden + 1)),
      );
    }

    if (this.#hover) {
      shapes.push(
        svg('path', { class: 'crosshair', d: `M${f(x(this.#hover.at))} ${TOP}V${bottom}` }),
      );
    }
    this.#plot.replaceChildren(...shapes);
    this.#showTip(scale);
    this.#fillTable();
  }

  #point(event) {
    const x = event.clientX - this.#plot.getBoundingClientRect().left;
    const at = this.#scale().at(x);
    this.#hover = this.#points.findLast((point) => point.at <= at) ?? null;
    if (this.#hover) this.#hover = { ...this.#hover, at: Math.max(at, this.#hover.at) };
    this.draw();
  }

  #showTip({ x, width }) {
    this.#tip.hidden = !this.#hover;
    if (!this.#hover) return;
    const free = this.#capacity - STACK.reduce((sum, name) => sum + this.#hover[name], 0);
    this.#tip.replaceChildren(
      html('b', {}, clock(this.#hover.at - this.#opensAt)),
      ...[...STACK, 'available']
        .toReversed()
        .map((name) =>
          html(
            'span',
            {},
            html('i', { className: `key ${name}` }),
            `${t(name)} `,
            html('b', {}, number(this.#hover[name] ?? free)),
          ),
        ),
    );
    const left = x(this.#hover.at) + 12;
    const { offsetWidth } = this.#tip;
    this.#tip.style.left = `${left + offsetWidth > width ? left - offsetWidth - 24 : left}px`;
  }

  /** The same numbers for screen readers, and for everybody who likes tables. */
  #fillTable() {
    this.#summary.textContent = t('asTable');
    this.#details.hidden = this.#points.length === 0;
    if (!this.#details.open) return;
    const cells = (tag, values) => values.map((value) => html(tag, {}, String(value)));
    this.#head.replaceChildren(...cells('th', [t('time'), ...STACK.map((name) => t(name))]));
    const rows = [];
    let next = 0;
    for (const [i, point] of this.#points.entries()) {
      const after = point.at - this.#opensAt;
      if (after < next && i < this.#points.length - 1) continue;
      next = after - (after % 5_000) + 5_000;
      const values = [clock(after), ...STACK.map((name) => number(point[name]))];
      rows.push(html('tr', {}, ...cells('td', values)));
    }
    this.#body.replaceChildren(...rows);
  }
}
