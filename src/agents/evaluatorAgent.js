const { scanFiles } = require('./scannerAgent');
const { fixBranch } = require('./secretResponder');
const { listKeys } = require('./keyResponder');
const { wholeFilePatch } = require('../core/diff');

const MAX_DEPTH = 2;       // re-plan paling banyak dua kali berturut-turut
const MAX_RELATED = 5;     // insiden lanjutan per verifikasi, agar Telegram tidak kebanjiran
const MAX_FILES = 1000;
const MAX_BYTES = 1024 * 1024;
const PARALLEL = 8;

const list = findings => findings.slice(0, 3).map(f => f.path).join(', ') + (findings.length > 3 ? ', …' : '');

// Hanya membaca GitHub. Keadaan diperiksa ulang berkala, jadi tetap benar walau webhook atau server sempat mati.
class EvaluatorAgent {
  constructor({ github, repo, coordinator, key, projectId, intervalMs = 60000, onError = console.error }) {
    Object.assign(this, { github, repo, coordinator, key, projectId, intervalMs, onError });
    this.cache = new Map(); // sha blob -> temuan; isi blob tidak pernah berubah
    this.running = null;
    this.stopped = false;
  }

  start() {
    this.coordinator.evaluator = this;
    this.wake();
  }

  wake() {
    if (this.stopped) return;
    this.again = true;
    clearTimeout(this.timer);
    this.running ??= this.loop().finally(() => {
      this.running = null;
      if (!this.stopped) this.timer = setTimeout(() => this.wake(), this.intervalMs);
    });
  }

  async loop() {
    while (this.again && !this.stopped) {
      this.again = false;
      this.snapshots = new Map();
      for (const i of this.pending(['verifikasi', 'menunggu_merge']).filter(i => !i.verified_at)) await this.guard(i, () => this.evaluate(i));
      for (const i of this.pending(['menunggu_merge'])) await this.guard(i, () => this.checkMerge(i));
      for (const i of this.pending(['perlu_manual'])) await this.guard(i, () => this.checkManualFix(i));
    }
  }

  pending(statuses) { return statuses.flatMap(s => this.repo.incidentsByStatus(s)).filter(i => i.project_id === this.projectId); }

  async guard(incident, fn) {
    if (this.stopped) return;
    try { await fn(); } catch (err) {
      this.onError(`Evaluator, insiden #${incident.id}: ${err.message} (${err.status || err.name}); dicoba lagi nanti`);
    }
  }

  get repoName() { return this.repo.project(this.projectId).repo_full_name; }
  snapshot(branch) {
    if (!this.snapshots.has(branch)) this.snapshots.set(branch, this.github.snapshot(this.repoName, branch));
    return this.snapshots.get(branch);
  }

  // Semua temuan di satu file, atau null jika file tidak bisa dipindai.
  async scanEntry(path, entry) {
    if (!this.cache.has(entry.sha)) {
      const text = await this.github.readText(this.repoName, entry);
      this.cache.set(entry.sha, text === null ? null : scanFiles([{ filename: path, patch: wholeFilePatch(text) }], this.key));
    }
    return this.cache.get(entry.sha)?.map(f => ({ ...f, path })) ?? null;
  }

  async scanTree(snapshot) {
    const files = [...snapshot.entries].filter(([, e]) => e.type === 'blob');
    const eligible = files.filter(([, e]) => (e.size ?? 0) <= MAX_BYTES).slice(0, MAX_FILES);
    const found = [];
    for (let n = 0; n < eligible.length && !this.stopped; n += PARALLEL) {
      const part = await Promise.all(eligible.slice(n, n + PARALLEL).map(([path, entry]) => this.scanEntry(path, entry)));
      found.push(...part.filter(Boolean).flat());
    }
    return { found, skipped: files.length - eligible.length };
  }

  async evaluate(incident) {
    const snapshot = await this.snapshot(fixBranch(incident));
    if (!snapshot) {
      return this.coordinator.verified(incident.id, { note: 'Branch PR sudah tidak ada, jadi tidak bisa dipindai ulang.' });
    }
    const { found, skipped } = await this.scanTree(snapshot);
    if (this.stopped) return;
    const own = found.some(f => f.fingerprint === incident.fingerprint && f.path === incident.file_path);
    const rest = found.filter(f => !(f.fingerprint === incident.fingerprint && f.path === incident.file_path)
      && !this.repo.isHandled(incident.project_id, f.fingerprint, f.path, incident.branch));

    const canReplan = incident.depth < MAX_DEPTH;
    const related = canReplan ? rest.slice(0, MAX_RELATED) : [], left = rest.slice(related.length);
    const notes = [];
    if (own) notes.push('Secret ini masih ada di branch PR.');
    if (left.length) notes.push(`Perlu ditangani manual, ${canReplan ? 'terlalu banyak temuan sekaligus' : 'batas re-plan tercapai'}: ${left.length} secret lain di ${list(left)}.`);
    if (skipped) notes.push(`${skipped} file tidak dipindai karena terlalu besar atau terlalu banyak.`);
    this.coordinator.verified(incident.id, { clean: !found.length, own, related, commit: snapshot.sha, note: notes.join(' ') || null });
  }

  // true jika nilai insiden ini masih ada di file dan branch asalnya.
  async stillExposed(incident) {
    const snapshot = await this.snapshot(incident.branch), entry = snapshot?.entries.get(incident.file_path);
    if (!entry) return false;
    const found = await this.scanEntry(incident.file_path, entry);
    return found === null || found.some(f => f.fingerprint === incident.fingerprint);
  }

  async checkMerge(incident) {
    const pull = await this.github.getPull(this.repoName, Number(/\/pull\/(\d+)$/.exec(incident.pr_url)[1]));
    this.snapshots.delete(incident.branch); // isi branch harus dibaca setelah status merge diketahui
    if (!pull.merged) {
      if (pull.state === 'closed') this.coordinator.needsManual(incident.id, 'PR ditutup tanpa merge.');
    } else if (await this.stillExposed(incident)) {
      this.coordinator.needsManual(incident.id, 'PR sudah di-merge, tetapi secret masih ada di file ini.');
    } else this.coordinator.cleaned(incident.id, { merged: true });
  }

  async checkManualFix(incident) {
    if (!await this.stillExposed(incident)) this.coordinator.cleaned(incident.id, { merged: false });
  }

  // Terpisah dari loop GitHub: dipanggil CloudMonitor, dan berlaku untuk semua proyek.
  // Key yang tidak ada di emulator dilewati, karena statusnya tidak bisa dipastikan.
  async checkCloudKeys(cloud) {
    const leaks = this.repo.handledAwsLeaks();
    if (!leaks.length) return;
    const keys = await listKeys(cloud, this.key);
    for (const leak of leaks) {
      const found = keys.get(leak.fingerprint);
      if (found && found.status !== 'Inactive') this.coordinator.keyStillActive(leak, found.userName);
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}

module.exports = { EvaluatorAgent };
