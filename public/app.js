/**
 * The box office as a buyer sees it. There is one `state`, update() changes it and
 * render() draws it. A purchase walks through these steps, see [data-step]:
 *
 *   line > pick > hold > paying > ticket
 *
 * The server is right about everything: after a reload, a lost connection or a
 * restart, sync() asks it where this buyer stands and goes on from there.
 */
import { api, now, until } from './api.js';
import { Backstage } from './backstage.js';
import {
  clock,
  known,
  money,
  name,
  number,
  showTime,
  switchLanguage,
  t,
  translatePage,
} from './i18n.js';
import { html } from './svg.js';
import { Venue } from './venue.js';

const $ = (id) => document.getElementById(id);
const BUCKETS = ['sold', 'processing', 'held', 'available'];

const NOBODY = {
  step: 'line',
  line: null, // { place, turnAt }
  hold: null, // { holdId, tierId, quantity, expiresAt }
  order: null, // the one that is being paid, or was just paid
  orders: [], // everything this buyer has paid for
  tierId: null,
  quantity: 1,
  busy: false, // a request of this buyer is on its way
  slow: false, // the bank takes its time
  problem: null, // key of a text in i18n.js
};
let state = { sale: null, counts: null, lostAt: null, newer: false, ...NOBODY };

let venue = null;
let feed = null;
const backstage = new Backstage(openSale);

function update(changes) {
  const before = state.step;
  state = { ...state, ...changes };
  const moved = state.step !== before;
  const focused = moved && $('stub').contains(document.activeElement);
  render();
  if (focused) $('stub-title').focus(); // what had the focus is gone
  if (moved || changes.problem) announce();
}

// ---------------------------------------------------------------- the sale

async function openSale() {
  const sale = await api('GET', '/api/sales/current', { attempts: Number.POSITIVE_INFINITY }).catch(
    (err) => err,
  );
  if (sale instanceof Error) {
    setTimeout(openSale, 3_000); // nothing on sale yet
    $('sale-status').textContent = t('noSale');
    return;
  }
  if (sale.id !== state.sale?.id) enter(sale);
  else if (feed.readyState === EventSource.CLOSED) watch(sale);
}

function enter(sale) {
  state = { ...state, ...NOBODY, sale, counts: null, newer: false };
  venue = new Venue($('venue'), sale.tiers, (tierId) => {
    if (state.step === 'pick') update({ tierId, quantity: 1 });
  });
  backstage.enter(sale);
  drawTiers();
  translate();
  watch(sale);
  begin(sync);
}

function watch(sale) {
  feed?.close();
  feed = new EventSource(`/api/sales/${sale.id}/live`);
  backstage.listen(feed);
  feed.addEventListener('counts', ({ data }) => {
    const counts = JSON.parse(data);
    const rebuilt = state.counts && state.counts.epoch !== counts.epoch;
    update({ counts });
    venue.update(counts.tiers);
    backstage.counts(counts, now());
    // Holds and places in line are gone, orders are not.
    if (rebuilt && state.step !== 'paying' && state.step !== 'ticket') begin(sync);
  });
  feed.addEventListener('current', ({ data }) => {
    if (JSON.parse(data) === sale.id) return;
    // Do not pull the tickets out of somebody's hands.
    if (['hold', 'paying', 'ticket'].includes(state.step)) update({ newer: true });
    else openSale();
  });
  feed.onopen = () => update({ lostAt: null });
  feed.onerror = () => {
    update({ lostAt: state.lostAt ?? Date.now() });
    // The browser connects again by itself, unless it got an answer it did not expect.
    if (feed.readyState === EventSource.CLOSED) setTimeout(openSale, 2_000);
  };
}

// ---------------------------------------------------------------- the buyer

let current = new AbortController();

/** Does the next thing for this buyer, and stops whatever was going on before. */
async function begin(task) {
  current.abort();
  current = new AbortController();
  const { signal } = current;
  const { sale } = state;
  const visit = {
    sale,
    wait: (time) => until(time, signal),
    ask: async (method, path, options) => {
      const data = await api(method, path, { ...options, signal });
      signal.throwIfAborted();
      return data;
    },
  };
  try {
    await task(visit);
  } catch (err) {
    if (signal.aborted) return;
    console.error(err);
    update({ busy: false, problem: 'UNAVAILABLE' });
    setTimeout(() => signal.aborted || begin(sync), 3_000);
  }
}

