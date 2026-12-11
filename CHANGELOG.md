# Changelog

Perubahan penting pada worker notifikasi dan aksi backend dicatat di sini. Entri terbaru diletakkan paling atas.

## [Unreleased]

## [1.1.1] - 2026-12-11

- **Dokumentasi API Postman**: koleksi Postman (`postman/ppk-notification-server.postman_collection.json`) dan environment lokal untuk seluruh endpoint HTTP server, lengkap dengan deskripsi Markdown, auth Bearer koleksi, dan contoh respons sukses/gagal.
- **Perbaikan `order_id` Midtrans**: ID order kini dibuat oleh `midtransOrderId()` dan selalu ≤50 karakter (Midtrans menolak ID yang lebih panjang). ID lama `fine_<fineId>_<timestamp>` bisa mencapai ~79 karakter karena `fineId` sudah memuat ID sesi dan studentId. ID item Snap juga dipotong 50 karakter. Alur checkout, pemakaian ulang order, webhook, sync, sweep, dan pembatalan denda diuji lewat Firestore tiruan (`test/paymentFlow.test.js`).
- **Pembayaran denda Midtrans Sandbox**: keputusan checkout dan transisi status dipindah ke `src/paymentRules.js` dan diuji. Signature webhook dibandingkan timing-safe. Halaman Snap berlaku 60 menit; order lama diverifikasi ke Midtrans sebelum checkout baru. Order aktif denda disimpan di `paymentOrderId` (sebelumnya `pendingOrderId`, tidak cocok dengan aplikasi). `POST /syncFinePayment` dan penyapu `PAYMENT_SWEEP_INTERVAL_MS` menyinkronkan transaksi yang tidak menerima webhook. Denda yang dibebaskan membatalkan transaksinya di Midtrans tanpa notifikasi gagal. Uang yang masuk untuk denda dibebaskan atau sudah lunas ditandai `reconciliation`. Butuh index `payment_transactions (status, createdAt)`.

## [1.1.0] - 2026-12-02

- **Perbaikan TTL job push**: `expireAt` kini benar-benar 7 hari (sebelumnya ±2,8 jam karena konstanta `day` hanya 24 menit). Jendela pengecekan receipt tetap 24 menit agar receipt yang tidak pernah datang tidak di-retry berjam-jam.
- **Optimasi read Firestore**: auto-close sesi memakai cache listener `sessions` sehingga timer tidak membaca Firestore saat listener siap; query `status == open` hanya menjadi cadangan saat startup atau setelah listener error. Timer antrean push memakai listener `push_delivery` (`dueAt >= 0`) dan hanya query bila ada job jatuh tempo. Listener notifikasi dipersempit ke sesi `scheduled`/`open`, izin `pending`, dan denda `unpaid`; keputusan izin dibaca dari perubahan `removed`. Listener `payment_transactions` dihapus karena notifikasi pembayaran dikirim langsung dari aksi server. Token push dan pemeriksaan kelayakan sesi/denda dibaca sekali per event atau per putaran antrean. Tidak ada aturan atau index baru yang perlu dideploy.
- **Rekap presensi Aslab (#3)**: `POST /getAslabAttendanceAnalytics` dan `POST /getAslabAttendanceRoster` menyajikan ringkasan lintas mata kuliah untuk dashboard Aslab. Data `attendance` dibaca lewat Admin SDK karena aturan Firestore melarang Aslab membacanya langsung; peran `lab_assistant` dan cakupan `managedCourseIds` diverifikasi di server. Agregasi murni berada di `src/aslabAnalyticsRules.js`.
- **Aksi aplikasi tanpa Cloud Functions (#2)**: sepuluh endpoint HTTP baru menggantikan `httpsCallable` untuk QR presensi dan check-in, rekap sesi, pencarian praktikan, impor/penempatan/penghapusan lab, serta checkout dan webhook Midtrans. Semua aksi memakai Firebase ID token dan terdiri dari transaksi Admin SDK; daftar endpoint ada di `README.md`. QR memakai HMAC dengan slot 30 detik dan diverifikasi ulang saat check-in.
- **Buka sesi dan auto-close (#1)**: `POST /openSession` membuka sesi dalam jendela `startsAt - 15 menit` sampai `endsAt`. Worker menutup sesi `open` otomatis setelah `endsAt + 10 menit`; aturan murni ada di `src/sessionActions.js`.
- **Worker notifikasi**: trigger `session_scheduled`, `session_opened`, `schedule_changed`, `leave_decided`, `fine_issued`, `payment_success`, dan `payment_failed` menulis inbox `users/{uid}/notifications` dan antrean `push_delivery` dengan ID deterministik, lalu mengirim lewat Expo Push Service. Retry, receipt, dan TTL `expireAt` 7 hari ditangani worker tanpa FCM SDK.
- **Konfigurasi lingkungan**: `ATTENDANCE_QR_SECRET`, `MIDTRANS_SERVER_KEY`, dan `SESSION_CLOSE_INTERVAL_MS` ditambahkan ke `.env.example`. Tanpa `ATTENDANCE_QR_SECRET`, worker memakai secret sementara yang membuat token QR gugur saat restart; tanpa `MIDTRANS_SERVER_KEY`, checkout dan webhook mengembalikan `server_not_configured`. Nilai rahasia tidak boleh di-commit.

## Verifikasi

- `npm run check` — pemeriksaan sintaks seluruh sumber.
- `npm test` — tes event/inbox/push, aturan QR dan Midtrans, agregasi Aslab, aksi sesi, dan penulisan antrean.
