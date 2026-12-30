const $ = id => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = { ALERT: '#d6336c', REQUEST: '#0b7d72', AGREE: '#20c997', CFP: '#4c6ef5', PROPOSE: '#7a8bb8', REFUSE: '#868e96',
  ACCEPT: '#e8590c', REJECT: '#adb5bd', INFORM: '#2b8a3e', FAILURE: '#e03131' };
const STATUS = { menunggu_izin: 'menunggu izin', siap: 'siap dilelang', antre: 'antre', proses: 'dikerjakan',
  simulasi_selesai: 'dry-run selesai', ditolak: 'ditolak, manual',
  verifikasi: 'diverifikasi', menunggu_rotasi: 'menunggu rotasi', selesai: 'selesai', menunggu_merge: 'menunggu merge', perlu_manual: 'perlu manual', gagal: 'aksi gagal' };
const MAX_ROWS = 200;
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

let state = null, clockSkew = 0, dots = [], commits = [], dirty = false;

$('legend').innerHTML = Object.entries(COLORS).map(([k, c]) => `<span style="--c:${c}">${k}</span>`).join('');

// ---------- Koneksi ----------
function connect() {
  const ws = new WebSocket(`ws://${location.host}/live`);
  ws.onmessage = e => { const { type, data } = JSON.parse(e.data); HANDLERS[type](data); schedule(); };
  ws.onopen = () => { $('conn').textContent = 'tersambung'; $('conn').classList.add('on'); };
  ws.onclose = () => {
    $('conn').textContent = 'terputus, mencoba lagi…'; $('conn').classList.remove('on');
    setTimeout(connect, 1500);
  };
}
const HANDLERS = {
  snapshot(d) {
    state = { ...d, incidents: new Map(d.incidents.map(i => [i.id, i])), messages: d.messages };
    clockSkew = Date.now() - d.now;
    dots.forEach(x => x.el.remove()); dots = [];
    $('demoBar').hidden = !d.demo;
    $('mode').textContent = d.dryRun ? 'Aksi responder masih dry-run: tidak ada yang diubah di GitHub.' : 'Untuk repo GitHub, responder membuat PR dan Issue sungguhan. Proyek demo tetap dry-run.';
    $('resps').innerHTML = d.responders.map(r => `<div class="node resp" id="n-${r.id}"></div>`).join('');
    layout();
  },
  message(m) {
    state.messages.push(m);
    if (state.messages.length > MAX_ROWS) state.messages.shift();
    flyDot(m);
  },
  incident(i) { state.incidents.set(i.id, i); },
  responders(r) { state.responders = r; },
  stats(s) { state.stats = s; },
  commit(c) { commits.unshift(c); commits.length = Math.min(commits.length, 5); }
};
// Satu render per frame walau banyak event datang bersamaan.
function schedule() { if (!dirty) { dirty = true; requestAnimationFrame(() => { dirty = false; render(); }); } }

