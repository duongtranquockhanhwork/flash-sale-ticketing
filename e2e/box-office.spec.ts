import { expect, type Page, test } from '@playwright/test';

const sale = { startsInSeconds: 0, holdSeconds: 60 };

/** Starts a sale and opens the page as a new buyer. */
async function visit(page: Page, options: object = {}): Promise<number> {
  const res = await page.request.post('/api/demo/sales', { data: { ...sale, ...options } });
  await page.goto('/');
  return (await res.json()).saleId;
}

const audit = async (page: Page, saleId: number) =>
  (await page.request.get(`/api/sales/${saleId}/audit`)).json();

const breakIt = (page: Page, kind: string) =>
  page.request.post('/api/demo/failures', { data: { kind } });

const stub = (page: Page) => page.locator('#stub');
const title = (page: Page) => page.locator('#stub-title');
const press = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).click();

async function hold(page: Page, tier = 'Floor', quantity = 1) {
  await page.getByRole('radio', { name: tier }).check();
  for (let n = 1; n < quantity; n++) await press(page, 'One more');
  await press(page, /^Hold/);
  await expect(title(page)).toHaveText(`${quantity} × ${tier}`);
}

test('a buyer holds tickets, pays, and still has them after a reload', async ({ page }) => {
  await visit(page);
  await hold(page, 'Balcony', 2);
  await expect(page.locator('#count-held')).toHaveText('2');

  await page.reload();
  await expect(title(page)).toHaveText('2 × Balcony');
  await press(page, 'Pay 900,000 ₫');
  await expect(stub(page)).toContainText('Balcony, ticket numbers');
  await expect(page.locator('#ticket-numbers')).toHaveText('1 2');
  await expect(page.locator('#count-sold')).toHaveText('2');

  await page.reload();
  await expect(page.locator('#mine')).toHaveText('Your tickets: Balcony no. 1, 2');
});

test('nobody can buy more than four tickets', async ({ page }) => {
  await visit(page);
  await hold(page, 'Floor', 4);
  await press(page, /^Pay/);
  await expect(page.locator('#ticket-numbers')).toHaveText('1 2 3 4');
  await expect(page.getByRole('button', { name: 'Buy more tickets' })).toBeHidden();
  await page.reload();
  await expect(page.locator('#pick-note')).toHaveText(/You have bought 4 tickets/);
  await expect(page.getByRole('button', { name: /^Hold/ })).toBeDisabled();
});

test('a lost answer to a payment does not lead to a second one', async ({ page }) => {
  const saleId = await visit(page);
  let sent = 0;
  await page.route('/api/orders', async (route) => {
    if (sent++ < 2) {
      await route.fetch(); // the server gets it, the buyer never hears back
      await route.abort('connectionreset');
    } else {
      await route.continue();
    }
  });
  await hold(page);
  await press(page, /^Pay/);
  await expect(page.locator('#ticket-numbers')).toHaveText('1');
  expect(sent).toBe(3);
  expect(await audit(page, saleId)).toMatchObject({ orders: { paid: 1 }, approvedCharges: 1 });
});

test('a bank that times out charges once', async ({ page }) => {
  const saleId = await visit(page);
  await hold(page);
  await page.getByRole('radio', { name: 'The bank times out' }).check();
  await press(page, /^Pay/);
  await expect(page.locator('#ticket-numbers')).toHaveText('1');
  expect(await audit(page, saleId)).toMatchObject({ orders: { paid: 1 }, approvedCharges: 1 });
});

test('tickets go back on sale if the card is declined, time runs out, or the buyer says so', async ({
  page,
}) => {
  await visit(page, { holdSeconds: 3 });
  const available = page.locator('#count-available');

  await hold(page);
  await expect(available).toHaveText('599');
  await page.getByRole('radio', { name: 'A card that is declined' }).check();
  await press(page, /^Pay/);
  await expect(page.locator('#notice')).toHaveText(/card was declined/);
  await expect(available).toHaveText('600');

  await hold(page);
  await expect(page.locator('#notice')).toHaveText(/Time ran out/);
  await expect(available).toHaveText('600');

  await hold(page);
  await press(page, 'Give the tickets back');
  await expect(title(page)).toHaveText('Pick your tickets');
  await expect(available).toHaveText('600');
});

