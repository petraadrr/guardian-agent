const { EventEmitter } = require('node:events');
const { scanFiles } = require('./scannerAgent');
const { ResponderAgent } = require('./responderAgent');
const { priorityOf, needsApproval } = require('../core/priority');
const { runAuction } = require('../core/cnp');
const { runResponse: defaultRunCloudResponse } = require('./cloudResponder');

const { runKeyResponse } = require('./keyResponder');

const round = n => Math.round(n * 10) / 10;
const isCloudKind = kind => ['idle', 'cloud_cost', 'cloud_key'].includes(kind);
const extractInstanceId = note => {
  const m = /^instance:([^\s|]+)\s*\|/.exec(note || '');
  return m ? m[1] : null;
};

// Event: 'message', 'incident', 'responders', 'commit'.
class CoordinatorAgent extends EventEmitter {
  // actions: SecretResponder untuk aksi nyata, atau null selama DRY_RUN.
  // cloudActions: { cloud, runResponse?, onLog? } untuk insiden cloud_cost, atau null jika adapter cloud nonaktif.
  constructor(repo, config, actions = null, cloudActions = null) {
    super();
    this.actions = actions;
    this.cloudActions = cloudActions;
    this.onLog = config.onLog || (() => {});
    this.evaluator = null; // dipasang oleh EvaluatorAgent.start()
    this.stopped = false;
    this.repo = repo;
    this.key = config.fingerprintKey;
    this.responders = config.responders.map(r => new ResponderAgent(r, {
      maxQueue: config.maxQueue, workUnitMs: config.workUnitMs,
      execute: (agent, task) => this.execute(agent, task),
      onStart: (agent, task) => this.started(agent, task),
      onFinish: (agent, task, result) => this.finished(agent, task, result)
    }));
  }

  // Antrean responder hanya ada di memori, jadi tugas yang terputus dilelang ulang setelah restart.
  // Aman untuk aksi nyata karena SecretResponder memakai lagi branch, PR, dan Issue yang sudah ada.
  resume() {
    for (const status of ['siap', 'antre', 'proses', 'gagal']) {
      for (const i of this.repo.incidentsByStatus(status)) {
        // Aksi nyata yang sudah diizinkan atau dimulai tidak boleh ditutup sebagai simulasi saat server kembali ke dry-run.
        const real = this.repo.approval(i.id)?.real === 1 || i.dry_run === 0 || i.fix_sha || i.pr_url;
        if (real && !this.canActForReal(i)) {
          this.update(i.id, { status: 'gagal', note: 'Belum tuntas. Jalankan server dengan DRY_RUN=false dan GITHUB_REPO yang sama untuk melanjutkan.' });
        } else this.update(i.id, { status: 'siap', responder_id: null, started_at: null });
      }
    }
    this.dispatch();
  }

  send(incidentId, from, to, performative, payload = {}) {
    this.emit('message', this.repo.addMessage({ incidentId, from, to, performative, payload, at: Date.now() }));
  }
  update(id, patch) {
    const incident = this.repo.updateIncident(id, patch);
    this.emit('incident', incident);
    return incident;
  }

  // push: { deliveryId, repo, sha, author, files: [{ filename, patch }], branch?, receivedAt? }
  handlePush(push) {
    const receivedAt = push.receivedAt ?? Date.now();
    const project = this.repo.projectByRepo(push.repo);
    if (!project) return { status: 'repo_tidak_terdaftar', incidents: [] };
    const findings = scanFiles(push.files, this.key);
    // Pencatatan pengiriman dan insiden bersifat atomik agar pengiriman ulang aman setelah crash.
    const result = this.repo.transaction(() => {
      if (!this.repo.recordDelivery(push.deliveryId, receivedAt)) return null;
      const created = [];
      let duplicates = 0;
      for (const f of findings) {
        if (this.repo.openIncidentFor(project.id, f.fingerprint, f.path, push.branch ?? null)) { duplicates++; continue; }
        created.push(this.createIncident(project, f, { kind: 'leak', detected_by: 'Scanner', commit_sha: push.sha, author: push.author,
          branch: push.branch ?? null, received_at: receivedAt }));
      }
      return { created, duplicates };
    });
    if (!result) return { status: 'pengiriman_ganda', incidents: [] };

    this.emit('commit', { project: project.id, author: push.author, sha: push.sha, files: push.files.map(f => f.filename),
      findings: findings.length, at: receivedAt });
    for (const i of result.created) this.announce(project, i, 'scanner');
    this.dispatch();
    return { status: 'diproses', incidents: result.created.map(i => i.id), duplicates: result.duplicates };
  }

