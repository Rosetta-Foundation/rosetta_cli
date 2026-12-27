'use strict';

/** Keep project identity independent of what fits on the screen. */
function projectNames(rooms) {
  const paths = [...new Set(rooms.map((r) => r.workspace))].sort();
  const leaf = (p) => p.split('/').pop() || p;
  const names = new Map();
  for (const path of paths) {
    names.set(
      path,
      paths.some((p) => p !== path && leaf(p) === leaf(path))
        ? path
        : leaf(path),
    );
  }
  return names;
}

/** Replies and prompts arrive in source-line order. Never coalesce equal titles. */
function visibleRooms(source, selected, names) {
  const latest = (r) =>
    Number.isFinite(r.latest?.ms) ? r.latest.ms : -Infinity;
  const counts = new Map();
  const key = (r) => JSON.stringify([r.workspace, r.name]);
  for (const r of source) counts.set(key(r), (counts.get(key(r)) || 0) + 1);
  return source
    .map((row, i) => {
      const room = {
        ...row,
        project: names.get(row.workspace),
        no: i + 1,
        duplicate: counts.get(key(row)) > 1,
      };
      room.events = row.events.map((e) => ({
        ...e,
        room,
        ms: Date.parse(e.at),
      }));
      room.latest = room.events.at(-1);
      return room;
    })
    .filter((r) => !selected || selected === r.workspace)
    .sort(
      (a, b) =>
        latest(b) - latest(a) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
}

/** Quote the verified workspace as one shell argument. Never include the label. */
function resumeCommand({ workspace, id }) {
  if (!/^\/[^\x00-\x1f\x7f]*$/.test(workspace) || !/^[-a-f0-9]{36}$/.test(id))
    return null;
  return (
    "cd -- '" + workspace.replaceAll("'", "'\\''") + "' && codex resume " + id
  );
}
if (typeof module !== 'undefined')
  module.exports = { projectNames, visibleRooms, resumeCommand };
