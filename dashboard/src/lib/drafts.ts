/**
 * Text the owner has typed but not sent, by box. It lives outside the components so a live update, a switch between
 * the side panel and the phone sheet, or closing and reopening a task never loses it.
 */
const drafts = new Map<string, string>();

export const draft = (key: string) => drafts.get(key) ?? '';
export function setDraft(key: string, value: string) {
  if (value) drafts.set(key, value); else drafts.delete(key);
}
export const clearDrafts = () => drafts.clear();
