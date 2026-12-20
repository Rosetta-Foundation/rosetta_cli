// Preloaded only by the stdio integration test. Never perform network I/O.
const assert = require('node:assert/strict');

globalThis.fetch = async (url, options) => {
  assert.equal(url, 'https://api.grok.com/v1/responses');
  assert.equal(options.headers.Authorization, 'Bearer synthetic');
  const { input, model, tools, store } = JSON.parse(options.body);
  assert.equal(model, 'grok-4.7');
  assert.equal(store, false);
  assert.equal(tools.length, 3);
  const last = input.at(-1);
  const call = (name, args) => ({
    type: 'function_call',
    name,
    arguments: JSON.stringify({ path: 'a.ts', ...args }),
    call_id: name,
  });
  const answer = (text) => ({
    type: 'message',
    content: [{ type: 'output_text', text }],
  });
  let item;
  if (last.content === 'hang') {
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () =>
        reject(options.signal.reason),
      );
    });
  } else if (last.content === 'edit') {
    item = call('read_file', {});
  } else if (last.call_id === 'read_file') {
    assert.equal(last.output, 'const n = 1;\n');
    item = call('replace_text', { before: '1', after: '2' });
  } else if (last.call_id === 'replace_text') {
    assert.equal(last.output, 'ok');
    item = answer('Proposed an edit.');
  } else {
    assert.equal(last.content, 'explain');
    assert.equal(input.at(-2).content, 'Proposed an edit.');
    item = answer('Changed n.');
  }
  return Response.json({
    object: 'response',
    status: 'completed',
    output: [item],
    usage: {
      input_tokens: 20,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 5,
      cost_in_usd_ticks: 158500,
    },
  });
};
