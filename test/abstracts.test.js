// Regression tests for the abstract review workflow: list, approve and reject, the access rules
// (admin / announcing mentor / assigned mentor / cohort mentor) and the way review notes are
// stored and cleared. (Submitting an abstract is covered in uploads.test.js.)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../models/User.js';
import { Conference } from '../models/Conference.js';
import { CourseCohort } from '../models/CourseCohort.js';
import { Abstract } from '../models/Abstract.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const MISSING_ID = '64b64b64b64b64b64b64b64b';
const PASS = 'MentorPass#1';
const OWNER = 'abs.owner@test.dev';
const ASSIGNED = 'abs.assigned@test.dev';
const COHORT_MENTOR = 'abs.cohort@test.dev';
const STRANGER = 'abs.stranger@test.dev';

describe('abstract review', () => {
  let srv;
  let admin;
  let owner;
  let assigned;
  let cohortMentor;
  let stranger;
  let conf;
  let cohort;

  const newAbstract = (extra = {}) => Abstract.create({
    title: 'Dr.', fullName: 'Abby Stract', name: 'Dr. Abby Stract', email: 'abby@test.dev', institution: 'U', country: 'IN',
    track: 'Track 1', summary: 'A summary', abstractFile: '/uploads/none.pdf', eventId: String(conf._id), eventType: 'conference',
    eventTitle: conf.title, eventSlug: conf.slug, ...extra
  });

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    for (const u of [OWNER, ASSIGNED, COHORT_MENTOR, STRANGER]) {
      await User.create({ username: u, email: u, password: PASS, role: 'mentor' });
    }
    admin = await srv.login('admin', ADMIN_PASSWORD);
    owner = await srv.login(OWNER, PASS);
    assigned = await srv.login(ASSIGNED, PASS);
    cohortMentor = await srv.login(COHORT_MENTOR, PASS);
    stranger = await srv.login(STRANGER, PASS);
    conf = await Conference.create({
      title: 'Abstract Conf', slug: 'abstract-conf', subdomain: 'abstract-conf', eventId: 'SCC90001', announcedBy: OWNER,
      assignedMentor: ASSIGNED, eventDate: new Date(Date.now() + 30 * 86400000), visibility: 'public'
    });
    cohort = await CourseCohort.create({
      courseType: 'conference', courseId: conf._id, cohortId: 'SCC90001-1', year: 2027, batchNo: 1, assignedMentor: COHORT_MENTOR
    });
  });
  after(async () => { await srv.stop(); });

  test('the list is admin-only and newest first', async () => {
    const a = await newAbstract({ fullName: 'First' });
    await new Promise((r) => setTimeout(r, 15));
    const b = await newAbstract({ fullName: 'Second' });
    assert.equal((await srv.api('GET', '/api/abstracts')).status, 401);
    assert.equal((await srv.api('GET', '/api/abstracts', { token: owner })).status, 403);
    const list = await srv.api('GET', '/api/abstracts', { token: admin });
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.map((x) => x.fullName), ['Second', 'First']);
    assert.equal(list.data[0].status, 'pending');
    assert.equal(list.data[0].eventType, 'conference');
    await Abstract.deleteMany({ _id: { $in: [a._id, b._id] } });
  });

  test('approve: access rules, status, review time, and the e-mail does not block the response', async () => {
    const item = await newAbstract();
    const url = `/api/abstracts/${item._id}/approve`;
    assert.equal((await srv.api('POST', url)).status, 401);
    assert.equal((await srv.api('POST', url, { token: stranger })).status, 403);
    assert.equal((await srv.api('POST', `/api/abstracts/${MISSING_ID}/approve`, { token: admin })).status, 404);
    assert.equal((await srv.api('POST', '/api/abstracts/not-an-id/approve', { token: admin })).status, 500);

    const res = await srv.api('POST', url, { token: admin });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data._id, String(item._id));
    assert.equal(res.data.status, 'approved');
    assert.ok(Math.abs(new Date(res.data.reviewedAt).getTime() - Date.now()) < 15000);
    assert.equal(res.data.rejectionReason, undefined);
    assert.equal(res.data.email, 'abby@test.dev');

    const stored = await Abstract.findById(item._id).lean();
    assert.equal(stored.status, 'approved');
    assert.ok(stored.reviewedAt instanceof Date);
    assert.equal('rejectionReason' in stored, false);
  });

  test('reject: the note is stored, and a later approval clears it again', async () => {
    const item = await newAbstract();
    const reject = `/api/abstracts/${item._id}/reject`;
    assert.equal((await srv.api('POST', reject, { json: { reason: 'x' } })).status, 401);
    assert.equal((await srv.api('POST', reject, { token: stranger, json: { reason: 'x' } })).status, 403);
    assert.equal((await srv.api('POST', `/api/abstracts/${MISSING_ID}/reject`, { token: admin, json: {} })).status, 404);

    const res = await srv.api('POST', reject, { token: admin, json: { reason: 'Out of scope <b>for us</b>' } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.status, 'rejected');
    assert.equal(res.data.rejectionReason, 'Out of scope <b>for us</b>');
    assert.ok(res.data.reviewedAt);
    assert.equal((await Abstract.findById(item._id).lean()).rejectionReason, 'Out of scope <b>for us</b>');

    const approved = await srv.api('POST', `/api/abstracts/${item._id}/approve`, { token: admin });
    assert.equal(approved.status, 200);
    assert.equal(approved.data.status, 'approved');
    assert.equal(approved.data.rejectionReason, undefined);
    assert.equal('rejectionReason' in (await Abstract.findById(item._id).lean()), false, 'the stored note is removed, not blanked');

    // A rejection without a reason stores none.
    const bare = await srv.api('POST', reject, { token: admin, json: {} });
    assert.equal(bare.data.status, 'rejected');
    assert.equal(bare.data.rejectionReason, undefined);
    const bare2 = await srv.api('POST', reject, { token: admin });
    assert.equal(bare2.status, 200, 'a missing body is tolerated');
  });

  test('mentors may review abstracts of conferences they announced, are assigned to, or whose cohort is assigned to them', async () => {
    const item = await newAbstract();
    assert.equal((await srv.api('POST', `/api/abstracts/${item._id}/approve`, { token: owner })).status, 200, 'the announcing mentor');
    assert.equal((await srv.api('POST', `/api/abstracts/${item._id}/reject`, { token: assigned, json: { reason: 'r' } })).status, 200, 'the assigned mentor');
    assert.equal((await srv.api('POST', `/api/abstracts/${item._id}/approve`, { token: cohortMentor })).status, 403, 'a cohort mentor needs the abstract to name the cohort');
    assert.equal((await srv.api('POST', `/api/abstracts/${item._id}/approve`, { token: stranger })).status, 403);

    const viaCohort = await newAbstract({ cohortId: String(cohort._id) });
    assert.equal((await srv.api('POST', `/api/abstracts/${viaCohort._id}/approve`, { token: cohortMentor })).status, 200);
    assert.equal((await Abstract.findById(viaCohort._id).lean()).status, 'approved');

    // An abstract that belongs to no event can only be reviewed by an admin.
    const orphan = await newAbstract({ eventId: undefined, eventSlug: undefined, eventTitle: undefined });
    assert.equal((await srv.api('POST', `/api/abstracts/${orphan._id}/approve`, { token: owner })).status, 403);
    assert.equal((await srv.api('POST', `/api/abstracts/${orphan._id}/approve`, { token: admin })).status, 200);

    // A malformed event / cohort reference never lets a mentor in (and does not crash).
    const broken = await newAbstract({ eventId: 'garbage', cohortId: 'garbage' });
    assert.equal((await srv.api('POST', `/api/abstracts/${broken._id}/approve`, { token: owner })).status, 403);
  });
});
