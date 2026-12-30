'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createApp } = require('../src/server');
const { CloudMonitor } = require('../src/core/cloudMonitor');
const { fakeAwsKey } = require('../src/demo/generator');
const { loadCloud, RESPONDERS } = require('../src/config');

const PROJECT = { id: 'uji-cloud', repo: 'demo/uji-cloud', env: 'dev', shared: 0 };

function start(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-monitor-'));
  const logs = [];
  const g = createApp({ demo: true, maxQueue: 1, workUnitMs: 5, dbFile: path.join(dir, 'uji.db'), fingerprintKey: 'uji',
    projects: [PROJECT], responders: RESPONDERS, onLog: m => logs.push(m), billingIntervalMs: 5, ...overrides });
  t.after(async () => { await g.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return Object.assign(g, { logs });
}
async function until(fn) {
  for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); }
  assert.fail('batas waktu habis');
}
const emptyCloud = { describeInstances: async () => [], listUsers: async () => [], listAccessKeys: async () => [] };

test('penjadwal tidak dibuat tanpa config.cloud', t => {
  assert.equal(start(t).cloudMonitor, null);
  assert.equal(start(t, { cloud: null }).cloudMonitor, null);
});

test('CLOUD_ENDPOINT kosong mematikan cloud, dan alamat AWS ditolak', t => {
  const before = process.env.CLOUD_ENDPOINT;
  t.after(() => { if (before === undefined) delete process.env.CLOUD_ENDPOINT; else process.env.CLOUD_ENDPOINT = before; });
  process.env.CLOUD_ENDPOINT = ' ';
  assert.equal(loadCloud(), null);
  process.env.CLOUD_ENDPOINT = 'http://127.0.0.1:5000';
  assert.equal(loadCloud().endpoint, 'http://127.0.0.1:5000');
  process.env.CLOUD_ENDPOINT = 'https://ec2.amazonaws.com';
  assert.throws(loadCloud, /ditolak/);
});

test('penjadwal memanggil billing berkali-kali dan menyimpan snapshot', async t => {
  const g = start(t, { cloud: emptyCloud });
  g.cloudMonitor.start();
  await until(() => g.repo.billingSnapshots(PROJECT.id).length >= 3);
});

test('error runOnce tidak mematikan server, dicatat sekali, dan pulih sendiri', async t => {
  let calls = 0, broken = true;
  const g = start(t, { cloud: { ...emptyCloud, describeInstances: async () => {
    calls++;
    if (broken) throw Object.assign(new Error(`rahasia ${fakeAwsKey()}`), { code: 'ECONNREFUSED' });
    return [];
  } } });
  g.server.listen(0, '127.0.0.1');
  await once(g.server, 'listening');
  g.cloudMonitor.start();
  await until(() => calls >= 4);
  assert.equal((await fetch(`http://127.0.0.1:${g.server.address().port}/`)).status, 200);
  assert.equal(g.logs.filter(l => /billing: gagal \(ECONNREFUSED\)/.test(l)).length, 1);
  assert.ok(!g.logs.some(l => l.includes('AKIA')));
  broken = false;
  await until(() => g.repo.billingSnapshots(PROJECT.id).length >= 1);
  assert.ok(g.logs.some(l => /billing: pulih/.test(l)));
});

test('siklus lambat tidak tumpang tindih, dan stop menunggu siklus yang sedang berjalan', async () => {
  let active = 0, max = 0, done = 0;
  const monitor = new CloudMonitor({ intervalMs: 1, onLog: () => {}, tasks: { lambat: async () => {
    max = Math.max(max, ++active);
    await new Promise(r => setTimeout(r, 15));
    active--; done++;
  } } });
  monitor.start();
  monitor.start();
  await until(() => done >= 2);
  await until(() => active === 1);
  await monitor.stop();
  const total = done;
  assert.equal(active, 0);
  assert.equal(max, 1);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(done, total);
});
