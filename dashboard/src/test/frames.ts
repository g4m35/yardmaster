// jsdom schedules each animation frame with whatever setTimeout is current. One scheduled while a test fakes timers is
// lost when real timers return, and jsdom never schedules another: Motion's exit animations then never finish and
// dialogs never leave for the rest of the file. Frames here always use the real timers captured before any test.
// Motion keeps the requestAnimationFrame it finds when it loads, so this file runs before the setup that imports the app.
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
const frames = new Map<number, ReturnType<typeof setTimeout>>();
let lastFrame = 0;
window.requestAnimationFrame = (callback) => {
  const id = ++lastFrame;
  frames.set(id, realSetTimeout(() => { frames.delete(id); callback(performance.now()); }, 1000 / 60));
  return id;
};
window.cancelAnimationFrame = (id) => { realClearTimeout(frames.get(id)); frames.delete(id); };

export {};