  createIncident(project, finding, fields) {
    const approval = needsApproval(project), now = Date.now();
    const incident = this.repo.createIncident({
      project_id: project.id, priority: priorityOf(fields.kind), status: approval ? 'menunggu_izin' : 'siap',
      rule: finding.rule, label: finding.label, work: finding.work, file_path: finding.path, line: finding.line,
      secret_masked: finding.masked, fingerprint: finding.fingerprint, needs_approval: approval ? 1 : 0, created_at: now, ...fields
    });
    if (approval) this.repo.requestApproval(incident.id, now);
    return incident;
  }
  announce(project, i, from) {
    this.emit('incident', i);
    this.send(i.id, from, 'coordinator', 'ALERT', { label: i.label, file: i.file_path, line: i.line, secret: i.secret_masked, ...(i.parent_id && { lanjutan: '#' + i.parent_id }) });
    if (i.needs_approval) this.send(i.id, 'coordinator', 'human', 'REQUEST', { env: project.env, shared: project.shared });
  }

  // ---------- Laporan dari Evaluator ----------
  // Re-plan: setiap secret yang tersisa di branch PR menjadi insiden prioritas 4 dan dilelang ulang.
  verified(id, { clean = false, own = false, related = [], commit = null, note = null }) {
    const parent = this.repo.incident(id), project = this.repo.project(parent.project_id), now = Date.now();
    const { created, incident } = this.repo.transaction(() => {
      const created = related.map(f => this.createIncident(project, f, { kind: 'related', detected_by: 'Evaluator', commit_sha: commit,
        author: 'tidak diketahui', branch: parent.branch, received_at: now, parent_id: id, depth: parent.depth + 1 }));
      const text = [created.length && `Re-plan: ${created.map(i => '#' + i.id).join(', ')} dibuat untuk secret lain yang masih ada di repo.`,
        clean && 'Verifikasi: tidak ada secret di branch PR.', note].filter(Boolean).join(' ') || null;
      return { created, incident: this.repo.updateIncident(id, { status: own ? 'perlu_manual' : 'menunggu_merge', verified_at: now, note: text }) };
    });
    this.emit('incident', incident);
    this.send(id, 'evaluator', 'coordinator', 'INFORM', { bersih: clean, ...(created.length && { replan: created.map(i => '#' + i.id).join(',') }) });
    for (const i of created) this.announce(project, i, 'evaluator');
    this.dispatch();
  }
  needsManual(id, note) {
    this.update(id, { status: 'perlu_manual', note });
    this.send(id, 'evaluator', 'coordinator', 'INFORM', { note });
  }
  cleaned(id, { merged }) {
    this.update(id, { status: 'menunggu_rotasi', note: null, ...(merged && { merged_at: Date.now() }) });
    this.send(id, 'evaluator', 'coordinator', 'INFORM', { merged, bersih: true });
    this.send(id, 'coordinator', 'human', 'REQUEST', { konfirmasi: 'rotasi key' });
  }
  confirmRotation(id, by) {
    if (this.repo.incident(id)?.status !== 'menunggu_rotasi') return false;
    this.update(id, { status: 'selesai', rotated_at: Date.now() });
    this.send(id, 'human', 'coordinator', 'INFORM', { dirotasi: true, by });
    return true;
  }

