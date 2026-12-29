// Generated browser entry. Edit prototype/loom/source/access.ts and run bun run build:viewer.

// Both views stay in one tab. Remove the launch ticket before any data request.
async function unlock(): Promise<string> {
  const ticket = location.hash.slice(1);
  if (ticket) {
    history.replaceState(null, '', location.pathname);
    sessionStorage.removeItem('loom');
    const r = await fetch('/unlock', {
      method: 'POST',
      headers: { 'X-Loom-Ticket': ticket },
      redirect: 'error',
    });
    if (r.ok) sessionStorage.setItem('loom', await r.text());
  }
  return sessionStorage.getItem('loom') || '';
}

// A launcher may target the current document. Re-enter through the same
// one-time exchange as a fresh tab, even if polling has already stopped.
window.addEventListener('hashchange', () => {
  if (/^#[A-Za-z0-9_-]{43}$/.test(location.hash)) location.reload();
});
/** Store the visitor's choice, never the palette inferred from the device. */
function bindAppearance(
  menu: HTMLSelectElement,
  key: string,
  apply: (theme: string) => void,
) {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const valid = (value: string | null) =>
    Array.from(menu.options).some((option) => option.value === value);
  try {
    const saved = localStorage.getItem(key);
    if (saved && valid(saved)) menu.value = saved;
  } catch {
    /* Storage is optional. */
  }
  function refresh() {
    const system = menu.value === 'system';
    const resolved = system
      ? media.matches
        ? 'midnight'
        : 'daylight'
      : menu.value;
    apply(resolved);
    menu.title = system
      ? 'Following device · ' + (media.matches ? 'Dark' : 'Light')
      : 'Appearance override · Choose System to follow your device';
  }
  menu.addEventListener('change', () => {
    refresh();
    try {
      if (menu.value === 'system') localStorage.removeItem(key);
      else localStorage.setItem(key, menu.value);
    } catch {
      /* Keep the choice for this page. */
    }
  });
  media.addEventListener('change', () => {
    if (menu.value === 'system') refresh();
  });
  refresh();
}

const appearanceMenu = document.querySelector?.<HTMLSelectElement>('#theme');
if (appearanceMenu)
  bindAppearance(appearanceMenu, 'rosetta-viewer-appearance', (theme) => {
    document.documentElement.dataset.riTheme = theme;
  });
