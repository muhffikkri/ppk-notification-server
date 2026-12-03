import "dotenv/config";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import util from "node:util";
import admin from "firebase-admin";
import {
  fineCreatedEvents,
  fineWaivedEvents,
  inboxEntries,
  leaveEvents,
  leaveSubmittedEvents,
  pushMessage,
  scheduleChanged,
  sessionCancelledEvents,
  sessionCreatedEvents,
  sessionEvents,
} from "./pushEvents.js";
import {
  closeExpiredSession,
  dueSessionIds,
  classSessionPatch,
  openSessionPatch,
} from "./sessionActions.js";
import { settleWrite } from "./writeSettlement.js";
import { ActionError, createBackendActions } from "./backendActions.js";
import { createScheduleActions } from "./scheduleActions.js";
import { createAttendanceActions } from "./attendanceActions.js";
import { fineAmountFrom } from "./attendanceRules.js";
import { createEnrollmentActions } from "./enrollmentActions.js";
import {
  eligibilityKey,
  isNewDocument,
  stillEligibleFor,
} from "./watchHelpers.js";

const LOG_FILE = process.env.LOG_FILE || "./logs/server.log";
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
for (const level of ["log", "error", "warn", "info", "debug"]) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    const message = args
      .map((a) =>
        typeof a === "string"
          ? a
          : util.inspect(a, { depth: 4, breakLength: Infinity }),
      )
      .join(" ");
    const stamp = new Date().toISOString();
    const line = `[${stamp}] [${level.toUpperCase()}] ${message}\n`;
    try {
      fs.appendFileSync(LOG_FILE, line);
    } catch {}
    orig(`[${stamp}] [${level.toUpperCase()}] ${message}`);
  };
}

process.on("uncaughtException", (err) => {
  console.error("[fatal] uncaughtException", err);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  console.error("[fatal] unhandledRejection", err);
});

const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
if (!credPath) {
  console.error("Missing GOOGLE_APPLICATION_CREDENTIALS in .env");
  process.exit(1);
}
if (!process.env.EXPO_PUSH_ACCESS_TOKEN) {
  console.error("Missing EXPO_PUSH_ACCESS_TOKEN in .env");
  process.exit(1);
}

const serviceAccount = JSON.parse(fs.readFileSync(credPath, "utf8"));
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});
const db = admin.firestore();
const { FieldValue } = admin.firestore;

// QR tetap berfungsi tanpa secret tersetel, tetapi token gugur saat server
// restart. Set ATTENDANCE_QR_SECRET di produksi agar token stabil.
if (!process.env.ATTENDANCE_QR_SECRET) {
  console.warn("ATTENDANCE_QR_SECRET belum disetel; memakai secret sementara.");
}
const fineAmount = fineAmountFrom(process.env.FINE_AMOUNT);
const backendActions = createBackendActions({
  db,
  fineAmount,
  FieldValue,
  qrSecret: process.env.ATTENDANCE_QR_SECRET || "ppk-qr-local-secret",
  midtransKey: process.env.MIDTRANS_SERVER_KEY || "",
  // payment_transactions hanya ditulis server ini, jadi notifikasinya dikirim
  // langsung dari aksi pembayaran tanpa listener dan tanpa read tambahan.
  notify: (event) =>
    enqueue(event.eventId, event.eventTime, event.notices, event.source),
});
const attendanceActions = createAttendanceActions({
  db,
  fineAmount,
  notify: (event) =>
    enqueue(event.eventId, event.eventTime, event.notices, event.source),
});
const actions = {
  ...backendActions,
  ...createScheduleActions({ db }),
  ...attendanceActions.actions,
  ...createEnrollmentActions({ db, FieldValue }),
};

