import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CampDatabase } from '../db/campDb';

function createTempDb(): { db: CampDatabase; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campqueue-docauth-'));
  const dbPath = path.join(dir, 'test.db');
  const db = new CampDatabase(dbPath);
  return {
    db,
    cleanup: () => {
      try {
        db.db.close();
      } catch {
        // Ignore close errors
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('doctor self-registration defaults to pending, blocks login until host approval, and isolates department booths', () => {
  const { db, cleanup } = createTempDb();
  try {
    // 1. Register new General Medicine doctor
    const reg = db.registerDoctorAccount({
      username: 'dr_ananya',
      password: 'docpassword123',
      displayName: 'Dr. Ananya Rao',
      department: 'general',
    });
    assert.equal(reg.ok, true);
    if (!reg.ok) return;

    assert.equal(reg.doctor.username, 'dr_ananya');
    assert.equal(reg.doctor.department, 'general');
    assert.equal(reg.doctor.approvalStatus, 'pending');
    assert.equal(reg.doctor.stationId, 'st_gen_1');

    // 2. Duplicate username (case-insensitive) fails with 409
    const dup = db.registerDoctorAccount({
      username: 'DR_ANANYA',
      password: 'anotherpassword',
      displayName: 'Duplicate',
      department: 'eye',
    });
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.status, 409);

    // 3. Mismatched station vs department fails with 400
    const badStation = db.registerDoctorAccount({
      username: 'dr_bad_booth',
      password: 'docpassword123',
      displayName: 'Dr. Mismatch',
      department: 'general',
      stationId: 'st_eye_1',
    });
    assert.equal(badStation.ok, false);
    if (!badStation.ok) assert.equal(badStation.status, 400);

    // 4. Wrong password yields 'invalid' even while pending
    const wrongPw = db.authenticateUserDetailed('dr_ananya', 'wrongpass');
    assert.deepEqual(wrongPw, { ok: false, reason: 'invalid' });

    // 5. Correct password while pending yields 'pending' (no session issued)
    const pendingLogin = db.authenticateUserDetailed('dr_ananya', 'docpassword123');
    assert.deepEqual(pendingLogin, { ok: false, reason: 'pending' });

    // 6. Host cannot assign an Eye booth to a General Medicine doctor
    const crossDeptUpdate = db.updateDoctorByHost(reg.doctor.id, {
      stationId: 'st_eye_1',
    });
    assert.equal(crossDeptUpdate.ok, false);
    if (!crossDeptUpdate.ok) assert.equal(crossDeptUpdate.status, 400);

    // 7. Host approves doctor and assigns General Medicine Booth 2
    const approved = db.updateDoctorByHost(reg.doctor.id, {
      approvalStatus: 'approved',
      stationId: 'st_gen_2',
    });
    assert.equal(approved.ok, true);
    if (!approved.ok) return;
    assert.equal(approved.doctor.approvalStatus, 'approved');
    assert.equal(approved.doctor.stationId, 'st_gen_2');

    // 8. Approved doctor can now sign in and gets scoped department & booth
    const loginRes = db.authenticateUserDetailed('dr_ananya', 'docpassword123');
    assert.equal(loginRes.ok, true);
    if (!loginRes.ok) return;
    assert.equal(loginRes.user.role, 'doctor');
    assert.equal(loginRes.user.department, 'general');
    assert.equal(loginRes.user.stationId, 'st_gen_2');

    const activeSess = db.getSessionByRawToken(loginRes.token);
    assert.ok(activeSess);
    assert.equal(activeSess.department, 'general');
    assert.equal(activeSess.stationId, 'st_gen_2');

    // 9. List doctors never exposes passwordHash
    const list = db.listDoctors();
    const listed = list.find((d) => d.id === reg.doctor.id);
    assert.ok(listed);
    assert.equal('passwordHash' in listed, false);
    assert.equal('password_hash' in listed, false);

    // 10. Revoking doctor access immediately invalidates active session and blocks re-login
    const revoked = db.updateDoctorByHost(reg.doctor.id, { approvalStatus: 'rejected' });
    assert.equal(revoked.ok, true);
    assert.equal(db.getSessionByRawToken(loginRes.token), null);

    const rejectedLogin = db.authenticateUserDetailed('dr_ananya', 'docpassword123');
    assert.deepEqual(rejectedLogin, { ok: false, reason: 'rejected' });
  } finally {
    cleanup();
  }
});
