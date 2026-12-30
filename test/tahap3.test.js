'use strict';

// Verifikasi akhir Tahap 3: seluruh alur lewat createApp dan Moto, tanpa cloud tiruan.
// dryRun: false hanya ada di konfigurasi tes ini; nilai bawaan aplikasi tetap DRY_RUN=true.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IAMClient, CreateUserCommand, CreateAccessKeyCommand } = require('@aws-sdk/client-iam');
const { EC2Client, RunInstancesCommand, DescribeSnapshotsCommand } = require('@aws-sdk/client-ec2');
const { createApp } = require('../src/server');
const { createCloudApi } = require('../src/adapters/cloudApi');
const { RESPONDERS } = require('../src/config');

const CLIENT = { region: 'us-east-1', endpoint: 'http://127.0.0.1:5000', credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' } };
const motoRunning = () => fetch('http://127.0.0.1:5000/moto-api/').then(() => true, () => false);
async function until(fn, what) {
  for (let i = 0; i < 500; i++) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); }
  assert.fail(`batas waktu habis: ${what}`);
}

test('Tahap 3 dengan Moto: alarm biaya, izin, instance berhenti, biaya turun, access key Inactive', async t => {
  if (!await motoRunning()) return t.skip('moto_server tidak berjalan di 127.0.0.1:5000');
  const name = `uji-${Date.now()}`, project = { id: name, repo: `demo/${name}`, env: 'prod', shared: 0 };
  const cloud = createCloudApi({ endpoint: CLIENT.endpoint });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-tahap3-'));
  const g = createApp({ demo: true, dryRun: false, cloud, billingIntervalMs: 50, billing: { hourlyRate: 0.5, threshold: 1, baselineSamples: 3 },
    maxQueue: 1, workUnitMs: 5, dbFile: path.join(dir, 'uji.db'), fingerprintKey: 'uji', projects: [project], responders: RESPONDERS, onLog: () => {} });
  t.after(async () => { await g.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const costs = () => g.repo.billingSnapshots(name).map(s => s.cost_value);
  const find = (kind, status) => g.repo.incidents().find(i => i.kind === kind && i.status === status);

  // Baseline tanpa instance, lalu tiga instance idle menyala.
  g.cloudMonitor.start();
  await until(() => costs().length >= 3, 'baseline');
  await new EC2Client(CLIENT).send(new RunInstancesCommand({ ImageId: 'ami-12c6146b', MinCount: 3, MaxCount: 3, InstanceType: 't2.micro',
    TagSpecifications: [{ ResourceType: 'instance', Tags: [{ Key: 'project', Value: project.repo }, { Key: 'idle', Value: 'true' }, { Key: 'env', Value: 'dev' }] }] }));

  // 1 dan 2: ALERT billing menjadi insiden cloud_cost yang menunggu izin.
  const cost = await until(() => find('cloud_cost', 'menunggu_izin'), 'insiden biaya');
  assert.equal(g.repo.messages(1000).filter(m => m.from === 'billing' && m.performative === 'ALERT').length, 1);
  const filter = [{ Name: 'tag:project', Values: [project.repo] }];
  assert.ok((await cloud.describeInstances(filter)).every(i => i.state === 'running'), 'tidak ada yang berhenti sebelum izin');

  // 3: setelah izin nyata, volume di-snapshot dan instance berhenti.
  g.coordinator.decide(cost.id, true, 'uji', { real: true });
  await until(() => g.repo.incident(cost.id).status === 'selesai', 'insiden biaya selesai');
  const instances = await cloud.describeInstances(filter);
  assert.deepEqual(instances.map(i => i.state), ['stopped', 'stopped', 'stopped']);
  const { Snapshots } = await new EC2Client(CLIENT).send(new DescribeSnapshotsCommand({ OwnerIds: ['self'] }));
  assert.ok(Snapshots.filter(s => s.Description === `guardian snapshot sebelum stop insiden #${cost.id}`).length >= 3);

  // 4: biaya di perhitungan berikutnya turun.
  assert.equal(Math.max(...costs()), 1.5);
  await until(() => costs().at(-1) === 0, 'biaya turun');

  // 5: access key yang bocor menjadi Inactive setelah insiden lanjutannya disetujui.
  const iam = new IAMClient(CLIENT);
  await iam.send(new CreateUserCommand({ UserName: name }));
  const { AccessKey: { AccessKeyId: id } } = await iam.send(new CreateAccessKeyCommand({ UserName: name }));
  const { incidents: [leak] } = g.coordinator.handlePush({ deliveryId: name, repo: project.repo, sha: 'a'.repeat(40), author: 'uji',
    files: [{ filename: 'config.py', patch: `@@ -0,0 +1,1 @@\n+AWS_ACCESS_KEY_ID = "${id}"` }] });
  g.coordinator.decide(leak, true, 'uji');
  const key = await until(() => find('cloud_key', 'menunggu_izin'), 'insiden access key');
  assert.equal(key.priority, 4);
  assert.equal((await cloud.listAccessKeys(name))[0].status, 'Active');
  g.coordinator.decide(key.id, true, 'uji', { real: true });
  await until(() => g.repo.incident(key.id).status === 'selesai', 'access key nonaktif');
  assert.equal((await cloud.listAccessKeys(name))[0].status, 'Inactive');
});
