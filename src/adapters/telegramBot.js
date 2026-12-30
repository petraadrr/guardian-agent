const { Bot, GrammyError, InlineKeyboard } = require('grammy');

const RESULTS = ['menunggu_merge', 'perlu_manual', 'gagal', 'menunggu_rotasi']; // hasil aksi nyata, dikirim sebagai pesan baru agar berbunyi
const SHOWN = ['simulasi_selesai', 'ditolak', 'selesai', ...RESULTS];
const HEADLINE = { menunggu_merge: 'PR siap ditinjau', perlu_manual: 'perlu diperbaiki manual', gagal: 'aksi gagal',
  menunggu_rotasi: 'kode sudah bersih, sekarang rotasi key-nya' };
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const short = s => (s.length > 200 ? s.slice(0, 200) + '…' : s);
// siap, antre, dan proses terlihat sama bagi manusia: sudah disetujui dan sedang ditangani.
function stateOf(incident, real) {
  if (incident.status === 'menunggu_izin') return real ? 'menunggu_izin_nyata' : 'menunggu_izin';
  return SHOWN.includes(incident.status) ? incident.status : 'ditangani';
}

function render(incident, project, approval, real) {
  const by = approval?.decided_by ? ` oleh ${approval.decided_by}` : '';
  const approved = approval ? `disetujui${by}` : 'tanpa perlu izin';
  const isKey = incident.kind === 'cloud_key', isCloud = isKey || incident.kind === 'cloud_cost';
  const title = { menunggu_izin: 'menunggu izin', menunggu_izin_nyata: 'menunggu izin', ditangani: `${approved}, sedang ditangani`,
    simulasi_selesai: `${approved}, dry-run selesai`, ditolak: `ditolak${by}, tangani manual`,
    menunggu_merge: `${approved}, menunggu merge & rotasi`, perlu_manual: `${approved}, perlu diperbaiki manual`,
    gagal: `${approved}, aksi gagal`, menunggu_rotasi: 'kode sudah bersih, menunggu rotasi key',
    selesai: isKey ? 'selesai, access key sudah Inactive' : isCloud ? 'selesai, instance idle sudah ditangani' : 'selesai, key sudah dirotasi' }[stateOf(incident, real)];
  if (isCloud) {
    return [
      `Insiden #${incident.id}: ${title}`, '',
      `${incident.label} di ${project.repo_full_name} (${project.env}${project.shared ? ', shared' : ''})`,
      ...(incident.note ? [short(incident.note)] : []),
      ...(incident.status === 'menunggu_izin' ? ['', real
        ? isKey ? 'Jika disetujui, responder menonaktifkan access key ini di emulator cloud.' : 'Jika disetujui, responder membuat snapshot volume lalu menghentikan instance idle.'
        : 'Jika disetujui, insiden dilelang ke cloud responder. Aksi masih dry-run: ' + (isKey ? 'access key tidak diubah.' : 'tidak ada instance yang dihentikan.')] : []),
      ...(RESULTS.includes(incident.status) ? ['', ...resultLines(incident)] : [])
    ].join('\n');
  }
  return [
    `Insiden #${incident.id}: ${title}`, '',
    `${incident.label} di ${project.repo_full_name} (${project.env}${project.shared ? ', shared' : ''})`,
    `File: ${short(incident.file_path)}:${incident.line}`,
    `Nilai: ${incident.secret_masked}`,
    incident.parent_id ? `Prioritas ${incident.priority}, ditemukan saat verifikasi insiden #${incident.parent_id}`
      : `Commit: ${incident.commit_sha.slice(0, 7)} oleh ${short(incident.author)}`,
    ...(incident.status === 'menunggu_izin' ? ['', real
      ? 'Jika disetujui, responder membuat branch, Pull Request, dan Issue di repo ini.'
      : 'Jika disetujui, insiden dilelang ke responder. Aksi masih dry-run: tidak ada yang diubah di GitHub.'] : []),
    ...(RESULTS.includes(incident.status) ? ['', ...resultLines(incident)] : [])
  ].join('\n');
}

const who = ctx => `${ctx.from.first_name} (Telegram ${ctx.from.id})`;

