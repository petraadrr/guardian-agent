'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Repository } = require('../src/db/repository');
const { CoordinatorAgent } = require('../src/agents/coordinatorAgent');
const { runOnce } = require('../src/agents/billingAgent');
const { render, resultLines } = require('../src/adapters/telegramBot');

const DEV_PROJECT = { id: 'proj-dev', repo: 'demo/proj-dev', env: 'dev', shared: 0 };
const PROD_PROJECT = { id: 'proj-prod', repo: 'demo/proj-prod', env: 'prod', shared: 0 };
const SHARED_PROJECT = { id: 'proj-shared', repo: 'demo/proj-shared', env: 'dev', shared: 1 };

const RESPONDERS = [
  { id: 'R1', skill: { secret: 1.4, cloud: 0.7 } },
  { id: 'R2', skill: { secret: 1.1, cloud: 0.9 } },
  { id: 'R3', skill: { secret: 0.9, cloud: 1.2 } },
  { id: 'R4', skill: { secret: 0.7, cloud: 1.5 } },
];

function createSetup(t, projects = [DEV_PROJECT], cloudActions = null, extraConfig = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-routing-'));
  const dbPath = path.join(dir, 'test.db');
  const repo = new Repository(dbPath, projects);
  const logs = [];
  const coordinator = new CoordinatorAgent(
    repo,
    {
      fingerprintKey: '0'.repeat(64),
      responders: RESPONDERS,
      maxQueue: 1,
      workUnitMs: 10,
      onLog: (m) => logs.push(m),
      ...extraConfig,
    },
    null,
    cloudActions
  );
  t.after(async () => {
    await coordinator.stop();
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { repo, coordinator, logs };
}

function makeFakeCloud({
  instances = [],
  afterStopStates = {},
  snapshotResult = ['snap-1'],
  snapshotError = null,
  stopError = null,
} = {}) {
  let snapshotCalls = 0;
  let stopCalls = 0;
  return {
    get counts() {
      return { snapshotCalls, stopCalls };
    },
    async describeInstances(filters = []) {
      const idFilter = filters.find((f) => f.Name === 'instance-id');
      if (idFilter) {
        return idFilter.Values.map((id) => ({
          instanceId: id,
          state: afterStopStates[id] ?? 'stopped',
          tags: {},
        }));
      }
      return instances;
    },
    async snapshotInstanceVolumes() {
      snapshotCalls++;
      if (snapshotError) throw snapshotError;
      return snapshotResult;
    },
    async stopInstances(ids) {
      stopCalls++;
      if (stopError) throw stopError;
      return ids.map((id) => ({
        instanceId: id,
        previousState: 'running',
        currentState: afterStopStates[id] ?? 'stopped',
      }));
    },
  };
}

function waitForIncident(repo, coordinator, id, predicate) {
  return new Promise((resolve) => {
    const check = () => {
      const cur = repo.incident(id);
      if (predicate(cur)) {
        coordinator.off('incident', check);
        resolve(cur);
      }
    };
    coordinator.on('incident', check);
    check();
  });
}

test('cloudActions null: handleBillingAlert tidak membuat insiden dan mengembalikan cloud_tidak_aktif', (t) => {
  const { repo, coordinator, logs } = createSetup(t, [DEV_PROJECT], null);
  const res = coordinator.handleBillingAlert({
    payload: {
      kind: 'billing',
      projectId: DEV_PROJECT.id,
      snapshotId: 1,
      costValue: 3,
      baseline: 1,
      threshold: 1,
    },
    at: 1000,
  });

  assert.deepEqual(res, { status: 'cloud_tidak_aktif' });
  assert.equal(repo.incidents().length, 0);
  assert.ok(logs.some((l) => /adapter cloud tidak aktif/i.test(l)));
});

test('billingSender mencatat tepat satu ALERT dan latestBillingAlert tetap menemukan snapshotId', async (t) => {
  const cloud = makeFakeCloud({
    instances: [
      { instanceId: 'i-1', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
      { instanceId: 'i-2', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
      { instanceId: 'i-3', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
      { instanceId: 'i-4', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
      { instanceId: 'i-5', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
      { instanceId: 'i-6', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
    ],
  });
  const baseCloud = makeFakeCloud({
    instances: [
      { instanceId: 'i-1', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
      { instanceId: 'i-2', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
    ],
  });
  const { repo, coordinator } = createSetup(t, [DEV_PROJECT], { cloud, dryRun: true });
  const sendMessage = coordinator.billingSender();
  const config = { hourlyRate: 0.5, threshold: 1.0, baselineSamples: 3 };

  // Baseline 3 snapshot (cost 1.0)
  await runOnce({ cloud: baseCloud, repo, sendMessage, config, now: 1000 });
  await runOnce({ cloud: baseCloud, repo, sendMessage, config, now: 2000 });
  await runOnce({ cloud: baseCloud, repo, sendMessage, config, now: 3000 });

  // Dua snapshot tinggi (cost 3.0)
  await runOnce({ cloud, repo, sendMessage, config, now: 4000 });
  const trigger = await runOnce({ cloud, repo, sendMessage, config, now: 5000 });

  const alerts = repo.messages().filter((m) => m.from === 'billing' && m.performative === 'ALERT');
  assert.equal(alerts.length, 1);
  assert.equal(repo.latestBillingAlert(DEV_PROJECT.id), trigger[0].snapshotId);

  const incidents = repo.incidents();
  assert.equal(incidents.length, 1);
  const done = await waitForIncident(repo, coordinator, incidents[0].id, (i) => i.status === 'simulasi_selesai');
  assert.equal(done.kind, 'cloud_cost');
  assert.equal(done.responder_id, 'R4'); // skill cloud tertinggi
  assert.equal(done.file_path, null);
  assert.equal(done.commit_sha, null);
  assert.equal(cloud.counts.snapshotCalls, 0);
  assert.equal(cloud.counts.stopCalls, 0);
  assert.match(done.note, /i-1/);
});

test('billingSender mencatat error ke onLog dan melempar ulang bila handleBillingAlert gagal', (t) => {
  const { coordinator, logs } = createSetup(t, [DEV_PROJECT], { cloud: makeFakeCloud(), dryRun: true });
  coordinator.handleBillingAlert = () => {
    throw new Error('simulasi crash');
  };
  const sendMessage = coordinator.billingSender();

  assert.throws(
    () => sendMessage({
      incidentId: null,
      from: 'billing',
      to: 'coordinator',
      performative: 'ALERT',
      payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 1 },
      at: 1000,
    }),
    /simulasi crash/
  );
  assert.ok(logs.some((l) => /simulasi crash/.test(l)));
});

test('proyek prod/shared menunggu izin sebelum dilelang; yang ditolak tidak pernah dilelang', (t) => {
  const cloud = makeFakeCloud();
  const { repo, coordinator } = createSetup(t, [PROD_PROJECT, SHARED_PROJECT], { cloud, dryRun: true });

  const r1 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: PROD_PROJECT.id, snapshotId: 1, costValue: 3, baseline: 1, threshold: 1 },
    at: 1000,
  });
  const inc1 = repo.incident(r1.incidentId);
  assert.equal(inc1.status, 'menunggu_izin');
  assert.equal(inc1.needs_approval, 1);

  assert.equal(coordinator.decide(inc1.id, false, 'tester', { real: false }), true);
  assert.equal(repo.incident(inc1.id).status, 'ditolak');
  assert.equal(cloud.counts.stopCalls, 0);

  const r2 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: SHARED_PROJECT.id, snapshotId: 2, costValue: 3, baseline: 1, threshold: 1 },
    at: 2000,
  });
  assert.equal(repo.incident(r2.incidentId).status, 'menunggu_izin');
});

test('instance env=prod membuat insiden anak terpisah tanpa duplikat dan tanpa perlu_manual', async (t) => {
  const instances = [
    { instanceId: 'i-prod-1', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'prod' } },
    { instanceId: 'i-dev-1', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
  ];
  const cloud = makeFakeCloud({
    instances,
    afterStopStates: { 'i-dev-1': 'stopped', 'i-prod-1': 'stopped' },
    snapshotResult: ['snap-ok'],
  });
  const { repo, coordinator } = createSetup(t, [DEV_PROJECT], { cloud, dryRun: false });

  const r1 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 10, costValue: 3, baseline: 1, threshold: 1 },
    at: 1000,
  });
  const parent = await waitForIncident(repo, coordinator, r1.incidentId, (i) => i.status === 'selesai');
  assert.notEqual(parent.status, 'perlu_manual');
  assert.match(parent.note, /i-dev-1/);

  const children = repo.incidents().filter((i) => i.parent_id === parent.id);
  assert.equal(children.length, 1);
  assert.equal(children[0].status, 'menunggu_izin');
  assert.equal(children[0].needs_approval, 1);
  assert.match(children[0].note, /^instance:i-prod-1 \|/);

  // Dedupe: ALERT baru untuk parent setelah parent selesai tidak menggandakan insiden anak yg masih menunggu_izin
  const r2 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 11, costValue: 3, baseline: 1, threshold: 1 },
    at: 2000,
  });
  await waitForIncident(repo, coordinator, r2.incidentId, (i) => i.status === 'selesai');
  const openChildren = repo.incidents().filter(
    (i) => i.kind === 'cloud_cost' && i.note?.startsWith('instance:i-prod-1 |') && i.status === 'menunggu_izin'
  );
  assert.equal(openChildren.length, 1);

  // Setelah disetujui nyata oleh manusia, hanya i-prod-1 yang dihentikan
  assert.equal(coordinator.decide(children[0].id, true, 'admin', { real: true }), true);
  const childDone = await waitForIncident(repo, coordinator, children[0].id, (i) => i.status === 'selesai');
  assert.match(childDone.note, /i-prod-1/);
});

