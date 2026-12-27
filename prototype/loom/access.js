'use strict';
// Both views stay in one tab. Remove the launch ticket before any data request.
async function unlock() {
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
