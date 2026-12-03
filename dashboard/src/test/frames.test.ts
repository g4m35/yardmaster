import { expect, test, vi } from 'vitest';

const frame = (waitMs: number) => new Promise<boolean>((resolve) => {
  requestAnimationFrame(() => resolve(true));
  setTimeout(() => resolve(false), waitMs);
});

// The setup file keeps jsdom's frame interval on real timers; without it this fails, and so does every later dialog close.
test('animation frames keep running after a test that fakes timers', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  requestAnimationFrame(() => {});
  vi.useRealTimers();
  expect(await frame(500)).toBe(true);
});
