// Allowed files: the owner's answer when work was stopped for touching files outside its list.
// Same matching as globToRegExp in src/scope.ts, so the page agrees with the hub about what a list allows.

const escapeRe = (text: string) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { const slash = glob[i + 2] === '/'; re += slash ? '(?:.*/)?' : '.*'; i += slash ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{' && glob.indexOf('}', i) !== -1) { const end = glob.indexOf('}', i); re += '(?:' + glob.slice(i + 1, end).split(',').map(escapeRe).join('|') + ')'; i = end; }
    else re += escapeRe(c!);
  }
  return new RegExp('^' + re + '(?:/.*)?$');
}

/** Commas separate patterns except inside braces: src/{client,server}/** is one pattern. */
export function splitPatterns(text: string): string[] {
  const parts: string[] = []; let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') depth = Math.max(0, depth - 1);
    else if (text[i] === ',' && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  return [...parts, text.slice(start)];
}

export const listed = (text: string) => [...new Set(splitPatterns(String(text)).map((part) => part.trim()).filter(Boolean))];

/** Files the hub refused because they were outside the list, minus any the current list already allows. */
export function outsideFiles(lastError: string | null | undefined, scope: string[]): { files: string[]; more: boolean } {
  const rejected = /Changed files outside its (?:declared scope|allowed list): (.+?)\. Only change /.exec(lastError || '');
  if (!rejected) return { files: [], more: false };
  const allowed = scope.map(globToRegExp);
  const files = listed(rejected[1]!.replace(/…$/, '')).filter((file) => !allowed.some((pattern) => pattern.test(file)));
  return { files, more: /…$/.test(rejected[1]!) };
}
