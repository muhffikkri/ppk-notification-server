# Postman - PPK Notification/Session Server

Dokumentasi API HTTP untuk server `ppk-notification-server`.

## Isi

- `ppk-notification-server.postman_collection.json` — koleksi endpoint
- `ppk-notification-server.postman_environment.json` — environment lokal

## Cara pakai

1. Buka Postman.
2. **Import** kedua file JSON di folder ini (`File > Import`).
3. Pilih environment **PPK Notification Server - Local**.
4. Isi variabel environment:
   - `baseUrl`: URL server (lokal: `http://localhost:8787`, produksi: URL worker/tunnel)
   - `idToken`: Firebase ID token user yang sedang login (Bearer token)
   - `sessionId`, `studentId`, `classId`, `labId`, `fineId`, `orderId`: isi sesuai data uji

## Cara mendapat `idToken`

Endpoint aksi (kecuali `/health` dan `/webhooks/midtrans`) butuh header:

```http
Authorization: Bearer <Firebase ID token>
```

Token ini adalah Firebase Auth ID token dari akun yang login di aplikasi. Cara praktis:
- Login di aplikasi, lalu ambil token dari sesi Firebase client (`getIdToken()`), atau
- Gunakan Firebase Auth REST API (`accounts:signInWithPassword`) dengan API key project untuk akun uji, lalu pakai `idToken` dari respons.

Pastikan role akun sesuai endpoint (mis. `lab_assistant` untuk endpoint Aslab, `student` untuk checkout/check-in).

## Catatan endpoint

- `GET /health` publik.
- `POST /webhooks/midtrans` dipanggil Midtrans (signature diverifikasi server), bukan dari aplikasi/client biasa.
- Respons sukses: `{ "ok": true, "data": ... }`.
- Respons gagal: `{ "ok": false, "reason": "...", "message": "..." }`.
- Waktu pakai ISO 8601 UTC, contoh `2026-12-11T01:00:00.000Z`.

## Sumber

Definisi endpoint mengikuti `src/index.js` dan handler aksi di repo `ppk-notification-server`. Client mobile memanggil endpoint yang sama lewat `src/services/sessionServer/*` di repo `ppk-sistem-praktikum`.
