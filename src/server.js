const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { Repository } = require('./db/repository');
const { CoordinatorAgent } = require('./agents/coordinatorAgent');
const { SCENARIOS } = require('./demo/generator');
const { EvaluatorAgent } = require('./agents/evaluatorAgent');
const { SecretResponder } = require('./agents/secretResponder');
const billingAgent = require('./agents/billingAgent');
const { CloudMonitor } = require('./core/cloudMonitor');
const { PushQueue } = require('./core/pushQueue');
const { GitHubApi } = require('./adapters/githubApi');
const { TelegramBot } = require('./adapters/telegramBot');
const { createWebhookApp, errorHandler } = require('./adapters/githubWebhook');

function createApp(config) {
  const repo = new Repository(config.dbFile, config.projects);
  const github = config.github ? new GitHubApi(config.github) : null;
  // Aksi nyata hanya jika dimatikan secara tegas (DRY_RUN=false), dan hanya untuk repo di GITHUB_REPO.
  const actions = config.dryRun === false && github ? new SecretResponder({ github, repo, key: config.fingerprintKey, projectId: config.github.project.id, ...config.actionOptions }) : null;
  const cloudActions = config.cloud ? { cloud: config.cloud, dryRun: config.dryRun, onLog: config.onLog } : null;
  const coordinator = new CoordinatorAgent(repo, config, actions, cloudActions);
  const app = express();
  const server = http.createServer(app);
  app.disable('x-powered-by');

  // Dashboard hanya untuk mesin ini. Cek Host dan Origin menahan situs lain di browser yang sama.
  const isLocal = host => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host || '');
  const sameOrigin = req => !req.headers.origin || req.headers.origin === `http://${req.headers.host}`;
  app.use((req, res, next) => (isLocal(req.headers.host) && sameOrigin(req) ? next() : res.status(403).json({ error: 'Akses ditolak' })));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use('/simulasi', express.static(path.join(__dirname, '..', 'simulasi')));

  // Begitu ada pemberi izin di Telegram, izin untuk repo GitHub sungguhan tidak bisa diberikan dari dashboard.
  const telegramOnly = config.telegram?.adminIds.length && config.github ? config.github.project.id : null;

  if (config.demo) {
    app.use('/demo', express.json());
    app.post('/demo/run/:scenario', (req, res) => {
      if (!Object.hasOwn(SCENARIOS, req.params.scenario)) return res.status(404).json({ error: 'Skenario tidak dikenal' });
      res.json(SCENARIOS[req.params.scenario]().map(p => coordinator.handlePush(p)));
    });
    app.post('/demo/decide/:id', (req, res) => {
      if (typeof req.body?.approved !== 'boolean') return res.status(400).json({ error: 'approved harus true atau false' });
      if (telegramOnly && repo.incident(Number(req.params.id))?.project_id === telegramOnly) {
        return res.status(403).json({ error: 'Izin untuk repo ini hanya lewat Telegram' });
      }
      if (!coordinator.decide(Number(req.params.id), req.body.approved, 'dashboard-demo')) {
        return res.status(409).json({ error: 'Insiden ini tidak sedang menunggu izin' });
      }
      res.json({ ok: true });
    });
  }

  app.use(errorHandler);

  const wss = new WebSocketServer({ server, path: '/live', verifyClient: ({ req }) => isLocal(req.headers.host) && sameOrigin(req) });
  const broadcast = (type, data) => {
    const text = JSON.stringify({ type, data });
    for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(text);
  };
  for (const type of ['message', 'incident', 'responders', 'commit']) coordinator.on(type, data => broadcast(type, data));
  let statsTimer = null; // satu pembaruan statistik per rentetan event
  coordinator.on('message', () => {
    statsTimer ??= setTimeout(() => { statsTimer = null; broadcast('stats', repo.stats()); }, 100);
  });
  wss.on('connection', ws => ws.send(JSON.stringify({ type: 'snapshot', data: {
    demo: config.demo, telegramOnly, dryRun: actions === null, now: Date.now(), projects: repo.projects(), responders: coordinator.views(),
    incidents: repo.incidents(), messages: repo.messages(), stats: repo.stats()
  } })));

  let queue = null, webhookServer = null, evaluator = null;
  if (config.github) {
    // Verifikasi hanya membaca, jadi tetap berjalan saat DRY_RUN=true untuk PR yang sudah ada.
    evaluator = new EvaluatorAgent({ github, repo, coordinator, key: config.fingerprintKey, projectId: config.github.project.id, ...config.evaluatorOptions });
    queue = new PushQueue({ repo, coordinator, github, onDone: () => evaluator.wake(), ...config.queueOptions });
    webhookServer = http.createServer(createWebhookApp({ ...config.github, onPush: (id, job) => queue.add(id, job) }));
  }

  // Tanpa config.cloud tidak ada penjadwal sama sekali.
  let cloudMonitor = null;
  if (config.cloud) {
    const onLog = config.onLog || console.log;
    const keyChecker = evaluator ?? new EvaluatorAgent({ repo, coordinator, key: config.fingerprintKey });
    cloudMonitor = new CloudMonitor({ intervalMs: config.billingIntervalMs, onLog, tasks: {
      billing: () => billingAgent.runOnce({ cloud: config.cloud, repo, sendMessage: coordinator.billingSender(onLog),
        config: config.billing ?? billingAgent.loadBillingConfig(), now: Date.now(),
        onLog: r => { if (r.decision === 'alert') onLog(`Cloud, billing: ALERT ${r.project}, ${r.instanceCount} instance, biaya ${r.costValue}/jam`); } }),
      'access key': () => keyChecker.checkCloudKeys(config.cloud)
    } });
  }

  const telegram = config.telegram ? new TelegramBot(config.telegram, { repo, coordinator, ...config.telegramOptions }) : null;

  async function close() {
    if (webhookServer?.listening) await new Promise(done => { webhookServer.close(done); webhookServer.closeAllConnections(); });
    await cloudMonitor?.stop();
    await queue?.stop();
    await coordinator.stop();
    await evaluator?.stop();
    await telegram?.stop();
    clearTimeout(statsTimer);
    for (const c of wss.clients) c.terminate();
    wss.close();
    if (server.listening) await new Promise(done => { server.close(done); server.closeAllConnections(); });
    repo.close();
  }
  return { server, webhookServer, queue, evaluator, cloudMonitor, telegram, coordinator, repo, close };
}

