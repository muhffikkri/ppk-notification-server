import assert from "node:assert/strict";
import test from "node:test";

import {
  MIDTRANS_ORDER_ID_MAX,
  SNAP_EXPIRY_MINUTES,
  checkoutDecision,
  mapMidtransStatus,
  midtransOrderId,
  midtransSignature,
  midtransSignatureMatches,
  webhookTransition,
} from "../src/paymentRules.js";

test("status Midtrans dipetakan monotonic", () => {
  assert.equal(mapMidtransStatus({ transaction_status: "settlement" }), "success");
  assert.equal(mapMidtransStatus({ transaction_status: "capture", fraud_status: "accept" }), "success");
  assert.equal(mapMidtransStatus({ transaction_status: "capture", fraud_status: "challenge" }), "pending");
  assert.equal(mapMidtransStatus({ transaction_status: "expire" }), "failed");
  assert.equal(
    midtransSignature("fine_1", "200", "10000", "key"),
    midtransSignature("fine_1", "200", "10000", "key"),
  );
});

test("order_id Midtrans tidak melebihi 50 karakter", () => {
  const longFineId = "fine_" + "s".repeat(120) + "_budi";
  const orderId = midtransOrderId(longFineId, 1_764_000_000_000, "budi");
  assert.ok(orderId.length <= MIDTRANS_ORDER_ID_MAX, orderId);
  assert.match(orderId, /^fine_[a-z0-9]+_[a-f0-9]{24}$/);
  assert.notEqual(
    orderId,
    midtransOrderId(longFineId, 1_764_000_000_001, "budi"),
  );
});

test("signature webhook dibandingkan utuh", () => {
  const payload = {
    order_id: "fine_1",
    status_code: "200",
    gross_amount: "10000.00",
    signature_key: midtransSignature("fine_1", "200", "10000.00", "key"),
  };
  assert.equal(midtransSignatureMatches(payload, "key"), true);
  assert.equal(midtransSignatureMatches(payload, "kunci-lain"), false);
  assert.equal(
    midtransSignatureMatches({ ...payload, signature_key: "abc" }, "key"),
    false,
  );
  assert.equal(
    midtransSignatureMatches({ ...payload, gross_amount: "" }, "key"),
    false,
  );
});

const NOW = Date.parse("2026-12-03T10:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const minutesAgo = (m) => new Date(NOW - m * 60_000).toISOString();
const DEL = Symbol("delete");
const unpaid = { studentId: "budi", status: "unpaid", amount: 10000 };

test("checkout menolak tagihan orang lain, lunas, dan dibebaskan", () => {
  const decide = (fine) =>
    checkoutDecision({ fine, uid: "budi", activeTx: null, nowMs: NOW });
  assert.equal(decide(null).code, "not-found");
  assert.equal(decide({ ...unpaid, studentId: "ani" }).code, "permission-denied");
  assert.equal(decide({ ...unpaid, status: "paid" }).message, "Tagihan sudah dibayar.");
  assert.equal(decide({ ...unpaid, status: "waived" }).message, "Tagihan sudah dibebaskan.");
  assert.equal(decide(unpaid).action, "create");
});

test("checkout memakai ulang, menunggu, atau memverifikasi order aktif", () => {
  const decide = (activeTx) =>
    checkoutDecision({ fine: unpaid, uid: "budi", activeTx, nowMs: NOW }).action;
  const pending = { status: "pending", snapRedirectUrl: "https://snap" };
  assert.equal(decide({ ...pending, createdAt: minutesAgo(5) }), "reuse");
  assert.equal(decide({ ...pending, createdAt: minutesAgo(SNAP_EXPIRY_MINUTES + 1) }), "verify");
  assert.equal(decide({ status: "pending", snapRedirectUrl: null, createdAt: minutesAgo(0.5) }), "reject");
  assert.equal(decide({ status: "pending", snapRedirectUrl: null, createdAt: minutesAgo(5) }), "verify");
  assert.equal(decide({ ...pending, status: "failed", createdAt: minutesAgo(5) }), "create");
});

const pendingTx = {
  status: "pending",
  studentId: "budi",
  fineId: "fine_s1_budi",
  amount: 10000,
  createdAt: minutesAgo(5),
};
const settle = {
  transaction_status: "settlement",
  gross_amount: "10000.00",
  settlement_time: "2026-12-03 17:01:00",
  transaction_id: "mid-1",
  payment_type: "bank_transfer",
};
const run = (over = {}) =>
  webhookTransition({
    orderId: "order-1",
    tx: pendingTx,
    fine: { ...unpaid, paymentOrderId: "order-1" },
    official: settle,
    nowIso: NOW_ISO,
    deleteField: DEL,
    ...over,
  });

test("settlement melunasi denda tanpa menyentuh data lain", () => {
  const { txPatch, finePatch } = run();
  assert.equal(txPatch.status, "success");
  assert.equal(txPatch.paidAt, "2026-12-03 17:01:00");
  assert.equal(txPatch.paymentType, "bank_transfer");
  assert.deepEqual(Object.keys(finePatch).sort(), ["paidAt", "paymentOrderId", "status", "updatedAt"]);
  assert.equal(finePatch.status, "paid");
  assert.equal(finePatch.paymentOrderId, DEL);
});

test("webhook ulang, urutan terbalik, dan nominal beda diabaikan", () => {
  assert.equal(run({ tx: { ...pendingTx, status: "success" } }).skip, "already_success");
  assert.equal(
    run({ tx: { ...pendingTx, status: "failed" }, official: { ...settle, transaction_status: "pending" } }).skip,
    "already_failed",
  );
  assert.equal(run({ official: { ...settle, transaction_status: "pending" } }).skip, "unchanged");
  assert.equal(run({ official: { ...settle, gross_amount: "5000.00" } }).skip, "amount_mismatch");
});

test("sukses terlambat setelah gagal tetap diterima", () => {
  assert.equal(run({ tx: { ...pendingTx, status: "failed" } }).txPatch.status, "success");
});

test("uang masuk untuk denda dibebaskan atau sudah lunas ditandai rekonsiliasi", () => {
  const waived = run({ fine: { ...unpaid, status: "waived" } });
  assert.equal(waived.txPatch.reconciliation, "paid_after_waived");
  assert.equal(waived.finePatch, null);
  const paid = run({ fine: { ...unpaid, status: "paid" } });
  assert.equal(paid.txPatch.reconciliation, "duplicate_payment");
  assert.equal(paid.finePatch, null);
});

test("gagal melepas order aktif dan denda tetap belum dibayar", () => {
  const { txPatch, finePatch } = run({ official: { ...settle, transaction_status: "expire" } });
  assert.equal(txPatch.status, "failed");
  assert.equal(txPatch.failureReason, "expire");
  assert.deepEqual(finePatch, { paymentOrderId: DEL, updatedAt: NOW_ISO });
  const other = run({
    official: { ...settle, transaction_status: "deny" },
    fine: { ...unpaid, paymentOrderId: "order-2" },
  });
  assert.equal(other.finePatch, null);
  assert.equal(
    run({ official: { ...settle, transaction_status: "cancel" }, failureReason: "fine_waived" }).txPatch.failureReason,
    "fine_waived",
  );
});

test("order yang belum dikenal Midtrans kedaluwarsa setelah batas Snap", () => {
  assert.equal(run({ official: null }).skip, "not_started");
  const expired = run({
    official: null,
    tx: { ...pendingTx, createdAt: minutesAgo(SNAP_EXPIRY_MINUTES + 1) },
  });
  assert.equal(expired.txPatch.status, "failed");
  assert.equal(expired.txPatch.failureReason, "expire");
});
