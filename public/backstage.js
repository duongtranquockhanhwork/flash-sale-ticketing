/** Demo only: starts sales, sends crowds, breaks things, and shows what comes of it. */
import { api } from './api.js';
import { Chart } from './chart.js';
import { clock, known, number, t } from './i18n.js';
import { html } from './svg.js';

const $ = (id) => document.getElementById(id);
const CROWDS = [500, 3_000, 10_000];
const FAILURES = ['worker-killed', 'redis-wiped', 'bank-down'];
const LOG_LINES = 12;

export class Backstage {
  #chart = new Chart($('chart'));
  #sale = null;
  #counts = null;
  #audit = null;
  #status = null;
  #log = new Map(); // by entry id, because wiping Redis also wipes its copy
  #attempts = [];
  #busiest = 0;

  /** `onNewSale` runs after this page has started a sale. */
  constructor(onNewSale) {
    this.#button($('new-sale'), async () => {
      const waitingRoom = $('waiting-room').checked;
      await this.#post('sales', {
        startsInSeconds: 10,
        holdSeconds: 20,
        admitPerSecond: waitingRoom ? 40 : null,
      });
      await onNewSale();
    });
    this.#button($('new-crowd'), () =>
      this.#post('crowd', { count: Number($('crowd-size').value) }),
    );
    for (const button of document.querySelectorAll('.failures button')) {
      button.addEventListener('click', () =>
        this.#attempt(() => this.#post('failures', { kind: button.value })),
      );
    }
    $('crowd-size').append(
      ...CROWDS.map((n) => html('option', { value: n, defaultSelected: n === 3_000 })),
    );
  }

  enter(sale) {
    this.#sale = sale;
    this.#counts = this.#audit = this.#status = null;
    this.#log.clear();
    this.#attempts = [];
    this.#busiest = 0;
    this.#chart.start(sale);
    $('backstage').hidden = $('to-backstage').hidden = !sale.demo;
    this.render();
  }

  /** Follows the events about this sale that only a demo server sends. */
  listen(feed) {
    feed.addEventListener('audit', ({ data }) => {
      this.#audit = JSON.parse(data);
      this.render();
    });
    feed.addEventListener('backstage', ({ data }) => {
      this.#status = JSON.parse(data);
      const start = Date.parse(this.#sale.opensAt) - 10_000;
      for (const entry of this.#status.log) if (entry.at >= start) this.#log.set(entry.id, entry);
      this.#chart.mark(
        this.#failures().map(({ at, event, count }) => ({
          at,
          until: event === 'bank-down' ? at + count * 1000 : null,
        })),
      );
      this.render();
    });
  }

  counts(counts, at) {
    this.#counts = counts;
    const sum = (bucket) => Object.values(counts.tiers).reduce((n, tier) => n + tier[bucket], 0);
    this.#chart.add({ at, sold: sum('sold'), processing: sum('processing'), held: sum('held') });
    const { held, soldOut, limited } = counts.stats;
    this.#busiest = Math.max(this.#busiest, this.#lastSecond(at, held + soldOut + limited));
    this.render();
  }

  /** How much a growing total has grown within the last second. */
  #lastSecond(at, total) {
    const seen = this.#attempts;
    if (total < seen.at(-1)?.total) seen.length = 0; // Redis lost its statistics
    seen.push({ at, total });
    while (seen[1]?.at <= at - 1_000) seen.shift();
    return total - seen[0].total;
  }

  #failures() {
    return [...this.#log.values()].filter(({ event }) => FAILURES.includes(event));
  }

  render() {
    if (!this.#sale?.demo) return;
    for (const option of $('crowd-size').options) {
      option.textContent = t('buyers', Number(option.value));
    }
    this.#chart.draw();
    this.#renderStatus();
    this.#renderLog();
    this.#renderRecount();
    this.#renderGate();
  }

  #renderStatus() {
    const { crowd, bankDown } = this.#status ?? {};
    $('crowd-progress').textContent = crowd?.size ? t('crowdProgress', crowd.gone, crowd.size) : '';
    document.querySelector('[value=bank-outage]').disabled = Boolean(bankDown);
  }

  #renderLog() {
    const failures = this.#failures();
    const entries = [];
    for (const entry of this.#log.values()) {
      const last = entries.at(-1);
      // Repairs come in many small steps, the sum says more.
      if (last?.event === entry.event && !FAILURES.includes(entry.event)) {
        entries.splice(-1, 1, { ...last, count: last.count + entry.count });
      } else {
        entries.push(entry);
      }
    }
    replace(
      $('log'),
      entries.slice(-LOG_LINES).map((entry) => {
        const mark = failures.indexOf(entry) + 1;
        return html(
          'li',
          { className: mark ? 'failure' : '' },
          html('span', { className: 'mark' }, mark ? String(mark) : ''),
          html('time', {}, clock(entry.at - Date.parse(this.#sale.opensAt))),
          html('span', {}, t(entry.event, entry.count)),
        );
      }),
    );
  }

  /** Each line compares two numbers that were counted separately. */
  #renderRecount() {
    if (!this.#audit) return;
    const { tiers, orders, approvedCharges: charged, violations } = this.#audit;
    const sum = (field) => tiers.reduce((n, tier) => n + tier[field], 0);
    const checks = [
      [sum('tickets') <= sum('capacity'), t('recountIssued', sum('tickets'), sum('capacity'))],
      [
        sum('tickets') === sum('paidQuantity'),
        t('recountPaid', sum('tickets'), sum('paidQuantity')),
      ],
      [
        charged >= orders.paid && charged <= orders.paid + orders.pending,
        t('recountCharged', charged, orders.paid, charged - orders.paid),
      ],
      [tiers.every((tier) => tier.highestSerial === tier.tickets), t('recountSerials')],
      ...violations.map((violation) => [false, violation]),
    ];
    replace(
      $('recount'),
      checks.map(([ok, text]) =>
        html(
          'li',
          { className: ok ? '' : 'wrong' },
          html('b', { ariaHidden: 'true' }, ok ? '✓' : '✗'),
          html('span', {}, text),
        ),
      ),
    );
  }

  #renderGate() {
    const { held, soldOut, expired } = this.#counts?.stats ?? {};
    const rows = [
      ['gateBusiest', this.#busiest],
      ['gateHolds', held],
      ['gateSoldOut', soldOut],
      ['gateExpired', expired],
      ['gateDeclined', this.#audit?.orders.failed],
      ['gateWorkers', this.#status?.workers],
    ];
    replace(
      $('gate'),
      rows.flatMap(([key, value = 0]) => [html('dt', {}, t(key)), html('dd', {}, number(value))]),
    );
  }

  #button(form, action) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = form.querySelector('button');
      button.disabled = true;
      await this.#attempt(action);
      button.disabled = false;
    });
  }

  async #attempt(action) {
    const problem = $('backstage-error');
    problem.hidden = true;
    try {
      await action();
    } catch (err) {
      problem.textContent = t(known(err.code) ? err.code : 'UNAVAILABLE');
      problem.hidden = false;
    }
  }

  // Never repeated: two sales or two crowds are not the same as one.
  #post(path, body) {
    return api('POST', `/api/demo/${path}`, { body, attempts: 1 });
  }
}

/** Leaves the page alone if nothing changed, so that a selection in the text survives. */
function replace(node, children) {
  const next = html('div', {}, ...children).innerHTML;
  if (node.innerHTML !== next) node.replaceChildren(...children);
}