test('gagal_snapshot menghasilkan status gagal dan ALERT berikutnya dapat membuat insiden baru', async (t) => {
  const cloud = makeFakeCloud({
    instances: [
      { instanceId: 'i-fail', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
    ],
    snapshotError: new Error('disk locked'),
  });
  const { repo, coordinator } = createSetup(t, [DEV_PROJECT], { cloud, dryRun: false });

  const r1 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 1, costValue: 3, baseline: 1, threshold: 1 },
    at: 1000,
  });
  const failed = await waitForIncident(repo, coordinator, r1.incidentId, (i) => i.status === 'gagal');
  assert.match(failed.note, /gagal_snapshot/);
  assert.match(failed.note, /disk locked/);
  assert.ok(repo.messages().some((m) => m.incidentId === failed.id && m.performative === 'FAILURE'));

  // Karena status 'gagal' dianggap tertutup, ALERT baru boleh membuat insiden baru
  const r2 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 2, costValue: 3, baseline: 1, threshold: 1 },
    at: 2000,
  });
  assert.equal(r2.status, 'diproses');
  assert.notEqual(r2.incidentId, r1.incidentId);
  await waitForIncident(repo, coordinator, r2.incidentId, (i) => i.status === 'gagal');
});

test('duplikasi insiden induk cloud_cost dicegah saat masih ada insiden induk terbuka', (t) => {
  const cloud = makeFakeCloud();
  const { repo, coordinator } = createSetup(t, [PROD_PROJECT], { cloud, dryRun: true });

  const r1 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: PROD_PROJECT.id, snapshotId: 1, costValue: 3, baseline: 1, threshold: 1 },
    at: 1000,
  });
  const r2 = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: PROD_PROJECT.id, snapshotId: 2, costValue: 3, baseline: 1, threshold: 1 },
    at: 2000,
  });
  assert.equal(r1.status, 'diproses');
  assert.equal(r2.status, 'duplikat');
  assert.equal(repo.incidents().length, 1);
});