// ---------- Diagram ----------
function layout() {
  const narrow = $('stage').clientWidth < 560, n = state.responders.length;
  state.responders.forEach((r, i) => { $('n-' + r.id).style.top = (narrow ? 50 + i * 12.3 : 3 + i * (95 / n)) + '%'; });
  $('wires').innerHTML = ['scanner', 'human', 'evaluator', ...state.responders.map(r => r.id)].map(id => {
    const [x1, y1] = center(id), [x2, y2] = center('coordinator');
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="currentColor" stroke-opacity=".2" stroke-width="2"/>`;
  }).join('');
}
function center(id) {
  const el = $('n-' + id);
  return [el.offsetLeft + el.offsetWidth / 2, el.offsetTop + el.offsetHeight / 2];
}
function flyDot(m) {
  // Billing tidak punya kotak di diagram; tanpa pemeriksaan ini animasi berhenti total.
  if (!$('n-' + m.from) || !$('n-' + m.to)) return;
  if (calm || document.hidden || dots.length > 150) return;
  const el = document.createElementNS(NS, 'circle');
  el.setAttribute('r', 5.5); el.setAttribute('fill', COLORS[m.performative]); el.setAttribute('opacity', 0);
  $('dots').appendChild(el);
  const delay = { PROPOSE: 350, REFUSE: 350, ACCEPT: 800, REJECT: 800 }[m.performative] || 0;
  dots.push({ el, from: m.from, to: m.to, t0: performance.now() + delay });
}
function animate(now) {
  dots = dots.filter(d => {
    const p = (now - d.t0) / 650;
    if (p >= 1) { d.el.remove(); return false; }
    if (p >= 0) {
      const a = center(d.from), b = center(d.to);
      d.el.setAttribute('cx', a[0] + (b[0] - a[0]) * p); d.el.setAttribute('cy', a[1] + (b[1] - a[1]) * p); d.el.setAttribute('opacity', 1);
    }
    return true;
  });
  if (state) for (const r of state.responders) {
    const bar = document.querySelector(`#n-${r.id} .prog i`);
    if (!bar) continue;
    const c = r.current, t = Date.now() - clockSkew;
    bar.style.width = c ? Math.min(100, Math.max(0, (t - c.startedAt) / (c.endsAt - c.startedAt) * 100)) + '%' : '0';
  }
  requestAnimationFrame(animate);
}

// ---------- Panel ----------
const secs = ms => ms == null ? '–' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} dtk`;
const time = t => new Date(t).toLocaleTimeString('id-ID');

function render() {
  const s = state.stats, incidents = [...state.incidents.values()].sort((a, b) => (b.status === 'menunggu_izin') - (a.status === 'menunggu_izin') || b.id - a.id); // yang butuh keputusan di atas
  $('kpi').innerHTML = [[s.total, 'insiden'], [s.terbuka || 0, 'masih terbuka'], [s.pesan, 'pesan antar agen'], [secs(s.deteksi_ms), 'rata-rata deteksi'],
    [secs(s.izin_ms), 'rata-rata tunggu izin'], [secs(s.eksekusi_ms), 'rata-rata eksekusi PR'], [secs(s.push_ke_pr_ms), 'rata-rata push sampai PR']]
    .map(([v, l]) => `<div><b>${v}</b><span>${l}</span></div>`).join('');

  if (commits.length) $('commits').innerHTML = commits.map(c => `<div class="cm ${c.findings ? 'leak' : ''}">${esc(c.project)}: ${esc(c.files.join(', '))}${c.findings ? '' : ' (aman)'}</div>`).join('');

  renderAuction();
  const waiting = incidents.filter(i => i.status === 'menunggu_izin');
  $('waiting').textContent = waiting.length ? `Menunggu keputusan: ${waiting.slice(0, 4).map(i => '#' + i.id).join(', ')}${waiting.length > 4 ? '…' : ''}` : 'Tidak ada permintaan izin';

  const count = st => incidents.filter(i => i.status === st).length;
  if (incidents.some(i => i.verified_at || i.status === 'verifikasi')) {
    $('checking').textContent = `Diverifikasi ${count('verifikasi')} · menunggu merge ${count('menunggu_merge')} · re-plan ${incidents.filter(i => i.parent_id).length}`;
  }

  for (const r of state.responders) {
    $('n-' + r.id).innerHTML = `<h3>${r.id} <em>secret ${r.skill.secret} · cloud ${r.skill.cloud}</em></h3><div class="chips">` +
      (r.current ? `<span class="chip cur">#${r.current.incidentId}</span>` : '<span class="chip">siaga</span>') +
      r.queue.map(id => `<span class="chip">#${id} antre</span>`).join('') + (r.full ? '<span class="chip full">penuh</span>' : '') +
      '</div><div class="prog"><i></i></div>';
  }

  $('incCount').textContent = `${s.terbuka || 0} terbuka`;
  const focused = document.activeElement?.dataset?.decide && [document.activeElement.dataset.decide, document.activeElement.dataset.id];
  $('incs').innerHTML = incidents.slice(0, 100).map(i => {
    const p = state.projects.find(q => q.id === i.project_id);
    const buttons = i.status !== 'menunggu_izin' ? '' : i.project_id === state.telegramOnly ? '<div class="meta">Putuskan lewat Telegram</div>' : state.demo
      ? `<div class="act"><button class="pri" data-decide="ya" data-id="${i.id}">Setujui #${i.id}</button><button data-decide="tidak" data-id="${i.id}">Tolak</button></div>` : '';
    return `<div class="inc"><div class="top"><b>#${i.id} ${esc(i.label)}</b><span class="st ${i.status}">${STATUS[i.status]}</span></div>
      <div class="meta">${esc(i.project_id)} (${p.env}${p.shared ? ', shared' : ''})${i.file_path ? ` · ${esc(i.file_path)}:${i.line}` : ''}${i.secret_masked ? ` · <code>${esc(i.secret_masked)}</code>` : ''}</div>
      <div class="meta">prioritas ${i.priority} · ${i.parent_id ? `lanjutan #${i.parent_id}` : `oleh ${esc(i.author ?? i.detected_by)}`}${i.responder_id ? ` · ${i.responder_id}, bayar ${i.payment}` : ''}</div>${links(i)}${buttons}</div>`;
  }).join('') || '<div class="empty">Belum ada insiden.</div>';
  if (focused) document.querySelector(`[data-decide="${focused[0]}"][data-id="${focused[1]}"]`)?.focus();

  $('log').innerHTML = state.messages.slice().reverse().map(m =>
    `<div>${time(m.at)} ${m.incidentId ? '#' + m.incidentId : '–'} ${esc(m.from)} → ${esc(m.to)} <b>${m.performative}</b> ${esc(describe(m.payload))}</div>`).join('') || 'Belum ada pesan.';
}
const links = i => (i.pr_url || i.issue_url || i.note ? `<div class="meta">${[['PR', i.pr_url], ['Issue', i.issue_url]].filter(([, u]) => u)
  .map(([t, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${t}</a>`).join(' · ')} ${esc(i.note || '')}</div>` : '');
const describe = p => Object.entries(p).map(([k, v]) => `${k}=${v}`).join(' ');

function renderAuction() {
  const last = state.messages.findLast(m => m.performative === 'ACCEPT');
  if (!last) return;
  // Hanya putaran lelang terakhir insiden ini: mulai dari CFP pertama setelah pesan non-CFP.
  const own = state.messages.filter(m => m.incidentId === last.incidentId && m.id <= last.id);
  let start = own.findLastIndex(m => m.performative === 'CFP');
  while (start > 0 && own[start - 1].performative === 'CFP') start--;
  const round = own.slice(Math.max(0, start));
  $('auction').innerHTML = `<div>Lelang #${last.incidentId}</div>` + round.filter(m => ['PROPOSE', 'REFUSE'].includes(m.performative)).map(m =>
    `<div class="${m.from === last.to ? 'win' : ''}">${m.from} ${m.performative === 'REFUSE' ? 'menolak (penuh)' : 'tawar ' + m.payload.bid}${m.from === last.to ? ' menang' : ''}</div>`).join('') +
    `<div>bayar ${last.payload.payment}</div>`;
}

// ---------- Interaksi demo ----------
async function call(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
document.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  b.disabled = true;
  try {
    if (b.dataset.run) {
      const n = (await call(`/demo/run/${b.dataset.run}`)).flatMap(r => r.incidents).length;
      $('note').textContent = n ? `${n} insiden dibuat` : 'Tidak ada insiden: key contoh diabaikan';
    } else await call(`/demo/decide/${b.dataset.id}`, { approved: b.dataset.decide === 'ya' });
  } catch (err) { $('note').textContent = `Gagal: ${err.message}`; }
  b.disabled = false;
});

new ResizeObserver(() => state && layout()).observe($('stage'));
requestAnimationFrame(animate);
connect();