  // Insiden lanjutan prioritas 4: access key bocor sudah ditangani di kode, tetapi masih aktif di cloud.
  keyStillActive(leak, userName) {
    if (!this.cloudActions) return null;
    const project = this.repo.project(leak.project_id), now = Date.now();
    const incident = this.repo.transaction(() => {
      const last = this.repo.latestCloudKeyIncident(project.id, leak.fingerprint);
      // Dibuat lagi hanya jika key diaktifkan ulang, atau hasil sebelumnya baru dry-run dan sekarang aksinya nyata.
      const again = !last || last.status === 'selesai' || (last.status === 'simulasi_selesai' && this.canActForReal(last));
      if (!again) return null;
      const approval = needsApproval(project);
      const created = this.repo.createIncident({ project_id: project.id, kind: 'cloud_key', priority: priorityOf('cloud_key'),
        status: approval ? 'menunggu_izin' : 'siap', detected_by: 'Evaluator', rule: leak.rule, label: 'Access key bocor masih aktif', work: 1,
        secret_masked: leak.secret_masked, fingerprint: leak.fingerprint, needs_approval: approval ? 1 : 0,
        note: `Access key ${leak.secret_masked} milik ${userName} masih aktif setelah insiden #${leak.id} ditangani`,
        parent_id: leak.id, depth: leak.depth + 1, received_at: now, created_at: now });
      if (approval) this.repo.requestApproval(created.id, now);
      return created;
    });
    if (!incident) return null;
    this.emit('incident', incident);
    this.send(incident.id, 'evaluator', 'coordinator', 'ALERT', { label: incident.label, secret: incident.secret_masked, lanjutan: '#' + leak.id });
    if (incident.needs_approval) this.send(incident.id, 'coordinator', 'human', 'REQUEST', { env: project.env, shared: project.shared });
    this.dispatch();
    return incident;
  }

  // Menghubungkan sendMessage dari billingAgent agar ALERT hanya dicatat sekali di agent_messages.
  billingSender(onLog = this.onLog) {
    return (msg) => {
      const saved = this.repo.addMessage(msg);
      this.emit('message', saved);
      try {
        return this.handleBillingAlert(saved);
      } catch (err) {
        onLog(`Gagal memproses ALERT billing: ${err.message}`);
        throw err;
      }
    };
  }

  // Membuat insiden cloud_cost dari pesan ALERT billing yang sudah disimpan oleh billingSender.
  // Tidak menulis ALERT kedua ke agent_messages.
  handleBillingAlert(msg) {
    const payload = msg?.payload || {};
    if (!this.cloudActions) {
      this.onLog(`ALERT billing untuk ${payload.projectId ?? 'tidak diketahui'} dilewati: adapter cloud tidak aktif`);
      return { status: 'cloud_tidak_aktif' };
    }
    const project = this.repo.project(payload.projectId);
    if (!project) return { status: 'repo_tidak_terdaftar' };

    const now = msg.at ?? Date.now();
    const approval = needsApproval(project);
    const note = `Biaya ${payload.costValue} (baseline ${payload.baseline}, ambang ${payload.threshold}, snapshot #${payload.snapshotId})`;

    const incident = this.repo.transaction(() => {
      if (this.repo.openCloudCostParent(project.id)) return null;
      const created = this.repo.createIncident({
        project_id: project.id,
        kind: 'cloud_cost',
        priority: priorityOf('cloud_cost'),
        status: approval ? 'menunggu_izin' : 'siap',
        detected_by: 'Billing',
        rule: null,
        label: 'Lonjakan Biaya Cloud',
        work: 2,
        file_path: null,
        line: null,
        secret_masked: null,
        fingerprint: null,
        commit_sha: null,
        author: null,
        needs_approval: approval ? 1 : 0,
        note,
        received_at: payload.capturedAt ?? now,
        created_at: now,
      });
      if (approval) this.repo.requestApproval(created.id, now);
      return created;
    });

    if (!incident) return { status: 'duplikat' };
    this.emit('incident', incident);
    if (incident.needs_approval) this.send(incident.id, 'coordinator', 'human', 'REQUEST', { env: project.env, shared: project.shared });
    this.dispatch();
    return { status: 'diproses', incidentId: incident.id };
  }

  canActForReal(incident) {
    if (isCloudKind(incident.kind)) return this.cloudActions !== null && this.cloudActions.dryRun === false;
    return this.actions !== null && incident.project_id === this.actions.projectId;
  }
  // Izin yang diberikan saat dry-run tidak pernah berlaku untuk aksi nyata.
  actsForReal(incident) {
    return this.canActForReal(incident) && (!incident.needs_approval || this.repo.approval(incident.id)?.real === 1);
  }

  // real: true hanya jika pemberi izin sudah diberi tahu bahwa aksinya nyata.
  decide(incidentId, approved, by, { real = false } = {}) {
    const now = Date.now();
    const changed = this.repo.transaction(() => {
      if (!this.repo.decideApproval(incidentId, approved ? 'approved' : 'rejected', by, now, real)) return false;
      this.repo.updateIncident(incidentId, approved ? { status: 'siap', approved_at: now } : { status: 'ditolak', finished_at: now });
      return true;
    });
    if (!changed) return false;
    this.emit('incident', this.repo.incident(incidentId));
    this.send(incidentId, 'human', 'coordinator', approved ? 'AGREE' : 'REFUSE', { by });
    if (approved) this.dispatch();
    return true;
  }

