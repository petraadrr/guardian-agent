const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const CLOSED = ['simulasi_selesai', 'ditolak', 'selesai'];
const CLOSED_SQL = CLOSED.map(s => `'${s}'`).join(', ');
const CLOUD_CLOSED = ['selesai', 'simulasi_selesai', 'ditolak', 'gagal'];
const CLOUD_CLOSED_SQL = CLOUD_CLOSED.map(s => `'${s}'`).join(', ');
const UPDATABLE = new Set(['status', 'responder_id', 'payment', 'approved_at', 'started_at', 'finished_at',
  'dry_run', 'fix_sha', 'pr_url', 'issue_url', 'note',
  'verified_at', 'merged_at', 'rotated_at']);
// Kolom yang ditambahkan setelah versi pertama, untuk database yang sudah ada.
const ADDED_COLUMNS = { incidents: { branch: 'TEXT', dry_run: 'INTEGER', fix_sha: 'TEXT', pr_url: 'TEXT', issue_url: 'TEXT', note: 'TEXT',
  parent_id: 'INTEGER REFERENCES incidents(id)', depth: 'INTEGER NOT NULL DEFAULT 0', verified_at: 'INTEGER', merged_at: 'INTEGER', rotated_at: 'INTEGER' },
  approvals: { real: 'INTEGER NOT NULL DEFAULT 0' } };

class Repository {
  constructor(file, projects) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
      const existing = new Set(this.db.pragma(`table_info(${table})`).map(c => c.name));
      for (const [name, type] of Object.entries(columns)) if (!existing.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
    const upsert = this.db.prepare(`INSERT INTO projects (id, repo_full_name, env, shared) VALUES (@id, @repo, @env, @shared)
      ON CONFLICT(id) DO UPDATE SET repo_full_name = excluded.repo_full_name, env = excluded.env, shared = excluded.shared`);
    for (const p of projects) upsert.run(p);
  }

  transaction(fn) { return this.db.transaction(fn)(); }