/** Asks the server where this buyer stands. */
async function sync(visit) {
  const mine = await visit.ask('GET', `/api/sales/${visit.sale.id}/mine`);
  update({ orders: mine.orders.filter((order) => order.status === 'paid') });
  const pending = mine.orders.find((order) => order.status === 'pending');
  if (pending) return waitForBank(visit, pending);
  if (mine.hold?.expiresAt > now()) return update({ step: 'hold', busy: false, hold: mine.hold });
  if (state.step === 'hold') update({ problem: 'HOLD_LOST' });
  return lineUp(visit);
}

/** Waits for the opening, and for this buyer's turn if there is a waiting room. */
async function lineUp({ sale, ask, wait }) {
  for (;;) {
    const line = sale.admitPerSecond
      ? await ask('POST', `/api/sales/${sale.id}/line`)
      : { place: 0, turnAt: Date.parse(sale.opensAt) };
    if (line.turnAt <= now() && line.place !== null) break;
    update({ step: 'line', line, busy: false });
    // Before the opening the turn is the opening itself, and then there is a place
    // to ask for. It is drawn already, so nobody loses by not asking all at once.
    await wait(Math.max(line.turnAt, now()) + (line.place === null ? Math.random() * 500 : 0));
  }
  const has = (id) => state.counts?.tiers[id].available > 0;
  const tierId = has(state.tierId) ? state.tierId : sale.tiers.find((tier) => has(tier.id))?.id;
  update({ step: 'pick', busy: false, tierId: tierId ?? state.tierId });
}

async function holdTickets(visit) {
  const { tierId, quantity } = state;
  update({ busy: true, problem: null });
  try {
    const body = { tierId, quantity };
    const hold = await visit.ask('POST', `/api/sales/${visit.sale.id}/holds`, { body });
    update({ step: 'hold', busy: false, hold, tierId });
  } catch (err) {
    if (['SOLD_OUT', 'LIMIT_EXCEEDED'].includes(err.code)) {
      return update({ busy: false, problem: err.code });
    }
    if (!(err.status < 500) || err.status === 0) throw err;
    return sync(visit); // not open, not in line, or already holding something else
  }
}

async function giveBack(visit) {
  update({ busy: true });
  await visit.ask('DELETE', `/api/sales/${visit.sale.id}/holds/${state.hold.holdId}`);
  return lineUp(visit);
}

async function runOutOfTime(visit) {
  update({ busy: true, problem: 'HOLD_EXPIRED' });
  return lineUp(visit);
}

async function pay(visit) {
  const { holdId } = state.hold;
  const paymentToken = $('checkout').elements.card.value;
  update({ step: 'paying', problem: null, slow: false });
  let order;
  try {
    order = await visit.ask('POST', '/api/orders', {
      // One key per hold: however often this is sent, there is one order.
      headers: { 'idempotency-key': holdId },
      body: { saleId: visit.sale.id, holdId, paymentToken },
      attempts: Number.POSITIVE_INFINITY,
    });
  } catch (err) {
    if (!err.status) throw err;
    update({ problem: known(err.code) ? err.code : 'HOLD_LOST' });
    return sync(visit);
  }
  return waitForBank(visit, order);
}

async function waitForBank({ sale, ask, wait }, order) {
  const started = now();
  update({ step: 'paying', order, slow: false });
  while (order.status === 'pending') {
    const waited = now() - started;
    if (waited > 3_000 && !state.slow) update({ slow: true });
    await wait(now() + Math.min(300 + waited / 5, 1_500));
    order = await ask('GET', `/api/orders/${order.id}`, { attempts: Number.POSITIVE_INFINITY });
  }
  if (order.status === 'paid') {
    return update({ step: 'ticket', order, orders: [...state.orders, order] });
  }
  update({ problem: 'DECLINED' });
  return lineUp({ sale, ask, wait });
}

// ---------------------------------------------------------------- the page

const tierOf = (id) => state.sale.tiers.find((tier) => tier.id === id);
const bought = () => state.orders.reduce((sum, order) => sum + order.quantity, 0);
const setText = (id, text) => {
  if ($(id).textContent !== text) $(id).textContent = text;
};

