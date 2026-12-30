'use strict';

const { fingerprint, maskSecret } = require('../core/masking');

// Database hanya menyimpan fingerprint, jadi key bocor dikenali dengan menghitung fingerprint setiap key di emulator.
// Nilai asli key hanya ada di memori dan tidak boleh ikut ke log, catatan insiden, atau pesan error.
async function listKeys(cloud, key) {
  const found = new Map();
  for (const userName of await cloud.listUsers()) {
    for (const k of await cloud.listAccessKeys(userName)) {
      found.set(fingerprint(k.accessKeyId, key), { userName, accessKeyId: k.accessKeyId, status: k.status, masked: maskSecret(k.accessKeyId) });
    }
  }
  return found;
}

// Selalu mengembalikan perubahan status insiden; tidak pernah melempar error.
async function runKeyResponse({ cloud, incident, key, dryRun = true }) {
  const dry_run = dryRun ? 1 : 0;
  try {
    const target = (await listKeys(cloud, key)).get(incident.fingerprint);
    if (!target) return { status: 'gagal', dry_run, note: `Access key ${incident.secret_masked} tidak ditemukan di emulator` };
    const name = `access key ${target.masked} milik ${target.userName}`;
    if (dryRun) return { status: 'simulasi_selesai', dry_run, note: `Dry-run: akan menonaktifkan ${name}` };
    if (target.status !== 'Inactive') await cloud.deactivateAccessKey(target.userName, target.accessKeyId);
    // Hasil dibaca ulang dari emulator, bukan diasumsikan dari panggilan yang berhasil.
    const after = (await cloud.listAccessKeys(target.userName)).find(k => k.accessKeyId === target.accessKeyId);
    if (after?.status !== 'Inactive') return { status: 'gagal', dry_run, note: `Status ${name} masih ${after?.status ?? 'tidak diketahui'}` };
    return { status: 'selesai', dry_run, note: `Terverifikasi Inactive: ${name}` };
  } catch (err) {
    return { status: 'gagal', dry_run, note: `Cloud: gagal menangani access key ${incident.secret_masked} (${err.code || err.name})` };
  }
}

module.exports = { listKeys, runKeyResponse };
