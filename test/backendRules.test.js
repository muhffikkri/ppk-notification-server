import assert from "node:assert/strict";
import test from "node:test";

import {
  QR_SLOT_MS,
  isLeaveBlockingCheckIn,
  issueQrToken,
  validateQrCheckIn,
  verifyQrToken,
} from "../src/backendRules.js";

const secret = "test-only-secret";
const now = 1_764_000_000_000;
const lab = {
  labId: "lab-rpl",
  isActive: true,
  radiusMeters: 50,
  location: { latitude: -7.05068, longitude: 110.43828 },
};
const session = {
  status: "open",
  labId: "lab-rpl",
  participantIds: ["budi"],
  startsAtMs: now - 10 * 60_000,
  endsAtMs: now + 50 * 60_000,
};
const inside = { latitude: -7.05068, longitude: 110.43828, accuracyMeters: 15 };

test("hanya izin approved yang memblokir presensi", () => {
  assert.equal(isLeaveBlockingCheckIn({ status: "approved" }), true);
  assert.equal(isLeaveBlockingCheckIn({ status: "pending" }), false);
  assert.equal(isLeaveBlockingCheckIn(null), false);
});

test("token QR berputar tiap slot dan terverifikasi dengan secret sama", () => {
  const issued = issueQrToken("session-01", secret, now);
  assert.equal(issued?.token.split(".")[0], "session-01");
  assert.equal(issued?.slot % QR_SLOT_MS, 0);
  assert.equal(verifyQrToken(issued?.token, secret, now), "session-01");
  assert.equal(
    verifyQrToken(issued?.token, secret, now + QR_SLOT_MS),
    "session-01",
  );
  assert.equal(
    verifyQrToken(issued?.token, secret, now + 2 * QR_SLOT_MS),
    null,
  );
  assert.equal(verifyQrToken(issued?.token, "secret-lain", now), null);
  assert.equal(issueQrToken("../users/abc", secret, now), null);
});

test("validasi presensi memakai radius lab dan akurasi dari server", () => {
  assert.deepEqual(
    validateQrCheckIn({ session, lab, location: inside, studentId: "budi", nowMs: now }),
    { ok: true, distanceMeters: 0 },
  );
  assert.equal(
    validateQrCheckIn({
      session,
      lab,
      location: { ...inside, latitude: inside.latitude - 200 / 111320 },
      studentId: "budi",
      nowMs: now,
    }).reason,
    "outside_geofence",
  );
  assert.equal(
    validateQrCheckIn({
      session,
      lab: { ...lab, isActive: false },
      location: inside,
      studentId: "budi",
      nowMs: now,
    }).reason,
    "lab_inactive",
  );
});