  dispatch() {
    if (this.stopped) return;
    for (const incident of this.repo.incidentsByStatus('siap')) {
      if (!this.auction(incident)) break; // semua penuh; diulang saat ada responder selesai
    }
  }

  auction(incident) {
    // Pemeriksaan kedua terhadap gerbang izin, tepat sebelum tugas dilepas.
    if (incident.needs_approval && this.repo.approval(incident.id)?.decision !== 'approved') {
      throw new Error(`Insiden #${incident.id} belum disetujui manusia`);
    }
    const type = isCloudKind(incident.kind) ? 'cloud' : 'secret';
    for (const r of this.responders) this.send(incident.id, 'coordinator', r.id, 'CFP', { work: incident.work });
    const { bids, refused, winner, payment } = runAuction(this.responders.map(r => r.participant(type)), incident.work);
    for (const id of refused) this.send(incident.id, id, 'coordinator', 'REFUSE', { reason: 'antrean penuh' });
    for (const b of bids) this.send(incident.id, b.id, 'coordinator', 'PROPOSE', { bid: round(b.bid) });
    if (!winner) return false;
    const agent = this.responders.find(r => r.id === winner);
    if (agent.full) return false; // cek ulang slot sebelum ACCEPT
    this.update(incident.id, { status: 'antre', responder_id: winner, payment: round(payment) });
    this.send(incident.id, 'coordinator', winner, 'ACCEPT', { payment: round(payment) });
    for (const b of bids.slice(1)) this.send(incident.id, 'coordinator', b.id, 'REJECT');
    agent.assign({ incidentId: incident.id, work: incident.work, type });
    this.emit('responders', this.views());
    return true;
  }

