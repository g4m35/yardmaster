export type LineKind = 'hunk' | 'add' | 'del' | 'meta' | 'context';
export interface DiffSection { path: string; lines: { kind: LineKind; text: string; number?: number }[] }

export const PATCH_LINES = 6000;

/** Splits a unified patch into one section per file. Header lines are dropped; inside a hunk "+++ x" is an added line. */
export function parsePatch(patch: string, files: { path: string }[]): { sections: DiffSection[]; cut: boolean } {
  const lines = String(patch || '').split('\n');
  const sections: DiffSection[] = [];
  let inHunk = false;
  let newLine = 0;
  for (const line of lines.slice(0, PATCH_LINES)) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      sections.push({ path: files[sections.length]?.path || line.replace(/^diff --git a\/(.*?) b\/.*$/, '$1'), lines: [] });
      continue;
    }
    const current = sections.at(-1);
    if (!current) continue;
    if (line.startsWith('@@')) inHunk = true;
    // Header lines only exist between "diff --git" and the first hunk.
    else if (!inHunk && /^(index |--- |\+\+\+ |similarity index |rename from |rename to )/.test(line)) continue;
    const kind: LineKind = line.startsWith('@@') ? 'hunk' : !inHunk ? 'meta' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('\\') ? 'meta' : 'context';
    if (kind === 'hunk') newLine = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line)?.[1] ?? 0);
    const number = newLine > 0 && (kind === 'add' || kind === 'context') ? newLine++ : undefined;
    current.lines.push({ kind, text: line, ...(number !== undefined ? { number } : {}) });
  }
  // A trailing newline leaves one empty context line at the end of the last file.
  const last = sections.at(-1);
  if (last && last.lines.at(-1)?.text === '') last.lines.pop();
  return { sections, cut: lines.length > PATCH_LINES };
}