test('telegramBot.render dan resultLines menangani insiden cloud_cost tanpa crash saat kolom secret null', (t) => {
  const { repo, coordinator } = createSetup(t, [PROD_PROJECT], { cloud: makeFakeCloud(), dryRun: false });
  const r = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: PROD_PROJECT.id, snapshotId: 1, costValue: 3, baseline: 1, threshold: 1 },
    at: 1000,
  });
  const incident = repo.incident(r.incidentId);
  const project = repo.project(PROD_PROJECT.id);
  const approval = repo.approval(incident.id);

  const text = render(incident, project, approval, true);
  assert.match(text, /Lonjakan Biaya Cloud/);
  assert.doesNotMatch(text, /^File:/m);
  assert.doesNotMatch(text, /^Nilai:/m);
  assert.doesNotMatch(text, /^Commit:/m);

  const failedLines = resultLines({ ...incident, status: 'gagal', note: 'gagal_snapshot' });
  assert.ok(failedLines.some((l) => /gagal_snapshot/.test(l)));
  assert.ok(!failedLines.some((l) => /rotasi/i.test(l)));
});

test('DRY_RUN true dan default (tanpa field dryRun) pada dev non-shared tidak memanggil snapshot atau stop', async (t) => {
  const devInstance = {
    instanceId: 'i-dev-dry',
    state: 'running',
    tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' },
  };
  for (const cloudActions of [
    { cloud: makeFakeCloud({ instances: [devInstance] }), dryRun: true },
    { cloud: makeFakeCloud({ instances: [devInstance] }) },
  ]) {
    const { repo, coordinator } = createSetup(t, [DEV_PROJECT], cloudActions);
    const r = coordinator.handleBillingAlert({
      payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 1, costValue: 3, baseline: 1, threshold: 1 },
      at: 1000,
    });
    const done = await waitForIncident(repo, coordinator, r.incidentId, (i) => i.status === 'simulasi_selesai');
    assert.equal(done.status, 'simulasi_selesai');
    assert.equal(cloudActions.cloud.counts.snapshotCalls, 0);
    assert.equal(cloudActions.cloud.counts.stopCalls, 0);
  }
});

