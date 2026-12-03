# ppk-push-server

Server Node.js untuk PPK: notifikasi (Firestore -> inbox `users/{uid}/notifications` -> antrean `push_delivery` -> Expo Push Service) dan aksi backend HTTP yang dipanggil aplikasi dengan Firebase ID token. Server ini menggantikan Cloud Functions/FCM untuk alur yang ditangani di sini.

## Notifikasi

Server memantau perubahan Firestore, menulis inbox untuk semua kejadian yang relevan, lalu mengantre push. Pengiriman push dibatasi jendela 60 menit setelah kejadian; inbox tetap ditulis walau push tidak dikirim. ID inbox/antrean deterministik agar pemicu ulang tidak membuat notifikasi ganda.

| Trigger | Sumber | Perubahan | Penerima utama |
| --- | --- | --- | --- |
| `session_scheduled` | `sessions/{id}` | dokumen baru dengan status `scheduled` | peserta sesi |
| `session_opened` | `sessions/{id}` | `scheduled` -> `open` | peserta sesi |
| `schedule_changed` | `sessions/{id}` | `startsAt`, `endsAt`, `lab`, atau `labId` berubah | peserta sesi + Aslab |
| `session_cancelled` | `sessions/{id}` | `scheduled/open` -> `cancelled` | peserta sesi + Aslab |
| `leave_submitted` | `leave_requests/{id}` | izin baru `pending` | asisten pengelola sesi |
| `leave_decided` | `leave_requests/{id}` | `pending` -> `approved`/`rejected` | praktikan pemilik izin |
| `leave_manual` | aksi `createManualLeave` | asisten mencatat izin manual | praktikan terkait |
| `attendance_manual` | aksi `manualCheckIn` | asisten mencatat presensi manual | praktikan terkait |
| `fine_issued` | `fines/{id}` | denda baru `unpaid` | praktikan pemilik denda |
| `fine_waived` | `fines/{id}` | `unpaid` -> `waived` | praktikan pemilik denda |
| `payment_success` | aksi checkout/webhook Midtrans | pembayaran denda sukses | praktikan pemilik denda |
| `payment_failed` | aksi checkout/webhook Midtrans | pembayaran denda gagal atau kedaluwarsa (tidak dikirim bila transaksi dibatalkan karena denda dibebaskan) | praktikan pemilik denda |

Listener Firestore sengaja dibatasi agar initial snapshot tidak membaca seluruh riwayat:

| Collection | Query listener | Alasan |
| --- | --- | --- |
| `sessions` | `status in [scheduled, open]` | Sesi closed/cancelled tidak memicu notifikasi scheduled/open/changed biasa |
| `leave_requests` | `status == pending` | Keputusan keluar dari query sebagai `removed` dengan data terbaru |
| `fines` | `status == unpaid` | Hanya denda baru `unpaid` yang memicu notifikasi; waived dideteksi dari perubahan status |
| `push_delivery` | `dueAt >= 0` | Timer hanya query bila ada job jatuh tempo |

`payment_transactions` tidak dipantau listener; notifikasi pembayaran dikirim langsung dari aksi server. Auto-close sesi memakai cache listener `sessions`; query `status == open` hanya cadangan saat startup/listener error.

## Penyiapan

```bash
cp .env.example .env
# isi .env dan taruh serviceAccount.json di root repo (jangan commit)
chmod +x scripts/*.sh
./scripts/setup.sh
```

Variabel lingkungan:

| Nama | Wajib | Keterangan |
| --- | --- | --- |
| `GOOGLE_APPLICATION_CREDENTIALS` | ya | path ke file service account Firebase Admin |
| `EXPO_PUSH_ACCESS_TOKEN` | ya | token akses Expo Push Service |
| `PORT` | tidak | default `8787` untuk HTTP server |
| `LOG_FILE` | tidak | default `./logs/server.log` |
| `QUEUE_INTERVAL_MS` | tidak | interval pemrosesan antrean, default `60000` |
| `SESSION_CLOSE_INTERVAL_MS` | tidak | interval auto-close sesi `open` setelah `endsAt + 10 menit`, default `60000` |
| `ATTENDANCE_QR_SECRET` | ya di produksi | rahasia HMAC QR presensi; tanpa ini token gugur saat restart |
| `MIDTRANS_SERVER_KEY` | ya untuk denda | kunci server Midtrans Sandbox (`SB-Mid-server-…`) untuk checkout dan verifikasi webhook |
| `PAYMENT_SWEEP_INTERVAL_MS` | tidak | interval pengecekan ulang transaksi `pending` yang lebih tua dari 10 menit, default `300000` |
| `TUNNEL_TOKEN` | tidak | token Cloudflare Tunnel |

Aktifkan Firestore TTL pada field `expireAt` koleksi `push_delivery` (7 hari).

## Endpoint HTTP

