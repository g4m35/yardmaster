export type Theme = 'light' | 'dark';

const KEY = 'ym-theme';

function stored(): Theme | null {
  const value = localStorage.getItem(KEY);
  return value === 'light' || value === 'dark' ? value : null;
}

/** A ?theme=light or ?theme=dark link sets the theme and remembers it, so a browser that cannot report the system setting can show either. */
export function initialTheme(search: string): Theme {
  const forced = new URLSearchParams(search).get('theme');
  if (forced === 'light' || forced === 'dark') localStorage.setItem(KEY, forced);
  return stored() ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

export function chooseTheme(theme: Theme) {
  localStorage.setItem(KEY, theme);
  applyTheme(theme);
}

/** Follows the system setting until the owner picks one. */
export function followSystem(onChange: (theme: Theme) => void): () => void {
  const list = matchMedia('(prefers-color-scheme: dark)');
  const listener = () => { if (!stored()) onChange(list.matches ? 'dark' : 'light'); };
  list.addEventListener('change', listener);
  return () => list.removeEventListener('change', listener);
}
