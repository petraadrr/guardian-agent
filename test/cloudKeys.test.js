'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Repository } = require('../src/db/repository');
const { CoordinatorAgent } = require('../src/agents/coordinatorAgent');
const { EvaluatorAgent } = require('../src/agents/evaluatorAgent');
const { render } = require('../src/adapters/telegramBot');
const { fakeAwsKey } = require('../src/demo/generator');
const { RESPONDERS } = require('../src/config');

const KEY = 'uji';
const DEV = { id: 'dev', repo: 'demo/dev', env: 'dev', shared: 0 };
const PROD = { id: 'prod', repo: 'demo/prod', env: 'prod', shared: 0 };

function fakeIam(accessKeyId, { status = 'Active', fail = null, ignore = false } = {}) {
  const calls = [];
  return { calls, set: s => { status = s; },
    listUsers: async () => ['budi'],
    listAccessKeys: async () => [{ accessKeyId, status }],
    deactivateAccessKey: async (user, id) => {
      calls.push([user, id]);
      if (fail) throw fail;
      if (!ignore) status = 'Inactive';
    } };
}

function start(t, project, cloud, dryRun) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-key-'));
  const file = path.join(dir, 'uji.db');
  const repo = new Repository(file, [project]);
  const coordinator = new CoordinatorAgent(repo, { fingerprintKey: KEY, responders: RESPONDERS, maxQueue: 1, workUnitMs: 1 }, null, { cloud, dryRun });
  const evaluator = new EvaluatorAgent({ repo, coordinator, key: KEY });
  t.after(async () => { await coordinator.stop(); repo.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const leak = async id => {
    const { incidents: [n] } = coordinator.handlePush({ deliveryId: crypto.randomUUID(), repo: project.repo, sha: 'a'.repeat(40), author: 'uji',
      files: [{ filename: 'config.py', patch: `@@ -0,0 +1,1 @@\n+AWS_ACCESS_KEY_ID = "${id}"` }] });
    if (project.env === 'prod') coordinator.decide(n, true, 'uji');
    await until(() => repo.incident(n).status === 'simulasi_selesai');
    return n;
  };
  const followUps = () => repo.incidents().filter(i => i.kind === 'cloud_key').reverse();
  return { dir, repo, coordinator, evaluator, leak, followUps, check: () => evaluator.checkCloudKeys(cloud) };
}
async function until(fn) {
  for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 5)); }
  assert.fail('batas waktu habis');
}

test('key bocor yang masih aktif menjadi insiden prioritas 4, dan dry-run tidak mengubahnya', async t => {
  const id = fakeAwsKey(), cloud = fakeIam(id);
  const s = start(t, DEV, cloud, true);
  const parent = await s.leak(id);
  await s.check();
  await until(() => s.followUps()[0]?.status === 'simulasi_selesai');
  const [i] = s.followUps();
  assert.equal(i.priority, 4);
  assert.equal(i.parent_id, parent);
  assert.match(i.note, /akan menonaktifkan/);
  assert.equal(cloud.calls.length, 0);
  await s.check();
  await s.check();
  assert.equal(s.followUps().length, 1); // siklus berikutnya tidak membanjiri dashboard
});

test('mode nyata menonaktifkan key, lalu membuat insiden baru hanya jika key diaktifkan lagi', async t => {
  const id = fakeAwsKey(), cloud = fakeIam(id);
  const s = start(t, DEV, cloud, false);
  await s.leak(id);
  await s.check();
  await until(() => s.followUps()[0]?.status === 'selesai');
  assert.deepEqual(cloud.calls, [['budi', id]]);
  assert.match(s.followUps()[0].note, /Terverifikasi Inactive/);
  await s.check();
  assert.equal(s.followUps().length, 1);
  cloud.set('Active');
  await s.check();
  assert.equal(s.followUps().length, 2);
  await until(() => s.followUps()[1].status === 'selesai');
});

test('proyek prod menunggu izin; izin dry-run tidak menonaktifkan key, dan penolakan dihormati', async t => {
  const id = fakeAwsKey(), cloud = fakeIam(id);
  const s = start(t, PROD, cloud, false);
  await s.leak(id);
  await s.check();
  let [i] = s.followUps();
  assert.equal(i.status, 'menunggu_izin');
  assert.match(render(i, s.repo.project(PROD.id), s.repo.approval(i.id), true), /menonaktifkan access key/);
  assert.match(render(i, s.repo.project(PROD.id), s.repo.approval(i.id), false), /access key tidak diubah/);
  await s.check();
  assert.equal(s.followUps().length, 1);
  s.coordinator.decide(i.id, true, 'uji', { real: false });
  await until(() => s.repo.incident(i.id).status === 'simulasi_selesai');
  assert.equal(cloud.calls.length, 0);
  await s.check();
  i = s.followUps()[1];
  assert.equal(i.status, 'menunggu_izin');
  s.coordinator.decide(i.id, false, 'uji', { real: true });
  await s.check();
  assert.equal(s.followUps().length, 2);
  assert.equal(cloud.calls.length, 0);
});

test('key yang sudah Inactive, tidak dikenal, atau insidennya belum ditangani tidak membuat insiden', async t => {
  const id = fakeAwsKey();
  const a = start(t, DEV, fakeIam(id, { status: 'Inactive' }), false);
  await a.leak(id);
  await a.check();
  assert.equal(a.followUps().length, 0);
  const b = start(t, DEV, fakeIam(fakeAwsKey()), false);
  await b.leak(id);
  await b.check();
  assert.equal(b.followUps().length, 0);
  const c = start(t, PROD, fakeIam(id), false);
  c.coordinator.handlePush({ deliveryId: 'x', repo: PROD.repo, sha: 'a'.repeat(40), author: 'uji', files: [{ filename: 'a.py', patch: `@@ -0,0 +1,1 @@\n+K="${id}"` }] });
  assert.equal(c.repo.incidents()[0].status, 'menunggu_izin');
  await c.check();
  assert.equal(c.followUps().length, 0);
});

test('kegagalan berstatus gagal tanpa membocorkan nilai key ke database', async t => {
  for (const opts of [{ ignore: true }, { fail: null }]) {
    const id = fakeAwsKey();
    if ('fail' in opts) opts.fail = Object.assign(new Error(`The Access Key with id ${id} cannot be found`), { name: 'NoSuchEntityException' });
    const s = start(t, DEV, fakeIam(id, opts), false);
    await s.leak(id);
    await s.check();
    await until(() => s.followUps()[0]?.status === 'gagal');
    await s.check();
    assert.equal(s.followUps().length, 1);
    const raw = fs.readdirSync(s.dir).map(f => fs.readFileSync(path.join(s.dir, f), 'latin1')).join('');
    assert.ok(raw.includes('budi'));
    assert.ok(!raw.includes(id));
  }
});