Semua endpoint aksi memakai `POST` dengan header `Authorization: Bearer <Firebase ID token>` dan body JSON, kecuali yang disebut lain. Respons sukses: `{ "ok": true, "data": ... }` atau `{ "ok": true, ... }`. Respons gagal: `{ "ok": false, "reason": "...", "message": "..." }`.

| Endpoint | Auth/Caller | Kegunaan |
| --- | --- | --- |
| `GET /health` | publik | Status listener, antrean, dan auto-close sesi |
| `POST /openSession` | asisten/aslab | Membuka sesi; menyalin roster/toleransi dari kelas; validasi jendela waktu dan konflik |
| `POST /issueAttendanceQr` | asisten/aslab | Membuat QR presensi HMAC (slot 30 detik) |
| `POST /submitQrCheckIn` | praktikan | Verifikasi QR, jendela sesi, izin, dan geofence saat check-in |
| `POST /manualCheckIn` | asisten/aslab | Presensi manual praktikan oleh asisten |
| `POST /cancelAttendance` | asisten/aslab | Batalkan presensi |
| `POST /correctAttendance` | asisten/aslab | Koreksi presensi |
| `POST /createManualLeave` | asisten/aslab | Catat izin manual |
| `POST /resolveStudentByEmail` | asisten/aslab | Cari praktikan berdasarkan email |
| `POST /importLab` | aslab | Buat/perbarui lab (nama, gedung, koordinat, radius) |
| `POST /deleteLabSafely` | aslab | Hapus lab yang belum dipakai |
| `POST /createSchedulePattern` | aslab | Buat pola jadwal mingguan |
| `POST /rescheduleSession` | aslab | Geser jadwal sesi |
| `POST /createReplacementSession` | aslab | Buat sesi pengganti |
| `POST /placeStudents` | aslab | Tempatkan praktikan ke kelas/angkatan |
| `POST /claimPlacements` | praktikan | Klaim penempatan kelas yang menunggu |
| `POST /inviteAssistants` | aslab | Undang asisten lewat email |
| `POST /createFineCheckout` | praktikan pemilik denda | Buat transaksi denda Midtrans |
| `POST /syncFinePayment` | praktikan pemilik denda | Cek ulang status transaksi aktif ke Midtrans |
| `POST /webhooks/midtrans` | Midtrans | Notifikasi pembayaran (bukan dari aplikasi) |
| `POST /getAslabAttendanceAnalytics` | aslab | Rekap presensi rentang `fromIso..toIso` (maks. 40 hari) |
| `POST /getAslabAttendanceRoster` | aslab | Daftar presensi per sesi |

Aplikasi memanggil endpoint aksi lewat base URL `EXPO_PUBLIC_NOTIFICATION_SERVER_URL`. Endpoint baru hanya aktif setelah worker di-deploy/di-restart.

Midtrans saat ini menggunakan URL sandbox. Untuk produksi, ganti ke endpoint Midtrans produksi dan daftarkan webhook `/webhooks/midtrans` pada host worker.

### Penyiapan Midtrans Sandbox

1. Masuk ke `dashboard.sandbox.midtrans.com`, salin Server Key ke `MIDTRANS_SERVER_KEY`.
2. *Settings → Payment → Notification URL*: `https://<host-worker>/webhooks/midtrans`.
3. *Finish Redirect URL*: `ppkmobile://payment-finish`.
4. Kartu uji `4811 1111 1111 1114` (OTP `112233`); VA dan QRIS dibayar lewat `simulator.sandbox.midtrans.com`.

Alur status: halaman Snap berlaku 60 menit. Status selalu diambil ulang dari API status Midtrans, baik dari webhook, `/syncFinePayment`, maupun penyapu berkala. Transaksi `success` tidak pernah turun, denda yang dibebaskan tidak pernah menjadi lunas, dan uang yang masuk untuk denda dibebaskan atau sudah lunas ditandai `reconciliation` (`paid_after_waived` / `duplicate_payment`) untuk ditindak Aslab. Saat denda dibebaskan, transaksi yang masih menunggu dibatalkan di Midtrans.

Penyapu membutuhkan index `payment_transactions (status ASC, createdAt ASC)` dari repo aplikasi.

## Script

```bash
npm run check   # pemeriksaan sintaks
npm test        # tes aturan/aksi/notifikasi
./scripts/setup.sh
./scripts/start.sh          # --tunnel untuk Cloudflare Tunnel
./scripts/stop.sh
```

## Docker / Health

```bash
docker compose up -d --build
curl http://localhost:8787/health
docker compose logs -f
```

`/health` menampilkan status listener, waktu antrean terakhir diproses, dan waktu auto-close sesi terakhir dijalankan.

## Catatan

- Cloud Functions tidak dipakai untuk alur yang sudah ditangani server ini. Proses harus selalu berjalan agar real-time; antrean tertinggal diproses saat server mulai lagi.
- Token device dibaca dari `users/{uid}/push_tokens/{installationId}`. Token `DeviceNotRegistered` dihapus hanya jika nilainya masih sama.
- `serviceAccount.json`, `.env`, `logs/`, dan credential Cloudflare jangan di-commit.
