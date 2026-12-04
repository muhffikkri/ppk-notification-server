import assert from "node:assert/strict";
import test from "node:test";

import { createBackendActions } from "../src/backendActions.js";
import { MIDTRANS_ORDER_ID_MAX, midtransSignature } from "../src/paymentRules.js";
import { createFakeDb, fakeFieldValue } from "./fakeFirestore.js";

const originalFetch = globalThis.fetch;
const SERVER_KEY = "server-key";
const SNAP_URL = "https://app.sandbox.midtrans.com/snap/v1/transactions";
/** ID sesi + studentId membuat fineId melewati batas 50 karakter Midtrans. */
const FINE_ID = `fine_${"s".repeat(80)}_budi`;
const UID = "budi";

const response = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});

function createHarness() {
  const db = createFakeDb();
  const calls = [];
  const notifications = [];
  const midtrans = {
    /** Payload status resmi; null berarti Midtrans belum mengenal order. */
    status: null,
    snapError: null,
    cancelCode: "200",
  };

  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    if (url === SNAP_URL) {
      if (midtrans.snapError) {
        return response(500, { error_messages: [midtrans.snapError] });
      }
      return response(200, {
        token: "snap-token",
        redirect_url: "https://snap.example/" + body.transaction_details.order_id,
      });
    }
    if (url.endsWith("/cancel")) {
      return response(200, { status_code: midtrans.cancelCode });
    }
    if (url.endsWith("/status")) {
      return midtrans.status
        ? response(200, { status_code: "200", ...midtrans.status })
        : response(200, { status_code: "404" });
    }
    throw new Error("URL tak dikenal: " + url);
  };

  const actions = createBackendActions({
    db,
    FieldValue: fakeFieldValue,
    midtransKey: SERVER_KEY,
    fineAmount: () => 10_000,
    notify: async (event) => notifications.push(event),
  });

  return { db, calls, notifications, midtrans, actions };
}

async function seedFine(db, overrides = {}) {
  await db.collection("users").doc(UID).set({
    displayName: "Budi Santoso",
    email: "budi@example.com",
  });
  await db.collection("fines").doc(FINE_ID).set({
    studentId: UID,
    sessionId: "sess-1",
    courseName: "Praktikum Jaringan",
    amount: 10_000,
    status: "unpaid",
    ...overrides,
  });
}

const readDoc = async (db, collection, id) =>
  (await db.collection(collection).doc(id).get()).data();

test("checkout memakai order_id <= 50 karakter dan menyimpan transaksi", async (t) => {
  const { db, calls, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);

  const result = await actions.createFineCheckout(UID, { fineId: FINE_ID });

  assert.equal(result.ok, true);
  assert.ok(result.orderId.length <= MIDTRANS_ORDER_ID_MAX, result.orderId);
  const snap = calls.find((call) => call.url === SNAP_URL);
  assert.equal(snap.body.transaction_details.order_id, result.orderId);
  assert.ok(snap.body.item_details[0].id.length <= 50);
  assert.equal(
    snap.body.item_details[0].price,
    snap.body.transaction_details.gross_amount,
  );

  const tx = await readDoc(db, "payment_transactions", result.orderId);
  assert.equal(tx.status, "pending");
  assert.equal(tx.fineId, FINE_ID);
  assert.equal(tx.snapRedirectUrl, result.redirectUrl);
  assert.equal(
    (await readDoc(db, "fines", FINE_ID)).paymentOrderId,
    result.orderId,
  );
});

test("checkout ulang memakai halaman Snap yang masih berlaku", async (t) => {
  const { db, calls, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);

  const first = await actions.createFineCheckout(UID, { fineId: FINE_ID });
  const second = await actions.createFineCheckout(UID, { fineId: FINE_ID });

  assert.equal(second.orderId, first.orderId);
  assert.equal(second.redirectUrl, first.redirectUrl);
  assert.equal(calls.filter((call) => call.url === SNAP_URL).length, 1);
});

test("checkout menolak tagihan milik praktikan lain", async (t) => {
  const { db, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);

  await assert.rejects(
    actions.createFineCheckout("siti", { fineId: FINE_ID }),
    /Bukan tagihan Anda/,
  );
});

test("webhook bersignature salah tidak mengubah status", async (t) => {
  const { db, calls, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);
  const { orderId } = await actions.createFineCheckout(UID, { fineId: FINE_ID });
  const callsBefore = calls.length;

  const result = await actions.midtransWebhook({
    order_id: orderId,
    status_code: "200",
    gross_amount: "10000.00",
    signature_key: "0".repeat(128),
  });

  assert.equal(result.status, 403);
  assert.equal(result.body.reason, "invalid_signature");
  assert.equal(calls.length, callsBefore, "status Midtrans tidak boleh diambil");
  assert.equal((await readDoc(db, "fines", FINE_ID)).status, "unpaid");
  assert.equal((await readDoc(db, "payment_transactions", orderId)).status, "pending");
});

