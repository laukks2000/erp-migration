'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = readFileSync(join(__dirname, '..', 'site', 'data.js'), 'utf8');
const operator = { role: 'operator', username: 'test.operator' };
const staff = { role: 'staff', username: 'test.staff', customerId: '42' };

function emptySnapshot() {
  return { customers: [], staff: [], connections: [], pipelines: [], runs: [] };
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function portal(identity, ...replies) {
  const calls = [];
  const window = {};
  const fetch = async (path, options) => {
    calls.push({ path, options });
    if (!replies.length) throw new Error('Unexpected request');
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  vm.runInNewContext(script, { window, fetch, URL, AbortController, setTimeout, clearTimeout });
  return { adapter: window.AirpcData.create({ identity }), calls };
}

// The adapter runs in a separate browser-like realm. Compare the public JSON contract.
const documentOf = value => JSON.parse(JSON.stringify(value));

test('an authenticated empty database renders five empty collections', async () => {
  const { adapter, calls } = portal(operator, json(emptySnapshot()));
  assert.deepEqual(documentOf(await adapter.load()), emptySnapshot());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/workspace');
  assert.equal(calls[0].options.credentials, 'same-origin');
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.redirect, 'error');
});

test('each refresh returns the rows SQL currently supplies, including historical run statuses', async () => {
  const rows = emptySnapshot();
  rows.customers.push({ id: '42', key: 'test-org', name: 'Test organisation' });
  rows.pipelines.push({ id: '71', customerId: '42', name: 'Historical feed', approved: false });
  rows.runs.push({ id: '185', customerId: '42', pipelineId: '71', status: 'paused' });
  const { adapter, calls } = portal(operator, json(rows), json(emptySnapshot()));
  assert.deepEqual(documentOf(await adapter.load()), rows);
  assert.deepEqual(documentOf(await adapter.load()), emptySnapshot());
  assert.equal(calls.length, 2);
});

test('failures after a successful load remain visible and never reuse a stale snapshot', async t => {
  const failures = [
    ['SQL unavailable', () => json({ error: 'Database unavailable.' }, 503), 503],
    ['session expired', () => json({ error: 'Sign in again.' }, 401), 401],
    ['no connection', () => new TypeError('fetch failed'), 0],
    ['hosting fallback', () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } }), 502],
    ['incomplete payload', () => json({ customers: [] }), 502],
    ['invalid JSON', () => new Response('{', { headers: { 'Content-Type': 'application/json' } }), 502]
  ];
  for (const [name, reply, status] of failures) {
    await t.test(name, async () => {
      const { adapter, calls } = portal(operator, json(emptySnapshot()), reply());
      await adapter.load();
      await assert.rejects(adapter.load(), err => err.status === status && Boolean(err.message));
      assert.equal(calls.length, 2);
    });
  }
});

test('creating a pipeline sends only its configuration to the same-origin API', async () => {
  const { adapter, calls } = portal(operator, json({ id: '71' }, 201));
  const fields = { customerId: '42', name: 'Orders', description: 'Scheduled orders', connectionId: null };
  const result = await adapter.mutate('createPipeline', { ...fields, approved: true, username: 'unused' });
  assert.equal(result.id, '71');
  const [{ path, options }] = calls;
  assert.equal(path, '/api/workspace/pipelines');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), fields);
});

test('approval errors reach the operator and never get reported as a local success', async () => {
  const { adapter, calls } = portal(operator, json({ error: 'Record changed.' }, 409));
  await assert.rejects(adapter.mutate('setApproval', { id: '71', approved: true }),
    { status: 409, message: 'Record changed.' });
  assert.equal(calls[0].path, '/api/workspace/pipelines/71/approval');
  assert.deepEqual(JSON.parse(calls[0].options.body), { approved: true });
});

test('staff can read their approved pipeline and submit its run once with the supplied request ID', async () => {
  const rows = emptySnapshot();
  rows.customers.push({ id: '42', name: 'Test organisation' });
  rows.pipelines.push({ id: '71', customerId: '42', name: 'Orders', approved: true });
  const { adapter, calls } = portal(staff, json(rows), json({ id: '188', status: 'queued' }, 201));
  assert.deepEqual(documentOf(await adapter.load()), rows);
  const requestId = '758dc1c7-8c7a-4ef4-b380-06ff2141d81f';
  const result = await adapter.mutate('startRun', { id: '71', requestId, customerId: '999' });
  assert.equal(result.id, '188');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].path, '/api/workspace/pipelines/71/runs');
  assert.deepEqual(JSON.parse(calls[1].options.body), { requestId });
});

test('staff cannot use management actions or silently open a wrong-customer snapshot', async t => {
  const { adapter, calls } = portal(staff);
  await assert.rejects(adapter.mutate('setApproval', { id: '71', approved: true }), { status: 403 });
  assert.equal(calls.length, 0);
  const invalid = [
    ['customers', { id: '43' }],
    ['pipelines', { id: '71', customerId: '42', approved: false }],
    ['pipelines', { id: '71', customerId: '43', approved: true }],
    ['staff', { id: '64', customerId: '42' }],
    ['connections', { id: '97', customerId: '42' }],
    ['runs', { id: '188', pipelineId: '71', customerId: '43', status: 'paused' }],
    ['runs', { id: '189', pipelineId: '75', customerId: '42', status: 'paused' }]
  ];
  for (const [collection, row] of invalid) {
    await t.test(collection + ' ' + JSON.stringify(row), async () => {
      const rows = emptySnapshot();
      rows[collection].push(row);
      const { adapter } = portal(staff, json(rows));
      await assert.rejects(adapter.load(), { status: 403 });
    });
  }
});

test('an unrecognized identity never creates a workspace', () => {
  assert.throws(() => portal({ username: 'unknown', role: 'other' }), { status: 401 });
});
