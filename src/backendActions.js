import {
  buildAslabAnalytics,
  buildAslabRoster,
} from "./aslabAnalyticsRules.js";
import { paymentEvents } from "./pushEvents.js";
import { punctualityAt } from "./attendanceRules.js";
import { commitAttendance } from "./attendanceWrites.js";
import {
  SESSION_ID_PATTERN,
  digest,
  finiteOrNull,
  isLeaveBlockingCheckIn,
  issueQrToken,
  text,
  validateQrCheckIn,
  values,
  verifyQrToken,
  withinCheckInWindow,
} from "./backendRules.js";
import {
  SNAP_EXPIRY_MINUTES,
  checkoutDecision,
  midtransAuth,
  midtransOrderId,
  midtransSignatureMatches,
  webhookTransition,
} from "./paymentRules.js";

const MIDTRANS_SNAP_URL =
  "https://app.sandbox.midtrans.com/snap/v1/transactions";
const MIDTRANS_STATUS_URL = "https://api.sandbox.midtrans.com/v2";

/** Webhook normal datang dalam hitungan detik; yang lebih lama dianggap hilang. */
const PAYMENT_SWEEP_MIN_AGE_MS = 10 * 60_000;
const PAYMENT_SWEEP_LIMIT = 50;

const STATUS_BY_CODE = {
  unauthenticated: 401,
  "permission-denied": 403,
  "invalid-argument": 400,
  "not-found": 404,
  "failed-precondition": 409,
  "already-exists": 409,
  "resource-exhausted": 429,
  internal: 500,
};

export class ActionError extends Error {
  constructor(message, reason, status) {
    super(message);
    this.name = "ActionError";
    this.reason = reason;
    this.status = status;
  }
}

export function fail(code, message, reason) {
  throw new ActionError(
    message,
    reason ?? code,
    STATUS_BY_CODE[code] ?? 400,
  );
}

const docId = (value) => {
  const id = text(value);
  if (!id || id.includes("/") || /^\.{1,2}$/.test(id) || id.length > 128) {
    fail("invalid-argument", "ID dokumen tidak valid.");
  }
  return id;
};

/** Firestore membatasi filter `in` sampai 30 nilai. */
function chunk(values, size = 30) {
  const groups = [];
  for (let i = 0; i < values.length; i += size) {
    groups.push(values.slice(i, i + size));
  }
  return groups;
}

const withId = (doc) => ({ id: doc.id, ...doc.data() });

async function readByField(ref, field, ids) {
  const snapshots = await Promise.all(
    chunk([...new Set(ids)].filter(Boolean)).map((idsChunk) =>
      ref.where(field, "in", idsChunk).get(),
    ),
  );
  return snapshots.flatMap((snap) => snap.docs.map(withId));
}

/** Dokumen yang masih ada dari daftar ID; satu panggilan getAll. */
async function readByIds(db, ref, ids) {
  const unique = [...new Set(ids)].filter(
    (id) => typeof id === "string" && id && !id.includes("/"),
  );
  if (!unique.length) return [];
  const snaps = await db.getAll(...unique.map((id) => ref.doc(id)));
  return snaps.filter((snap) => snap.exists).map(withId);
}

const qrFailureMessages = {
  invalid_qr: "Kode QR tidak valid atau sudah kedaluwarsa. Silakan scan ulang.",
  session_not_found: "Sesi tidak ditemukan.",
  invalid_status: "Sesi belum dibuka atau sudah ditutup.",
  outside_window:
    "Presensi hanya tersedia mulai 15 menit sebelum jadwal sampai 10 menit setelah sesi selesai.",
  not_participant: "Kamu tidak terdaftar pada kelas sesi ini.",
  lab_not_linked: "Sesi belum terhubung ke data lab.",
  lab_inactive: "Lab untuk sesi ini sedang tidak aktif.",
  location_unavailable: "Lokasi perangkat belum tersedia.",
  inaccurate_location: "Akurasi GPS terlalu rendah. Coba lagi di area lab.",
  outside_geofence: "Kamu berada di luar area laboratorium.",
  leave_approved: "Izin kamu sudah disetujui untuk sesi ini.",
};