function total(bucket) {
  return Object.values(state.counts?.tiers ?? {}).reduce((sum, tier) => sum + tier[bucket], 0);
}

/** Draws the state. Also runs four times per second, for the clocks. */
function render() {
  const { sale, counts, step, lostAt, newer, problem } = state;
  if (!sale) return;
  const opensIn = Date.parse(sale.opensAt) - now();
  const soldOut = counts && total('sold') === sale.tiers.reduce((sum, t) => sum + t.capacity, 0);

  const connected = !lostAt || Date.now() - lostAt < 1_500;
  setText(
    'sale-status',
    !connected
      ? t('offline')
      : opensIn > 0
        ? t('opensIn', clock(opensIn))
        : t(soldOut ? 'soldOut' : 'onSale'),
  );
  $('sale-status').classList.toggle('lit', connected && opensIn <= 0 && !soldOut);
  for (const bucket of BUCKETS) setText(`count-${bucket}`, number(total(bucket)));
  for (const { id, name: tierName, capacity } of sale.tiers) {
    const { available, sold } = counts?.tiers[id] ?? { available: capacity, sold: 0 };
    const left = sold === capacity ? t('soldOut') : t('left', available);
    setText(`left-${id}`, available > 0 || sold === capacity ? left : t('noneLeft'));
    venue.label(id, `${name(tierName)}, ${left.toLowerCase()}`);
  }

  $('newer').hidden = !newer;
  $('notice').hidden = !problem;
  if (problem) setText('notice', t(problem));
  for (const panel of $('stub').querySelectorAll('[data-step]')) {
    panel.hidden = panel.dataset.step !== step;
  }
  const { title, tab } = steps[step]({ opensIn, soldOut });
  setText('stub-title', title);
  document.title = [tab, sale.name].filter(Boolean).join(' · ');

  const others = state.orders.filter((order) => step !== 'ticket' || order !== state.order);
  $('mine').hidden = others.length === 0;
  setText(
    'mine',
    t(
      'myTickets',
      others
        .map(({ tierId, tickets }) => {
          return t('numbers', name(tierOf(tierId).name), tickets.join(', '));
        })
        .join('; '),
    ),
  );
}

/** Fills in the panel of a step, returns its title and what to show in the browser tab. */
const steps = {
  line({ opensIn }) {
    const { sale, line, counts } = state;
    const wait = (line?.turnAt ?? 0) - now();
    if (!line || (opensIn > 0 && !sale.admitPerSecond)) {
      setText('line-label', opensIn > 0 ? t('ticketsOnSaleIn') : '');
      setText('line-number', opensIn > 0 ? clock(opensIn) : '');
      setText('line-turn', '');
      setText('line-note', '');
      return { title: t(opensIn > 0 ? 'opensSoon' : 'oneMoment'), tab: null };
    }
    if (line.place === null) {
      setText('line-label', t(opensIn > 0 ? 'ticketsOnSaleIn' : 'drawingPlaces'));
      setText('line-number', opensIn > 0 ? clock(opensIn) : '');
      setText('line-turn', '');
      setText('line-note', t('waitingNote', Math.max(1, counts?.line.joined ?? 1)));
      return { title: t('waitingRoom'), tab: clock(opensIn) };
    }
    const ahead = Math.max(0, Math.ceil((wait / 1000) * sale.admitPerSecond));
    setText('line-label', t('yourPlace'));
    setText('line-number', number(line.place));
    setText('line-turn', t('yourTurnIn', Math.min(ahead, line.place - 1), clock(wait)));
    setText('line-note', t('lineNote'));
    return { title: t('inLine'), tab: clock(wait) };
  },

  pick({ soldOut }) {
    const { sale, counts, tierId, busy } = state;
    const allowed = sale.maxPerUser - bought();
    const quantity = Math.max(1, Math.min(state.quantity, allowed));
    const left = counts?.tiers[tierId]?.available ?? 0;
    const tier = tierOf(tierId);
    for (const input of $('pick').elements.tier) input.checked = Number(input.value) === tierId;
    venue.select(tierId);
    setText('quantity', number(quantity));
    $('fewer').disabled = quantity <= 1;
    $('more').disabled = quantity >= allowed;
    setText('hold', t('holdTickets', quantity));
    $('hold').disabled = busy || allowed < 1 || left < quantity;
    setText(
      'pick-note',
      allowed < 1
        ? t('limitNote', bought())
        : soldOut
          ? t('soldOutNote')
          : left < quantity
            ? t('comeBackNote')
            : t('holdNote', money(tier.priceVnd * quantity), sale.holdSeconds),
    );
    return { title: t(soldOut ? 'soldOut' : 'pickTickets'), tab: null };
  },

  hold() {
    const { sale, hold, busy } = state;
    const tier = tierOf(hold.tierId);
    const left = hold.expiresAt - now();
    if (left <= 0 && !busy) queueMicrotask(() => begin(runOutOfTime));
    setText('countdown', t('timeToPay', clock(left)));
    $('countdown-bar').style.width = `${Math.max(0, left / sale.holdSeconds / 10)}%`;
    $('countdown').classList.toggle('urgent', left < 6_000);
    setText('pay', t('pay', money(tier.priceVnd * hold.quantity)));
    $('pay').disabled = $('give-back').disabled = busy;
    return { title: `${hold.quantity} × ${name(tier.name)}`, tab: clock(left) };
  },

  paying() {
    const { quantity, tierId } = state.order ?? state.hold;
    setText('paying-note', t(state.slow ? 'bankSlow' : 'payingNote'));
    return { title: `${quantity} × ${name(tierOf(tierId).name)}`, tab: t('paying') };
  },

  ticket() {
    const { sale, order } = state;
    setText('ticket-tier', t('ticketNumbers', name(tierOf(order.tierId).name), order.quantity));
    setText('ticket-numbers', order.tickets.join(' '));
    setText('ticket-event', sale.eventAt ? showTime(sale.eventAt) : '');
    setText('ticket-paid', t('paid', money(order.amountVnd)));
    $('buy-more').hidden = bought() >= sale.maxPerUser;
    return { title: sale.name, tab: null };
  },
};

