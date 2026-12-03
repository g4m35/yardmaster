export type Panel = 'change' | 'happened' | 'details';

/** The panel the owner last chose for each task, kept across live updates and reopening. */
const chosen = new Map<string, Panel>();
export const chosenPanel = (id: string) => chosen.get(id) ?? null;
export const choosePanel = (id: string, panel: Panel) => { chosen.set(id, panel); };
export const forgetPanels = () => chosen.clear();
