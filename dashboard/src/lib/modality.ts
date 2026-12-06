/**
 * Marks the root with how the owner last interacted: "pointer" after a press, "keyboard" after a key. Browsers decide
 * :focus-visible with their own heuristics, and a tab that changes the whole view could keep its ring after a click; the
 * style sheet uses this mark to keep pointer focus ringless there while keyboard focus keeps Arc's ring.
 */
export function trackInputModality(doc: Document = document): () => void {
  const root = doc.documentElement;
  const pointer = () => { root.dataset.input = 'pointer'; };
  const keyboard = () => { root.dataset.input = 'keyboard'; };
  doc.addEventListener('pointerdown', pointer, true);
  doc.addEventListener('keydown', keyboard, true);
  return () => {
    doc.removeEventListener('pointerdown', pointer, true);
    doc.removeEventListener('keydown', keyboard, true);
    delete root.dataset.input;
  };
}
