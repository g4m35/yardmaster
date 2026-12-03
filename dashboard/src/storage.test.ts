import { describe, expect, test } from 'vitest';

/**
 * The page keeps its settings (the access key, the project, the theme) in localStorage and nothing in sessionStorage.
 * Notes kept there after a failed send were removed in 0.9.9, because a retry with a note was two hub calls and the
 * kept note could not be made reliable. From 0.9.10 the hub takes a retry and its note as one call, so a failed send
 * leaves the note in its box and nothing needs keeping.
 */

const sources = import.meta.glob<string>(['./**/*.{ts,tsx}', '!./**/*.test.{ts,tsx}', '!./test/**'], { query: '?raw', import: 'default', eager: true });
const built = import.meta.glob<string>('../../src/dashboard/index.html', { query: '?raw', import: 'default', eager: true });

describe('what the page stores in the browser', () => {
  test('no page source reads or writes sessionStorage', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(Object.entries(sources).filter(([, text]) => /sessionStorage/.test(text)).map(([file]) => file)).toEqual([]);
  });

  test('the built page never touches sessionStorage or kept notes', () => {
    const [html] = Object.values(built);
    expect(html, 'src/dashboard/index.html is missing. Run npm run build:dashboard first.').toBeTruthy();
    expect(html).not.toMatch(/sessionStorage/);
    expect(html).not.toMatch(/ym-unsent-notes|Send the note again|Discard note/);
  });
});
