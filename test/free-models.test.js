const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseVerboseModels, rankFreeModels, pickFreeModel, assessModelHealth, tooManySwitches } = require('../free-models');

function entry(id, { input = 0, output = 0, context = 200000, toolcall = true, status = 'active', released = '2026-01-01' } = {}) {
  const body = {
    id: id.split('/')[1],
    status,
    cost: { input, output, cache: { read: 0, write: 0 } },
    limit: { context, output: 8192 },
    capabilities: { toolcall },
    release_date: released,
  };
  return `${id}\n${JSON.stringify(body, null, 2)}`;
}

const sample = [
  entry('opencode/old-free', { released: '2025-01-01' }),
  entry('opencode/new-free', { released: '2026-06-01' }),
  entry('opencode/shiny-alpha-free', { released: '2026-11-01' }),
  entry('opencode/paid', { input: 1, output: 2 }),
  entry('opencode/no-tools-free', { toolcall: false }),
  entry('opencode/tiny-free', { context: 4096 }),
  entry('opencode/retired-free', { status: 'deprecated' }),
].join('\r\n');

test('parses ids, cost, context, tool support and status (CRLF and ANSI safe)', () => {
  const models = parseVerboseModels(`\x1b[2m${sample}\x1b[0m`.replace('\x1b[2mopencode', 'opencode'));
  assert.equal(models.length, 7);
  const m = models.find((x) => x.id === 'opencode/new-free');
  assert.deepEqual({ ...m }, { id: 'opencode/new-free', cost: { input: 0, output: 0, cache: { read: 0, write: 0 } }, context: 200000, toolcall: true, status: 'active', released: '2026-06-01' });
});

test('only free, active, tool-capable models with enough context are ranked', () => {
  const ids = rankFreeModels(parseVerboseModels(sample)).map((m) => m.id);
  assert.deepEqual(ids, ['opencode/new-free', 'opencode/old-free', 'opencode/shiny-alpha-free']);
});

test('stable models rank before alpha ones even when the alpha is newer', () => {
  assert.equal(pickFreeModel(parseVerboseModels(sample)), 'opencode/new-free');
});

test('a model that stops being free (or disappears) is dropped on the next check', () => {
  const before = parseVerboseModels(sample);
  assert.equal(pickFreeModel(before), 'opencode/new-free');
  const after = parseVerboseModels(sample.replace('opencode/new-free\r\n{', 'opencode/new-free\r\n{').replace(/("id": "new-free"[\s\S]*?"input": )0/, '$11'));
  assert.equal(pickFreeModel(after), 'opencode/old-free');
  assert.equal(pickFreeModel(before.filter((m) => m.id !== 'opencode/new-free')), 'opencode/old-free');
});

test('blocked models are skipped until their block expires', () => {
  const models = parseVerboseModels(sample);
  const now = 1000;
  assert.equal(pickFreeModel(models, { blocked: { 'opencode/new-free': now + 500 }, now }), 'opencode/old-free');
  assert.equal(pickFreeModel(models, { blocked: { 'opencode/new-free': now - 1 }, now }), 'opencode/new-free');
});

test('returns null when nothing is free', () => {
  assert.equal(pickFreeModel(parseVerboseModels(entry('opencode/paid', { input: 3, output: 3 }))), null);
  assert.equal(pickFreeModel(parseVerboseModels('')), null);
});

const msg = (error, over = {}) => ({ role: 'assistant', providerID: 'opencode', modelID: 'new-free', ...(error ? { error } : {}), ...over });
const api = { name: 'APIError', data: { message: 'Rate limit exceeded' } };

test('two consecutive errors from the model mean it is failing', () => {
  const h = assessModelHealth([msg(api), msg(api)], 'opencode/new-free');
  assert.equal(h.failing, true);
  assert.equal(h.reason, 'APIError: Rate limit exceeded');
});

test('a single error, or an error followed by a good answer, is not failing', () => {
  assert.equal(assessModelHealth([msg(api)], 'opencode/new-free').failing, false);
  assert.equal(assessModelHealth([msg(api), msg(null), msg(api)], 'opencode/new-free').failing, false);
});

test('user aborts and other models are ignored', () => {
  const abort = { name: 'MessageAbortedError', data: { message: 'Aborted' } };
  assert.equal(assessModelHealth([msg(abort), msg(abort), msg(api)], 'opencode/new-free').failing, false);
  assert.equal(assessModelHealth([msg(api), msg(abort), msg(api)], 'opencode/new-free').failing, true);
  assert.equal(assessModelHealth([msg(api, { modelID: 'other' }), msg(api, { modelID: 'other' })], 'opencode/new-free').failing, false);
  assert.equal(assessModelHealth([{ role: 'user' }, msg(api), { role: 'user' }, msg(api)], 'opencode/new-free').failing, true);
  assert.equal(assessModelHealth([], 'opencode/new-free').failing, false);
});

test('a request with no response at all for a minute is a stall, even without an error', () => {
  const now = 1_000_000;
  const stalled = (age, over = {}) => msg(null, { time: { created: now - age }, _parts: 0, ...over });
  const h = assessModelHealth([stalled(120000)], 'opencode/new-free', { now });
  assert.equal(h.failing, true);
  assert.equal(h.stalled, true);
  assert.equal(h.reason, 'no response for 120s');
  assert.equal(assessModelHealth([stalled(10000)], 'opencode/new-free', { now }).failing, false);
  assert.equal(assessModelHealth([stalled(120000, { _parts: 2 })], 'opencode/new-free', { now }).failing, false);
  assert.equal(assessModelHealth([stalled(120000, { time: { created: now - 120000, completed: now - 1000 } })], 'opencode/new-free', { now }).failing, false);
});

test('the failing message reports which prompt it was answering', () => {
  const now = 1_000_000;
  const stalled = msg(null, { parentID: 'msg_user1', time: { created: now - 90000 }, _parts: 0 });
  assert.equal(assessModelHealth([stalled], 'opencode/new-free', { now }).parentID, 'msg_user1');
  const h = assessModelHealth([msg(api, { parentID: 'msg_b' }), msg(api, { parentID: 'msg_a' })], 'opencode/new-free');
  assert.equal(h.failing, true);
  assert.equal(h.parentID, 'msg_b');
});

test('automatic switching stops after a recent switch, and resumes once it is old enough', () => {
  const now = 10_000_000;
  assert.equal(tooManySwitches([], now), false);
  assert.equal(tooManySwitches(undefined, now), false);
  assert.equal(tooManySwitches([now - 60_000], now), true);
  assert.equal(tooManySwitches([now - 16 * 60_000], now), false);
  assert.equal(tooManySwitches([now - 60_000], now, 2), false);
});