function resultLines(incident) {
  if (incident.kind === 'cloud_cost' || incident.kind === 'cloud_key') {
    return [
      incident.note,
      incident.status === 'gagal' ? 'Dicoba lagi saat server dijalankan ulang.' : null,
    ].filter(Boolean);
  }
  return [incident.pr_url && `PR: ${incident.pr_url}`, incident.issue_url && `Issue: ${incident.issue_url}`, incident.note,
    incident.status === 'gagal' ? 'Dicoba lagi saat server dijalankan ulang.'
      : incident.status === 'menunggu_rotasi' ? 'Cabut key lama di layanan asalnya dan buat yang baru, lalu tekan tombol di bawah.'
      : 'Key lama tetap harus dirotasi.'].filter(Boolean);
}

function keyboard({ id, status }, real) {
  if (status === 'menunggu_rotasi') return new InlineKeyboard().text('🔑 Key sudah dirotasi', `rotasi:${id}`);
  if (status !== 'menunggu_izin') return undefined;
  const suffix = real ? ':nyata' : '';
  return new InlineKeyboard().text('✅ Setujui', `ya:${id}${suffix}`).text('❌ Tolak', `tidak:${id}${suffix}`);
}

// Pesan Telegram disamakan dengan isi database, sehingga restart atau gangguan jaringan tidak menghilangkan permintaan izin.
class TelegramBot {
  constructor({ token, adminIds, apiRoot, retryMs = 30000 }, { repo, coordinator, onError = console.error }) {
    Object.assign(this, { adminIds, repo, coordinator, onError, retryMs });
    this.bot = new Bot(token, { client: { timeoutSeconds: 45, ...(apiRoot && { apiRoot }) } });
    this.bot.command('start', ctx => ctx.reply(adminIds.includes(ctx.from.id)
      ? 'Anda terdaftar. Permintaan izin akan dikirim ke sini.'
      : `ID Anda: ${ctx.from.id}. Belum terdaftar; minta pengelola menambahkannya ke TELEGRAM_ADMIN_USER_IDS.`));
    this.bot.callbackQuery(/^(ya|tidak):(\d+)(:nyata)?$/, ctx => this.onDecision(ctx));
    this.bot.callbackQuery(/^rotasi:(\d+)$/, ctx => this.onRotation(ctx));
    this.bot.catch(err => this.report('Telegram', err.error));
    this.onIncident = () => this.sync();
    this.running = null;
  }

  start() {
    this.coordinator.on('incident', this.onIncident);
    this.sync();
    this.polling = this.bot.start({ allowed_updates: ['message', 'callback_query'] }).catch(err => {
      if (this.stopped) return;
      this.report(err.error_code === 409 ? 'Bot ini sedang dipakai server lain, jadi tombol tidak berfungsi di sini' : 'Telegram berhenti', err);
    });
  }

  report(context, err) {
    // Error jaringan grammy bisa memuat URL berisi token, jadi hanya deskripsi API yang dicatat.
    const text = `${context}: ${err instanceof GrammyError ? err.description : err.name}`;
    if (text !== this.lastError) this.onError(text);
    this.lastError = text;
  }

  async isAdmin(ctx) {
    if (this.adminIds.includes(ctx.from.id)) return true;
    await ctx.answerCallbackQuery({ text: 'Anda tidak terdaftar sebagai pemberi izin.', show_alert: true });
    return false;
  }

  async onRotation(ctx) {
    if (!await this.isAdmin(ctx)) return;
    const ok = this.coordinator.confirmRotation(Number(ctx.match[1]), who(ctx));
    await ctx.answerCallbackQuery({ text: ok ? 'Insiden selesai' : 'Insiden ini tidak sedang menunggu rotasi.' });
  }

  async onDecision(ctx) {
    if (!await this.isAdmin(ctx)) return;
    const id = Number(ctx.match[2]), approved = ctx.match[1] === 'ya', real = Boolean(ctx.match[3]);
    const incident = this.repo.incident(id);
    // Tombol lama yang menjanjikan dry-run tidak boleh menyetujui aksi nyata.
    if (incident && real !== this.coordinator.canActForReal(incident)) {
      this.sync();
      return ctx.answerCallbackQuery({ text: 'Mode aksi sudah berubah. Baca ulang pesannya, lalu tekan lagi.', show_alert: true });
    }
    const ok = this.coordinator.decide(id, approved, who(ctx), { real });
    await ctx.answerCallbackQuery({ text: ok ? (approved ? 'Disetujui' : 'Ditolak') : 'Insiden ini sudah diputuskan.' });
  }

