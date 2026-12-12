'use strict';
// Run with Node 20+ and jsdom on the module path. PORTAL_HTML can point at the packaged single-file site.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { JSDOM, VirtualConsole } = require(process.env.JSDOM_PATH || 'jsdom');

const entry = process.env.PORTAL_HTML || path.join(__dirname, '../site/index.html');
const html = fs.readFileSync(entry, 'utf8');
const empty = () => ({ customers: [], staff: [], connections: [], pipelines: [], runs: [] });
const identity = { role: 'operator', username: 'qa-operator' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const matching = (d, label) => [...d.querySelectorAll('button')].find(b => b.textContent.trim() === label);

async function waitFor(check, label) {
  for (let i = 0; i < 80; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for ' + label);
}

function page(t, { url = 'https://portal.example/', reply = () => { throw Error('Unexpected API call'); } } = {}) {
  const errors = [], calls = [], unexpected = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', err => errors.push(err.message));
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
  const w = dom.window, d = w.document;
  w.matchMedia = () => ({ matches: false });
  w.fetch = async (target, options = {}) => {
    calls.push([target, options.method || 'GET']);
    try { return await reply(target, options); } catch (err) { unexpected.push(err.message); throw err; }
  };
  // jsdom 16 does not implement native modal methods.
  if (!w.HTMLDialogElement.prototype.showModal) {
    w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    w.HTMLDialogElement.prototype.close = function () {
      this.removeAttribute('open');
      this.dispatchEvent(new w.Event('close'));
    };
  }
  for (const script of d.querySelectorAll('script')) {
    const name = script.getAttribute('src');
    w.eval(name ? fs.readFileSync(path.join(path.dirname(entry), name), 'utf8') : script.textContent);
  }
  t.after(() => {
    dom.window.close();
    assert.deepEqual(errors, [], 'Unexpected browser errors');
    assert.deepEqual(unexpected, [], 'Unexpected API calls');
  });
  return { d, w, calls };
}

test('local HTML explains how to open the published portal without sending credentials', async t => {
  const { d, calls } = page(t, { url: 'file:///tmp/index.html' });
  await waitFor(() => /after publishing/.test(d.getElementById('message').textContent), 'local file message');
  assert.equal(d.getElementById('login').hidden, true);
  assert.equal(d.getElementById('airpc-app').hidden, true);
  assert.deepEqual(calls, []);
});

test('signed-out HTTPS prompts for the portal account', async t => {
  const { d, calls } = page(t, { reply: target => {
    assert.equal(target, '/api/me'); return json({ error: 'Sign in.' }, 401);
  } });
  await waitFor(() => !d.getElementById('submit').disabled, 'sign-in form');
  assert.equal(d.getElementById('login-shell').hidden, false);
  assert.equal(d.getElementById('airpc-app').hidden, true);
  assert.deepEqual(calls, [['/api/me','GET']]);
});

test('empty data reaches the visible overview and its pipeline list', async t => {
  const { d } = page(t, { reply: target => {
    if (target === '/api/me') return json(identity);
    assert.equal(target, '/api/workspace'); return json(empty());
  } });
  await waitFor(() => d.querySelectorAll('.stat-value').length > 0, 'overview');
  assert.equal(d.querySelector('#ws-content h1').textContent, 'Workspace overview');
  assert.ok([...d.querySelectorAll('.stat-value')].every(n => n.textContent === '0'));
  d.querySelector('a[href="#/pipelines"]').click();
  await waitFor(() => d.querySelector('#ws-content h1')?.textContent === 'Pipelines', 'pipelines');
  assert.match(d.querySelector('#ws-content').textContent, /No pipelines in this workspace yet/);
  assert.equal(d.querySelectorAll('#ws-content tbody tr').length, 0);
});

test('a database failure has a retry action and recovers to the empty overview', async t => {
  let failed = false;
  const { d } = page(t, { reply: target => {
    if (target === '/api/me') return json(identity);
    assert.equal(target, '/api/workspace');
    if (!failed) { failed = true; return json({error:'Database unavailable.'}, 503); }
    return json(empty());
  } });
  await waitFor(() => d.querySelector('#ws-content h1')?.textContent === 'Workspace unavailable', 'database failure');
  assert.match(d.querySelector('#ws-content').textContent, /Database unavailable/);
  assert.equal(d.querySelectorAll('.stat-value').length, 0);
  matching(d, 'Retry').click();
  await waitFor(() => d.querySelectorAll('.stat-value').length > 0, 'recovered overview');
});

test('operator opens an ERP pipeline, reads the log and updates settings without dispatching a run', async t => {
  const snapshot = empty(), posts = [];
  snapshot.customers.push({ id:'12', name:'Test tenant', key:'tenant' });
  snapshot.pipelines.push({ id:'23', customerId:'12', name:'ERP test', approved:true });
  const config = { settings:{mode:'check',modules:'',date_from:'',date_to:'',full_refresh:false}, modules:{}, version:null, runnerConnected:false };
  const { d, w, calls } = page(t, { reply: (target, options) => {
    if (target === '/api/me') return json(identity);
    if (target === '/api/workspace') return json(snapshot);
    if (target === '/api/workspace/pipelines/23/config' && options.method === 'POST') {
      posts.push(JSON.parse(options.body)); return json({version:'AQIDBAUGBwg='});
    }
    if (target === '/api/workspace/pipelines/23/config') return json(config);
    if (target === '/api/workspace/pipelines/23/log?from=0') return json({lines:[],next:0,running:false,runnerConnected:false,hasMore:false});
    throw Error('Unexpected API call: '+target);
  } });
  await waitFor(() => d.querySelectorAll('.stat-value').length > 0, 'overview');
  d.querySelector('a[href="#/pipelines"]').click();
  await waitFor(() => matching(d, 'ERP setup'), 'ERP setup action');
  matching(d, 'ERP setup').click();
  await waitFor(() => d.querySelector('dialog[open] form.erp-form'), 'ERP setup form');
  const form = d.querySelector('form.erp-form');
  assert.equal(form.querySelector('[name=mode]').value,'check');
  assert.equal(form.querySelector('.erp-checklist input[type=checkbox]'),null);
  assert.ok(matching(form,'Run').disabled && matching(form,'Stop').disabled);
  assert.ok(calls.some(([target]) => target.endsWith('/log?from=0')));
  const from = form.querySelector('[name=date_from]');
  from.value = '2026-01-01';
  from.dispatchEvent(new w.Event('input', {bubbles:true}));
  assert.equal(matching(form,'Save settings').disabled, false);
  form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  await waitFor(() => posts.length === 1, 'save request');
  assert.equal(posts[0].settings.date_from, '2026-01-01');
  assert.deepEqual(posts[0].modules, {});
  assert.equal(posts[0].version,null);
  assert.equal(calls.filter(([target,method])=>method==='POST' && !target.endsWith('/config')).length,0);
});