/** For screen readers: what has just happened, without reading out every tick. */
function announce() {
  const { problem } = state;
  setText('announcer', `${problem ? t(problem) : ''} ${$('stub-title').textContent}`.trim());
}

function drawTiers() {
  $('tiers').replaceChildren(
    ...state.sale.tiers.map((tier) =>
      html(
        'label',
        {},
        html('input', { type: 'radio', name: 'tier', value: tier.id }),
        html('b', { id: `tier-${tier.id}` }),
        html('span', { id: `price-${tier.id}` }),
        html('small', { id: `left-${tier.id}` }),
      ),
    ),
  );
  state.tierId = state.sale.tiers[0].id;
}

function translate() {
  translatePage();
  $('legend').replaceChildren(
    ...BUCKETS.map((bucket) =>
      html(
        'li',
        {},
        html('i', { className: `key ${bucket}` }),
        `${t(bucket)} `,
        html('b', { id: `count-${bucket}` }),
      ),
    ),
  );
  const { sale } = state;
  if (sale) {
    setText('sale-name', sale.name);
    const where = sale.venue && name(sale.venue);
    const place = [sale.eventAt && showTime(sale.eventAt), where].filter(Boolean);
    $('sale-place').replaceChildren(...place.map((line) => html('span', {}, line)));
    for (const tier of sale.tiers) {
      setText(`tier-${tier.id}`, name(tier.name));
      setText(`price-${tier.id}`, money(tier.priceVnd));
    }
    venue.stage.textContent = t('stage');
  }
  backstage.render();
  render();
}

const onSubmit = (id, task) =>
  $(id).addEventListener('submit', (event) => {
    event.preventDefault();
    if (!state.busy) begin(task);
  });
onSubmit('pick', holdTickets);
onSubmit('checkout', pay);
$('give-back').addEventListener('click', () => begin(giveBack));
$('buy-more').addEventListener('click', () => begin(lineUp));
$('go-to-newer').addEventListener('click', openSale);
$('tiers').addEventListener('change', (event) => {
  update({ tierId: Number(event.target.value), quantity: 1, problem: null });
});
$('fewer').addEventListener('click', () => update({ quantity: state.quantity - 1 }));
$('more').addEventListener('click', () => update({ quantity: state.quantity + 1 }));
$('language').addEventListener('click', () => {
  switchLanguage();
  translate();
});

translate();
setInterval(render, 250);
await openSale();
