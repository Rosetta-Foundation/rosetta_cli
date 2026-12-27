const { test } = require('node:test');
const assert = require('node:assert/strict');
const { projectNames, visibleRooms, resumeCommand } = require('./rooms.js');
test('exact project filter, identical names, source order, missing dates', () => {
  const input = ['/a/client', '/b/client', '/c', '/c'].map((workspace, i) => ({
    id: String(i),
    name: 'Same',
    workspace,
    events: [
      { n: 2, at: '2026-01-01T00:00:00Z' },
      {
        n: 5,
        at: [
          null,
          '2026-01-03T00:00:00Z',
          '2026-01-02T00:00:00Z',
          '2026-01-02T00:00:00Z',
        ][i],
      },
    ],
  }));
  const before = JSON.stringify(input);
  const names = projectNames(input);
  assert.equal(names.get('/b/client'), '/b/client');
  const all = visibleRooms(input, '', names);
  assert.deepEqual(
    all.map((r) => r.id),
    ['1', '2', '3', '0'],
  );
  assert.deepEqual(
    all.map((r) => r.duplicate),
    [false, true, true, false],
  );
  assert.equal(all[0].latest.room, all[0]);
  assert.deepEqual(
    visibleRooms(input, '/c', names).map((r) => r.id),
    ['2', '3'],
  );
  assert.equal(JSON.stringify(input), before);
});
test('resume uses the selected project and UUID only', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  assert.equal(
    resumeCommand({ id, workspace: "/project's folder" }),
    "cd -- '/project'\\''s folder' && codex resume " + id,
  );
  assert.equal(resumeCommand({ id, workspace: '/foo\nbar' }), null);
  assert.equal(resumeCommand({ id: 'unknown', workspace: '/a' }), null);
});
