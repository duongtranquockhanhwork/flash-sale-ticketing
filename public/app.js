const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat('en-US');
const BUCKETS = ['sold', 'processing', 'held', 'available'];

let sale = null;
let snapshot = null;
let clockOffset = 0; // server time minus browser time
let feed = null;
// { step: 'pick' | 'hold' | 'paying' | 'paid', message, hold, order }
let purchase = { step: 'pick' };

async function api(method, path, { body, headers } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      authorization: `Bearer ${sessionStorage.token ?? ''}`,
      ...(body && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body && JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(data.message ?? 'Something went wrong');
  return data;
}

async function loadSale() {
  const next = await api('GET', '/api/sales/current');
  clockOffset = next.serverTime - Date.now();
  if (next.id === sale?.id) return;
  sale = next;
  snapshot = null;
  purchase = { step: 'pick' };
  $('sale-name').textContent = sale.name;
  $('controls').hidden = !sale.demo;
  renderTiers();
  renderPurchase();
  feed?.close();
  feed = new EventSource(`/api/sales/${sale.id}/live`);
  feed.onmessage = (event) => {
    snapshot = JSON.parse(event.data);
    renderCounts();
  };
  refreshAudit();
}

const now = () => Date.now() + clockOffset;
const isOpen = () => now() >= Date.parse(sale.opensAt);

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function renderTiers() {
  $('tiers').replaceChildren(
    ...sale.tiers.map((tier) => {
      const quantity = element('select', { ariaLabel: `Number of ${tier.name} tickets` });
      for (let n = 1; n <= sale.maxPerUser; n++) quantity.append(element('option', {}, String(n)));
      const cells = element('div', { className: 'cells', ariaHidden: 'true' });
      for (let i = 0; i < tier.capacity; i++) cells.append(element('i', { className: 'cell' }));
      return element(
        'article',
        { className: 'tier', id: `tier-${tier.id}` },
        element(
          'div',
          { className: 'tier-head' },
          element('h2', {}, tier.name),
          element('span', {}, `${money.format(tier.priceVnd)} ₫`),
          element('span', { className: 'left' }),
          quantity,
          element('button', {
            textContent: 'Hold tickets',
            onclick: () => hold(tier, Number(quantity.value)),
          }),
        ),
        cells,
      );
    }),
  );
}

function renderCounts() {
  for (const tier of sale.tiers) {
    const counts = snapshot.tiers[tier.id];
    const node = $(`tier-${tier.id}`);
    node.querySelector('.left').textContent =
      counts.available > 0 ? `${counts.available} of ${tier.capacity} left` : 'None left right now';
    const states = BUCKETS.flatMap((b) => Array(Math.max(0, counts[b])).fill(b));
    [...node.querySelectorAll('.cell')].forEach((cell, i) => {
      const className = `cell ${states[i] ?? ''}`;
      if (cell.className !== className) cell.className = className;
    });
  }
  const { stats } = snapshot;
  renderList('gate', [
    ['Holds granted', stats.held],
    ['Turned away, sold out', stats.soldOut],
    ['Holds that expired', stats.expired],
  ]);
}

function renderList(id, rows) {
  $(id).replaceChildren(
    ...rows.flatMap(([name, value]) => [
      element('dt', {}, name),
      element('dd', {}, money.format(value)),
    ]),
  );
}

async function refreshAudit() {
  const result = await api('GET', `/api/sales/${sale.id}/audit`);
  const sum = (field) => result.tiers.reduce((total, tier) => total + tier[field], 0);
  renderList('audit', [
    ['Tickets that exist', sum('capacity')],
    ['Tickets issued', sum('tickets')],
    ['Orders paid', result.orders.paid],
    ['Cards charged', result.approvedCharges],
    ['Cards declined', result.orders.failed],
  ]);
  const ok = result.violations.length === 0;
  $('verdict').textContent = ok ? 'Nothing oversold' : result.violations.join('. ');
  $('verdict').className = ok ? '' : 'bad';
}

async function hold(tier, quantity) {
  try {
    const held = await api('POST', `/api/sales/${sale.id}/holds`, {
      body: { tierId: tier.id, quantity },
    });
    // One key per checkout: pressing Pay again can never buy twice.
    purchase = { step: 'hold', hold: { ...held, tier, key: crypto.randomUUID() } };
  } catch (err) {
    purchase = { ...purchase, message: err.message };
  }
  renderPurchase();
}

async function cancel() {
  await api('DELETE', `/api/sales/${sale.id}/holds/${purchase.hold.holdId}`);
  purchase = { step: 'pick' };
  renderPurchase();
}

async function pay(paymentToken) {
  const { hold: held } = purchase;
  const saleId = sale.id;
  purchase = { step: 'paying', hold: held };
  renderPurchase();
  try {
    let order = await api('POST', '/api/orders', {
      headers: { 'idempotency-key': held.key },
      body: { saleId, holdId: held.holdId, paymentToken },
    });
    while (order.status === 'pending') {
      await new Promise((resolve) => setTimeout(resolve, 300));
      order = await api('GET', `/api/orders/${order.id}`);
    }
    purchase =
      order.status === 'paid'
        ? { step: 'paid', hold: held, order }
        : { step: 'pick', message: 'The card was declined. Your tickets are back on sale.' };
  } catch (err) {
    purchase = { step: 'pick', message: err.message };
  }
  renderPurchase();
}

function renderPurchase() {
  const { step, message, hold: held, order } = purchase;
  const what = held && `${held.quantity} × ${held.tier.name}`;
  const parts = [];
  if (step === 'pick') {
    parts.push(element('h2', {}, 'Your tickets'));
    parts.push(
      element('p', {}, `Hold up to ${sale.maxPerUser} tickets, then pay before time runs out.`),
    );
  } else if (step === 'hold') {
    parts.push(element('h2', {}, what));
    parts.push(element('p', { className: 'big', id: 'countdown' }));
    parts.push(
      element(
        'div',
        { className: 'actions' },
        element('button', {
          className: 'primary',
          textContent: `Pay ${money.format(held.quantity * held.tier.priceVnd)} ₫`,
          onclick: () => pay('tok_ok'),
        }),
        element('button', {
          textContent: 'Pay with a card that is declined',
          onclick: () => pay('tok_decline'),
        }),
        element('button', {
          textContent: 'Pay while the bank times out',
          onclick: () => pay('tok_timeout'),
        }),
        element('button', { textContent: 'Give the tickets back', onclick: cancel }),
      ),
    );
  } else if (step === 'paying') {
    parts.push(element('h2', {}, what));
    parts.push(element('p', { className: 'big' }, 'Paying'));
    parts.push(element('p', {}, 'The tickets stay yours until the bank answers.'));
  } else {
    parts.push(element('h2', {}, what));
    parts.push(element('p', { className: 'big' }, `No. ${order.tickets.join(', ')}`));
    parts.push(element('p', {}, `Paid ${money.format(order.amountVnd)} ₫`));
  }
  if (message) parts.push(element('p', { className: 'error' }, message));
  $('purchase').replaceChildren(...parts);
  tick();
}

function tick() {
  if (!sale) return;
  const seconds = Math.ceil((Date.parse(sale.opensAt) - now()) / 1000);
  $('sale-status').textContent = isOpen()
    ? `On sale now. Holds last ${sale.holdSeconds} seconds.`
    : `Opens in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  for (const button of document.querySelectorAll('.tier button')) {
    button.disabled = !isOpen() || purchase.step === 'hold' || purchase.step === 'paying';
  }
  if (purchase.step === 'hold') {
    const left = Math.ceil((purchase.hold.expiresAt - now()) / 1000);
    if (left > 0) {
      $('countdown').textContent = `${left} s to pay`;
    } else {
      purchase = { step: 'pick', message: 'Time ran out. The tickets went back on sale.' };
      renderPurchase();
    }
  }
}

function demoAction(button, action) {
  button.onclick = async () => {
    button.disabled = true;
    try {
      await action();
    } catch (err) {
      $('sale-status').textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
}

demoAction($('new-sale'), async () => {
  await api('POST', '/api/demo/sales', { body: { startsInSeconds: 5, holdSeconds: 20 } });
  await loadSale();
});
demoAction($('send-bots'), () =>
  api('POST', '/api/demo/bots', { body: { count: Number($('bot-count').value) } }),
);

sessionStorage.token ??= (await api('POST', '/api/session')).token;
await loadSale();
setInterval(tick, 250);
setInterval(() => refreshAudit().catch(() => {}), 1000);
setInterval(() => loadSale().catch(() => {}), 3000); // somebody else may start a new sale