test('DRY_RUN false pada dev non-shared memanggil snapshot lalu stop dan selesai', async (t) => {
  const cloud = makeFakeCloud({
    instances: [
      { instanceId: 'i-dev-live', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'dev' } },
    ],
    afterStopStates: { 'i-dev-live': 'stopped' },
    snapshotResult: ['snap-live'],
  });
  const { repo, coordinator } = createSetup(t, [DEV_PROJECT], { cloud, dryRun: false });
  const r = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 1, costValue: 3, baseline: 1, threshold: 1 },
    at: 1000,
  });
  const done = await waitForIncident(repo, coordinator, r.incidentId, (i) => i.status === 'selesai');
  assert.equal(done.status, 'selesai');
  assert.equal(cloud.counts.snapshotCalls, 1);
  assert.equal(cloud.counts.stopCalls, 1);
});

test('insiden anak env=prod tidak mencatat id dirinya sendiri di prodNotes dan mempertahankan prefiks note', async (t) => {
  const cloud = makeFakeCloud({
    instances: [
      { instanceId: 'i-prod-self', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'prod' } },
    ],
  });
  const { repo, coordinator } = createSetup(t, [DEV_PROJECT], { cloud, dryRun: true });
  const now = 1000;
  const child = repo.transaction(() => {
    const c = repo.createIncident({
      project_id: DEV_PROJECT.id,
      kind: 'cloud_cost',
      priority: 1,
      status: 'menunggu_izin',
      detected_by: 'CloudResponder',
      rule: null,
      label: 'Izin Instance Prod Idle',
      work: 1,
      file_path: null,
      line: null,
      secret_masked: null,
      fingerprint: null,
      commit_sha: null,
      author: null,
      needs_approval: 1,
      note: 'instance:i-prod-self | Izin penghentian instance prod (dari insiden #99)',
      parent_id: null,
      depth: 1,
      received_at: now,
      created_at: now,
    });
    repo.requestApproval(c.id, now);
    return c;
  });

  // Disetujui dalam mode dry-run (real: false) -> cloudResponder mengembalikan butuh_izin lagi untuk i-prod-self
  assert.equal(coordinator.decide(child.id, true, 'tester', { real: false }), true);
  const done = await waitForIncident(repo, coordinator, child.id, (i) => i.status === 'simulasi_selesai');
  assert.match(done.note, /^instance:i-prod-self \|/);
  assert.doesNotMatch(done.note, new RegExp(`menunggu izin #${child.id}\\b`));
  assert.equal(cloud.counts.stopCalls, 0);
});

test('note dry-run insiden anak prod yang disetujui menyebut instanceId, bukan "tidak ada instance idle yang cocok"', async (t) => {
  const cloud = makeFakeCloud({
    instances: [
      { instanceId: 'i-prod-note', state: 'running', tags: { project: DEV_PROJECT.repo, idle: 'true', env: 'prod' } },
    ],
  });
  const { repo, coordinator } = createSetup(t, [DEV_PROJECT], { cloud, dryRun: true });

  // Insiden anak dibuat oleh alur sebenarnya, bukan disisipkan langsung ke database.
  const r = coordinator.handleBillingAlert({
    payload: { kind: 'billing', projectId: DEV_PROJECT.id, snapshotId: 1, costValue: 3, baseline: 1, threshold: 1 },
    at: 1000,
  });
  await waitForIncident(repo, coordinator, r.incidentId, (i) => i.status === 'simulasi_selesai');
  const child = repo.incidents().find((i) => i.parent_id === r.incidentId);
  assert.equal(child?.status, 'menunggu_izin');

  assert.equal(coordinator.decide(child.id, true, 'tester', { real: false }), true);
  const done = await waitForIncident(repo, coordinator, child.id, (i) => i.status === 'simulasi_selesai');
  const result = done.note.replace(/^instance:\S+ \| /, '');
  assert.match(result, /i-prod-note/);
  assert.doesNotMatch(done.note, /tidak ada instance idle yang cocok/i);
  assert.equal(cloud.counts.snapshotCalls, 0);
  assert.equal(cloud.counts.stopCalls, 0);
});
