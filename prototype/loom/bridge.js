'use strict';
const statusLine = document.getElementById('status');
const tools = document.getElementById('tools');
const dateFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
function clock() {
  document.getElementById('clock').textContent = dateFormat.format(new Date());
}
clock();
setInterval(clock, 10000);

function lockBridge() {
  tools.replaceChildren();
  document.getElementById('deck').hidden = true;
  statusLine.textContent =
    'This tab is locked. Open The Bridge on your Mac and use the tab it opens.';
  try {
    sessionStorage.removeItem('loom');
  } catch {
    // Storage may be disabled.
  }
}
function card(item, index, headers) {
  const button = document.createElement('button');
  const label = document.createElement('small');
  const title = document.createElement('b');
  const description = document.createElement('p');
  label.textContent = String(index + 2).padStart(2, '0') + '  /  ' + item.kind;
  title.textContent = item.title;
  description.textContent = item.description;
  button.append(label, title, description);
  button.disabled = item.kind === 'unavailable';
  button.onclick = async () => {
    button.disabled = true;
    try {
      const result = await fetch('/api/tools/' + encodeURIComponent(item.id), {
        method: 'POST',
        headers,
        redirect: 'error',
      });
      if (result.status === 403) return lockBridge();
      if (!result.ok) throw Error();
      statusLine.textContent = 'Opened ' + item.title;
    } catch {
      statusLine.textContent =
        'Could not open this tool. Reload to check access.';
    } finally {
      button.disabled = false;
    }
  };
  return button;
}
async function home() {
  try {
    const auth = await unlock();
    if (!auth) return lockBridge();
    const headers = { Authorization: 'Bearer ' + auth };
    const response = await fetch('/api/tools', {
      headers,
      cache: 'no-store',
      redirect: 'error',
    });
    if (response.status === 403) return lockBridge();
    document.getElementById('deck').hidden = false;
    if (!response.ok) {
      statusLine.textContent = 'Check local tool settings.';
      return;
    }
    const list = await response.json();
    tools.replaceChildren(...list.map((item, i) => card(item, i, headers)));
    statusLine.textContent = '●  Local session';
  } catch {
    tools.replaceChildren();
    document.getElementById('deck').hidden = true;
    statusLine.textContent = 'Reopen The Bridge from the local launcher.';
  }
}
home();
window.addEventListener('pageshow', (e) => {
  if (e.persisted) home();
});