  sync() {
    this.again = true;
    this.running ??= this.syncLoop().finally(() => {
      this.running = null;
      if (this.again && !this.stopped) this.sync(); // perubahan yang datang tepat saat loop selesai
    });
  }

  async syncLoop() {
    while (this.again && !this.stopped) {
      this.again = false;
      clearTimeout(this.retryTimer);
      let wait = 0;
      for (const job of this.jobs()) {
        if (this.stopped) return;
        try { await job(); this.lastError = null; } catch (err) {
          this.report('Gagal mengirim ke Telegram, akan dicoba lagi', err);
          wait = Math.max(wait, this.retryMs, (err.parameters?.retry_after || 0) * 1000);
        }
      }
      if (wait && !this.stopped) this.retryTimer = setTimeout(() => this.sync(), wait);
    }
  }

  jobs() {
    const sent = this.repo.activeTelegramMessages();
    const known = new Set(sent.map(m => `${m.incident_id}:${m.chat_id}`));
    const jobs = [];
    for (const { id } of this.repo.incidentsByStatus('menunggu_izin')) {
      for (const chat of this.adminIds) if (!known.has(`${id}:${chat}`)) jobs.push(() => this.sendRequest(id, chat));
    }
    for (const m of sent) if (this.state(this.repo.incident(m.incident_id)) !== m.state) jobs.push(() => this.updateMessage(m));
    // Proyek tanpa gerbang izin belum punya pesan, tetapi hasilnya tetap dilaporkan.
    for (const status of RESULTS) for (const { id } of this.repo.incidentsByStatus(status)) {
      for (const chat of this.adminIds) if (!known.has(`${id}:${chat}`)) jobs.push(() => this.sendResult(id, chat));
    }
    return jobs;
  }

  keyboard(incident) { return keyboard(incident, this.coordinator.canActForReal(incident)); }
  state(incident) { return stateOf(incident, this.coordinator.canActForReal(incident)); }
  text(incident) {
    return render(incident, this.repo.project(incident.project_id), this.repo.approval(incident.id), this.coordinator.canActForReal(incident));
  }

  async sendRequest(id, chat) {
    const incident = this.repo.incident(id);
    if (incident.status !== 'menunggu_izin') return;
    const message = await this.bot.api.sendMessage(chat, this.text(incident), {
      ...NO_PREVIEW, reply_markup: this.keyboard(incident) });
    this.repo.saveTelegramMessage(id, chat, message.message_id, this.state(incident));
    this.again = true; // keputusan bisa masuk saat pesan sedang dikirim
  }

  async sendResult(id, chat) {
    const incident = this.repo.incident(id);
    const message = await this.bot.api.sendMessage(chat, this.text(incident), { ...NO_PREVIEW, reply_markup: this.keyboard(incident) });
    this.repo.saveTelegramMessage(id, chat, message.message_id, this.state(incident));
  }

  async updateMessage(m) {
    const incident = this.repo.incident(m.incident_id);
    let latest = m.message_id; // pembaruan berikutnya berlaku untuk pesan terbaru
    if (RESULTS.includes(incident.status)) {
      const message = await this.bot.api.sendMessage(m.chat_id, [`Insiden #${incident.id}: ${HEADLINE[incident.status]}`,
        ...resultLines(incident)].join('\n'), { ...NO_PREVIEW, reply_markup: this.keyboard(incident),
        reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } });
      latest = message.message_id;
    }
    try {
      await this.bot.api.editMessageText(m.chat_id, m.message_id, this.text(incident), {
        ...NO_PREVIEW, ...(latest === m.message_id && { reply_markup: this.keyboard(incident) }) });
    } catch (err) {
      if (err.error_code !== 400) throw err; // 400: pesan sudah dihapus atau isinya sudah sama
    }
    this.repo.saveTelegramMessage(m.incident_id, m.chat_id, latest, this.state(incident));
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.coordinator.off('incident', this.onIncident);
    if (this.bot.isRunning()) await this.bot.stop().catch(() => {});
    await this.running;
  }
}

module.exports = { TelegramBot, render, resultLines };
