import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { addMonths, isCalendarDate, monthlyTotals, RenewalInputSchema, RenewalStore, rollForward } from '../src/portfolio/renewals.ts';
import { tempDir } from './helpers.ts';

const valid = { name: 'Hosting', amount: 20, currency: 'cad', nextDue: '2026-10-10', interval: 'monthly', projectId: 'pp-000000000001' };

test('renewals validate amount, currency, calendar date, interval and notes (ported from Project Hub)', () => {
  const parsed = RenewalInputSchema.parse(valid);
  assert.equal(parsed.amount, 20);
  assert.equal(parsed.currency, 'CAD');
  assert.equal(parsed.notes, '');
  for (const change of [
    { amount: '' }, { amount: -1 }, { amount: Number.NaN }, { amount: '20' }, { currency: 'XYZ' }, { nextDue: '2026-02-30' },
    { nextDue: '2026-13-01' }, { nextDue: '10/10/2026' }, { interval: 'weekly' }, { name: '  ' }, { name: 'x'.repeat(101) },
    { notes: 'x'.repeat(1001) }, { surprise: true },
  ]) assert.equal(RenewalInputSchema.safeParse({ ...valid, ...change }).success, false, JSON.stringify(change));
  const shared = RenewalInputSchema.parse({ ...valid, amount: 0, currency: 'USD', interval: 'yearly', projectId: null });
  assert.deepEqual([shared.amount, shared.interval, shared.currency, shared.projectId], [0, 'yearly', 'USD', null]);
  assert.equal(isCalendarDate('2024-02-29'), true);
  assert.equal(isCalendarDate('2025-02-29'), false);
});

test('months keep the saved day where they can and clamp at month ends and in leap years', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2026-01-31', 2), '2026-03-31');
  assert.equal(addMonths('2026-12-15', 1), '2027-01-15');
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
  assert.equal(addMonths('2024-02-29', 48), '2028-02-29');
});

test('a passed monthly or yearly date rolls forward from the saved date without drifting; one-time never rolls', () => {
  assert.deepEqual(rollForward('2026-01-31', 'monthly', '2026-03-15'), { nextDue: '2026-03-31', lastDue: '2026-02-28' });
  assert.deepEqual(rollForward('2026-01-31', 'monthly', '2026-03-31'), { nextDue: '2026-03-31', lastDue: '2026-02-28' });
  assert.deepEqual(rollForward('2026-01-31', 'monthly', '2026-04-01'), { nextDue: '2026-04-30', lastDue: '2026-03-31' });
  assert.deepEqual(rollForward('2026-03-10', 'monthly', '2026-03-10'), { nextDue: '2026-03-10', lastDue: null });
  assert.deepEqual(rollForward('2025-12-31', 'monthly', '2026-01-01'), { nextDue: '2026-01-31', lastDue: '2025-12-31' });
  assert.deepEqual(rollForward('2020-02-29', 'yearly', '2026-03-01'), { nextDue: '2027-02-28', lastDue: '2026-02-28' });
  assert.deepEqual(rollForward('2020-02-29', 'yearly', '2027-03-01'), { nextDue: '2028-02-29', lastDue: '2027-02-28' });
  assert.deepEqual(rollForward('2015-06-01', 'monthly', '2026-12-05'), { nextDue: '2027-01-01', lastDue: '2026-12-01' });
  assert.deepEqual(rollForward('2026-01-01', 'one-time', '2026-12-05'), { nextDue: '2026-01-01', lastDue: null });
});

test('the store returns rolled dates without rewriting rows, with per-month totals in each currency', () => {
  const db = openDb(join(tempDir('ym-renewals-'), 'y.db'));
  try {
    const store = new RenewalStore(db);
    const exists = (id: string) => id === 'pp-000000000001';
    const hosting = store.save(RenewalInputSchema.parse(valid), exists, '2026-12-05', 1);
    store.save(RenewalInputSchema.parse({ ...valid, name: 'Domain', amount: 120, currency: 'USD', interval: 'yearly', nextDue: '2027-03-01', projectId: null }), exists, '2026-12-05');
    store.save(RenewalInputSchema.parse({ ...valid, name: 'Logo', amount: 300, currency: 'USD', interval: 'one-time', nextDue: '2026-12-20', projectId: null }), exists, '2026-12-05');
    assert.throws(() => store.save(RenewalInputSchema.parse({ ...valid, projectId: 'pp-00000000000f' }), exists, '2026-12-05'), /listed project/);
    assert.throws(() => store.save(RenewalInputSchema.parse({ ...valid, id: 'rn-000000000000' }), exists, '2026-12-05'), /no longer exists/);
    const listed = store.list('2026-12-05');
    const rolled = listed.renewals.find((r) => r.id === hosting.id)!;
    assert.deepEqual([rolled.nextDue, rolled.lastDue, rolled.dueInDays], ['2026-12-10', '2026-11-10', 5]);
    assert.equal((db.prepare('SELECT next_due FROM portfolio_renewals WHERE id = ?').get(hosting.id) as { next_due: string }).next_due, '2026-10-10');
    assert.deepEqual(listed.monthlyTotals, [{ currency: 'CAD', perMonth: 20 }, { currency: 'USD', perMonth: 10 }]);
    assert.equal(store.list('2026-12-05', 'pp-000000000002').renewals.length, 2, 'shared renewals show on every project');
    store.detachProject('pp-000000000001');
    assert.equal(store.get(hosting.id, '2026-12-05')?.projectId, null);
    assert.equal(store.remove(hosting.id), true);
    assert.equal(store.remove(hosting.id), false);
  } finally {
    db.close();
  }
});

