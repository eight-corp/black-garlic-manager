const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { scenario, unlocked } = require('./common-auth.cjs');

const appUrl = 'https://eight-corp.github.io/black-garlic-manager/';

async function verifySummary(test, date, weeklyTotal, monthlyTotal) {
  await test.page.goto(appUrl);
  await unlocked(test.page);
  await test.page.locator('[data-tab="summary"]').click();
  await test.page.locator('#summaryStartDate').fill(date);
  await test.page.locator('input[name="summaryMetric"][value="inventory"] + span').click();
  for (const [view, expected] of [['weekly', weeklyTotal], ['monthly', monthlyTotal]]) {
    await test.page.locator('[data-summary-view="' + view + '"]').click();
    const total = test.page.locator('#' + view + 'Summary [data-summary-date="' + date + '"] .total-col');
    assert.equal(Number((await total.textContent()).replaceAll(',', '')), expected, view + ':' + date);
  }
  assert.deepEqual(test.backend.writes, []);
  assert.deepEqual(test.backend.errors, []);
}

async function run() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const test = await scenario(browser, { mobile: true });
    test.backend.db.black_garlic_rooms = ['a', 'b', 'c'].map(id => ({ id, room_name: id, active: true }));
    test.backend.db.black_garlic_types = ['old', 'new'].map(id => ({ id, type_name: id, active: true }));
    const sample = test.backend.db.black_garlic_entries[0];
    test.backend.db.black_garlic_entries = [
      ...['a', 'b', 'c'].map(room_id => ({ ...sample, id: 'old-' + room_id, room_id, type_id: 'old', entry_date: '2026-09-10', inventory_qty: 1 })),
      { ...sample, id: 'auto', room_id: 'a', type_id: 'new', inventory_qty: 10, inventory_manual: false, out_qty: 100, in_qty: 0 },
      { ...sample, id: 'manual', room_id: 'b', type_id: 'new', inventory_qty: 25, inventory_manual: true, out_qty: 1, in_qty: 999 },
      { ...sample, id: 'manual-zero', room_id: 'c', type_id: 'new', inventory_qty: 0, inventory_manual: true, in_qty: 50 }
    ];
    const original = structuredClone(test.backend.db.black_garlic_entries);
    await verifySummary(test, '2026-09-11', 35, 38);
    await verifySummary(test, '2026-09-12', 0, 38);
    await test.page.locator('[data-summary-view="weekly"]').click();
    await test.page.locator('#summaryStartDate').fill('2026-09-11');
    await test.page.locator('#summaryType').selectOption('new');
    await test.page.locator('#summaryRoom').selectOption('b');
    assert.equal(await test.page.locator('#weeklySummary [data-summary-date="2026-09-11"] .total-col').textContent(), '25');
    await test.page.locator('#summaryRoom').selectOption('c');
    assert.equal(await test.page.locator('#weeklySummary [data-summary-date="2026-09-11"] .total-col').textContent(), '0');
    assert.deepEqual(test.backend.db.black_garlic_entries, original);
    assert.deepEqual(test.backend.writes, []);
    await test.context.close();

    let snapshotResult;
    if (process.env.INVENTORY_SNAPSHOT) {
      const snapshot = JSON.parse(fs.readFileSync(process.env.INVENTORY_SNAPSHOT, 'utf8'));
      const actual = await scenario(browser, { mobile: true });
      for (const [table, rows] of Object.entries(snapshot.tables)) {
        if (table !== 'workers' && table in actual.backend.db) actual.backend.db[table] = rows;
      }
      await actual.page.clock.setSystemTime(new Date('2026-11-12T03:00:00Z'));
      await verifySummary(actual, '2026-11-12', 3286, 3289);
      await actual.page.locator('[data-summary-view="weekly"]').click();
      if (process.env.QA_SCREENSHOT) {
        await actual.page.locator('#weeklySummary table').first().screenshot({ path: process.env.QA_SCREENSHOT });
      }
      snapshotResult = { date: '2026-11-12', weekly: 3286, monthlyUnchanged: 3289 };
      await actual.context.close();
    }
    console.log(JSON.stringify({ source: process.env.USE_PUBLISHED_SOURCE ? 'published' : 'local', storedAutomaticAndManualValues: true, manualZero: true, noCarryForwardInWeekly: true, monthlyUnchanged: true, databaseWrites: 0, snapshotResult }, null, 2));
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
