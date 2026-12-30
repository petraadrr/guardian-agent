# Secret Leak Guardian

Sistem multi agen yang memindai push Git, meminta izin manusia bila perlu, lalu membagi penanganan insiden lewat lelang Contract Net (Vickrey).

- Progres dan pekerjaan berikutnya: [`PROGRES.md`](PROGRES.md)
- Rancangan lengkap semua tahap: [`ROADMAP_PEMBANGUNAN.md`](ROADMAP_PEMBANGUNAN.md)

## A. Demo lokal (tanpa akun apa pun)

Yang dibutuhkan: Git dan Node.js 22.12 atau lebih baru (`node --version`).

```
git clone https://github.com/petraadrr/guardian-agent.git
cd guardian-agent
npm ci
npm test
npm run demo
```

Buka http://localhost:3000, lalu pakai tombol di dashboard atau terminal kedua:

- `npm run demo:push`: satu key di proyek production, menunggu tombol Setujui/Tolak.
- `npm run demo:burst`: lima insiden sekaligus, sehingga antrean dan `REFUSE` terlihat.
- `npm run demo:aman`: key contoh, tidak boleh membuat insiden.

File `.env` tidak diperlukan untuk bagian ini.

## B. Menyambungkan GitHub sungguhan

### 1. Siapkan sekali per orang

1. **Repo sandbox sendiri.** Repo ini hanya berisi kode; uji bot dilakukan di repo lain. Buat repo privat baru di akun GitHub masing-masing, dengan README. Jangan memakai repo orang lain: token fine-grained tidak berlaku untuk repo pribadi milik akun lain, dan hanya pemilik repo yang bisa memasang webhook.
2. **Token.** Buat di https://github.com/settings/personal-access-tokens/new. Pilih **Only select repositories** dan repo sandbox itu saja. Beri **Read and write** untuk `Contents`, `Pull requests`, dan `Issues`.
3. **cloudflared.** Di Windows: `winget install --id Cloudflare.cloudflared`, lalu buka terminal baru.
4. **File `.env`.** Salin `.env.example` menjadi `.env`, lalu isi:
   - `GITHUB_REPO`: `username/nama-repo-sandbox`
   - `GITHUB_TOKEN`: token dari langkah 2
   - `GITHUB_WEBHOOK_SECRET`: hasil perintah `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

Setiap orang memakai `.env` sendiri. Jangan meng-commit file itu dan jangan mengirim token lewat chat.

### 2. Jalankan

1. Terminal 1: `npm run demo`
2. Terminal 2: `npm run tunnel`, lalu salin alamat `https://….trycloudflare.com`.
3. Di repo sandbox, buka **Settings → Webhooks → Add webhook**:
   - Payload URL: alamat tunnel ditambah `/webhook/github`
   - Content type: `application/json`
   - Secret: nilai `GITHUB_WEBHOOK_SECRET` dari `.env`
   - Events: **Just the push event**
4. Terminal 3: `npm run push:uji`. Perintah ini membuat commit berisi key AWS acak dan palsu di repo sandbox.
5. Insiden muncul di dashboard dengan status `menunggu izin`.

Alamat tunnel berubah setiap kali `npm run tunnel` dijalankan ulang, jadi Payload URL harus ikut diperbarui.

Tanpa Telegram, izin diberikan lewat tombol di dashboard, yang hanya aktif di mode demo.

## C. Izin lewat Telegram

1. Kirim `/newbot` ke `@BotFather`, lalu isi tokennya di `TELEGRAM_BOT_TOKEN` (`.env`).
2. Jalankan `npm run demo`, buka chat dengan bot, dan tekan **Start**. Bot membalas dengan user ID Anda.
3. Isi ID itu di `TELEGRAM_ADMIN_USER_IDS` (beberapa ID dipisahkan koma), lalu jalankan ulang server.

Setiap pemberi izin harus menekan **Start** sekali. Setelah ID pemberi izin diisi, izin untuk repo GitHub hanya bisa diberikan lewat Telegram. Satu bot hanya untuk satu server; yang menjalankan server sendiri perlu bot sendiri.

## D. PR dan Issue sungguhan

Butuh bagian B dan C. Ubah `DRY_RUN=false` di `.env`, lalu jalankan ulang server. Saat mulai, server menampilkan `Aksi: NYATA`.

Setelah izin diberikan di Telegram, responder membuat branch, Pull Request, dan Issue di `GITHUB_REPO`. Branch utama tidak pernah diubah langsung, dan PR tidak di-merge otomatis. Kembalikan ke `DRY_RUN=true` untuk mematikannya.

Setelah PR dibuat, Evaluator memindai seluruh branch PR. Secret lain yang masih ada menjadi insiden baru prioritas 4 dan meminta izin lagi (re-plan). Setelah PR di-merge, Telegram meminta konfirmasi rotasi key; status menjadi `selesai` setelah tombolnya ditekan.

Untuk mencoba re-plan, jalankan `npm run push:replan`. Perintah ini membuat commit berisi key palsu yang sama di dua file.

## E. Biaya cloud dan access key (emulator)

Butuh Python. Tidak memakai akun AWS; alamat selain localhost ditolak.

1. `python -m venv .venv`, aktifkan, lalu `pip install "moto[server,ec2,iam]"`.
2. Terminal 1: `moto_server -p 5000`.
3. Isi `CLOUD_ENDPOINT=http://127.0.0.1:5000` di `.env`, lalu jalankan `npm run demo`. Server menampilkan `Cloud: memantau emulator`.

Biaya diperiksa tiap `BILLING_INTERVAL_MS`. Tiga pemeriksaan pertama menjadi baseline, jadi nyalakan instance idle setelah itu. Uji seluruh alurnya: `node --test test/tahap3.test.js`.

## Jika ada masalah

- **Insiden tidak muncul:** buka **Recent Deliveries** di halaman webhook GitHub. `401` berarti secret berbeda; `400` biasanya berarti content type bukan `application/json`; gagal tersambung berarti tunnel mati atau alamatnya sudah berubah.
- **Status `aksi gagal` dengan 403:** token tidak punya izin tulis `Contents`, `Pull requests`, atau `Issues`. Perbaiki izinnya, lalu jalankan ulang server; aksi dicoba lagi otomatis.
- **Port sudah dipakai:** ubah `PORT` atau `WEBHOOK_PORT` di `.env`. `npm run tunnel` selalu menuju port 3001, jadi sesuaikan juga jika `WEBHOOK_PORT` diubah.
- **`cloudflared` tidak dikenali:** buka terminal baru setelah pemasangan.

## Data

Data tersimpan di `data/guardian.db` pada mesin masing-masing dan tidak ikut Git. Untuk mulai dari kosong, hentikan server lalu hapus folder `data`. Simulator dan eksperimen A–E ada di folder `simulasi` dan di http://localhost:3000/simulasi/.
