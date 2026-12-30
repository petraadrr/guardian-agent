const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { createCloudApi } = require('./adapters/cloudApi');
const { DEFAULT_INTERVAL_MS } = require('./core/cloudMonitor');
const { loadBillingConfig } = require('./agents/billingAgent');

const ROOT = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });

function number(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} harus bilangan bulat >= ${min}, bukan "${raw}"`);
  return n;
}

// Kunci fingerprint dibuat sekali per mesin dan tidak pernah masuk Git.
function loadFingerprintKey(dataDir) {
  const file = path.join(dataDir, 'fingerprint.key');
  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
}

const PROJECTS = [
  { id: 'web-toko', repo: 'demo/web-toko', env: 'prod', shared: 1 },
  { id: 'chatbot-kampus', repo: 'demo/chatbot-kampus', env: 'dev', shared: 1 },
  { id: 'ml-training', repo: 'demo/ml-training', env: 'dev', shared: 0 },
  { id: 'api-tugas-akhir', repo: 'demo/api-tugas-akhir', env: 'dev', shared: 0 }
];

// Keahlian > 1 berarti lebih cepat dari rata-rata, sama seperti di simulasi/sim.js.
const RESPONDERS = [
  { id: 'R1', skill: { secret: 1.4, cloud: 0.7 } },
  { id: 'R2', skill: { secret: 1.1, cloud: 0.9 } },
  { id: 'R3', skill: { secret: 0.9, cloud: 1.2 } },
  { id: 'R4', skill: { secret: 0.7, cloud: 1.5 } }
];

// null jika belum diisi. Pengisian sebagian dianggap kesalahan agar tidak gagal diam-diam.
function loadGitHub() {
  const names = ['GITHUB_REPO', 'GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET'];
  const [repo, token, secret] = names.map(n => (process.env[n] || '').trim());
  if (!repo && !token) return null;
  const missing = names.filter(n => !(process.env[n] || '').trim());
  if (missing.length) throw new Error(`Lengkapi ${missing.join(', ')} di .env`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GITHUB_REPO harus berformat pemilik/nama-repo');
  const env = process.env.GITHUB_PROJECT_ENV || 'prod';
  if (!['dev', 'prod'].includes(env)) throw new Error('GITHUB_PROJECT_ENV harus dev atau prod');
  return { repo, token, secret, port: number('WEBHOOK_PORT', 3001, 1), project: { id: repo, repo, env, shared: 0 } };
}

// null jika token kosong. Daftar ID boleh kosong: bot tetap menjawab /start dengan ID pengirim.
function loadTelegram() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return null;
  const ids = (process.env.TELEGRAM_ADMIN_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!ids.every(s => /^\d+$/.test(s))) throw new Error('TELEGRAM_ADMIN_USER_IDS harus berisi user ID angka, dipisahkan koma');
  return { token, adminIds: ids.map(Number) };
}

// null jika CLOUD_ENDPOINT kosong. createCloudApi menolak alamat selain localhost, jadi AWS sungguhan tidak bisa dipakai.
function loadCloud() {
  const endpoint = (process.env.CLOUD_ENDPOINT || '').trim();
  return endpoint ? createCloudApi({ endpoint }) : null;
}

// Aksi nyata butuh repo sandbox dan pemberi izin di Telegram; tanpa keduanya server menolak jalan.
function loadDryRun(github, telegram) {
  const raw = (process.env.DRY_RUN || 'true').trim().toLowerCase();
  if (!['true', 'false'].includes(raw)) throw new Error('DRY_RUN harus true atau false');
  if (raw === 'true') return true;
  if (!github) throw new Error('DRY_RUN=false butuh GITHUB_REPO dan GITHUB_TOKEN');
  if (!telegram?.adminIds.length) throw new Error('DRY_RUN=false butuh TELEGRAM_BOT_TOKEN dan TELEGRAM_ADMIN_USER_IDS');
  return false;
}

function load() {
  const dataDir = path.join(ROOT, 'data');
  const github = loadGitHub();
  const telegram = loadTelegram();
  return {
    demo: process.argv.includes('--demo'),
    port: number('PORT', 3000, 1),
    maxQueue: number('MAX_QUEUE', 1, 0),
    workUnitMs: number('WORK_UNIT_MS', 1500, 1),
    dbFile: path.join(dataDir, 'guardian.db'),
    fingerprintKey: loadFingerprintKey(dataDir),
    github,
    telegram,
    cloud: loadCloud(),
    billing: loadBillingConfig(),
    billingIntervalMs: number('BILLING_INTERVAL_MS', DEFAULT_INTERVAL_MS, 1000),
    dryRun: loadDryRun(github, telegram),
    projects: github ? [...PROJECTS, github.project] : PROJECTS,
    responders: RESPONDERS
  };
}

module.exports = { load, loadCloud, PROJECTS, RESPONDERS };
