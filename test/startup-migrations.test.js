// Regression tests for the start-up work in db.js: first-admin seeding, the demo mentor, hashing of
// legacy plain-text passwords, flagging of well-known default passwords, and the conference
// back-fills / repairs (event date, slug, subdomain, visibility, cohorts).
//
// Legacy-shaped documents are written straight into the collections (so no schema default or hook
// can "fix" them on the way in), the REAL server is restarted on the same database, and the result
// is read back. A second restart must change nothing at all (idempotency).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { hashPassword, isHashed, verifyPassword } from '../services/password.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const DAY = 86400000;
const ObjectId = mongoose.Types.ObjectId;
const coll = (name) => mongoose.connection.collection(name);
const raw = (name, id) => coll(name).findOne({ _id: id });

async function snapshot() {
  const out = {};
  for (const name of ['conferences', 'coursecohorts', 'users']) {
    const docs = await coll(name).find({}).sort({ _id: 1 }).toArray();
    out[name] = JSON.parse(JSON.stringify(docs));
  }
  return out;
}

const sinceRestart = (srv, which = 1) => {
  const parts = srv.logs().split('=== server restarted ===');
  return parts[which] || '';
};

describe('start-up migrations on legacy data', () => {
  let srv;
  const now = Date.now();
  const future = new Date(now + 40 * DAY);
  const ids = {
    A: new ObjectId(), B: new ObjectId(), C1: new ObjectId(), C2: new ObjectId(), D: new ObjectId(),
    E: new ObjectId(), F: new ObjectId(), G: new ObjectId(), K: new ObjectId(),
    e1: new ObjectId(), e2: new ObjectId(), f1: new ObjectId(), g1: new ObjectId(), k1: new ObjectId(), orphan: new ObjectId(),
    dangling: new ObjectId()
  };
  const base = { announcedBy: 'old.admin', createdAt: new Date(now - 400 * DAY) };
  const cohort = (over) => ({
    courseType: 'conference', year: 2025, batchNo: 1, title: 'Cohort', status: 'upcoming', isCurrent: false, content: {},
    createdAt: new Date(now - 300 * DAY), updatedAt: new Date(now - 300 * DAY), ...over
  });
  let afterFirst;
  let healthy;

  before(async () => {
    srv = await startServer();
    await srv.connectDb();

    await coll('conferences').insertMany([
      // A: status stored in `date` ('past'), no eventDate / subdomain / visibility / startDate
      { _id: ids.A, title: 'Legacy Past', slug: 'legacy-past', eventId: 'SCC70001', date: 'past', ...base },
      // B: no slug and no subdomain
      { _id: ids.B, title: 'Legacy NoSlug', eventId: 'SCC70002', eventDate: future, ...base },
      // C1 / C2 would get the same subdomain
      { _id: ids.C1, title: 'Twin One', slug: 'twin', eventId: 'SCC70003', eventDate: future, ...base },
      { _id: ids.C2, title: 'Twin Two', slug: 'twin!', eventId: 'SCC70004', eventDate: future, ...base },
      // D: points at a cohort that does not exist and has none
      { _id: ids.D, title: 'Dangling', slug: 'dangling', subdomain: 'dangling', eventId: 'SCC70010', visibility: 'public', eventDate: future, currentCohortId: ids.dangling, ...base },
      // E: the pointer names the wrong cohort; one cohort has an empty title
      { _id: ids.E, title: 'Mismatch', slug: 'mismatch', subdomain: 'mismatch', eventId: 'SCC70011', visibility: 'private', eventDate: future, currentCohortId: ids.e2, ...base },
      // F: a primary cohort exists but the pointer is empty
      { _id: ids.F, title: 'Pointerless', slug: 'pointerless', subdomain: 'pointerless', eventId: 'SCC70012', visibility: 'public', eventDate: future, currentCohortId: null, ...base },
      // G: pointer set although no cohort is primary
      { _id: ids.G, title: 'Stale Pointer', slug: 'stale-pointer', subdomain: 'stale-pointer', eventId: 'SCC70013', visibility: 'private', eventDate: future, currentCohortId: ids.g1, ...base },
      // K: healthy, must stay byte-for-byte the same
      { _id: ids.K, title: 'Healthy', slug: 'healthy', subdomain: 'healthy', eventId: 'SCC70020', visibility: 'public', eventDate: future, startDate: future, endDate: future, currentCohortId: ids.k1, ...base }
    ]);
    await coll('coursecohorts').insertMany([
      cohort({ _id: ids.e1, courseId: ids.E, cohortId: 'SCC70011-1', batchNo: 1, title: 'Keep Title', isCurrent: true }),
      cohort({ _id: ids.e2, courseId: ids.E, cohortId: 'SCC70011-2', batchNo: 2, title: '' }),
      cohort({ _id: ids.f1, courseId: ids.F, cohortId: 'SCC70012-1', title: 'F cohort', isCurrent: true }),
      cohort({ _id: ids.g1, courseId: ids.G, cohortId: 'SCC70013-1', title: 'G cohort' }),
      cohort({ _id: ids.k1, courseId: ids.K, cohortId: 'SCC70020-1', title: 'K cohort', isCurrent: true }),
      cohort({ _id: ids.orphan, courseId: new ObjectId(), cohortId: 'GHOST-1', title: 'Orphan' })
    ]);
    await coll('users').insertMany([
      { username: 'legacy_plain', password: 'PlainText#1', role: 'mentor', email: 'lp@test.dev' },
      { username: 'legacy_default_plain', password: 'mentor123', role: 'mentor' },
      { username: 'legacy_default_hashed', password: await hashPassword('admin123'), role: 'mentor', isTempPassword: false },
      { username: 'strong_user', password: await hashPassword('Str0ng#Passw0rd'), role: 'mentor' },
      { username: 'already_flagged', password: await hashPassword('Another#Pass1'), role: 'mentor', isTempPassword: true },
      { username: 'empty_pw', password: '', role: 'mentor' }
    ]);
    healthy = { conference: await raw('conferences', ids.K), cohort: await raw('coursecohorts', ids.k1) };
    await srv.restart();
    afterFirst = await snapshot();
  });
  after(async () => { await srv.stop(); });

  test('the first boot on an empty database created the administrator from ADMIN_INITIAL_PASSWORD', async () => {
    const boot = srv.logs().split('=== server restarted ===')[0];
    assert.match(boot, /Created the first administrator "admin" with the password from ADMIN_INITIAL_PASSWORD/);
    const admin = await coll('users').findOne({ username: 'admin' });
    assert.equal(admin.role, 'admin');
    assert.equal(admin.isTempPassword, true);
    assert.ok(isHashed(admin.password));
    assert.equal(admin.email, 'admin@streamconferences.com');
    assert.equal(admin.isActive, true);
    assert.equal(admin.resetOtpAttempts, 0, 'schema defaults are stored on create');
    assert.equal(await coll('users').countDocuments({ role: 'admin' }), 1, 'a restart never creates a second administrator');
    assert.equal((await verifyPassword(ADMIN_PASSWORD, admin.password)).valid, true);
  });

  test('no start-up step failed, and each reported what it did', async () => {
    const log = sinceRestart(srv, 1);
    assert.doesNotMatch(log, /migration failed|seeding failed|check failed|Connection error|Error:/);
    assert.match(log, /Migrated eventDate for 1 conference\(s\)/);
    assert.match(log, /Backfilled slug for 1 conference\(s\)/);
    assert.match(log, /Backfilled subdomain for 4 conference\(s\)/);
    assert.match(log, /Removed 1 orphan cohort\(s\) with no parent conference/);
    assert.match(log, /Backfilled initial cohort for 8 conference\(s\)/);
    assert.match(log, /Backfilled empty cohort title from parent for 1 cohort\(s\)/);
    assert.match(log, /Hashed 2 plain-text password\(s\)/);
    assert.match(log, /"legacy_default_plain" still uses a well-known default password/);
    assert.match(log, /"legacy_default_hashed" still uses a well-known default password/);
  });

  test('migrateEventDates / migrateEventSites / migrateVisibility: dates, slug, subdomain and visibility are backfilled', async () => {
    const a = await raw('conferences', ids.A);
    assert.ok(Math.abs(new Date(a.eventDate).getTime() - (now - 60 * DAY)) < 6 * 3600 * 1000, "date: 'past' becomes a date about 60 days ago");
    assert.equal(a.slug, 'legacy-past');
    assert.equal(a.subdomain, 'legacy-past');
    assert.equal(a.visibility, 'private');
    assert.equal(new Date(a.startDate).getTime(), new Date(a.eventDate).getTime());
    assert.equal(new Date(a.endDate).getTime(), new Date(a.eventDate).getTime());

    const b = await raw('conferences', ids.B);
    assert.match(b.slug, /^legacy-noslug-[a-z0-9]+$/);
    assert.equal(b.subdomain, b.slug);
    assert.equal(b.visibility, 'private');
    assert.equal(new Date(b.eventDate).getTime(), future.getTime(), 'an existing date is never replaced');
    assert.equal(new Date(b.startDate).getTime(), future.getTime());

    const twins = [(await raw('conferences', ids.C1)).subdomain, (await raw('conferences', ids.C2)).subdomain].sort();
    assert.deepEqual(twins, ['twin', 'twin-2'], 'clashing subdomains get a numeric suffix');

    // Explicit values are left alone.
    assert.equal((await raw('conferences', ids.D)).visibility, 'public');
    assert.equal((await raw('conferences', ids.F)).visibility, 'public');
    assert.equal((await raw('conferences', ids.E)).visibility, 'private');
    assert.equal((await raw('conferences', ids.D)).subdomain, 'dangling');
  });

  test('migrateCourseCohorts: initial cohorts, pointer repairs, title back-fill and orphan removal', async () => {
    // Conferences without a cohort get batch 1 of their start year, not primary, title from the conference.
    for (const key of ['A', 'B', 'C1', 'C2', 'D']) {
      const cohorts = await coll('coursecohorts').find({ courseId: ids[key] }).toArray();
      assert.equal(cohorts.length, 1, `${key} got exactly one initial cohort`);
      const conference = await raw('conferences', ids[key]);
      assert.equal(cohorts[0].batchNo, 1);
      assert.equal(cohorts[0].cohortId, `${conference.eventId}-1`);
      assert.equal(cohorts[0].title, conference.title);
      assert.equal(cohorts[0].isCurrent, false);
      assert.equal(cohorts[0].status === 'upcoming' || cohorts[0].status === 'completed', true);
      assert.equal(cohorts[0].year, new Date(conference.eventDate).getFullYear());
      assert.equal(conference.currentCohortId ?? null, null, `${key} has no primary cohort`);
    }
    // D pointed at a cohort that never existed.
    assert.equal((await raw('conferences', ids.D)).currentCohortId, null);

    // E: the pointer follows the real primary cohort; the empty cohort title is back-filled.
    assert.equal(String((await raw('conferences', ids.E)).currentCohortId), String(ids.e1));
    assert.equal((await raw('coursecohorts', ids.e1)).title, 'Keep Title');
    assert.equal((await raw('coursecohorts', ids.e2)).title, 'Mismatch');
    assert.equal(await coll('coursecohorts').countDocuments({ courseId: ids.E }), 2);
    // F: a primary cohort fills an empty pointer. G: no primary cohort empties the pointer.
    assert.equal(String((await raw('conferences', ids.F)).currentCohortId), String(ids.f1));
    assert.equal((await raw('conferences', ids.G)).currentCohortId, null);
    assert.equal((await raw('coursecohorts', ids.g1)).isCurrent, false);
    // The orphan cohort (its conference is gone) was deleted.
    assert.equal(await raw('coursecohorts', ids.orphan), null);
    assert.equal(await coll('coursecohorts').countDocuments({ cohortId: 'GHOST-1' }), 0);
  });

  test('healthy documents are not touched at all', async () => {
    assert.deepEqual(await raw('conferences', ids.K), healthy.conference);
    assert.deepEqual(await raw('coursecohorts', ids.k1), healthy.cohort);
  });

  test('hashLegacyPasswords + flagDefaultPasswords: plain text is hashed, defaults are flagged, strong passwords are left alone', async () => {
    const user = (username) => coll('users').findOne({ username });
    const plain = await user('legacy_plain');
    assert.ok(isHashed(plain.password));
    assert.equal((await verifyPassword('PlainText#1', plain.password)).valid, true, 'the same password still works');
    assert.notEqual(plain.isTempPassword, true, 'a non-default password is not flagged');

    const defaultPlain = await user('legacy_default_plain');
    assert.ok(isHashed(defaultPlain.password));
    assert.equal(defaultPlain.isTempPassword, true, 'plain "mentor123" is hashed first and then flagged');
    const defaultHashed = await user('legacy_default_hashed');
    assert.equal(defaultHashed.isTempPassword, true);
    assert.equal((await verifyPassword('admin123', defaultHashed.password)).valid, true, 'flagging does not change the password');

    assert.notEqual((await user('strong_user')).isTempPassword, true);
    assert.equal((await user('already_flagged')).isTempPassword, true);
    assert.equal((await user('empty_pw')).password, '', 'an empty value is not "hashed"');

    // Through the real sign-in: the flag is reported, the old passwords keep working until changed.
    const plainLogin = await srv.api('POST', '/api/auth/login', { json: { username: 'legacy_plain', password: 'PlainText#1' } });
    assert.equal(plainLogin.status, 200, JSON.stringify(plainLogin.data));
    assert.notEqual(plainLogin.data.user.isTempPassword, true);
    const defaultLogin = await srv.api('POST', '/api/auth/login', { json: { username: 'legacy_default_plain', password: 'mentor123' } });
    assert.equal(defaultLogin.status, 200, JSON.stringify(defaultLogin.data));
    assert.equal(defaultLogin.data.user.isTempPassword, true);
  });

  test('a second restart changes nothing (idempotent) and reports nothing to do', async () => {
    // Compare against the state captured right after the first restart (before any sign-in).
    await srv.restart();
    const second = await snapshot();
    // Sign-ins above may touch nothing in these collections, but compare everything except `users`
    // fields that a sign-in could legitimately write.
    assert.deepEqual(second.conferences, afterFirst.conferences);
    assert.deepEqual(second.coursecohorts, afterFirst.coursecohorts);
    assert.equal(second.users.length, afterFirst.users.length);
    assert.deepEqual(
      second.users.map(({ _id, username, role, isTempPassword }) => ({ _id, username, role, isTempPassword })),
      afterFirst.users.map(({ _id, username, role, isTempPassword }) => ({ _id, username, role, isTempPassword }))
    );
    const log = sinceRestart(srv, 2);
    assert.doesNotMatch(log, /\[Database\] (Migrated|Backfilled|Removed|Hashed|Created|Seeded)/);
    assert.doesNotMatch(log, /migration failed|seeding failed|check failed/);
  });

  test('SEED_DEMO_USERS creates the demo mentor once, as a flagged account with a hashed password', async () => {
    assert.equal(await coll('users').countDocuments({ username: 'mentor' }), 0);
    await srv.restart({ SEED_DEMO_USERS: 'true' });
    const demo = await coll('users').findOne({ username: 'mentor' });
    assert.ok(demo, 'the demo mentor exists');
    assert.equal(demo.role, 'mentor');
    assert.equal(demo.isTempPassword, true);
    assert.ok(isHashed(demo.password));
    assert.equal((await verifyPassword('mentor123', demo.password)).valid, true);
    assert.equal(demo.email, 'mentor@streamconferences.com');
    assert.match(sinceRestart(srv, 3), /Seeded demo mentor/);

    await srv.restart({ SEED_DEMO_USERS: 'true' });
    assert.equal(await coll('users').countDocuments({ username: 'mentor' }), 1, 'not created twice');
    assert.doesNotMatch(sinceRestart(srv, 4), /Seeded demo mentor/);
    assert.equal(await coll('users').countDocuments({ role: 'admin' }), 1);
  });
});

describe('first administrator without ADMIN_INITIAL_PASSWORD', () => {
  let srv;
  before(async () => { srv = await startServer({ ADMIN_INITIAL_PASSWORD: '' }); });
  after(async () => { await srv.stop(); });

  test('a random one-time password is generated, printed once, hashed, and flagged for change', async () => {
    const match = srv.logs().match(/One-time password: (\S+) \(shown only now/);
    assert.ok(match, 'the generated password is printed once');
    const password = match[1];
    assert.ok(password.length >= 12);
    assert.notEqual(password, ADMIN_PASSWORD);
    const res = await srv.api('POST', '/api/auth/login', { json: { username: 'admin', password } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.user.isTempPassword, true);
    await srv.connectDb();
    const stored = await mongoose.connection.collection('users').findOne({ username: 'admin' });
    assert.ok(isHashed(stored.password));
    assert.equal(stored.isTempPassword, true);
  });
});