  projects() { return this.db.prepare('SELECT * FROM projects').all(); }
  project(id) { return this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id); }
  projectByRepo(name) { return this.db.prepare('SELECT * FROM projects WHERE repo_full_name = ?').get(name); }

  // true jika pengiriman ini baru, false jika sudah pernah diterima.
  recordDelivery(id, now) {
    return this.db.prepare('INSERT OR IGNORE INTO deliveries (id, received_at) VALUES (?, ?)').run(id, now).changes === 1;
  }

  // true jika perlu diproses: push baru, atau pengiriman ulang untuk push yang sebelumnya gagal.
  addPushJob(id, job, now) {
    return this.db.prepare(`INSERT INTO push_jobs (id, job_json, status, received_at) VALUES (?, ?, 'pending', ?)
      ON CONFLICT(id) DO UPDATE SET status = 'pending' WHERE status = 'failed'`).run(id, JSON.stringify(job), now).changes === 1;
  }
  nextPushJob() { return this.db.prepare("SELECT * FROM push_jobs WHERE status = 'pending' ORDER BY received_at, rowid LIMIT 1").get(); }
  finishPushJob(id, status) { this.db.prepare('UPDATE push_jobs SET status = ? WHERE id = ?').run(status, id); }
  requeueFailedPushJobs() { this.db.prepare("UPDATE push_jobs SET status = 'pending' WHERE status = 'failed'").run(); }

  createIncident(i) {
    const cols = Object.keys(i);
    const info = this.db.prepare(`INSERT INTO incidents (${cols.join(', ')}) VALUES (${cols.map(c => '@' + c).join(', ')})`).run(i);
    return this.incident(info.lastInsertRowid);
  }
  incident(id) { return this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id); }
  incidents(limit = 100) { return this.db.prepare('SELECT * FROM incidents ORDER BY id DESC LIMIT ?').all(limit); }
  incidentsByStatus(status) {
    return this.db.prepare('SELECT * FROM incidents WHERE status = ? ORDER BY priority DESC, id').all(status);
  }
  // Secret yang sama di file atau branch lain adalah insiden tersendiri, karena butuh perbaikan sendiri.
  openIncidentFor(projectId, fingerprint, filePath, branch) {
    return this.db.prepare(`SELECT * FROM incidents WHERE project_id = ? AND fingerprint = ? AND file_path = ?
      AND (branch IS ? OR branch IS NULL OR ? IS NULL) AND status NOT IN (${CLOSED_SQL})`).get(projectId, fingerprint, filePath, branch, branch);
  }
  // Tidak perlu re-plan: sedang ditangani, ditolak manusia, atau key-nya sudah dirotasi.
  isHandled(projectId, fingerprint, filePath, branch) {
    if (this.openIncidentFor(projectId, fingerprint, filePath, branch)) return true;
    return this.db.prepare(`SELECT 1 FROM incidents WHERE project_id = ? AND fingerprint = ?
      AND (status = 'selesai' OR (status = 'ditolak' AND file_path = ?))`).get(projectId, fingerprint, filePath) !== undefined;
  }
  isFixCommit(sha) { return this.db.prepare('SELECT 1 FROM incidents WHERE fix_sha = ?').get(sha) !== undefined; }
  updateIncident(id, patch) {
    const cols = Object.keys(patch);
    for (const c of cols) if (!UPDATABLE.has(c)) throw new Error(`Kolom ${c} tidak boleh diubah`);
    this.db.prepare(`UPDATE incidents SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...patch, id });
    return this.incident(id);
  }

  addMessage(m) {
    const info = this.db.prepare(`INSERT INTO agent_messages (incident_id, sender, receiver, performative, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(m.incidentId, m.from, m.to, m.performative, JSON.stringify(m.payload), m.at);
    return { id: Number(info.lastInsertRowid), ...m };
  }
  messages(limit = 200) {
    return this.db.prepare('SELECT * FROM agent_messages ORDER BY id DESC LIMIT ?').all(limit).reverse().map(r => ({
      id: r.id, incidentId: r.incident_id, from: r.sender, to: r.receiver, performative: r.performative,
      payload: JSON.parse(r.payload_json), at: r.created_at
    }));
  }

  requestApproval(incidentId, now) {
    this.db.prepare("INSERT INTO approvals (incident_id, decision, requested_at) VALUES (?, 'pending', ?)").run(incidentId, now);
  }
  // true hanya untuk keputusan pertama; klik kedua tidak berpengaruh.
  decideApproval(incidentId, decision, by, now, real) {
    return this.db.prepare(`UPDATE approvals SET decision = ?, decided_by = ?, decided_at = ?, real = ?
      WHERE incident_id = ? AND decision = 'pending'`).run(decision, by, now, real ? 1 : 0, incidentId).changes === 1;
  }
  approval(incidentId) { return this.db.prepare('SELECT * FROM approvals WHERE incident_id = ?').get(incidentId); }

  saveTelegramMessage(incidentId, chatId, messageId, state) {
    this.db.prepare(`INSERT INTO telegram_messages (incident_id, chat_id, message_id, state) VALUES (?, ?, ?, ?)
      ON CONFLICT(incident_id, chat_id) DO UPDATE SET message_id = excluded.message_id, state = excluded.state`).run(incidentId, chatId, messageId, state);
  }
  activeTelegramMessages() {
    return this.db.prepare(`SELECT * FROM telegram_messages WHERE state NOT IN (${CLOSED_SQL})`).all();
  }

  addBillingSnapshot({ projectId, provider, costValue, capturedAt }) {
    const info = this.db.prepare(
      'INSERT INTO billing_snapshots (project_id, provider, cost_value, captured_at) VALUES (?, ?, ?, ?)'
    ).run(projectId, provider, costValue, capturedAt);
    return {
      id: Number(info.lastInsertRowid),
      project_id: projectId,
      provider,
      cost_value: costValue,
      captured_at: capturedAt,
    };
  }
  billingSnapshots(projectId) {
    return this.db.prepare(
      'SELECT id, project_id, provider, cost_value, captured_at FROM billing_snapshots WHERE project_id = ? ORDER BY captured_at ASC, id ASC'
    ).all(projectId);
  }
  latestBillingAlert(projectId) {
    const row = this.db.prepare(`
      SELECT MAX(CAST(json_extract(payload_json, '$.snapshotId') AS INTEGER)) AS snapshotId
      FROM agent_messages
      WHERE sender = 'billing'
        AND performative = 'ALERT'
        AND json_extract(payload_json, '$.projectId') = ?
    `).get(projectId);
    return row?.snapshotId ?? null;
  }
  openCloudCostParent(projectId) {
    return this.db.prepare(`SELECT * FROM incidents
      WHERE project_id = ? AND kind = 'cloud_cost' AND parent_id IS NULL
      AND status NOT IN (${CLOUD_CLOSED_SQL}) LIMIT 1`).get(projectId);
  }
  openChildForInstance(projectId, instanceId) {
    const prefix = `instance:${instanceId} |`;
    return this.db.prepare(`SELECT * FROM incidents
      WHERE project_id = ? AND kind = 'cloud_cost' AND substr(note, 1, ?) = ?
      AND status NOT IN (${CLOUD_CLOSED_SQL}) LIMIT 1`).get(projectId, prefix.length, prefix);
  }

  // Access key AWS bocor yang penanganannya sudah lewat, satu baris (terbaru) per key.
  // 'gagal' dan yang masih berjalan belum diperiksa; 'ditolak' berarti manusia memilih menanganinya sendiri.
  handledAwsLeaks() {
    return this.db.prepare(`SELECT * FROM incidents WHERE id IN (SELECT MAX(id) FROM incidents
      WHERE rule = 'aws-access-key' AND kind IN ('leak', 'related')
      AND status IN ('simulasi_selesai', 'verifikasi', 'menunggu_merge', 'perlu_manual', 'menunggu_rotasi', 'selesai')
      GROUP BY project_id, fingerprint) ORDER BY id`).all();
  }
  latestCloudKeyIncident(projectId, fingerprint) {
    return this.db.prepare(`SELECT * FROM incidents WHERE project_id = ? AND kind = 'cloud_key' AND fingerprint = ?
      ORDER BY id DESC LIMIT 1`).get(projectId, fingerprint);
  }

  stats() {
    const row = this.db.prepare(`SELECT COUNT(*) AS total,
      SUM(status NOT IN (${CLOSED_SQL})) AS terbuka,
      SUM(status = 'menunggu_izin') AS menunggu,
      AVG(CASE WHEN parent_id IS NULL THEN created_at - received_at END) AS deteksi_ms,
      AVG(CASE WHEN needs_approval THEN approved_at - created_at END) AS izin_ms,
      AVG(CASE WHEN pr_url IS NOT NULL THEN finished_at - started_at END) AS eksekusi_ms,
      AVG(CASE WHEN pr_url IS NOT NULL AND parent_id IS NULL THEN finished_at - received_at END) AS push_ke_pr_ms FROM incidents`).get();
    row.pesan = this.db.prepare('SELECT COUNT(*) AS n FROM agent_messages').get().n;
    return row;
  }

  close() { this.db.close(); }
}

module.exports = { Repository };