function qrFailure(reason) {
  fail(
    "failed-precondition",
    qrFailureMessages[reason] ?? "Presensi tidak dapat diverifikasi.",
    reason,
  );
}

/**
 * Endpoint yang sebelumnya menjadi Cloud Functions. Semua pemeriksaan hak
 * akses diulang di sini karena Admin SDK melewati firestore.rules.
 */
export function createBackendActions({
  db,
  FieldValue,
  qrSecret,
  midtransKey,
  fineAmount,
  notify = async () => {},
}) {
  const users = db.collection("users");
  const labs = db.collection("labs");
  const classes = db.collection("classes");
  const sessions = db.collection("sessions");
  const attendance = db.collection("attendance");
  const leaveRequests = db.collection("leave_requests");
  const fines = db.collection("fines");
  const transactions = db.collection("payment_transactions");

  async function requireRole(uid, roles, message) {
    const snap = await users.doc(uid).get();
    const role = snap.exists ? snap.get("role") : null;
    if (!roles.includes(role)) fail("permission-denied", message);
    return role;
  }

  /** Satu Aslab mengelola seluruh kelas dan lab, tanpa cakupan mata kuliah. */
  async function requireAslab(
    uid,
    message = "Hanya Aslab yang dapat melihat rekap ini.",
  ) {
    await requireRole(uid, ["lab_assistant"], message);
  }

  async function resolveStudentByEmail(uid, data) {
    await requireRole(uid, ["assistant", "lab_assistant"], "Hanya asisten yang bisa mencari praktikan.");
    const typed = text(data?.email);
    const candidates = [...new Set([typed.toLowerCase(), typed])].filter(
      (email) => email.length > 0,
    );
    for (const email of candidates) {
      const snap = await users.where("email", "==", email).limit(1).get();
      if (snap.empty) continue;
      const student = snap.docs[0];
      const profile = student.data();
      if (profile.role !== "student") break;
      // Hanya field minimum: rules sengaja melarang query users oleh klien.
      return {
        uid: student.id,
        displayName: profile.displayName || "",
        nim: profile.nim || null,
      };
    }
    fail("not-found", "Praktikan dengan email itu tidak ditemukan.");
  }

  async function issueAttendanceQr(uid, data) {
    await requireRole(
      uid,
      ["assistant", "lab_assistant"],
      "Hanya asisten sesi yang bisa menampilkan kode presensi.",
    );
    const sessionId = text(data?.sessionId);
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      fail("invalid-argument", "sessionId tidak valid.");
    }
    const snap = await sessions.doc(sessionId).get();
    if (!snap.exists) fail("not-found", "Sesi tidak ditemukan.");
    const session = snap.data();
    if (!values(session.assistantIds).includes(uid)) {
      fail("permission-denied", "Kamu bukan asisten pada sesi ini.");
    }
    if (session.status !== "open") {
      fail("failed-precondition", "Sesi tidak sedang dibuka.", "invalid_status");
    }
    if (!withinCheckInWindow(session)) {
      fail(
        "failed-precondition",
        "Kode QR hanya tersedia dalam jendela presensi.",
        "outside_window",
      );
    }
    const issued = issueQrToken(sessionId, qrSecret);
    if (!issued) fail("invalid-argument", "sessionId tidak valid.");
    return issued;
  }

  async function submitQrCheckIn(uid, data) {
    const signedSessionId = verifyQrToken(text(data?.token), qrSecret);
    if (!signedSessionId) qrFailure("invalid_qr");
    const requestedSessionId = text(data?.sessionId);
    if (requestedSessionId && requestedSessionId !== signedSessionId) {
      qrFailure("invalid_qr");
    }

    const sessionSnap = await sessions.doc(signedSessionId).get();
    if (!sessionSnap.exists) qrFailure("session_not_found");
    const session = sessionSnap.data();

    const profileSnap = await users.doc(uid).get();
    if (!profileSnap.exists || profileSnap.get("role") !== "student") {
      fail("permission-denied", "Hanya praktikan yang bisa melakukan presensi.");
    }
    const leaveSnap = await leaveRequests.doc(`${signedSessionId}_${uid}`).get();
    if (isLeaveBlockingCheckIn(leaveSnap.exists ? leaveSnap.data() : null)) {
      qrFailure("leave_approved");
    }

    let lab = null;
    if (text(session.labId)) {
      const labSnap = await labs.doc(session.labId).get();
      if (labSnap.exists) lab = { id: labSnap.id, ...labSnap.data() };
    }
    const location = {
      latitude: finiteOrNull(data?.location?.latitude),
      longitude: finiteOrNull(data?.location?.longitude),
      accuracyMeters: finiteOrNull(data?.location?.accuracyMeters),
    };
    const validation = validateQrCheckIn({
      session,
      lab,
      location,
      studentId: uid,
    });
    if (!validation.ok) qrFailure(validation.reason);

    const attendanceId = `${signedSessionId}_${uid}`;
    const profile = profileSnap.data();
    const checkInMs = Date.now();
    const checkedInAt = new Date(checkInMs).toISOString();
    const payload = {
      id: attendanceId,
      sessionId: signedSessionId,
      classId: session.classId ?? "",
      studentId: uid,
      studentName: profile.displayName || "",
      ...(profile.nim ? { studentNim: profile.nim } : {}),
      checkedInAt,
      ...punctualityAt(session, checkInMs),
      deviceLocation: {
        latitude: location.latitude,
        longitude: location.longitude,
        accuracyMeters: location.accuracyMeters,
      },
      distanceMeters: validation.distanceMeters,
    };

    const failure = await db.runTransaction((tx) =>
      commitAttendance(tx, db, {
        sessionId: signedSessionId,
        session,
        payload,
        fineAmount,
        nowIso: checkedInAt,
      }),
    );
    if (failure === "already_checked_in") {
      fail("already-exists", "Kamu sudah presensi di sesi ini.", failure);
    }
    if (failure) qrFailure(failure);
    return {
      attendanceId,
      checkedInAt,
      distanceMeters: validation.distanceMeters,
    };
  }

  async function importLab(uid, data) {
    const input = data?.input ?? {};
    const name = text(input.name);
    const building = text(input.building);
    const description = text(input.description);
    const { latitude, longitude, radiusMeters, isActive } = input;
    if (
      !name ||
      name.length > 160 ||
      !building ||
      building.length > 160 ||
      description.length > 1000 ||
      !Number.isFinite(latitude) ||
      Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) ||
      Math.abs(longitude) > 180 ||
      !Number.isInteger(radiusMeters) ||
      radiusMeters < 10 ||
      radiusMeters > 500 ||
      typeof isActive !== "boolean"
    ) {
      fail(
        "invalid-argument",
        "Data lab, koordinat, atau radius presensi tidak valid.",
      );
    }

    await requireAslab(uid, "Hanya Aslab yang dapat mengimpor lab.");
    return db.runTransaction(async (tx) => {
      const known = await tx.get(labs.where("name", "==", name));
      const sameBuilding = known.docs.filter(
        (item) =>
          text(item.get("building")).toLowerCase() === building.toLowerCase(),
      );
      if (sameBuilding.length > 1) {
        fail(
          "failed-precondition",
          "Ada beberapa lab dengan nama dan gedung yang sama.",
        );
      }
      const ref =
        sameBuilding[0]?.ref ??
        labs.doc(
          "import_" + digest(name.toLowerCase(), building.toLowerCase()),
        );
      const existing = (await tx.get(ref)).exists;
      const now = new Date().toISOString();
      const payload = {
        name,
        building,
        description: description || null,
        location: { latitude, longitude },
        radiusMeters,
        isActive,
        updatedAt: now,
      };
      // Lab hanya data tempat: field mata kuliah dan toleransi lama dibuang.
      if (existing) {
        tx.update(ref, {
          ...payload,
          courseId: FieldValue.delete(),
          courseCode: FieldValue.delete(),
          lateToleranceMinutes: FieldValue.delete(),
        });
      } else {
        tx.create(ref, { ...payload, createdBy: uid, createdAt: now });
      }
      return { labId: ref.id };
    });
  }

  async function deleteLabSafely(uid, data) {
    const labId = docId(data?.labId);
    await requireAslab(uid, "Hanya Aslab yang dapat menghapus lab.");
    return db.runTransaction(async (tx) => {
      const ref = labs.doc(labId);
      const snap = await tx.get(ref);
      if (!snap.exists) fail("not-found", "Laboratorium tidak ditemukan.");
      const lab = snap.data();
      const checks = [
        sessions.where("labId", "==", labId).limit(1),
        classes.where("labId", "==", labId).limit(1),
      ];
      if (text(lab.name)) checks.push(sessions.where("lab", "==", lab.name));
      const results = await Promise.all(checks.map((query) => tx.get(query)));
      const exactReference = results.slice(0, 2).some((item) => !item.empty);
      const legacyReference = results[2]?.docs.some(
        (item) => !text(item.get("labId")),
      );
      if (exactReference || legacyReference) {
        fail(
          "failed-precondition",
          "Lab masih tercatat pada sesi atau kelas. Nonaktifkan untuk menjaga riwayat.",
          "lab_in_use",
        );
      }
      tx.delete(ref);
      return { ok: true };
    });
  }

  function requireMidtransKey() {
    if (!midtransKey) {
      fail(
        "internal",
        "Server pembayaran belum dikonfigurasi.",
        "server_not_configured",
      );
    }
  }

  /** Status resmi Midtrans; null bila order belum dikenal (Snap belum dipilih). */
  async function fetchMidtransStatus(orderId) {
    const res = await fetch(
      MIDTRANS_STATUS_URL + "/" + encodeURIComponent(orderId) + "/status",
      {
        headers: {
          Accept: "application/json",
          Authorization: midtransAuth(midtransKey),
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error("Midtrans status HTTP_" + res.status);
    const data = await res.json();
    // API status menjawab HTTP 200 dengan status_code "404" untuk order baru.
    return String(data.status_code) === "404" ? null : data;
  }

  /**
   * Satu jalur penerapan status resmi ke transaksi dan denda, dipakai webhook,
   * checkout, cek status dari aplikasi, dan penyapu. Semua get sebelum update.
   */
  async function syncOrder(orderId, { official, failureReason } = {}) {
    const payload =
      official === undefined ? await fetchMidtransStatus(orderId) : official;
    const txRef = transactions.doc(orderId);
    const event = await db.runTransaction(async (tx) => {
      const txSnap = await tx.get(txRef);
      if (!txSnap.exists) return null;
      const current = txSnap.data();
      const fineRef = fines.doc(current.fineId);
      const fineSnap = await tx.get(fineRef);
      const fine = fineSnap.exists ? fineSnap.data() : null;
      const nowIso = new Date().toISOString();
      const result = webhookTransition({
        orderId,
        tx: current,
        fine,
        official: payload,
        nowIso,
        deleteField: FieldValue.delete(),
        failureReason,
      });
      if (result.skip) {
        if (result.skip === "amount_mismatch") {
          console.warn("[midtrans] jumlah tidak cocok", orderId);
        }
        return null;
      }
      tx.update(txRef, result.txPatch);
      if (result.finePatch) tx.update(fineRef, result.finePatch);
      const after = { ...current, ...result.txPatch };
      return {
        orderId,
        before: current,
        after,
        source: { ...(fine ?? {}), ...after },
        eventTime: nowIso,
      };
    });
    await notifyPaymentChange(event);
    return event?.after.status ?? null;
  }

  async function createMidtransSnap(orderId, amount, fine, user) {
    const body = {
      transaction_details: {
        order_id: orderId,
        gross_amount: Math.round(amount),
      },
      item_details: [
        {
          // Midtrans membatasi panjang id item; fineId deterministik bisa panjang.
          id: String(fine.id || orderId).slice(0, 50),
          price: Math.round(amount),
          quantity: 1,
          name: ("Denda " + (fine.courseName || "Praktikum")).slice(0, 50),
        },
      ],
      customer_details: {
        first_name: (user.displayName || "Praktikan").slice(0, 50),
        email: user.email || undefined,
      },
      callbacks: { finish: "ppkmobile://payment-finish" },
      expiry: { unit: "minutes", duration: SNAP_EXPIRY_MINUTES },
    };
    const res = await fetch(MIDTRANS_SNAP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: midtransAuth(midtransKey),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error_messages?.join(", ") || "Midtrans Snap gagal");
    }
    return data;
  }

  /**
   * Notifikasi pembayaran dikirim dari aksi server, bukan listener, karena
   * `payment_transactions` hanya ditulis worker ini. ID event deterministik
   * menjaga webhook yang diulang tidak membuat notifikasi ganda.
   */
  async function notifyPaymentChange(event) {
    if (!event) return;
    const notices = paymentEvents(event.before, event.after);
    if (!notices.length) return;
    try {
      await notify({
        eventId: `payment_transactions:${event.orderId}:${event.after.status}`,
        eventTime: event.eventTime,
        notices,
        source: event.source,
      });
    } catch (error) {
      console.error("[push] payment notification error", error);
    }
  }

  async function createFineCheckout(uid, data) {
    requireMidtransKey();
    const fineId = text(data?.fineId);
    if (!fineId) fail("invalid-argument", "fineId wajib.");
    const fineRef = fines.doc(fineId);

    // Maksimal dua putaran: order lama diverifikasi dulu, lalu diputuskan ulang.
    let result = null;
    for (let round = 0; round < 2 && !result; round += 1) {
      const step = await db.runTransaction(async (tx) => {
        const fineSnap = await tx.get(fineRef);
        const fine = fineSnap.exists ? { id: fineSnap.id, ...fineSnap.data() } : null;
        const activeSnap = fine?.paymentOrderId
          ? await tx.get(transactions.doc(fine.paymentOrderId))
          : null;
        const activeTx = activeSnap?.exists
          ? { id: activeSnap.id, ...activeSnap.data() }
          : null;
        const decision = checkoutDecision({
          fine,
          uid,
          activeTx,
          nowMs: Date.now(),
        });
        if (decision.action === "reject") fail(decision.code, decision.message);
        if (decision.action === "reuse") {
          return {
            reused: true,
            orderId: activeTx.id,
            redirectUrl: activeTx.snapRedirectUrl,
          };
        }
        if (decision.action === "verify") return { verifyOrderId: activeTx.id };

        const orderId = midtransOrderId(fineId, Date.now(), uid);
        const now = new Date().toISOString();
        tx.set(transactions.doc(orderId), {
          fineId,
          studentId: uid,
          sessionId: fine.sessionId || null,
          amount: Math.round(fine.amount),
          status: "pending",
          createdAt: now,
          updatedAt: now,
          paidAt: null,
          snapRedirectUrl: null,
          midtransTransactionId: null,
          paymentType: null,
          failureReason: null,
        });
        tx.update(fineRef, { paymentOrderId: orderId, updatedAt: now });
        return { orderId, amount: Math.round(fine.amount), fine };
      });
      // Jaringan ke Midtrans di luar transaksi karena transaksi bisa diulang.
      if (step.verifyOrderId) await syncOrder(step.verifyOrderId);
      else result = step;
    }
    if (!result) {
      fail(
        "failed-precondition",
        "Pembayaran sebelumnya masih diproses. Coba lagi sebentar.",
      );
    }

    if (result.reused) {
      return { ok: true, orderId: result.orderId, redirectUrl: result.redirectUrl };
    }

    try {
      const userSnap = await users.doc(uid).get();
      const snap = await createMidtransSnap(
        result.orderId,
        result.amount,
        result.fine,
        userSnap.exists ? userSnap.data() : {},
      );
      const redirectUrl = snap.redirect_url || snap.redirectUrl;
      await transactions.doc(result.orderId).update({
        snapRedirectUrl: redirectUrl || null,
        updatedAt: new Date().toISOString(),
      });
      if (!redirectUrl) throw new Error("Redirect URL kosong");
      return { ok: true, orderId: result.orderId, redirectUrl };
    } catch (error) {
      console.error("[midtrans] snap error", error.message);
      const failedAt = new Date().toISOString();
      const failureReason = String(error.message || "snap_error").slice(0, 200);
      await transactions.doc(result.orderId).update({
        status: "failed",
        failureReason,
        updatedAt: failedAt,
      });
      await fines.doc(fineId).update({
        paymentOrderId: FieldValue.delete(),
        updatedAt: failedAt,
      });
      await notifyPaymentChange({
        orderId: result.orderId,
        before: { status: "pending" },
        after: {
          ...result.fine,
          fineId,
          studentId: uid,
          status: "failed",
          failureReason,
          updatedAt: failedAt,
        },
        source: { ...result.fine, fineId, studentId: uid, status: "failed" },
        eventTime: failedAt,
      });
      fail("internal", "Gagal membuat transaksi pembayaran.", "payment_failed");
    }
  }

  /**
   * Cek status dari aplikasi saat Praktikan kembali dari halaman pembayaran.
   * Hasilnya tetap dari status resmi Midtrans, bukan dari aplikasi (asumsi 46).
   */
  async function syncFinePayment(uid, data) {
    requireMidtransKey();
    const fineId = text(data?.fineId);
    if (!fineId) fail("invalid-argument", "fineId wajib.");
    const fineRef = fines.doc(fineId);
    const before = await fineRef.get();
    if (!before.exists) fail("not-found", "Tagihan tidak ditemukan.");
    if (before.get("studentId") !== uid) {
      fail("permission-denied", "Bukan tagihan Anda.");
    }
    const orderId = before.get("paymentOrderId");
    if (orderId) await syncOrder(orderId);
    const after = await fineRef.get();
    return { ok: true, fineStatus: after.get("status") };
  }

  /**
   * Transaksi menunggu yang tidak menerima webhook (mis. tunnel mati) diperiksa
   * ulang ke Midtrans. Order yang lebih muda dari batas tunggu dilewati.
   */
  async function sweepPendingPayments() {
    if (!midtransKey) return 0;
    const cutoff = new Date(Date.now() - PAYMENT_SWEEP_MIN_AGE_MS).toISOString();
    const snap = await transactions
      .where("status", "==", "pending")
      .where("createdAt", "<", cutoff)
      .orderBy("createdAt")
      .limit(PAYMENT_SWEEP_LIMIT)
      .get();
    let changed = 0;
    for (const doc of snap.docs) {
      try {
        if (await syncOrder(doc.id)) changed += 1;
      } catch (error) {
        console.error("[midtrans] sweep error", doc.id, error.message);
      }
    }
    return changed;
  }

  /**
   * Denda dibebaskan saat transaksinya masih menunggu: batalkan di Midtrans
   * agar Praktikan tidak membayar denda yang sudah tidak berlaku (asumsi 45).
   * Bila ternyata sudah dibayar, status resmi dicatat sebagai rekonsiliasi.
   */
  async function cancelWaivedFinePayment(orderId) {
    if (!midtransKey || !orderId) return;
    const res = await fetch(
      MIDTRANS_STATUS_URL + "/" + encodeURIComponent(orderId) + "/cancel",
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: midtransAuth(midtransKey),
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    const data = await res.json().catch(() => ({}));
    const code = String(data.status_code || res.status);
    // 200 = dibatalkan; 404 = Midtrans belum mengenal order (metode belum dipilih).
    if (code === "200" || code === "404") {
      await syncOrder(orderId, {
        official: { transaction_status: "cancel" },
        failureReason: "fine_waived",
      });
      return;
    }
    await syncOrder(orderId);
  }

  async function midtransWebhook(data) {
    requireMidtransKey();
    const orderId = String(data?.order_id || "");
    if (!midtransSignatureMatches(data, midtransKey)) {
      console.warn("[midtrans] signature tidak sah", orderId);
      return { status: 403, body: { ok: false, reason: "invalid_signature" } };
    }
    // Isi notifikasi tidak dipercaya; status selalu diambil ulang dari Midtrans.
    await syncOrder(orderId);
    return { status: 200, body: { ok: true } };
  }

  /**
   * Rekap presensi seluruh sesi dalam periode. Dokumen attendance tidak bisa
   * dibaca klien karena aturan Firestore membatasi aksesnya ke asprak
   * penanggung jawab sesi (#85).
   */
  async function getAslabAttendanceAnalytics(uid, body) {
    await requireAslab(uid);
    const fromIso = text(body?.fromIso);
    const toIso = text(body?.toIso);
    const from = Date.parse(fromIso);
    const to = Date.parse(toIso);
    const MAX_RANGE_MS = 40 * 24 * 60 * 60 * 1000;
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      from >= to ||
      to - from > MAX_RANGE_MS
    ) {
      fail("invalid-argument", "Rentang periode tidak valid.");
    }

    const sessionSnap = await sessions
      .where("startsAt", ">=", fromIso)
      .where("startsAt", "<", toIso)
      .get();
    const sessionList = sessionSnap.docs.map(withId);
    const sessionIds = sessionList.map((item) => item.id);
    const [attendanceList, leaveList, labList, classList] = await Promise.all([
      readByField(attendance, "sessionId", sessionIds),
      readByField(leaveRequests, "sessionId", sessionIds),
      readByIds(db, labs, sessionList.map((item) => item.labId)),
      readByIds(db, classes, sessionList.map((item) => item.classId)),
    ]);

    return buildAslabAnalytics({
      sessions: sessionList,
      attendance: attendanceList,
      leaves: leaveList,
      labs: labList,
      classes: classList,
      range: { start: fromIso, end: toIso },
    });
  }

  async function getAslabAttendanceRoster(uid, body) {
    await requireAslab(uid);
    const sessionId = docId(body?.sessionId);
    const snap = await sessions.doc(sessionId).get();
    if (!snap.exists) fail("not-found", "Sesi tidak ditemukan.");
    const sessionData = withId(snap);

    const [attendanceSnap, leaveSnap] = await Promise.all([
      attendance.where("sessionId", "==", sessionId).get(),
      leaveRequests.where("sessionId", "==", sessionId).get(),
    ]);
    const recap = buildAslabRoster({
      session: sessionData,
      attendees: attendanceSnap.docs.map(withId),
      leaves: leaveSnap.docs.map(withId),
    });
    return {
      session: {
        id: sessionId,
        courseName: text(sessionData.courseName),
        groupName: text(sessionData.groupName),
        lab: text(sessionData.lab),
        startsAt: text(sessionData.startsAt),
        endsAt: text(sessionData.endsAt),
        status: text(sessionData.status),
      },
      ...recap,
    };
  }

  return {
    cancelWaivedFinePayment,
    createFineCheckout,
    deleteLabSafely,
    getAslabAttendanceAnalytics,
    getAslabAttendanceRoster,
    importLab,
    issueAttendanceQr,
    midtransWebhook,
    sweepPendingPayments,
    syncFinePayment,
    resolveStudentByEmail,
    submitQrCheckIn,
  };
}