  started(agent, task) {
    this.update(task.incidentId, { status: 'proses', started_at: Date.now() });
    this.emit('responders', this.views());
  }
  async execute(agent, task) {
    const incident = this.repo.incident(task.incidentId);
    if (incident.kind === 'cloud_cost') {
      return await this.executeCloudCost(incident);
    }
    if (incident.kind === 'cloud_key') return this.executeCloudKey(incident);
    if (this.actsForReal(incident)) return { ...await this.actions.handle(incident.id), dry_run: 0 };
    return await agent.simulate(task) ? { status: 'simulasi_selesai', dry_run: 1 } : null;
  }
  async executeCloudKey(incident) {
    if (!this.cloudActions) return { status: 'gagal', dry_run: 1, note: 'Adapter cloud tidak aktif' };
    return runKeyResponse({ cloud: this.cloudActions.cloud, incident, key: this.key, dryRun: !this.actsForReal(incident) });
  }
  async executeCloudCost(incident) {
    if (!this.cloudActions) {
      this.onLog(`Insiden #${incident.id} dilewati: adapter cloud tidak aktif`);
      return { status: 'gagal', dry_run: 1, note: 'Adapter cloud tidak aktif' };
    }
    const project = this.repo.project(incident.project_id);
    const real = this.actsForReal(incident);
    const targetInstanceId = extractInstanceId(incident.note);
    const instanceIds = targetInstanceId ? [targetInstanceId] : undefined;
    const approval = this.repo.approval(incident.id);
    const allowProd =
      real &&
      Boolean(targetInstanceId) &&
      incident.needs_approval === 1 &&
      approval?.decision === 'approved' &&
      approval?.real === 1;

    const runner = this.cloudActions.runResponse || defaultRunCloudResponse;
    const results = await runner({
      cloud: this.cloudActions.cloud,
      incident: { ...incident, repo_full_name: project.repo_full_name },
      dryRun: !real,
      instanceIds,
      allowProd,
      onLog: this.cloudActions.onLog || this.onLog,
    });

    const spawned = [];
    const prodNotes = [];
    const needApprovalItems = results.filter(r => r.action === 'butuh_izin');
    if (needApprovalItems.length) {
      const now = Date.now();
      this.repo.transaction(() => {
        for (const item of needApprovalItems) {
          const existing = this.repo.openChildForInstance(project.id, item.instanceId);
          if (existing) {
            if (existing.id === incident.id) continue;
            prodNotes.push(`${item.instanceId} (menunggu izin #${existing.id})`);
            continue;
          }
          const child = this.repo.createIncident({
            project_id: project.id,
            kind: 'cloud_cost',
            priority: priorityOf('cloud_cost'),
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
            note: `instance:${item.instanceId} | Izin penghentian instance prod (dari insiden #${incident.id})`,
            parent_id: incident.id,
            depth: incident.depth + 1,
            received_at: now,
            created_at: now,
          });
          this.repo.requestApproval(child.id, now);
          spawned.push(child);
          prodNotes.push(`${item.instanceId} (insiden #${child.id})`);
        }
      });
      for (const child of spawned) {
        this.emit('incident', child);
        this.send(child.id, 'coordinator', 'human', 'REQUEST', { env: 'prod', instanceId: extractInstanceId(child.note) });
      }
    }

    if (!real) {
      const dryIds = results.filter(r => r.action === 'dry_run').map(r => r.instanceId);
      const selfProd = Boolean(targetInstanceId) && results.some(r => r.instanceId === targetInstanceId && r.action === 'butuh_izin');
      const parts = [];
      if (dryIds.length) parts.push(`Dry-run: akan menghentikan ${dryIds.join(', ')}`);
      if (selfProd) parts.push(`Dry-run: instance prod ${targetInstanceId} akan dihentikan setelah izin nyata`);
      if (prodNotes.length) parts.push(`Perlu izin prod: ${prodNotes.join(', ')}`);
      if (!parts.length) parts.push('Dry-run: tidak ada instance idle yang cocok');
      return { status: 'simulasi_selesai', dry_run: 1, note: parts.join('. ') };
    }

    const failures = results.filter(r => r.action === 'gagal_snapshot' || r.action === 'gagal_stop' || r.action === 'gagal_verifikasi');
    const stoppedIds = results.filter(r => r.action === 'stopped').map(r => r.instanceId);
    const parts = [];
    if (stoppedIds.length) parts.push(`Dihentikan: ${stoppedIds.join(', ')}`);
    if (prodNotes.length) parts.push(`Perlu izin prod: ${prodNotes.join(', ')}`);
    if (failures.length) {
      parts.push(...failures.map(f => `${f.instanceId}: ${f.action}${f.error ? ` (${f.error})` : ''}`));
      return { status: 'gagal', dry_run: 0, note: parts.join('. ') };
    }
    if (!parts.length) parts.push('Tidak ada instance idle yang cocok');
    return { status: 'selesai', dry_run: 0, note: parts.join('. ') };
  }
  finished(agent, task, result) {
    const verify = result.status === 'menunggu_merge' && this.evaluator;
    const prev = this.repo.incident(task.incidentId);
    const isCloud = isCloudKind(prev.kind);
    let patch = result;
    if (isCloud && result.note !== undefined) {
      const targetInstanceId = extractInstanceId(prev.note);
      if (targetInstanceId && !extractInstanceId(result.note)) {
        patch = { ...result, note: `instance:${targetInstanceId} | ${result.note}` };
      }
    }
    const incident = this.update(task.incidentId, { ...patch, ...(verify && { status: 'verifikasi' }), finished_at: Date.now() });
    this.send(incident.id, agent.id, 'coordinator', incident.status === 'gagal' ? 'FAILURE' : 'INFORM', result.dry_run
      ? { dryRun: true, action: prev.kind === 'cloud_key' ? 'nonaktifkan access key (belum dilakukan)' : isCloud ? 'snapshot & stop instance idle (belum dilakukan)' : 'PR rotasi kredensial (belum dibuat)', ...(isCloud && incident.note && { note: incident.note }) }
      : { ...(incident.pr_url && { pr: incident.pr_url }), ...(incident.issue_url && { issue: incident.issue_url }), ...(incident.note && { note: incident.note }) });
    if (verify) this.send(incident.id, 'coordinator', 'evaluator', 'REQUEST', { periksa: 'branch PR' });
    if (!result.dry_run && !isCloud) this.evaluator?.wake();
    this.emit('responders', this.views());
    this.dispatch();
  }

  views() { return this.responders.map(r => r.view()); }
  async stop() {
    this.stopped = true;
    await Promise.all(this.responders.map(r => r.stop()));
  }
}

module.exports = { CoordinatorAgent };