test("webhook sah melunasi denda dan mengirim notifikasi sukses", async (t) => {
  const { db, notifications, midtrans, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);
  const { orderId } = await actions.createFineCheckout(UID, { fineId: FINE_ID });
  midtrans.status = {
    transaction_status: "settlement",
    gross_amount: "10000.00",
    transaction_id: "midtrans-1",
    payment_type: "qris",
    settlement_time: "2026-12-02T10:00:00.000Z",
  };
  const payload = {
    order_id: orderId,
    status_code: "200",
    gross_amount: "10000.00",
    signature_key: midtransSignature(orderId, "200", "10000.00", SERVER_KEY),
  };

  const result = await actions.midtransWebhook(payload);

  assert.equal(result.status, 200);
  const fine = await readDoc(db, "fines", FINE_ID);
  assert.equal(fine.status, "paid");
  assert.equal(fine.paidAt, "2026-12-02T10:00:00.000Z");
  assert.equal(fine.paymentOrderId, undefined);
  const tx = await readDoc(db, "payment_transactions", orderId);
  assert.equal(tx.status, "success");
  assert.equal(tx.midtransTransactionId, "midtrans-1");
  assert.equal(tx.paymentType, "qris");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].notices[0].type, "payment_success");
  assert.equal(notifications[0].eventId, `payment_transactions:${orderId}:success`);
});

test("syncFinePayment memakai status resmi Midtrans", async (t) => {
  const { db, midtrans, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);
  const { orderId } = await actions.createFineCheckout(UID, { fineId: FINE_ID });

  const pending = await actions.syncFinePayment(UID, { fineId: FINE_ID });
  assert.equal(pending.fineStatus, "unpaid");

  midtrans.status = {
    transaction_status: "settlement",
    gross_amount: "10000.00",
    transaction_id: "midtrans-2",
  };
  const paid = await actions.syncFinePayment(UID, { fineId: FINE_ID });
  assert.equal(paid.fineStatus, "paid");

  await assert.rejects(
    actions.syncFinePayment("siti", { fineId: FINE_ID }),
    /Bukan tagihan Anda/,
  );
  assert.equal((await readDoc(db, "payment_transactions", orderId)).status, "success");
});

test("denda dibebaskan membatalkan transaksi tanpa notifikasi gagal", async (t) => {
  const { db, notifications, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);
  const { orderId } = await actions.createFineCheckout(UID, { fineId: FINE_ID });
  await db.collection("fines").doc(FINE_ID).update({ status: "waived" });

  await actions.cancelWaivedFinePayment(orderId);

  const tx = await readDoc(db, "payment_transactions", orderId);
  assert.equal(tx.status, "failed");
  assert.equal(tx.failureReason, "fine_waived");
  assert.equal((await readDoc(db, "fines", FINE_ID)).paymentOrderId, undefined);
  assert.equal(notifications.length, 0);
});

test("penyapu menyinkronkan order pending yang kedaluwarsa", async (t) => {
  const { db, midtrans, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);
  const { orderId } = await actions.createFineCheckout(UID, { fineId: FINE_ID });
  await db.collection("payment_transactions").doc(orderId).update({
    createdAt: new Date(Date.now() - 20 * 60_000).toISOString(),
  });
  midtrans.status = {
    transaction_status: "expire",
    gross_amount: "10000.00",
  };

  const changed = await actions.sweepPendingPayments();

  assert.equal(changed, 1);
  assert.equal((await readDoc(db, "payment_transactions", orderId)).status, "failed");
  assert.equal((await readDoc(db, "fines", FINE_ID)).paymentOrderId, undefined);
});

test("kegagalan Snap menandai transaksi gagal dan bisa diulang", async (t) => {
  const { db, notifications, midtrans, actions } = createHarness();
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await seedFine(db);
  midtrans.snapError = "transaction_details.order_id is too long";

  await assert.rejects(
    actions.createFineCheckout(UID, { fineId: FINE_ID }),
    /Gagal membuat transaksi pembayaran/,
  );

  const fine = await readDoc(db, "fines", FINE_ID);
  assert.equal(fine.paymentOrderId, undefined);
  const transactions = await db
    .collection("payment_transactions")
    .where("fineId", "==", FINE_ID)
    .get();
  assert.equal(transactions.docs.length, 1);
  const failed = transactions.docs[0].data();
  assert.equal(failed.status, "failed");
  assert.match(failed.failureReason, /order_id is too long/);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].notices[0].type, "payment_failed");
});