test('the waiting room draws a place and lets the buyer in on time', async ({ page }) => {
  await visit(page, { startsInSeconds: 4, admitPerSecond: 40 });
  await expect(title(page)).toHaveText('You are in the waiting room');
  await page.request.post('/api/demo/crowd', { data: { count: 200 } });
  await expect(page.locator('#line-note')).toHaveText(/^\d\d+ people are waiting/);
  await expect(title(page)).toHaveText('Pick your tickets', { timeout: 20_000 });
  await hold(page, 'Balcony');
});

test('a buyer whose hold was lost with Redis is told, and can buy again', async ({ page }) => {
  await visit(page);
  await hold(page);
  await breakIt(page, 'wipe-redis');
  await expect(page.locator('#notice')).toHaveText(/Nothing was charged/);
  await hold(page);
  await press(page, /^Pay/);
  await expect(page.locator('#ticket-numbers')).toHaveText('1');
});

test('a newer sale does not take the tickets out of the hands of a buyer', async ({ page }) => {
  await visit(page);
  await hold(page);
  await page.request.post('/api/demo/sales', { data: sale });
  await expect(page.locator('#newer')).toBeVisible();
  await press(page, /^Pay/);
  await expect(page.locator('#ticket-numbers')).toHaveText('1');
  await press(page, 'Go to it');
  await expect(title(page)).toHaveText('Pick your tickets');
  await expect(page.locator('#count-available')).toHaveText('600');
});

test('works with the keyboard alone', async ({ page }) => {
  await visit(page);
  await page.getByRole('radio', { name: 'Front row' }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Floor' })).toBeChecked();
  await page.keyboard.press('Enter');
  await expect(title(page)).toHaveText('1 × Floor');
  await expect(title(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.locator('#ticket-numbers')).toHaveText('1');
});

test.describe('on a small phone, in Vietnamese', () => {
  test.use({ viewport: { width: 360, height: 740 }, locale: 'vi-VN', hasTouch: true });

  test('everything fits and is translated', async ({ page }) => {
    await visit(page);
    await page.getByRole('radio', { name: 'Ban công' }).check();
    await press(page, 'Giữ 1 vé');
    await press(page, 'Thanh toán 450.000 ₫');
    await expect(stub(page)).toContainText('Ban công, vé số');
    const overflow = 'document.documentElement.scrollWidth - document.documentElement.clientWidth';
    expect(await page.evaluate(overflow)).toBe(0);
    await press(page, 'English');
    await expect(stub(page)).toContainText('Balcony, ticket number');
  });
});

test('the numbers still add up after everything has been broken', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await visit(page);
  const picture = (name: string) =>
    page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true });
  await press(page, 'Start a new sale');
  await press(page, 'Send the crowd');
  const log = page.locator('#log');
  const sold = async () => Number(await page.locator('#count-sold').textContent());

  await expect.poll(sold, { timeout: 40_000 }).toBeGreaterThan(20);
  await press(page, /^Kill a worker/);
  await expect(log).toContainText('A worker was killed');
  await expect(log).toContainText('A new worker took its place');
  await expect.poll(sold, { timeout: 30_000 }).toBeGreaterThan(80);
  await picture('during-the-sale');
  await press(page, /^Wipe Redis/);
  await expect(log).toContainText('Counters rebuilt from PostgreSQL');
  await press(page, /^Close the bank/);
  await expect(log).toContainText('The bank is back', { timeout: 15_000 });

  await expect.poll(sold, { timeout: 60_000 }).toBeGreaterThan(500);
  await expect(page.locator('#recount li')).toHaveCount(4);
  await expect(page.locator('#recount .wrong')).toHaveCount(0);
  await page.getByText('Show as a table').click();
  await expect(page.locator('#chart tbody tr').nth(3)).toBeVisible();
  await page.getByText('Show as a table').click();
  await picture('after-the-sale');
});
