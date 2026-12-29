const KEY = 'cotejo-dark';

/** Light unless this browser chose dark. Storage can be blocked, so it is only a preference. */
export function isDark(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function applyTheme(dark: boolean): void {
  document.documentElement.classList.toggle('dark', dark);
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#11151d' : '#fbfcfd');
}

export function saveTheme(dark: boolean): void {
  applyTheme(dark);
  try {
    localStorage.setItem(KEY, dark ? '1' : '0');
  } catch {
    // The choice lasts until the page is reloaded.
  }
}
