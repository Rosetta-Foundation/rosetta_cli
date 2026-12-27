'use strict';
const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );
const icon = (id) => '<svg aria-hidden="true"><use href="#' + id + '"/></svg>';
const fmt = (o) => new Intl.DateTimeFormat('en-US', { ...o });
const day = fmt({ month: 'short', day: 'numeric' }),
  date = fmt({
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
const clock = fmt({ hour: 'numeric', minute: '2-digit' }),
  full = fmt({
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
const when = (f, v) =>
  !v || !Number.isFinite(Date.parse(v))
    ? 'Time unknown'
    : f.format(new Date(v));
const delta = (a, b) => {
  const sec = (Date.parse(b) - Date.parse(a)) / 1000;
  if (!(sec >= 0)) return '';
  return sec < 60
    ? 'just now'
    : sec < 3600
      ? Math.floor(sec / 60) + 'm ago'
      : sec < 86400
        ? Math.floor(sec / 3600) + 'h ago'
        : Math.floor(sec / 86400) + 'd ago';
};
let data,
  rooms = [],
  all = [],
  events = [],
  active = [],
  chosen,
  detail,
  now,
  version = '',
  hours = 24,
  zoom = 1,
  mode = 'chart',
  pin = true,
  masked = false,
  busy = false,
  auth = '',
  idx = 0,
  timer,
  seq = 0;
let scaled = false,
  query = 0,
  points = [];
const tint = (who) => (who === 'r' ? 'gold' : 'aqua'),
  role = (who) => (who === 'r' ? 'You' : 'Addi');
const shape = (who) =>
  '<i class="' + (who === 'r' ? 'diamond' : 'dot') + '"></i>';
const title = (r) =>
  masked
    ? 'Room ' + String(r.no).padStart(2, '0')
    : r.name + ' · ' + r.project + (r.duplicate ? ' · ' + r.id.slice(-6) : '');
const projects = () => {
  const selector = $('project'),
    selected = selector.value;
  const names = projectNames(data.rooms);
  selector.replaceChildren(
    new Option('All projects', ''),
    ...[...names].map(
      ([p, name], i) => new Option(masked ? 'Project ' + (i + 1) : name, p),
    ),
  );
  if (names.has(selected)) selector.value = selected;
  return names;
};
const label = (r) =>
  title(r)
    .replace(/^A chat with /i, '')
    .replace(/^Thread for /i, '')
    .replace(/™️?/g, '');
const endpoint = (e) => '/api/turn/' + e.room.id + '/' + e.n + '/' + e.key;
const same = (a, b) =>
  !!a && !!b && a.room.id === b.room.id && a.key === b.key && a.n === b.n;
const toast = (s) => {
  clearTimeout(timer);
  $('toast').hidden = false;
  $('toast').textContent = s;
  timer = setTimeout(() => ($('toast').hidden = true), 3200);
};
const press = (el, v) => el.setAttribute('aria-pressed', String(v));
function prefs() {
  $('board').hidden = false;
  $('controls').hidden = false;
  $('loading').hidden = true;
  for (const b of $('span').children) press(b, +b.dataset.hours === hours);
  press($('chartMode'), mode === 'chart');
  press($('feedMode'), mode === 'stream');
  $('plot').hidden = mode !== 'chart';
  $('stream').hidden = mode !== 'stream';
  document.querySelector('.zoom').hidden = mode !== 'chart';
  $('shrink').disabled = zoom === 1;
  $('grow').disabled = zoom >= 32;
}
function lockTab() {
  // Invalidate any pending list or detail response before clearing the view.
  ++query;
  auth = '';
  busy = false;
  points = [];
  $('search').value = '';
  $('reload').disabled = $('veil').disabled = true;
  idle(
    'Open Temporal Loom Live on your Mac and use the tab it opens. You can close this tab.',
  );
  $('liveText').textContent = 'Locked';
  $('loading').querySelector('h2').textContent =
    'This tab needs a fresh launch';
  try {
    sessionStorage.removeItem('loom');
  } catch {
    // Storage may be disabled. The in-memory session is already closed.
  }
}
function idle(message) {
  ++seq;
  rooms = [];
  all = [];
  events = [];
  active = [];
  chosen = detail = data = undefined;
  version = '';
  for (const id of [
    'project',
    'rows',
    'plot',
    'stream',
    'paper',
    'more',
    'tip',
  ])
    $(id).replaceChildren();
  $('tip').hidden = $('board').hidden = $('controls').hidden = true;
  $('loading').hidden = false;
  $('modal').close();
  $('live').classList.add('off');
  $('clock').textContent = '';
  $('liveText').textContent = 'Offline';
  $('counts').textContent = 'Private · Rosetta';
  $('loading').querySelector('h2').textContent = 'Loom unavailable';
  $('loading').querySelector('p').textContent = message;
}
async function get(path) {
  const res = await fetch(path, {
    headers: { Authorization: 'Bearer ' + auth },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 403) throw Error('unlock');
  if (!res.ok) throw Error('source');
  return res.json();
}
function scope() {
  const cutoff = hours ? Date.parse(now) - hours * 3600000 : -Infinity;
  events = all.filter((e) => e.ms >= cutoff && e.ms <= Date.parse(now));
  active = rooms.filter((r) => events.some((e) => e.room === r));
}
function ingest(packet) {
  data = packet;
  const names = projects();
  rooms = visibleRooms(packet.rooms, $('project').value, names);
  all = rooms
    .flatMap((r) => r.events)
    .filter((e) => isFinite(e.ms))
    .sort((a, b) => a.ms - b.ms || a.room.no - b.room.no || a.n - b.n);
}
async function load(force = false) {
  if ((busy && !force) || !auth || (document.hidden && !force)) return;
  const ticket = ++query;
  busy = true;
  $('reload').disabled = true;
  try {
    const showFeed = mode === 'stream' && !masked;
    const p = await get(showFeed ? '/api/stream/' + hours : '/api/rooms');
    if (ticket !== query) return;
    const sig = JSON.stringify(p.rooms);
    now = p.now;
    $('clock').textContent = when(full, now);
    $('live').classList.remove('off');
    $('liveText').textContent = 'Live';
    const moved =
      events[0] && hours && events[0].ms < Date.parse(now) - hours * 3600000;
    if (sig !== version || moved || force) {
      const prev = chosen;
      const changed = version && version !== sig;
      if (changed && $('modal').open) $('modal').close();
      version = sig;
      ingest(p);
      scope();
      chosen = pin
        ? events.at(-1)
        : rooms
            .find((r) => r.id === prev?.room.id)
            ?.events.find((e) => same(e, prev));
      if (!chosen) {
        pin = true;
        chosen = events.at(-1);
      }
      render(!changed || pin);
    } else rows();
  } catch (e) {
    if (ticket !== query) return;
    if (e.message === 'unlock') return lockTab();
    idle('Source unavailable or paused. The page will retry automatically.');
  } finally {
    if (ticket === query) {
      busy = false;
      $('reload').disabled = false;
    }
  }
}
function render(reveal = true) {
  prefs();
  idx = events.indexOf(chosen);
  const prompts = events.filter((e) => e.who === 'r').length;
  $('counts').innerHTML =
    '<strong>' +
    active.length +
    '</strong> active rooms<i>·</i><strong>' +
    prompts +
    '</strong> prompts<i>·</i><strong>' +
    (events.length - prompts) +
    '</strong> replies';
  $('scale').textContent =
    mode === 'chart'
      ? scaled
        ? 'Elapsed time ⇄'
        : 'Gaps compressed ⇄'
      : 'Newest first · local time';
  $('scale').disabled = mode !== 'chart';
  $('follow').disabled = !events.length;
  if (mode === 'chart') plot(reveal);
  else stream(reveal);
  rows();
  inspect();
}
function select(e, bring = false, latest = false) {
  if (!e) return;
  chosen = e;
  pin = latest;
  if (!events.includes(e) && isFinite(e.ms) && e.ms <= Date.parse(now)) {
    hours = 0;
    scope();
    zoom = 1;
    if (mode === 'stream') load(true);
  }
  render(true);
  if (bring) {
    const el = matchMedia('(max-width:820px)').matches
      ? $('detail')
      : document.querySelector('.stage');
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}
function move(n) {
  if (events[idx + n]) select(events[idx + n]);
}
function plot(reveal) {
  const box = $('plot'),
    sx = box.scrollLeft,
    sy = box.scrollTop;
  $('tip').hidden = true;
  if (!events.length) {
    points = [];
    box.innerHTML =
      '<p class="empty">No dated exchanges in this window. Try a longer range.</p>';
    return;
  }
  const W = box.clientWidth,
    H = box.clientHeight,
    narrow = W < 600;
  const gutter = Math.round(Math.min(204, W * (narrow ? 0.315 : 0.224))),
    width = (W - gutter) * zoom;
  const axis = 34,
    pad = 19,
    rh = Math.min(79, Math.max(31, Math.floor((H - axis - 6) / active.length)));
  const height = Math.max(H, axis + rh * active.length + 4);
  const ys = new Map(active.map((r, i) => [r, axis + (i + 0.5) * rh]));
  const xs = [],
    y = (e) => ys.get(e.room) + (e.who === 'r' ? -3.4 : 3.4);
  let units = 0;
  for (let i = 0; i < events.length; i++) {
    if (i) {
      const a = events[i - 1],
        b = events[i];
      units +=
        (a.room === b.room ? 1 : 2.9) + Math.min(1.8, (b.ms - a.ms) / 1800000);
    }
    xs.push(units);
  }
  const duration = events.at(-1).ms - events[0].ms;
  const x = (i) =>
    units
      ? pad +
        (scaled && duration
          ? (events[i].ms - events[0].ms) / duration
          : xs[i] / units) *
          (width - pad * 2)
      : width / 2;
  const svg = [];
  // Seeded stars decorate the backdrop and never enter the event layer.
  let seed = 8731;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < Math.min(1700, (width * height) / 1650); i++) {
    const a = Math.round(rand() * width),
      b = Math.round(rand() * height);
    svg.push(
      '<circle cx="' +
        a +
        '" cy="' +
        b +
        '" r="' +
        (0.35 + rand() * 0.8).toFixed(2) +
        '" fill="#c9edff" opacity="' +
        (0.09 + rand() * 0.32).toFixed(2) +
        '"/>',
    );
  }
  const labels = active
    .map((r, i) => {
      const cy = ys.get(r),
        sel = chosen?.room === r;
      if (sel)
        svg.push(
          '<rect y="' +
            (cy - rh / 2) +
            '" width="100%" height="' +
            rh +
            '" fill="#ffc76b" opacity=".052"/>',
        );
      svg.push(
        '<path d="M0 ' +
          cy +
          'H' +
          width +
          '" stroke="#8eaccd" opacity=".17"/>',
      );
      return (
        '<button class="' +
        (sel ? 'sel' : '') +
        '" data-lane="' +
        i +
        '" title="' +
        esc(title(r)) +
        '" style="height:' +
        rh +
        'px"><small>' +
        String(i + 1).padStart(2, '0') +
        '</small><span>' +
        esc(label(r)) +
        '</span></button>'
      );
    })
    .join('');
  let tick = -120;
  const breaks = [];
  for (let i = 1; i < events.length; i++) {
    if (when(day, events[i].at) !== when(day, events[i - 1].at)) breaks.push(i);
  }
  const reserved = [];
  function tickAt(i, primary) {
    const e = events[i],
      pos = x(i);
    const left = Math.min(width - 56, Math.max(8, pos - 22));
    if (reserved.some((a) => Math.abs(left - a) < (primary ? 65 : 78))) return;
    const txt = primary ? when(day, e.at) : when(clock, e.at);
    svg.push(
      '<path d="M' +
        pos +
        ' 30V' +
        height +
        '" stroke="' +
        (primary ? '#ffc273' : '#8caccc') +
        '" stroke-dasharray="2 5" opacity="' +
        (primary ? '.45' : '.25') +
        '"/><text x="' +
        left +
        '" y="21" font-size="10.5" font-family="Menlo,monospace" fill="' +
        (primary ? '#ffd595' : '#9fb6cc') +
        '">' +
        esc(txt) +
        '</text>',
    );
    reserved.push(left);
    tick = pos;
  }
  tickAt(0, true);
  for (const i of breaks.reverse()) tickAt(i, true);
  tick = 0;
  for (let i = 1; i < events.length; i++)
    if (x(i) - tick > (narrow ? 82 : 92)) tickAt(i, false);
  const starts = new Map(),
    links = [],
    jumps = [];
  let prev;
  for (let i = 0; i < events.length; i++) {
    const e = events[i],
      u = x(i),
      v = y(e),
      k = e.room.id + '-' + e.q;
    if (e.who === 'r') {
      if (prev !== undefined) {
        const a = events[prev],
          u0 = x(prev),
          v0 = y(a),
          m = (u0 + u) / 2;
        const change = a.room !== e.room;
        jumps.push(
          '<path d="M' +
            u0 +
            ' ' +
            v0 +
            'C' +
            m +
            ' ' +
            v0 +
            ' ' +
            m +
            ' ' +
            v +
            ' ' +
            u +
            ' ' +
            v +
            '" opacity="' +
            (change ? '.74' : '.38') +
            '"/>',
        );
      }
      prev = i;
      starts.set(k, i);
    } else if (starts.has(k)) {
      const j = starts.get(k);
      links.push(
        '<path d="M' +
          x(j) +
          ' ' +
          y(events[j]) +
          ' Q' +
          (x(j) + u) / 2 +
          ' ' +
          (v + 6) +
          ' ' +
          u +
          ' ' +
          v +
          '" opacity="' +
          (e.room === chosen?.room ? '.95' : '.6') +
          '"/>',
      );
    }
  }
  svg.push(
    '<g fill="none" stroke="#ffbf6e" stroke-width="1.55">' +
      jumps.join('') +
      '</g><g fill="none" stroke="#5ce3ce" stroke-width="1.35">' +
      links.join('') +
      '</g>',
  );
  if (idx >= 0)
    svg.push(
      '<path d="M' +
        x(idx) +
        ' 28V' +
        height +
        '" stroke="#fff2cb" stroke-width="1" opacity=".48" stroke-dasharray="4 4"/>',
    );
  points = events.map((e, i) => [x(i), y(e)]);
  const rr = Math.max(2.15, Math.min(4.1, (width / Math.max(1, units)) * 0.78));
  const mark = (e, i) => {
    const selected = i === idx,
      col = e.who === 'r' ? '#ffd18a' : '#65e5d1',
      size = selected ? 5 : rr;
    const text = label(e.room) + ' · ' + role(e.who) + ' · ' + when(full, e.at);
    return (
      '<g class="hit" transform="translate(' +
      x(i) +
      ',' +
      y(e) +
      ')" data-event="' +
      i +
      '" role="button" aria-label="' +
      esc(text) +
      '" tabindex="' +
      (selected ? 0 : -1) +
      '"><circle r="7" fill="transparent"/><circle class="ring" r="' +
      (selected ? 10 : 7) +
      '" stroke="' +
      col +
      '" stroke-width="1.5" fill="' +
      col +
      '" fill-opacity=".14" opacity="' +
      (selected ? 1 : 0) +
      '" pointer-events="none"/>' +
      (e.who === 'r'
        ? '<path d="M0 -' +
          (size + 1) +
          ' L' +
          (size + 1) +
          ' 0 0 ' +
          (size + 1) +
          ' -' +
          (size + 1) +
          ' 0Z"'
        : '<circle r="' + size + '"') +
      ' fill="' +
      col +
      '" stroke="#0d2133" stroke-width=".8"/></g>'
    );
  };
  events.forEach((e, i) => {
    if (i !== idx) svg.push(mark(e, i));
  });
  if (idx >= 0) svg.push(mark(events[idx], idx));
  box.innerHTML =
    '<div class="tracks"><div class="laneNames" style="width:' +
    gutter +
    'px;padding-top:' +
    axis +
    'px">' +
    labels +
    '</div><div class="space"><svg width="' +
    width +
    '" height="' +
    height +
    '" aria-label="Interleaved prompts and replies">' +
    svg.join('') +
    '</svg></div></div>';
  box.scrollTop = sy;
  box.scrollLeft = sx;
  if (reveal && idx >= 0) {
    const xx = x(idx),
      yy = y(chosen);
    if (xx < sx + 14 || xx > sx + W - gutter - 14)
      box.scrollLeft = xx - (W - gutter) / 2;
    if (yy < sy + 12 || yy > sy + H - 12) box.scrollTop = yy - H / 2;
  }
}
function stream(reveal) {
  const el = $('stream'),
    sy = el.scrollTop;
  el.innerHTML =
    events
      .map((e, i) => {
        const r = e.room;
        const latest = r.latest?.q === e.q;
        const snippet = masked
          ? ''
          : e.excerpt || (latest ? (e.who === 'r' ? r.prompt : r.reply) : '');
        return (
          '<button class="line ' +
          (i === idx ? 'sel' : '') +
          '" data-event="' +
          i +
          '"><time>' +
          when(day, e.at) +
          '<br>' +
          when(clock, e.at) +
          '</time>' +
          shape(e.who) +
          '<span class="one"><strong>' +
          esc(title(r)) +
          '</strong><small class="one"><span class="' +
          tint(e.who) +
          '">' +
          role(e.who) +
          '</span> · ' +
          esc(snippet || (e.who === 'r' ? 'Prompt' : 'Reply')) +
          '</small></span></button>'
        );
      })
      .reverse()
      .join('') || '<p class="empty">No messages in this window.</p>';
  el.scrollTop = sy;
  if (reveal && idx >= 0) {
    const b = el.querySelector('.sel');
    if (b.offsetTop < sy || b.offsetTop + b.offsetHeight > sy + el.clientHeight)
      el.scrollTop = b.offsetTop - 20;
  }
}
function rows() {
  const f = $('filter').value,
    q = $('search').value.trim().toLowerCase();
  const filtered = rooms.filter((r) => {
    const latest = !r.latest
      ? 'empty'
      : r.latest.who === 'r'
        ? 'prompt'
        : 'reply';
    return (
      (f === 'all' || latest === f) &&
      (!q ||
        (
          title(r) +
          (masked ? '' : ' ' + (r.prompt || '') + ' ' + (r.reply || ''))
        )
          .toLowerCase()
          .includes(q))
    );
  });
  $('total').textContent =
    filtered.length === rooms.length
      ? rooms.length
      : filtered.length + ' / ' + rooms.length;
  $('rows').innerHTML =
    filtered
      .map((r) => {
        const e = r.latest,
          at = e?.at;
        const text = e
          ? masked
            ? 'Text hidden'
            : '<span class="snippet"><i class="gold">YOU</i>' +
              esc(r.prompt) +
              '</span><span class="snippet"><i class="aqua">ADDI</i>' +
              esc(r.reply || unanswered(r.state)) +
              '</span>'
          : esc(r.problem || 'No readable exchange yet');
        return (
          '<button class="row ' +
          (r === chosen?.room ? 'active' : '') +
          '" data-room="' +
          r.id +
          '"><span><b>' +
          esc(title(r)) +
          '</b><small>' +
          (e
            ? (e.who === 'r' ? 'Prompt last' : 'Reply last') +
              ' · ' +
              delta(at, now)
            : 'Unavailable') +
          (r.reading ? ' · updating' : '') +
          '</small></span><span class="snapshot">' +
          text +
          '</span><span class="date">' +
          (at
            ? when(clock, at) + '<small>' + when(day, at) + '</small>'
            : '—') +
          '</span>' +
          icon('arrow') +
          '</button>'
        );
      })
      .join('') ||
    '<p class="empty">No matching rooms. Try a different search or filter.</p>';
}
function unanswered(state) {
  return state === 'interrupted'
    ? 'Turn interrupted'
    : state === 'ended'
      ? 'Turn ended without a recorded reply'
      : 'No final reply recorded yet';
}
function part(m, fullText = false) {
  const short = !fullText && m.text.length > 345;
  const body = short ? m.text.slice(0, 342).trimEnd() + '…' : m.text;
  return (
    '<div class="part ' +
    (m.line === chosen.n ? 'current' : '') +
    '"><div class="author ' +
    m.who +
    '">' +
    shape(m.who) +
    role(m.who) +
    '<time>' +
    esc((fullText ? when(day, m.at) + ' · ' : '') + when(full, m.at)) +
    '</time></div><p>' +
    esc(body) +
    '</p>' +
    (fullText
      ? '<small>Source line ' +
        m.line +
        (m.truncated ? ' · Excerpt shortened or withheld' : '') +
        '</small>'
      : '') +
    '</div>'
  );
}
function detailBody(more) {
  const d = detail.messages;
  const shown = more
    ? d
    : d.filter(
        (m, i) =>
          i === 0 ||
          m.line === chosen.n ||
          (chosen.who === 'r' && i === d.length - 1),
      );
  return (
    shown.map((m) => part(m, more)).join('') +
    (d.length === 1
      ? '<div class="note">' + unanswered(detail.state) + '</div>'
      : '')
  );
}
function viewFull() {
  if (!detail || !chosen || masked) return;
  const r = chosen.room;
  $('more').innerHTML =
    '<h2>' +
    esc(title(r)) +
    '</h2><div class="mono">' +
    when(date, chosen.at) +
    '</div>' +
    detailBody(true) +
    '<div class="note">Codex · ' +
    r.id +
    '</div>';
  $('modal').showModal();
  $('modal').scrollTop = 0;
}
async function inspect() {
  const s = ++seq;
  const e = chosen;
  detail = null;
  $('older').disabled = idx <= 0;
  $('newer').disabled = idx < 0 || idx >= events.length - 1;
  $('position').textContent =
    idx >= 0 ? 'Event ' + (idx + 1) + ' / ' + events.length : 'Room pointer';
  $('expand').disabled = true;
  $('resume').disabled = masked || !e;
  const el = $('paper');
  if (!e) {
    el.innerHTML =
      '<h2>Select a room</h2><p class="note">Pick a room below to see its latest exchange.</p>';
    return;
  }
  const head =
    '<h2>' +
    esc(title(e.room)) +
    '</h2><div class="date">' +
    when(date, e.at) +
    ' · ' +
    (e.who === 'r' ? 'Prompt' : 'Reply') +
    '</div>';
  el.innerHTML =
    head +
    '<div class="note">' +
    (masked
      ? 'Text is hidden. The chart still shows room changes.'
      : 'Reading exchange…') +
    '</div>';
  el.scrollTop = 0;
  if (masked) return;
  try {
    const response = await get(endpoint(e));
    if (s !== seq) return;
    detail = response;
    el.innerHTML = head + detailBody(false);
    $('expand').disabled = false;
    const current = el.querySelector('.part.current');
    if (
      e.who === 'a' &&
      current &&
      current.getBoundingClientRect().top >
        el.getBoundingClientRect().bottom - 84
    ) {
      const first = el.querySelector('.part p');
      if (first.textContent.length > 100)
        first.textContent = first.textContent.slice(0, 96) + '…';
    }
  } catch (error) {
    if (s !== seq) return;
    if (error.message === 'unlock') return lockTab();
    el.innerHTML =
      head +
      '<p class="note">The source changed or became unavailable. Refresh to check again.</p>';
  }
}
function pointAt(ev, bt) {
  if (!bt || !bt.classList.contains('hit') || ev.type === 'keydown')
    return events[+bt.dataset.event];
  // Overlapping hit areas should select the nearest point, regardless of SVG paint order.
  const rect = bt.ownerSVGElement.getBoundingClientRect(),
    x = ev.clientX - rect.left,
    y = ev.clientY - rect.top;
  let best = Infinity,
    n = +bt.dataset.event;
  for (let i = 0; i < points.length; i++) {
    const [a, b] = points[i],
      d = (x - a) ** 2 + (y - b) ** 2;
    if (d < best) {
      n = i;
      best = d;
    }
  }
  return events[n];
}
function pick(ev) {
  const bt = ev.target.closest('[data-event],[data-lane]');
  if (!bt) return;
  const e =
    bt.dataset.lane !== undefined
      ? events.findLast((ev) => ev.room === active[+bt.dataset.lane])
      : pointAt(ev, bt);
  select(e, matchMedia('(max-width:820px)').matches);
}
$('plot').onclick = pick;
$('stream').onclick = pick;
$('plot').onpointermove = (ev) => {
  const a = ev.target.closest('[data-event]'),
    t = $('tip');
  if (!a || ev.pointerType === 'touch') {
    t.hidden = true;
    return;
  }
  const e = pointAt(ev, a);
  t.innerHTML =
    esc(title(e.room)) +
    '<small>' +
    role(e.who) +
    ' · ' +
    when(day, e.at) +
    ' · ' +
    when(full, e.at) +
    '</small>';
  t.hidden = false;
  t.style.left =
    Math.min(innerWidth - t.offsetWidth - 10, ev.clientX + 14) + 'px';
  t.style.top =
    Math.min(innerHeight - t.offsetHeight - 10, ev.clientY + 14) + 'px';
};
$('plot').onpointerleave = $('plot').onscroll = () => {
  $('tip').hidden = true;
};
$('rows').onclick = (ev) => {
  const btn = ev.target.closest('[data-room]');
  if (!btn) return;
  const r = rooms.find((r) => r.id === btn.dataset.room);
  if (r.latest) select(r.latest, true);
  else toast(r.problem || 'No readable exchange in this room');
};
$('project').onchange = () => {
  zoom = 1;
  pin = true;
  ingest(data);
  scope();
  chosen = events.at(-1);
  render();
};
$('search').oninput = $('filter').onchange = rows;
$('span').onclick = (ev) => {
  const item = ev.target.closest('[data-hours]');
  if (!item) return;
  hours = +item.dataset.hours;
  zoom = 1;
  scope();
  if (!events.includes(chosen)) {
    chosen = events.at(-1);
    pin = true;
  }
  render();
  if (mode === 'stream') load(true);
};
$('chartMode').onclick = () => {
  mode = 'chart';
  render();
};
$('feedMode').onclick = () => {
  mode = 'stream';
  render();
  load(true);
};
$('scale').onclick = () => {
  scaled = !scaled;
  render();
};
$('grow').onclick = () => {
  zoom = Math.min(32, zoom * 2);
  render();
};
$('shrink').onclick = () => {
  zoom = Math.max(1, zoom / 2);
  render();
};
$('fit').onclick = () => {
  zoom = 1;
  render();
};
$('older').onclick = () => move(-1);
$('newer').onclick = () => move(1);
$('follow').onclick = () => select(events.at(-1), false, true);
$('expand').onclick = viewFull;
$('reload').onclick = () => (auth ? load(true) : location.reload());
$('info').onclick = () => {
  $('more').innerHTML =
    '<div class="help"><h2>Reading the Loom</h2><p><b>The gold thread</b> connects your prompts in order. Each jump marks a different room. Teal dots are replies and thin teal lines connect them to their prompts. A gap says nothing about attention or time spent.</p><p><b>Choose any point</b> or step with ← and →. Zoom in to separate dense clusters. Click Gaps compressed to switch to elapsed time between the first and last plotted messages. Stream lists individual events. Select Latest to follow new messages again.</p><p><b>Latest in each room</b> always covers all eligible rooms in the selected projects, regardless of the chart range. Search looks at projects, names and recent excerpts. Copy resume puts a command on your clipboard for Terminal. It never launches a duplicate session automatically.</p><p><b>Private to this Mac.</b> This uses the current Fleet and Chronicle permissions. Unenrolled projects, archived chats, child agents and unknown owners stay outside the view. Hidden text is a screen-sharing aid. Close the tab to end viewing.</p><p>Checked every 15 seconds while visible. Time labels use your browser’s local zone. The plot omits events with unknown or future timestamps. The original messages remain in Codex.</p></div>';
  $('modal').showModal();
};
$('modal').onclose = () => {
  $('more').replaceChildren();
};
$('veil').onclick = () => {
  masked = !masked;
  sessionStorage.setItem('veil', masked ? '1' : '0');
  press($('veil'), masked);
  $('veil').querySelector('span').textContent = masked
    ? 'Show text'
    : 'Hide text';
  $('veil').title = masked
    ? 'Show room names and messages'
    : 'Hide room names and messages';
  $('search').value = '';
  $('tip').replaceChildren();
  $('tip').hidden = true;
  $('plot').replaceChildren();
  $('stream').replaceChildren();
  $('modal').close();
  if (data) {
    projects();
    render();
    if (mode === 'stream') load(true);
  }
};
$('resume').onclick = async () => {
  if (!chosen || masked) return;
  const cmd = resumeCommand(chosen.room);
  if (!cmd) return toast('Cannot copy this path safely.');
  try {
    await navigator.clipboard.writeText(cmd);
    toast('Resume command copied. Paste into Terminal.');
  } catch {
    $('more').textContent = cmd;
    $('modal').showModal();
  }
};
document.addEventListener('keydown', (ev) => {
  if (
    !data ||
    ev.altKey ||
    ev.metaKey ||
    ev.ctrlKey ||
    $('modal').open ||
    /INPUT|SELECT/.test(ev.target.tagName)
  )
    return;
  if (['ArrowLeft', 'ArrowRight'].includes(ev.key)) {
    ev.preventDefault();
    move(ev.key === 'ArrowLeft' ? -1 : 1);
  }
  if (ev.key === 'Enter' && ev.target.closest('[data-event]')) pick(ev);
  if (ev.key === '/') {
    ev.preventDefault();
    $('search').focus();
  }
});
let resize;
window.onresize = () => {
  clearTimeout(resize);
  resize = setTimeout(() => {
    if (data && mode === 'chart') plot(true);
  }, 140);
};
async function init() {
  try {
    if (sessionStorage.getItem('veil') === '1' && !masked) $('veil').click();
    auth = await unlock();
    if (!auth) return lockTab();
    await load(true);
    setInterval(() => load(), 15000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) load(true);
    });
  } catch {
    lockTab();
  }
}
init();