test('blank links are inferred on read and existing links and amounts are preserved', () => {
  const db = openDb(join(tempDir('ym-renewal-links-'), 'y.db'));
  try {
    const store = new RenewalStore(db);
    const today = '2026-12-05';
    const save = (name: string, url = '') =>
      store.save(RenewalInputSchema.parse({ ...valid, name, url }), () => true, today);
    const storedUrl = (id: string) =>
      (db.prepare('SELECT url FROM portfolio_renewals WHERE id = ?').get(id) as { url: string }).url;
    const stripe = save('Stripe');
    assert.equal(stripe.url, 'https://dashboard.stripe.com/settings/billing');
    assert.equal(stripe.urlInferred, true);
    assert.equal(storedUrl(stripe.id), '');
    const renamed = store.save(RenewalInputSchema.parse({ ...valid, id: stripe.id, name: 'Lawson', url: '' }), () => true, today);
    assert.equal(renamed.url, '');
    assert.equal(renamed.urlInferred, false);
    const unknown = save('Lawson');
    assert.equal(unknown.url, '');

    // Older versions persisted an AWS guess for Lawson with no provenance.
    const legacy = 'https://console.aws.amazon.com/billing/';
    db.prepare('UPDATE portfolio_renewals SET url = ? WHERE id = ?').run(legacy, unknown.id);
    const explicit = save('Lawson', 'https://billing.example.com/account');
    for (const [id, url] of [[unknown.id, legacy], [explicit.id, 'https://billing.example.com/account']] as const) {
      const row = store.get(id, today)!;
      assert.equal(row.url, url);
      assert.equal(row.urlInferred, false);
      assert.equal(row.amount, valid.amount);
      assert.equal(storedUrl(id), url);
    }
  } finally {
    db.close();
  }
});

test('monthly totals leave out one-time renewals', () => {
  const base = { id: 'rn-1', name: 'n', nextDue: '2026-01-01', lastDue: null, projectId: null, notes: '', updatedAt: 0, dueInDays: 0 };
  assert.deepEqual(monthlyTotals([
    { ...base, amount: 9.99, currency: 'EUR', interval: 'monthly' },
    { ...base, amount: 100, currency: 'EUR', interval: 'yearly' },
    { ...base, amount: 500, currency: 'EUR', interval: 'one-time' },
  ]), [{ currency: 'EUR', perMonth: 18.32 }]);
});

test('a renewal keeps the hidden project it already has when edited, but cannot be moved to one', () => {
  const db = openDb(join(tempDir('ym-renewals-hidden-'), 'r.db'));
  const store = new RenewalStore(db);
  const listed = (id: string) => id === 'pp-000000000002';
  const today = '2026-10-01';
  // pp-000000000001 was listed when the renewal was saved and is hidden now.
  const saved = store.save(RenewalInputSchema.parse(valid), () => true, today);
  const edited = store.save(RenewalInputSchema.parse({ ...valid, id: saved.id, amount: 25 }), listed, today);
  assert.deepEqual([edited.projectId, edited.amount], ['pp-000000000001', 25]);
  assert.throws(() => store.save(RenewalInputSchema.parse({ ...valid, name: 'New' }), listed, today), /Choose a listed project/);
  const other = store.save(RenewalInputSchema.parse({ ...valid, name: 'Other', projectId: null }), listed, today);
  assert.throws(() => store.save(RenewalInputSchema.parse({ ...valid, id: other.id }), listed, today), /Choose a listed project/);
  assert.equal(store.save(RenewalInputSchema.parse({ ...valid, id: saved.id, projectId: 'pp-000000000002' }), listed, today).projectId, 'pp-000000000002');
  db.close();
});