if (require.main === module) {
  const config = require('./config').load();
  const guardian = createApp(config);
  const fail = (name, port) => err => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} sudah dipakai. Ubah ${name} di .env.` : err);
    process.exit(1);
  };
  guardian.server.on('error', fail('PORT', config.port));
  guardian.webhookServer?.on('error', fail('WEBHOOK_PORT', config.github.port));
  guardian.server.listen(config.port, '127.0.0.1', () => {
    guardian.coordinator.resume();
    console.log(`Dashboard: http://localhost:${config.port} (${config.demo ? 'mode demo' : 'mode biasa'})`);
    guardian.telegram?.start();
    guardian.cloudMonitor?.start();
    console.log(config.cloud ? `Cloud: memantau emulator ${config.cloud.endpoint} tiap ${config.billingIntervalMs} ms` : 'Cloud mati: CLOUD_ENDPOINT belum diisi di .env');
    console.log(config.dryRun ? 'Aksi: dry-run, tidak ada yang diubah di GitHub' : `Aksi: NYATA, PR dan Issue dibuat di ${config.github.repo}`);
    if (!config.telegram) console.log('Telegram mati: TELEGRAM_BOT_TOKEN belum diisi di .env');
    else if (!config.telegram.adminIds.length) console.log('Telegram: belum ada pemberi izin. Kirim /start ke bot, lalu isi ID-nya di TELEGRAM_ADMIN_USER_IDS');
    else console.log(`Telegram: izin dikirim ke ${config.telegram.adminIds.length} orang`);
    if (!config.github) console.log('Webhook GitHub mati: GITHUB_REPO dan GITHUB_TOKEN belum diisi di .env');
  });
  guardian.webhookServer?.listen(config.github.port, '127.0.0.1', () => {
    guardian.queue.resume();
    guardian.evaluator.start();
    console.log(`Webhook: http://localhost:${config.github.port}/webhook/github untuk ${config.github.repo} (${config.github.project.env})`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => guardian.close().then(() => process.exit(0)));
}

module.exports = { createApp };
