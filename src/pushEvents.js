import { createHash } from "node:crypto";

const scheduleFields = ["startsAt", "endsAt", "lab", "labId"];
const titles = {
  session_opened: "Sesi praktikum dibuka",
  session_scheduled: "Jadwal praktikum baru",
  schedule_changed: "Jadwal praktikum berubah",
  session_cancelled: "Sesi praktikum dibatalkan",
  leave_submitted: "Pengajuan izin baru",
  leave_manual: "Izin dicatat Asprak",
  attendance_manual: "Kamu diabsenkan Asprak",
  fine_waived: "Denda dibebaskan",
  leave_decided: "Keputusan izin tersedia",
  fine_issued: "Tagihan denda baru",
  payment_success: "Pembayaran denda berhasil",
  payment_failed: "Pembayaran denda perlu tindakan",
};
const defaultBody = "Buka PPK Mobile untuk melihat detail.";
const maxBodyLength = 160;

const timeFormat = new Intl.DateTimeFormat("id-ID", {
  timeZone: "Asia/Jakarta",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function when(iso) {
  const date = new Date(text(iso));
  return Number.isNaN(date.getTime()) ? "" : timeFormat.format(date) + " WIB";
}

const validUid = (uid) =>
  typeof uid === "string" && uid.length > 0 && !uid.includes("/");

function uidsOf(...lists) {
  return [
    ...new Set(lists.flatMap((list) => (Array.isArray(list) ? list : []))),
  ].filter(validUid);
}

const participantsOf = (session) => uidsOf(session.participantIds);

export function sessionCreatedEvents(created, sessionId) {
  const recipients = participantsOf(created);
  if (!recipients.length || created.status !== "scheduled") return [];
  return [{ type: "session_scheduled", sessionId, recipients }];
}

export function scheduleChanged(before, after) {
  return scheduleFields.some(
    (field) => (before[field] ?? null) !== (after[field] ?? null),
  );
}

/** Sesi dibuka ke Praktikan; jadwal digeser ke Praktikan dan Aslab. */
export function sessionEvents(before, after, sessionId, aslabIds = []) {
  const recipients = participantsOf(after);
  const events = [];
  if (
    recipients.length &&
    before.status === "scheduled" &&
    after.status === "open"
  ) {
    events.push({ type: "session_opened", sessionId, recipients });
  }
  const changedFor = uidsOf(recipients, aslabIds);
  if (changedFor.length && scheduleChanged(before, after)) {
    events.push({
      type: "schedule_changed",
      sessionId,
      recipients: changedFor,
    });
  }
  return events;
}

/** Sesi yang keluar dari query karena dibatalkan: Praktikan kelas dan Aslab. */
export function sessionCancelledEvents(after, sessionId, aslabIds = []) {
  if (after?.status !== "cancelled") return [];
  const recipients = uidsOf(after.participantIds, aslabIds);
  return recipients.length
    ? [{ type: "session_cancelled", sessionId, recipients }]
    : [];
}

/** Pengajuan izin baru ke Asprak sesi. */
export function leaveSubmittedEvents(leave, leaveId, assistantIds) {
  if (leave?.status !== "pending" || leave.manual) return [];
  const recipients = uidsOf(assistantIds);
  return recipients.length
    ? [{ type: "leave_submitted", leaveId, recipients }]
    : [];
}

/** Izin manual atau absen manual oleh Asprak, ke Praktikan yang bersangkutan. */
export function manualEvents(type, studentId, ids) {
  return validUid(studentId) ? [{ type, ...ids, recipients: [studentId] }] : [];
}

/** Denda yang keluar dari query unpaid karena dibebaskan. */
export function fineWaivedEvents(before, after, fineId) {
  if (before?.status !== "unpaid" || after?.status !== "waived") return [];
  if (!validUid(after.studentId) || after.studentId !== before.studentId)
    return [];
  return [{ type: "fine_waived", fineId, recipients: [after.studentId] }];
}

export function leaveEvents(before, after, leaveId) {
  if (
    before.status !== "pending" ||
    !["approved", "rejected"].includes(after.status) ||
    typeof before.studentId !== "string" ||
    !before.studentId ||
    before.studentId.includes("/") ||
    before.studentId !== after.studentId
  )
    return [];
  return [{ type: "leave_decided", leaveId, recipients: [after.studentId] }];
}

export function fineCreatedEvents(fine, fineId) {
  if (
    !fine ||
    typeof fine.studentId !== "string" ||
    !fine.studentId ||
    fine.studentId.includes("/") ||
    fine.status !== "unpaid"
  )
    return [];
  return [{ type: "fine_issued", fineId, recipients: [fine.studentId] }];
}

export function paymentEvents(before, after) {
  if (
    !before ||
    !after ||
    before.status === after.status ||
    typeof after.studentId !== "string" ||
    !after.studentId ||
    after.studentId.includes("/") ||
    !["success", "failed"].includes(after.status) ||
    // Praktikan sudah menerima "denda dibebaskan"; pembatalan tidak dikabarkan lagi.
    after.failureReason === "fine_waived"
  )
    return [];
  return [
    {
      type: after.status === "success" ? "payment_success" : "payment_failed",
      fineId: after.fineId,
      recipients: [after.studentId],
    },
  ];
}

/**
 * Judul & isi notifikasi untuk satu event. `source` adalah dokumen sesi/izin/
 * denda setelah perubahan. Alasan izin dan catatan asisten sengaja tidak
 * dimasukkan karena isi notifikasi bisa tampil di layar kunci.
 */
export function noticeContent(type, source = {}) {
  const title = titles[type] ?? "Notifikasi PPK Mobile";
  const name = [text(source.courseName), text(source.groupName)]
    .filter(Boolean)
    .join(" · ");
  const schedule = when(source.startsAt);
  const lab = text(source.lab);
  const atLab = lab ? " di " + lab : "";
  let body = "";

  if (type === "session_scheduled" && name) {
    body = name + (schedule ? " — " + schedule : "") + atLab + ".";
  } else if (type === "session_opened" && name) {
    body = name + " sudah dibuka. Silakan presensi dari area lab.";
  } else if (type === "schedule_changed" && name) {
    body = name + " kini " + (schedule || "berubah") + atLab + ".";
  } else if (type === "session_cancelled" && name) {
    body = name + (schedule ? " " + schedule : "") + " dibatalkan.";
  } else if (type === "leave_submitted") {
    const who = text(source.studentName);
    body =
      (who || "Praktikan") +
      " mengajukan izin" +
      (name ? " untuk " + name : "") +
      ".";
  } else if (type === "leave_manual") {
    body = "Asprak mencatat izinmu" + (name ? " untuk " + name : "") + ".";
  } else if (type === "attendance_manual") {
    body = "Asprak mencatat kehadiranmu" + (name ? " di " + name : "") + ".";
  } else if (type === "fine_waived") {
    body =
      "Denda" + (name ? " " + name : "") + " dibebaskan. Tidak perlu dibayar.";
  } else if (type === "leave_decided") {
    const decision =
      source.status === "approved"
        ? "disetujui"
        : source.status === "rejected"
          ? "ditolak"
          : "sudah diputuskan";
    body = "Izin " + (name || "praktikum") + " " + decision + ".";
  } else if (type === "fine_issued") {
    const amount =
      typeof source.amount === "number"
        ? "Rp " + Math.round(source.amount).toLocaleString("id-ID")
        : "denda";
    body =
      "Tagihan " +
      amount +
      (name ? " untuk " + name : "") +
      ". Buka aplikasi untuk detail.";
  } else if (type === "payment_success") {
    body =
      "Pembayaran denda " + (name || "praktikum") + " berhasil diverifikasi.";
  } else if (type === "payment_failed") {
    body =
      "Pembayaran denda " +
      (name || "praktikum") +
      " gagal atau perlu tindakan lanjutan.";
  }

  body = body || defaultBody;
  return {
    title,
    body:
      body.length > maxBodyLength
        ? body.slice(0, maxBodyLength - 1) + "…"
        : body,
  };
}

/** ID inbox deterministik: event yang diulang tidak membuat notifikasi ganda. */
export function inboxId(eventId, type, uid) {
  return createHash("sha256")
    .update(JSON.stringify([eventId, type, uid]))
    .digest("hex")
    .slice(0, 40);
}

/**
 * Dokumen `users/{uid}/notifications/{id}` untuk setiap penerima event.
 */
export function inboxEntries(eventId, notices, source, now = new Date()) {
  const entries = [];
  for (const { recipients, ...notice } of notices) {
    const content = noticeContent(notice.type, source);
    for (const uid of new Set(recipients)) {
      entries.push({
        uid,
        id: inboxId(eventId, notice.type, uid),
        data: {
          type: notice.type,
          ...content,
          ...(notice.sessionId ? { sessionId: notice.sessionId } : {}),
          ...(notice.leaveId ? { leaveId: notice.leaveId } : {}),
          ...(notice.fineId ? { fineId: notice.fineId } : {}),
          createdAt: now.toISOString(),
          readAt: null,
        },
      });
    }
  }
  return entries;
}

export function pushMessage(job, token) {
  return {
    to: token,
    title: job.title ?? titles[job.type],
    body: job.body ?? defaultBody,
    channelId: "practicum",
    sound: "default",
    ttl: Math.max(1, Math.floor((job.sendUntil - Date.now()) / 1000)),
    data: {
      recipientUid: job.uid,
      type: job.type,
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      ...(job.leaveId ? { leaveId: job.leaveId } : {}),
      ...(job.fineId ? { fineId: job.fineId } : {}),
      ...(job.notificationId ? { notificationId: job.notificationId } : {}),
    },
  };
}