const jobs = db.collection("push_delivery");
const tokenPattern = /^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/;
const minute = 60_000;
const day = 24 * 60 * minute;
const sendWindow = 60 * minute;
// Jendela receipt sengaja tetap 24 menit: setelah itu job diselesaikan sebagai
// `unknown`, sehingga receipt yang tidak pernah datang tidak di-retry berjam-jam.
const receiptWindow = 24 * minute;
const queueInterval = Number(process.env.QUEUE_INTERVAL_MS || minute);
const sessionCloseInterval = Number(
  process.env.SESSION_CLOSE_INTERVAL_MS || minute,
);
const paymentSweepInterval = Number(
  process.env.PAYMENT_SWEEP_INTERVAL_MS || 5 * minute,
);
const previous = {
  sessions: new Map(),
  leave_requests: new Map(),
  fines: new Map(),
};
const ready = Object.fromEntries(
  Object.keys(previous).map((name) => [name, false]),
);
// Listener yang error berhenti permanen; cache-nya tidak lagi bisa dipercaya.
const watchFailed = Object.fromEntries(
  Object.keys(previous).map((name) => [name, false]),
);
let queueRunning = false;
let lastQueueAt = null;
let sessionCloseRunning = false;
let lastSessionCloseAt = null;
let paymentSweepRunning = false;
let lastPaymentSweepAt = null;

function stampOf(change) {
  return change.type === "added"
    ? change.doc.createTime
    : change.doc.updateTime;
}

function eventIdOf(name, change) {
  const stamp = stampOf(change);
  return `${name}:${change.doc.id}:${stamp?.toMillis?.() ?? Date.now()}`;
}

function eventTimeOf(change) {
  return stampOf(change)?.toDate?.().toISOString() ?? new Date().toISOString();
}

async function emitNotices(name, result, change) {
  if (!result?.notices.length) return;
  await enqueue(
    eventIdOf(name, change),
    eventTimeOf(change),
    result.notices,
    result.source,
  );
}

async function getTokens(uid) {
  const snap = await db
    .collection("users")
    .doc(uid)
    .collection("push_tokens")
    .get();
  return snap.docs
    .map((d) => ({ id: d.id, token: d.get("token") }))
    .filter((d) => typeof d.token === "string" && tokenPattern.test(d.token));
}

/**
 * Inbox selalu ditulis (Admin SDK). Push yang masih dalam jendela 60 menit
 * masuk antrean `push_delivery` dengan ID deterministik agar event yang
 * diulang tidak mengirim dobel.
 */
async function enqueue(eventId, eventTime, notices, source) {
  const occurredAt = Date.parse(eventTime) || Date.now();
  const sendUntil = occurredAt + sendWindow;
  const inbox = inboxEntries(eventId, notices, source, new Date(occurredAt));
  const inboxByKey = new Map(
    inbox.map((entry) => [entry.data.type + "/" + entry.uid, entry]),
  );
  // Satu event bisa menghasilkan beberapa notice untuk uid yang sama; token
  // dibaca sekali saja agar tidak menambah read Firestore per notice.
  const tokensByUid = new Map();
  const writer = db.bulkWriter();
  const writes = [];

  try {
    for (const entry of inbox) {
      writes.push(
        settleWrite(
          writer.create(
            db
              .collection("users")
              .doc(entry.uid)
              .collection("notifications")
              .doc(entry.id),
            entry.data,
          ),
        ),
      );
    }
    if (sendUntil > Date.now()) {
      for (const { recipients, ...notice } of notices) {
        for (const uid of recipients) {
          const entry = inboxByKey.get(notice.type + "/" + uid);
          let tokens = tokensByUid.get(uid);
          if (!tokens) {
            tokens = await getTokens(uid);
            tokensByUid.set(uid, tokens);
          }
          for (const device of tokens) {
            const id = createHash("sha256")
              .update(JSON.stringify([eventId, notice.type, uid, device.id]))
              .digest("hex");
            writes.push(
              settleWrite(
                writer.create(jobs.doc(id), {
                  ...notice,
                  uid,
                  title: entry.data.title,
                  body: entry.data.body,
                  notificationId: entry.id,
                  installationId: device.id,
                  phase: "send",
                  dueAt: occurredAt,
                  sendUntil,
                  expireAt: new Date(occurredAt + 7 * day),
                  attempts: 0,
                }),
              ),
            );
          }
        }
      }
    }
  } finally {
    await writer.close();
  }
  const failure = (await Promise.all(writes)).find(Boolean);
  if (failure) throw failure;
  void processQueue({ force: true });
}

