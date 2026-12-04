import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";

function midtransAuth(serverKey) {
  return "Basic " + Buffer.from(serverKey + ":").toString("base64");
}

function midtransSignature(orderId, statusCode, grossAmount, serverKey) {
  return createHash("sha512")
    .update(String(orderId) + String(statusCode) + String(grossAmount) + String(serverKey))
    .digest("hex");
}

/** Batas hidup halaman Snap; setelah itu transaksi diverifikasi ulang. */
const SNAP_EXPIRY_MINUTES = 60;
const SNAP_EXPIRY_MS = SNAP_EXPIRY_MINUTES * 60_000;

/** Midtrans menolak order_id lebih dari 50 karakter (Snap: transaction_details.order_id). */
const MIDTRANS_ORDER_ID_MAX = 50;
/** Order tanpa URL lebih muda dari ini dianggap masih disiapkan (ketuk ganda). */
const CHECKOUT_PREPARE_MS = 2 * 60_000;

/**
 * ID order Midtrans yang aman: unik per checkout dan tidak pernah melebihi
 * 50 karakter. Studi kasus: ID sesi + studentId bisa jauh melewati batas.
 */
function midtransOrderId(fineId, nowMs = Date.now(), nonce = "") {
  const stamp = Number(nowMs).toString(36);
  const suffix = createHash("sha256")
    .update(`${String(fineId)}:${nowMs}:${nonce}`)
    .digest("hex")
    .slice(0, 24);
  return `fine_${stamp}_${suffix}`.slice(0, MIDTRANS_ORDER_ID_MAX);
}

/** Signature webhook = SHA-512(order_id + status_code + gross_amount + ServerKey). */
function midtransSignatureMatches(payload, serverKey) {
  const orderId = String(payload?.order_id || "");
  const statusCode = String(payload?.status_code || "");
  const grossAmount = String(payload?.gross_amount || "");
  const received = Buffer.from(String(payload?.signature_key || ""), "utf8");
  if (!orderId || !statusCode || !grossAmount || !received.length) return false;
  const expected = Buffer.from(
    midtransSignature(orderId, statusCode, grossAmount, serverKey),
    "utf8",
  );
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function mapMidtransStatus(payload) {
  const tx = String(payload.transaction_status || "");
  const fraud = String(payload.fraud_status || "");
  if (tx === "capture") return fraud === "accept" ? "success" : "pending";
  if (tx === "settlement") return "success";
  if (tx === "pending") return "pending";
  if (["deny", "cancel", "expire", "failure"].includes(tx)) return "failed";
  return "pending";
}

const ageMs = (iso, nowMs) => nowMs - Date.parse(iso || "");

/**
 * Keputusan checkout untuk satu denda. Denda yang dibayar hanya milik
 * Praktikan sendiri dan masih belum dibayar (asumsi 46–47).
 */
function checkoutDecision({ fine, uid, activeTx, nowMs }) {
  if (!fine) {
    return { action: "reject", code: "not-found", message: "Tagihan tidak ditemukan." };
  }
  if (fine.studentId !== uid) {
    return { action: "reject", code: "permission-denied", message: "Bukan tagihan Anda." };
  }
  if (fine.status === "paid") {
    return { action: "reject", code: "failed-precondition", message: "Tagihan sudah dibayar." };
  }
  if (fine.status !== "unpaid") {
    return { action: "reject", code: "failed-precondition", message: "Tagihan sudah dibebaskan." };
  }
  if (!activeTx || activeTx.status !== "pending") return { action: "create" };

  const age = ageMs(activeTx.createdAt, nowMs);
  if (activeTx.snapRedirectUrl) {
    return age < SNAP_EXPIRY_MS ? { action: "reuse" } : { action: "verify" };
  }
  if (age < CHECKOUT_PREPARE_MS) {
    return {
      action: "reject",
      code: "failed-precondition",
      message: "Pembayaran sedang disiapkan. Coba lagi sebentar.",
    };
  }
  return { action: "verify" };
}

const sameAmount = (a, b) => Math.round(Number(a)) === Math.round(Number(b));

/**
 * Perubahan transaksi dan denda dari status resmi Midtrans. `official` null
 * berarti Midtrans belum mengenal order itu (Snap belum dipilih metodenya).
 * Status transaksi tidak pernah turun dari success, dan denda yang sudah
 * dibebaskan tidak pernah menjadi lunas (§6 proses bisnis).
 */
function webhookTransition({
  orderId,
  tx,
  fine,
  official,
  nowIso,
  deleteField,
  failureReason,
}) {
  if (tx.status === "success") return { skip: "already_success" };

  let payload = official;
  if (!payload) {
    if (ageMs(tx.createdAt, Date.parse(nowIso)) < SNAP_EXPIRY_MS) {
      return { skip: "not_started" };
    }
    payload = { transaction_status: "expire", gross_amount: tx.amount };
  }
  const status = mapMidtransStatus(payload);
  if (tx.status === "failed" && status !== "success") return { skip: "already_failed" };
  if (tx.status === status) return { skip: "unchanged" };
  if (!sameAmount(payload.gross_amount ?? tx.amount, tx.amount)) {
    return { skip: "amount_mismatch" };
  }

  const txPatch = {
    status,
    updatedAt: nowIso,
    midtransTransactionId: payload.transaction_id || tx.midtransTransactionId || null,
    paymentType: payload.payment_type || tx.paymentType || null,
  };
  let finePatch = null;
  const ownFine = fine && fine.studentId === tx.studentId ? fine : null;

  if (status === "success") {
    txPatch.paidAt = payload.settlement_time || payload.transaction_time || nowIso;
    if (ownFine?.status === "unpaid") {
      finePatch = {
        status: "paid",
        paidAt: txPatch.paidAt,
        paymentOrderId: deleteField,
        updatedAt: nowIso,
      };
    } else if (ownFine?.status === "waived") {
      txPatch.reconciliation = "paid_after_waived";
    } else if (ownFine?.status === "paid") {
      txPatch.reconciliation = "duplicate_payment";
    }
  }
  if (status === "failed") {
    txPatch.failureReason =
      failureReason || String(payload.transaction_status || "failed");
    if (ownFine?.paymentOrderId === orderId) {
      finePatch = { paymentOrderId: deleteField, updatedAt: nowIso };
    }
  }
  return { txPatch, finePatch };
}

export {
  CHECKOUT_PREPARE_MS,
  MIDTRANS_ORDER_ID_MAX,
  SNAP_EXPIRY_MINUTES,
  SNAP_EXPIRY_MS,
  checkoutDecision,
  mapMidtransStatus,
  midtransAuth,
  midtransOrderId,
  midtransSignature,
  midtransSignatureMatches,
  webhookTransition,
};
