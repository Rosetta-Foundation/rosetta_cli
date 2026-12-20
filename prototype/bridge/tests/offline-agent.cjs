#!/usr/bin/env node
// Stand-in for the installed CLI. It cannot make network calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
assert.equal(process.env.XAI_API_KEY, undefined);
assert.equal(process.env.CURSOR_API_KEY, undefined);
assert.equal(process.env.GROK_BUILD_API_KEY, undefined);
assert.equal(process.env.CURSOR_API_ENDPOINT, undefined);
assert.deepEqual(JSON.parse(fs.readFileSync('.cursor/cli.json', 'utf8')), {
  permissions: { allow: [], deny: ['Shell(*)', 'Read(**/*)', 'Write(**/*)'] },
});
if (args[0] === 'team') {
  assert.deepEqual(args, ['team', 'list', '--format', 'json']);
  assert.equal(input, '');
  console.log(JSON.stringify({ teams: [{ id: 123, isActive: true }] }));
  process.exit(0);
}
assert.deepEqual(args, [
  '--print',
  '--mode',
  'ask',
  '--sandbox',
  'enabled',
  '--workspace',
  args[6],
  '--trust',
  '--model',
  'grok-4.7-xhigh-fast',
  '--output-format',
  'json',
]);
assert.equal(fs.realpathSync(args[6]), process.cwd());
const { messages, files } = JSON.parse(input.split('\n').at(-1));
const task = messages.at(-1).text;
if (task === 'fail') {
  console.error('private CLI error');
  process.exit(5);
}
if (task === 'oversize') {
  process.stdout.write('a'.repeat(1100000));
} else if (task === 'hang') {
  setInterval(() => {}, 1000);
} else {
  const edits = [];
  if (task === 'edit') {
    assert.equal(files['demo.ts'], '1\n');
    edits.push({
      name: 'replace_text',
      path: 'demo.ts',
      before: '1',
      after: '2',
    });
  } else if (task === 'review') {
    assert.equal(files['demo.ts'], '2\n');
    assert.equal(messages.at(-2).text, 'edit done');
  }
  console.log(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'c143b6f8-2902-40b1-aa71-caae15acd73d',
      result: JSON.stringify({ text: task + ' done', edits }),
      usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 1 },
    }),
  );
}
