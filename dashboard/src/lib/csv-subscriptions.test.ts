import { describe, expect, test } from 'vitest';
import { detectCsvSubscriptions } from './csv-subscriptions';

const statement = (csv: string) => (...names: string[]) => detectCsvSubscriptions(csv, names.map(name => ({
  id: name, name, amount: 1, currency: 'USD', nextDue: '2027-01-01', interval: 'monthly',
  lastDue: null, projectId: null, notes: '', updatedAt: 0, dueInDays: 10,
})), Date.UTC(2026, 11, 9));

describe('detectCsvSubscriptions', () => {
  test('recognizes iCloud storage plans with or without a brand suffix', () => {
    for (const description of [
      'ICLOUD STORAGE', 'iCloud+', 'iCloud+ storage', 'iCloud+: 50 GB', 'iCloud+ (200GB)',
      'Apple iCloud+ 2 TB', 'APPLE.COM/BILL ICLOUD+ STORAGE 50GB', 'iCloud+ 2TB family plan (monthly)',
      'iCloud+ with 50 GB', 'iCloud+ with 50GB of storage', 'iCloud+ with 50 GB of storage', 'iCloud+ (200 GB of storage)',
      'Apple iCloud+ with 2 TB of iCloud storage', 'ICLOUD PLAN WITH 6TB OF CLOUD STORAGE',
    ]) {
      const scan = statement('Date,Description,Amount\n12/02/2026,' + description + ',2.99');
      expect(scan().candidates).toMatchObject([{ name: 'iCloud+', amount: 2.99, interval: 'monthly', confidence: 'known-vendor' }]);
      expect(scan('iCloud+').skippedTracked).toBe(1);
    }
    const plain = statement('Date,Description,Amount\n12/02/2026,iCloud+,2.99');
    expect(plain('iCloud+ with 50 GB of storage').skippedTracked).toBe(1);
  });

  test('keeps an unknown counterparty separate from an iCloud plan regardless of spacing', () => {
    for (const name of [
      'iCloud + QuickBooks', 'QuickBooks + iCloud', 'iCloud+QuickBooks', 'iCloud+ + QuickBooks',
      'iCloud+ QuickBooks', 'iCloud +QuickBooks', 'QuickBooks + iCloud+', 'iCloud+: 50 GB + QuickBooks',
      'iCloud+ storage QuickBooks', 'iCloud+ (QuickBooks)', 'iCloud+ QuickBooks / iCloud+',
      'iCloud+ with QuickBooks', 'iCloud+ with 50 GB of QuickBooks', 'iCloud+ with 50 GB of storage + QuickBooks',
      'QuickBooks + iCloud+ with 2TB of storage', 'iCloud+ with 50 GB of storage and QuickBooks',
    ]) {
      const once = 'Date,Description,Amount\n11/02/2026,' + name + ',25.00';
      expect(statement(once)().candidates).toEqual([]);
      const repeated = statement(once + '\n12/02/2026,' + name + ',25.00')('iCloud+');
      expect(repeated.skippedTracked).toBe(0);
      expect(repeated.candidates).toMatchObject([{ name, amount: 25, occurrences: 2, confidence: 'recurring' }]);
    }
  });

  test('distinguishes two recognized merchants from a standalone storage plan in the same statement', () => {
    const scan = statement([
      'Date,Description,Amount',
      '12/02/2026,iCloud+: 50 GB,2.99',
      '12/03/2026,iCloud+ GitHub,25.00',
      '12/04/2026,iCloud+ QuickBooks,35.00',
      '11/04/2026,iCloud+ QuickBooks,35.00',
    ].join('\n'));
    const result = scan('iCloud+');
    expect(result.skippedTracked).toBe(1);
    expect(result.candidates.map(c => [c.name, c.amount])).toEqual([['iCloud+ QuickBooks', 35], ['iCloud+ + GitHub', 25]]);
    expect(scan('iCloud+ QuickBooks', 'GitHub + iCloud+').candidates.map(c => c.name)).toEqual(['iCloud+']);
  });

  test('keeps domain references distinct from the service, including its www alias', () => {
    const csv = [
      'Date,Description,Amount',
      '11/02/2026,Domain: clerk.com #1001,25.00',
      '12/02/2026,Domain: clerk.com #1002,25.00',
      '12/03/2026,WWW.CLERK.COM,25.00',
      '11/04/2026,Vercel / QuickBooks #1234,48.00',
      '12/04/2026,Vercel / QuickBooks #5678,48.00',
    ].join('\n');
    const scan = statement(csv);
    const result = scan('Clerk.com', 'Vercel');
    expect(result.skippedTracked).toBe(1);
    expect(result.candidates.map(c => [c.name, c.occurrences])).toEqual([['Vercel / QuickBooks', 2], ['Domain: clerk.com', 2]]);
    const withoutRegistration = scan('Domain: clerk.com');
    expect(withoutRegistration.skippedTracked).toBe(1);
    expect(withoutRegistration.candidates.find(c => c.name === 'Clerk')).toMatchObject({
      occurrences: 1, amount: 25, interval: 'monthly', confidence: 'known-vendor',
    });
  });

  test('separates combined charges before merchant grouping and respects named services and registrations', () => {
    const csv = [
      'Date,Description,Amount',
      '12/01/2026,OPENAI,20.00',
      '12/02/2026,OPENAI + GITHUB #4958975,24.00',
      '12/03/2026,FIGMA,12.00',
      '12/04/2026,CLERK.COM,25.00',
      '12/05/2026,VERCEL + FIGMA,30.00',
      '12/06/2026,STRIPE *GITHUB,4.00',
    ].join('\n');
    const scan = statement(csv);
    const separated = scan('ChatGPT Plus', 'Figma.', 'Clerk.com');
    expect(separated.skippedTracked).toBe(3);
    expect(separated.candidates.map(c => [c.name, c.amount, c.occurrences])).toEqual([
      ['Vercel + Figma', 30, 1], ['OpenAI / ChatGPT + GitHub', 24, 1], ['GitHub', 4, 1],
    ]);
    expect(scan('Domain: clerk.com').candidates.some(c => c.name === 'Clerk')).toBe(true);
    expect(scan('OpenAI + GitHub').candidates.find(c => c.name === 'OpenAI / ChatGPT')).toMatchObject({ amount: 20 });
    expect(scan('GitHub + ChatGPT').candidates.some(c => c.amount === 24)).toBe(false);
  });

  test('uses the same service identity as project scans without swallowing unrelated bills', () => {
    const csv = [
      'Date,Description,Amount',
      '12/01/2026,OPENAI *CHATGPT SUBSCR,20.00',
      '12/02/2026,VERCEL INC,19.00',
      '12/03/2026,VERCEL AI GATEWAY,8.50',
      '12/04/2026,FLY.IO,5.00',
      '12/05/2026,AWS,4.00',
      '11/06/2026,ACME CLOUD HOSTING,24.00',
      '12/06/2026,ACME CLOUD HOSTING,24.00',
    ].join('\n');
    const scan = statement(csv);
    expect(scan('AI', '⚡', 'Lawson', 'Acme', 'fly.io, acme.ai', 'Domain: vercel-labs.dev')).toEqual(scan());
    const { candidates, skippedTracked } = scan('ChatGPT Plus', 'Vercel AI Gateway.', 'Fly.io (config file: fly.toml)', 'Acme Cloud Hosting');
    expect(skippedTracked).toBe(4);
    expect(candidates.map(c => c.name).sort()).toEqual(['AWS', 'Vercel']);
    expect(scan('Vercel').candidates.find(c => c.name === 'Vercel AI Gateway')).toMatchObject({ amount: 8.5, occurrences: 1 });
  });

  test('detects recurring monthly charges and known vendors from Chase-style negative CSV', () => {
    const csv = [
      'Transaction Date,Post Date,Description,Category,Type,Amount',
      '2026-10-05,2026-10-06,VERCEL INC SAN FRANCISCO CA,Business,Sale,-20.00',
      '2026-11-05,2026-11-06,VERCEL INC SAN FRANCISCO CA,Business,Sale,-20.00',
      '2026-12-05,2026-12-06,VERCEL INC SAN FRANCISCO CA,Business,Sale,-20.00',
      '2026-11-12,2026-11-13,ACME CLOUD HOSTING #91823,Business,Sale,-49.00',
      '2026-12-12,2026-12-13,ACME CLOUD HOSTING #99411,Business,Sale,-49.00',
      '2026-12-01,2026-12-02,CLAUDE.AI SUBSCRIPTION,Business,Sale,-100.00',
      '2026-12-02,2026-12-03,COFFEE SHOP #123,Food,Sale,-6.50',
      '2026-12-04,2026-12-04,PAYMENT THANK YOU - WEB,Payment,Payment,500.00',
    ].join('\n');

    const res = detectCsvSubscriptions(csv, [], Date.UTC(2026, 11, 9));
    expect(res.transactionsRead).toBe(7);

    const vercel = res.candidates.find((c) => c.name === 'Vercel');
    expect(vercel).toMatchObject({ amount: 20, interval: 'monthly', nextDue: '2027-01-05', occurrences: 3, confidence: 'recurring' });

    const acme = res.candidates.find((c) => c.name === 'Acme Cloud Hosting');
    expect(acme).toMatchObject({ amount: 49, interval: 'monthly', nextDue: '2027-01-12', occurrences: 2, confidence: 'recurring' });

    const claude = res.candidates.find((c) => c.name === 'Anthropic / Claude');
    expect(claude).toMatchObject({ amount: 100, interval: 'monthly', nextDue: '2027-01-01', occurrences: 1, confidence: 'known-vendor' });

    // One-off coffee shop is ignored
    expect(res.candidates.some((c) => c.name.toLowerCase().includes('coffee'))).toBe(false);
  });

  test('detects positive-amount Amex/Apple Card CSV and skips already tracked renewals', () => {
    const csv = [
      'Date,Description,Amount',
      '11/03/2026,OPENAI *CHATGPT SUBSCR,20.00',
      '12/03/2026,OPENAI *CHATGPT SUBSCR,20.00',
      '11/15/2026,HETZNER ONLINE GMBH,14.50',
      '12/15/2026,HETZNER ONLINE GMBH,14.50',
    ].join('\n');

    const res = detectCsvSubscriptions(csv, [{
      id: 'rn-000000000001', name: 'OpenAI / ChatGPT', amount: 20, currency: 'USD', nextDue: '2027-01-03',
      lastDue: null, interval: 'monthly', projectId: null, notes: '', updatedAt: 0, dueInDays: 10,
    }], Date.UTC(2026, 11, 9));

    expect(res.skippedTracked).toBe(1);
    expect(res.candidates.map((c) => c.name)).toEqual(['Hetzner Cloud']);
    expect(res.candidates[0]?.amount).toBe(14.5);
  });
});
