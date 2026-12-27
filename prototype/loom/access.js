'use strict';
// Both views stay in one tab. Remove the launch ticket before any data request.
async function unlock() {
  const ticket = location.hash.slice(1);
  if (ticket) {
    history.replaceState(null, '', location.pathname);
    const r = await fetch('/unlock', {
      method: 'POST',
      headers: { 'X-Loom-Ticket': ticket },
      redirect: 'error',
    });
    if (r.ok) sessionStorage.setItem('loom', await r.text());
  }
  return sessionStorage.getItem('loom') || '';
}
