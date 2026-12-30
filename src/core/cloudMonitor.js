'use strict';

const DEFAULT_INTERVAL_MS = 60000;

// Menjalankan pemeriksaan cloud secara berkala. Siklus berikutnya baru dijadwalkan setelah siklus ini selesai,
// jadi emulator yang lambat tidak membuat dua siklus berjalan bersamaan.
class CloudMonitor {
  // tasks: { nama: async () => {} }. Setiap tugas dijaga sendiri: satu gagal, yang lain tetap berjalan.
  constructor({ tasks, intervalMs = DEFAULT_INTERVAL_MS, onLog = console.log }) {
    Object.assign(this, { tasks, intervalMs, onLog });
    this.lastErrors = new Map();
    this.timer = null;
    this.running = null;
    this.stopped = false;
  }

  start() {
    if (this.stopped || this.running || this.timer) return;
    this.tick();
  }

  tick() {
    this.timer = null;
    this.running = this.runOnce().finally(() => {
      this.running = null;
      if (!this.stopped) this.timer = setTimeout(() => this.tick(), this.intervalMs);
    });
  }

  async runOnce() {
    for (const [name, task] of Object.entries(this.tasks)) {
      if (this.stopped) return;
      try {
        await task();
        if (this.lastErrors.delete(name)) this.onLog(`Cloud, ${name}: pulih`);
      } catch (err) {
        // Pesan SDK bisa memuat access key ID, jadi hanya kodenya yang dicatat. Error yang sama tidak diulang tiap siklus.
        const text = err.code || err.name;
        if (this.lastErrors.get(name) !== text) this.onLog(`Cloud, ${name}: gagal (${text}); dicoba lagi tiap ${this.intervalMs} ms`);
        this.lastErrors.set(name, text);
      }
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}

module.exports = { CloudMonitor, DEFAULT_INTERVAL_MS };