async function callExpo(endpoint, body) {
  const response = await fetch(`https://exp.host/--/api/v2/push/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.EXPO_PUSH_ACCESS_TOKEN}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 429 || response.status >= 500)
    throw new Error("Expo push temporarily unavailable");
  if (!response.ok)
    return { status: "error", details: { error: "HTTP_" + response.status } };
  const { data } = await response.json();
  return endpoint === "send" ? data?.[0] : data?.[body.ids[0]];
}

/**
 * Satu antrean bisa berisi banyak job untuk sesi/denda yang sama (mis. satu
 * sesi untuk seluruh peserta). `reads` menyimpan hasil baca per entitas dalam
 * satu putaran, sehingga pemeriksaan kelayakan tidak menambah satu read per job.
 */
async function stillEligible(job, reads) {
  const key = eligibilityKey(job);
  if (!key) return true;
  let pending = reads.get(key);
  if (!pending) {
    pending = db.doc(key).get();
    reads.set(key, pending);
  }
  const snap = await pending;
  return stillEligibleFor(job, snap.exists ? snap.data() : null);
}

async function invalidateToken(ref, token) {
  await db.runTransaction(async (transaction) => {
    const current = await transaction.get(ref);
    if (current.get("token") === token) transaction.delete(ref);
  });
}

async function deliver(ref, reads) {
  const job = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.data();
    if (!data || typeof data.dueAt !== "number" || data.dueAt > Date.now())
      return null;
    transaction.update(ref, { dueAt: Date.now() + 5 * minute });
    return data;
  });
  if (!job) return;

  const finish = (phase, error = null) =>
    ref.update({
      phase,
      error,
      dueAt: FieldValue.delete(),
      token: FieldValue.delete(),
    });
  const retry = () =>
    ref.update({
      attempts: job.attempts + 1,
      dueAt: Date.now() + Math.min(30, 2 ** job.attempts) * minute,
    });
  const tokenRef = db
    .collection("users")
    .doc(job.uid)
    .collection("push_tokens")
    .doc(job.installationId);

  try {
    if (job.phase === "receipt") {
      if (Date.now() >= job.receiptUntil)
        return await finish("unknown", "receipt_missing");
      const receipt = await callExpo("getReceipts", { ids: [job.ticketId] });
      if (!receipt) return await retry();
      if (receipt.status === "ok") return await finish("accepted");
      const code = receipt.details?.error ?? "receipt_error";
      if (code === "DeviceNotRegistered")
        await invalidateToken(tokenRef, job.token);
      return await finish("failed", code);
    }

    if (Date.now() >= job.sendUntil || !(await stillEligible(job, reads)))
      return await finish("skipped");
    const token = (await tokenRef.get()).get("token");
    if (!tokenPattern.test(token)) return await finish("skipped");

    const ticket = await callExpo("send", [pushMessage(job, token)]);
    if (ticket?.status === "ok" && ticket.id) {
      return await ref.update({
        phase: "receipt",
        ticketId: ticket.id,
        token,
        dueAt: Date.now() + 15 * minute,
        receiptUntil: Date.now() + receiptWindow,
        attempts: 0,
      });
    }
    const code = ticket?.details?.error ?? "invalid_ticket";
    if (code === "DeviceNotRegistered") await invalidateToken(tokenRef, token);
    if (code === "MessageRateExceeded") return await retry();
    await finish("failed", code);
  } catch {
    console.warn("[push] delivery will be retried", {
      deliveryId: ref.id,
      phase: job.phase,
    });
    await retry();
  }
}

// dueAt setiap job yang belum selesai (`finish` menghapus field-nya). Dijaga
// listener agar timer per menit tidak membayar query kosong saat antrean sepi.
const pendingDueAt = new Map();
let pendingWatch = "loading"; // "loading" | "ready" | "failed"

function watchPendingJobs() {
  return jobs.where("dueAt", ">=", 0).onSnapshot(
    (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type === "removed") pendingDueAt.delete(change.doc.id);
        else pendingDueAt.set(change.doc.id, change.doc.get("dueAt"));
      }
      pendingWatch = "ready";
    },
    (err) => {
      pendingWatch = "failed";
      console.error("[watch] push_delivery error", err);
    },
  );
}

function hasDueJob(nowMs) {
  for (const dueAt of pendingDueAt.values()) {
    if (dueAt <= nowMs) return true;
  }
  return false;
}

/** `force` dipakai `enqueue`: job baru mungkin belum sampai ke listener. */
async function processQueue({ force = false } = {}) {
  if (queueRunning) return;
  if (!force && pendingWatch === "ready" && !hasDueJob(Date.now())) {
    lastQueueAt = new Date().toISOString();
    return;
  }
  queueRunning = true;
  try {
    const due = await jobs
      .where("dueAt", "<=", Date.now())
      .orderBy("dueAt")
      .limit(100)
      .get();
    const reads = new Map();
    for (let i = 0; i < due.size; i += 20) {
      await Promise.all(
        due.docs.slice(i, i + 20).map((job) => deliver(job.ref, reads)),
      );
    }
    lastQueueAt = new Date().toISOString();
  } catch (err) {
    console.error("[queue] error", err);
  } finally {
    queueRunning = false;
  }
}

const openFailureMessages = {
  session_not_found: "Sesi tidak ditemukan.",
  invalid_status: "Hanya sesi terjadwal yang bisa dibuka.",
  outside_window:
    "Sesi hanya bisa dibuka mulai 15 menit sebelum jadwal sampai waktu selesai.",
  active_session_conflict:
    "Asprak sudah memiliki sesi terbuka. Tutup sesi tersebut sebelum membuka sesi ini.",
  forbidden: "Kamu bukan asisten pada sesi ini.",
};

function openFailureStatus(reason) {
  if (reason === "session_not_found") return 404;
  if (reason === "forbidden" || reason === "unauthenticated") return 403;
  return 409;
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 16_384) reject(new Error("body_too_large"));
    });
    req.on("end", () => {
      if (raw.length > 16_384) return;
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

async function verifyBearer(req) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1];
  if (!token) {
    throw new ActionError("Harus login.", "unauthenticated", 401);
  }
  try {
    return (await admin.auth().verifyIdToken(token)).uid;
  } catch {
    throw new ActionError(
      "Sesi login tidak valid. Silakan login ulang.",
      "unauthenticated",
      401,
    );
  }
}

const ACTION_PATHS = {
  "/cancelAttendance": "cancelAttendance",
  "/claimPlacements": "claimPlacements",
  "/inviteAssistants": "inviteAssistants",
  "/placeStudents": "placeStudents",
  "/correctAttendance": "correctAttendance",
  "/createManualLeave": "createManualLeave",
  "/manualCheckIn": "manualCheckIn",
  "/createReplacementSession": "createReplacementSession",
  "/createSchedulePattern": "createSchedulePattern",
  "/rescheduleSession": "rescheduleSession",
  "/createFineCheckout": "createFineCheckout",
  "/deleteLabSafely": "deleteLabSafely",
  "/getAslabAttendanceAnalytics": "getAslabAttendanceAnalytics",
  "/getAslabAttendanceRoster": "getAslabAttendanceRoster",
  "/importLab": "importLab",
  "/issueAttendanceQr": "issueAttendanceQr",
  "/resolveStudentByEmail": "resolveStudentByEmail",
  "/submitQrCheckIn": "submitQrCheckIn",
  "/syncFinePayment": "syncFinePayment",
};

async function handleAction(req, res, name) {
  try {
    const uid = await verifyBearer(req);
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      throw new ActionError(
        "Isi permintaan tidak valid.",
        "invalid_argument",
        400,
      );
    }
    const data = await actions[name](uid, body);
    sendJson(res, 200, { ok: true, data });
  } catch (error) {
    if (error instanceof ActionError) {
      sendJson(res, error.status, {
        ok: false,
        reason: error.reason,
        message: error.message,
      });
      return;
    }
    console.error(`[action] ${name} error`, error);
    sendJson(res, 500, {
      ok: false,
      reason: "unknown_error",
      message: "Permintaan tidak dapat diproses.",
    });
  }
}

async function handleMidtransWebhook(req, res) {
  try {
    const body = await readJsonBody(req);
    const result = await actions.midtransWebhook(body);
    sendJson(res, result.status, result.body);
  } catch (error) {
    if (error instanceof ActionError) {
      sendJson(res, error.status, {
        ok: false,
        reason: error.reason,
        message: error.message,
      });
      return;
    }
    console.error("[midtrans] webhook error", error);
    sendJson(res, 500, { ok: false, reason: "unknown_error" });
  }
}

async function handleOpenSession(req, res) {
  const authorization = req.headers.authorization || "";
  const token = /^Bearer (.+)$/.exec(authorization)?.[1];
  if (!token) {
    sendJson(res, 401, {
      ok: false,
      reason: "unauthenticated",
      message: "Harus login.",
    });
    return;
  }

  let uid;
  try {
    uid = (await admin.auth().verifyIdToken(token)).uid;
  } catch {
    sendJson(res, 401, {
      ok: false,
      reason: "unauthenticated",
      message: "Sesi login tidak valid. Silakan login ulang.",
    });
    return;
  }

  const caller = await db.collection("users").doc(uid).get();
  const role = caller.exists ? caller.get("role") : null;
  if (role !== "assistant" && role !== "lab_assistant") {
    sendJson(res, 403, {
      ok: false,
      reason: "forbidden",
      message: "Hanya asisten sesi yang bisa membuka sesi.",
    });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, {
      ok: false,
      reason: "invalid_argument",
      message: "Isi permintaan tidak valid.",
    });
    return;
  }
  const sessionId =
    typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    sendJson(res, 400, {
      ok: false,
      reason: "invalid_argument",
      message: "sessionId tidak valid.",
    });
    return;
  }

  const result = await db.runTransaction(async (transaction) => {
    const sessionRef = db.collection("sessions").doc(sessionId);
    const snap = await transaction.get(sessionRef);
    if (!snap.exists) return { error: "session_not_found" };
    const session = { id: snap.id, ...snap.data() };
    const isAslab = role === "lab_assistant";
    if (!isAslab && !(session.assistantIds || []).includes(uid)) {
      return { error: "forbidden" };
    }

    const classSnap = session.classId
      ? await transaction.get(db.collection("classes").doc(session.classId))
      : null;
    const classPatch = classSessionPatch(
      classSnap?.exists ? classSnap.data() : null,
    );

    const openSnap = await transaction.get(
      db.collection("sessions").where("status", "==", "open"),
    );
    const openSessions = openSnap.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));
    const outcome = openSessionPatch(
      session,
      Date.now(),
      openSessions,
      uid,
      isAslab,
    );
    if (outcome.error) return outcome;

    transaction.update(sessionRef, { ...outcome.patch, ...classPatch });
    return outcome;
  });

  if (result.error) {
    const reason = result.error;
    sendJson(res, openFailureStatus(reason), {
      ok: false,
      reason,
      message: openFailureMessages[reason] ?? "Sesi tidak dapat dibuka.",
    });
    return;
  }
  sendJson(res, 200, { ok: true, sessionId });
}

/**
 * Sesi yang perlu ditutup. Watcher `sessions` sudah menyimpan semua sesi di
 * memori, jadi pengecekan per menit tidak membaca Firestore; query hanya
 * dipakai sebelum watcher siap atau setelah watcher gagal.
 */
async function findDueSessionIds() {
  const now = Date.now();
  if (ready.sessions && !watchFailed.sessions) {
    return dueSessionIds(previous.sessions, now);
  }
  // Filter status saja: filter endsAt juga membaca sesi lampau yang sudah
  // closed. Tanpa limit agar sesi terbaru tetap ikut diproses.
  const snap = await db
    .collection("sessions")
    .where("status", "in", ["open", "scheduled"])
    .get();
  return dueSessionIds(
    snap.docs.map((doc) => [doc.id, doc.data()]),
    now,
  );
}

/** Tutup sesi open dan tandai sesi terlewat yang sudah melewati endsAt. */
async function closeExpiredSessions() {
  if (sessionCloseRunning) return;
  sessionCloseRunning = true;
  try {
    let closed = 0;
    for (const id of await findDueSessionIds()) {
      const ref = db.collection("sessions").doc(id);
      const didClose = await db.runTransaction(async (transaction) => {
        const fresh = await transaction.get(ref);
        const patch = closeExpiredSession(fresh.data(), Date.now());
        if (!patch) return false;
        transaction.update(ref, patch);
        return true;
      });
      if (didClose) closed += 1;
    }
    lastSessionCloseAt = new Date().toISOString();
    if (closed) console.log(`[session] ditutup otomatis: ${closed}`);
    const expired = await attendanceActions.expireLeaves();
    if (expired) console.log(`[leave] kedaluwarsa: ${expired}`);
  } catch (err) {
    console.error("[session] auto-close error", err);
  } finally {
    sessionCloseRunning = false;
  }
}

/** Cadangan webhook: sinkronkan transaksi menunggu yang tertinggal. */
async function sweepPendingPayments() {
  if (paymentSweepRunning) return;
  paymentSweepRunning = true;
  try {
    const changed = await backendActions.sweepPendingPayments();
    lastPaymentSweepAt = new Date().toISOString();
    if (changed) console.log(`[midtrans] transaksi disinkronkan: ${changed}`);
  } catch (err) {
    console.error("[midtrans] sweep error", err);
  } finally {
    paymentSweepRunning = false;
  }
}

const ASLAB_CACHE_MS = 10 * minute;
let aslabCache = { ids: [], at: 0 };

/** UID Aslab untuk notifikasi jadwal; disimpan 10 menit agar hemat read. */
async function aslabIds() {
  if (Date.now() - aslabCache.at < ASLAB_CACHE_MS) return aslabCache.ids;
  const snap = await db
    .collection("users")
    .where("role", "==", "lab_assistant")
    .select()
    .get();
  aslabCache = { ids: snap.docs.map((d) => d.id), at: Date.now() };
  return aslabCache.ids;
}

/** Event `removed` membawa versi lama; baca ulang dokumen untuk status terbaru. */
async function freshDoc(collection, id) {
  const snap = await db.collection(collection).doc(id).get();
  return snap.exists ? snap.data() : null;
}

const handlers = {
  sessions: {
    added: (after, id) => ({
      notices: sessionCreatedEvents(after, id),
      source: after,
    }),
    modified: async (before, after, id) => ({
      notices: sessionEvents(
        before,
        after,
        id,
        scheduleChanged(before, after) ? await aslabIds() : [],
      ),
      source: after,
    }),
    // Sesi keluar dari query saat ditutup, terlewat, atau dibatalkan.
    removed: async (_before, _staleAfter, id) => {
      const after = await freshDoc("sessions", id);
      if (after?.status !== "cancelled") return null;
      return {
        notices: sessionCancelledEvents(after, id, await aslabIds()),
        source: after,
      };
    },
  },
  leave_requests: {
    added: async (after, id) => {
      if (typeof after.sessionId !== "string" || !after.sessionId) return null;
      const session = await freshDoc("sessions", after.sessionId);
      return {
        notices: leaveSubmittedEvents(after, id, session?.assistantIds),
        source: { ...after, groupName: session?.groupName },
      };
    },
    // Listener hanya berisi status `pending`, sehingga keputusan muncul sebagai
    // `removed`. Event `removed` membawa versi lama dokumen (masih pending),
    // jadi status keputusan dibaca ulang: satu read per keputusan izin.
    removed: async (before, _staleAfter, id) => {
      const after = await freshDoc("leave_requests", id);
      if (!after) return null;
      return { notices: leaveEvents(before, after, id), source: after };
    },
  },
  fines: {
    added: (after, id) => ({
      notices: fineCreatedEvents(after, id),
      source: after,
    }),
    // Denda keluar dari query unpaid saat dibayar atau dibebaskan.
    removed: async (before, _staleAfter, id) => {
      const after = await freshDoc("fines", id);
      if (!after) return null;
      if (after.status === "waived" && before.paymentOrderId) {
        backendActions
          .cancelWaivedFinePayment(before.paymentOrderId)
          .catch((err) => console.error("[midtrans] cancel error", id, err));
      }
      return { notices: fineWaivedEvents(before, after, id), source: after };
    },
  },
};

/**
 * Query listener dibatasi agar initial snapshot tidak membaca seluruh riwayat.
 * Dokumen yang keluar dari query muncul sebagai `removed` dengan data versi
 * lama; handler yang butuh status terbaru harus membacanya ulang.
 */
const watchedQueries = {
  sessions: () =>
    db.collection("sessions").where("status", "in", ["scheduled", "open"]),
  leave_requests: () =>
    db.collection("leave_requests").where("status", "==", "pending"),
  fines: () => db.collection("fines").where("status", "==", "unpaid"),
};

/** Perbarui cache satu dokumen lalu kirim notifikasi dari handler-nya. */
async function applyChange(name, map, change) {
  const id = change.doc.id;
  const after = change.doc.data();
  const before = map.get(id);
  if (change.type === "removed") map.delete(id);
  else map.set(id, after);

  // Handler bisa async (membaca dokumen lain), jadi hasilnya selalu ditunggu.
  let result;
  if (change.type === "added") {
    if (!isNewDocument(change)) return;
    result = await handlers[name].added?.(after, id);
  } else if (!before) {
    return;
  } else if (change.type === "removed") {
    result = await handlers[name].removed?.(before, after ?? {}, id);
  } else {
    result = await handlers[name].modified?.(before, after, id);
  }
  await emitNotices(name, result, change);
}

function watchCollection(name) {
  const map = previous[name];
  return watchedQueries[name]().onSnapshot(
    async (snap) => {
      if (!ready[name]) {
        snap.docs.forEach((d) => map.set(d.id, d.data()));
        ready[name] = true;
        console.log(`[watch] ${name} ready (${map.size} docs)`);
        return;
      }

      // Satu perubahan yang gagal tidak boleh menghentikan sisa snapshot.
      for (const change of snap.docChanges()) {
        try {
          await applyChange(name, map, change);
        } catch (err) {
          console.error(`[watch] ${name}/${change.doc.id} ${change.type} gagal`, err);
        }
      }
    },
    (err) => {
      watchFailed[name] = true;
      console.error(`[watch] ${name} error`, err);
    },
  );
}

const unsubs = Object.keys(handlers).map(watchCollection);
unsubs.push(watchPendingJobs());
const queueTimer = setInterval(() => void processQueue(), queueInterval);
queueTimer.unref();
const sessionCloseTimer = setInterval(
  () => void closeExpiredSessions(),
  sessionCloseInterval,
);
sessionCloseTimer.unref();
const paymentSweepTimer = setInterval(
  () => void sweepPendingPayments(),
  paymentSweepInterval,
);
paymentSweepTimer.unref();
void processQueue();
void closeExpiredSessions();

const port = Number(process.env.PORT || 8787);
const server = http.createServer((req, res) => {
  void (async () => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        ready,
        watched: Object.fromEntries(
          Object.entries(previous).map(([name, map]) => [name, map.size]),
        ),
        lastQueueAt,
        lastSessionCloseAt,
        lastPaymentSweepAt,
      });
      return;
    }
    if (pathname === "/openSession" && req.method === "POST") {
      try {
        await handleOpenSession(req, res);
      } catch (err) {
        console.error("[session] open error", err);
        if (!res.headersSent) {
          sendJson(res, 500, {
            ok: false,
            reason: "unknown_error",
            message: "Sesi tidak dapat dibuka.",
          });
        }
      }
      return;
    }
    if (pathname === "/webhooks/midtrans" && req.method === "POST") {
      await handleMidtransWebhook(req, res);
      return;
    }
    const action = ACTION_PATHS[pathname];
    if (action && req.method === "POST") {
      await handleAction(req, res, action);
      return;
    }
    res.writeHead(404);
    res.end();
  })();
});
server.listen(port, () => console.log(`[health] listening on :${port}`));

function shutdown() {
  console.log("Shutting down...");
  clearInterval(queueTimer);
  clearInterval(sessionCloseTimer);
  clearInterval(paymentSweepTimer);
  unsubs.forEach((unsubscribe) => unsubscribe());
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
