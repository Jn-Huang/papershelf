// Page color for reading: white, sepia or dark. Kept per browser (not synced), so the
// phone can be dark at night while the Mac stays as it is.
//
// The choice is put on <html data-theme="light|sepia|dark">. Stylesheets do the rest:
// ui/base.css turns the whole interface dark for "dark", and reader.css recolors the
// paper itself. "light" and "sepia" leave the interface following the system setting.

const KEY = 'ps-theme';

export const THEMES = [
  { id: 'light', label: 'White' },
  { id: 'sepia', label: 'Sepia' },
  { id: 'dark', label: 'Dark' },
  { id: 'auto', label: 'Auto' }, // dark when the device is in dark mode, white otherwise
];

const systemDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;

export function getTheme() {
  let stored = null;
  try { stored = localStorage.getItem(KEY); } catch {}
  return THEMES.some((t) => t.id === stored) ? stored : 'light';
}

/** The theme actually shown: "auto" resolved against the device setting. */
function shownTheme() {
  const choice = getTheme();
  if (choice !== 'auto') return choice;
  return systemDark?.matches ? 'dark' : 'light';
}

function applyTheme() {
  document.documentElement.dataset.theme = shownTheme();
}

export function setTheme(id) {
  try { localStorage.setItem(KEY, id); } catch {}
  applyTheme();
}

applyTheme();
systemDark?.addEventListener?.('change', applyTheme);
// Another tab of the app changed it.
if (typeof addEventListener === 'function') addEventListener('storage', (e) => { if (e.key === KEY) applyTheme(); });
