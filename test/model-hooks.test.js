// Regression tests that talk to the models directly: the pre-save hooks (password hashing, id
// generation), virtuals / toJSON, strict:false sub-documents, Mixed fields, minimize behaviour,
// ObjectId casting in queries, timestamps and the shape of duplicate-key errors.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Blog } from '../models/Blog.js';
import { Conference } from '../models/Conference.js';
import { CourseCohort } from '../models/CourseCohort.js';
import { Registration } from '../models/Registration.js';
import { isHashed, verifyPassword } from '../services/password.js';
import { startServer } from './helpers.js';

const DAY = 86400000;

describe('model hooks and mapping behaviour', () => {
  let srv;
  before(async () => {
    srv = await startServer();
    await srv.connectDb();
  });
  after(async () => { await srv.stop(); });

  test('User: the pre-save hook hashes new and changed passwords exactly once', async () => {
    const created = await User.create({ username: 'hook.user', password: 'PlainPass#1', role: 'mentor' });
    assert.ok(isHashed(created.password), 'create() hashes');
    const stored = await User.findOne({ username: 'hook.user' }).lean();
    assert.ok(isHashed(stored.password));
    assert.equal((await verifyPassword('PlainPass#1', stored.password)).valid, true);

    const loaded = await User.findOne({ username: 'hook.user' });
    loaded.name = 'Changed Name';
    await loaded.save();
    assert.equal((await User.findOne({ username: 'hook.user' }).lean()).password, stored.password, 'an unrelated save keeps the hash');

    loaded.password = 'SecondPass#2';
    await loaded.save();
    const second = await User.findOne({ username: 'hook.user' }).lean();
    assert.notEqual(second.password, stored.password);
    assert.equal((await verifyPassword('SecondPass#2', second.password)).valid, true);

    loaded.password = stored.password; // an already-hashed value is stored as it is
    await loaded.save();
    assert.equal((await User.findOne({ username: 'hook.user' }).lean()).password, stored.password, 'no double hashing');

    const [one, two] = await User.create([
      { username: 'hook.a', password: 'PassA#1111', role: 'mentor' },
      { username: 'hook.b', password: 'PassB#2222', role: 'admin' }
    ]);
    assert.ok(isHashed(one.password) && isHashed(two.password), 'create() with an array runs the hook for each document');

    // Validation errors surface unchanged and nothing is written.
    await assert.rejects(User.create({ username: 'hook.invalid', password: 'x' }), (err) => err.name === 'ValidationError' && Boolean(err.errors.role));
    assert.equal(await User.countDocuments({ username: 'hook.invalid' }), 0);
    await assert.rejects(User.create({ username: 'hook.user', password: 'x', role: 'mentor' }), (err) => err.code === 11000 && Boolean(err.keyPattern?.username));
  });

  test('Blog and Conference: the pre-save hooks generate sequential ids and never reuse cohort numbers', async () => {
    const b1 = await Blog.create({ title: 't', label: 'l', copy: 'c', content: 'x', announcedBy: 'a' });
    assert.equal(b1.eventId, 'SCB00001');
    const b2 = await Blog.create({ title: 't', label: 'l', copy: 'c', content: 'x', announcedBy: 'a', eventId: 'SCB00050' });
    assert.equal(b2.eventId, 'SCB00050', 'an explicit id is kept');
    const b3 = await Blog.create({ title: 't', label: 'l', copy: 'c', content: 'x', announcedBy: 'a' });
    assert.equal(b3.eventId, 'SCB00051');
    b3.title = 'changed';
    await b3.save();
    assert.equal((await Blog.findById(b3._id).lean()).eventId, 'SCB00051', 'saving again does not regenerate the id');

    const c1 = await Conference.create({ title: 'Hook Conf 1', slug: 'hook-1', announcedBy: 'a' });
    assert.equal(c1.eventId, 'SCC00001');
    // A cohort left behind by a deleted conference still reserves its number.
    await CourseCohort.create({ courseType: 'conference', courseId: new mongoose.Types.ObjectId(), cohortId: 'SCC00007-1', year: 2026, batchNo: 1 });
    const c2 = await Conference.create({ title: 'Hook Conf 2', slug: 'hook-2', announcedBy: 'a' });
    assert.equal(c2.eventId, 'SCC00008');
    const c3 = await Conference.create({ title: 'Hook Conf 3', slug: 'hook-3', announcedBy: 'a', eventId: 'SCC00100' });
    assert.equal(c3.eventId, 'SCC00100');
    const c4 = await Conference.create({ title: 'Hook Conf 4', slug: 'hook-4', announcedBy: 'a' });
    assert.equal(c4.eventId, 'SCC00101');
  });

  test('Conference: defaults, virtuals, toJSON/toObject, strict:false partners and Mixed fields', async () => {
    const future = new Date(Date.now() + 10 * DAY);
    const created = await Conference.create({
      title: 'Shape Conf', slug: 'shape-conf', announcedBy: 'a', eventDate: future,
      sponsors: [{ name: 'S1', extraField: 'kept', order: 2 }],
      fees: [{ type: 'Delegate', usd: 1 }],
      pageMeta: { home: { title: 'H' } }
    });
    assert.equal(created.visibility, 'private');
    assert.equal(created.date, 'upcoming');
    assert.equal(created.shortTitle, '');
    assert.deepEqual(created.headerBanners.toObject?.() ?? [...created.headerBanners], []);

    const json = created.toJSON();
    assert.equal(json.id, String(created._id), 'the id virtual is in toJSON');
    assert.equal(json.date, 'upcoming', 'the date virtual is in toJSON');
    assert.equal(typeof json._id, 'object');
    assert.equal(json.sponsors[0].extraField, 'kept', 'strict:false sub-documents keep unknown fields');
    assert.equal(created.toObject().date, 'upcoming');
    assert.ok(created.toJSON().sponsors[0]._id);

    const lean = await Conference.findById(created._id).lean();
    assert.equal(lean.sponsors[0].extraField, 'kept');
    assert.equal(lean.date, undefined, 'virtuals are not part of lean results');
    assert.ok(lean._id instanceof mongoose.Types.ObjectId);
    assert.ok(lean.eventDate instanceof Date);

    const past = await Conference.create({ title: 'Past Conf', slug: 'past-conf', announcedBy: 'a', eventDate: new Date(Date.now() - DAY) });
    assert.equal(past.date, 'past');
    const undated = await Conference.create({ title: 'Undated', slug: 'undated', announcedBy: 'a' });
    assert.equal(undated.date, 'upcoming');

    // Mixed fields only persist in-place changes after markModified.
    const loaded = await Conference.findById(created._id);
    loaded.fees.push({ type: 'Student', usd: 2 });
    loaded.markModified('fees');
    loaded.pageMeta.about = { title: 'A' };
    loaded.markModified('pageMeta');
    await loaded.save();
    const reread = await Conference.findById(created._id).lean();
    assert.deepEqual(reread.fees, [{ type: 'Delegate', usd: 1 }, { type: 'Student', usd: 2 }]);
    assert.deepEqual(reread.pageMeta, { home: { title: 'H' }, about: { title: 'A' } });

    // Setting a field to undefined removes it from the stored document.
    const noMeta = await Conference.create({ title: 'No Meta', slug: 'no-meta', announcedBy: 'a' });
    const stored = await mongoose.connection.collection('conferences').findOne({ _id: noMeta._id });
    assert.deepEqual(stored.fees, []);
    assert.equal('pageMeta' in stored, false, 'empty objects are minimised away (schema default minimize)');
  });

  test('queries cast strings to ObjectIds (filters, $in, $ne, ids) and unknown fields do not filter', async () => {
    const conf = await Conference.create({ title: 'Cast Conf', slug: 'cast-conf', announcedBy: 'a' });
    const cohort = await CourseCohort.create({ courseType: 'conference', courseId: String(conf._id), cohortId: `${conf.eventId}-1`, year: 2026, batchNo: 1 });
    assert.ok(cohort.courseId instanceof mongoose.Types.ObjectId, 'a string is cast on assignment');
    assert.equal((await CourseCohort.find({ courseId: String(conf._id) })).length, 1);
    assert.equal((await CourseCohort.find({ courseId: { $in: [String(conf._id)] } })).length, 1);
    assert.equal((await Conference.find({ _id: { $ne: String(conf._id) }, slug: 'cast-conf' })).length, 0);
    assert.equal((await Conference.findById(String(conf._id)))?.slug, 'cast-conf');
    assert.equal(await Conference.findById('64b64b64b64b64b64b64b64b'), null);
    await assert.rejects(Conference.findById('not-an-id'), (err) => err.name === 'CastError');
    // A filter on a field that is not in the schema is passed through (strictQuery is off).
    assert.equal(await Registration.countDocuments({ announcedBy: 'nobody' }), 0);
    assert.equal(await Conference.countDocuments({ announcedBy: 'a', notInSchema: 'x' }), 0);
    // Dates in filters accept ISO strings.
    assert.ok((await Conference.countDocuments({ createdAt: { $gte: new Date(Date.now() - DAY).toISOString() } })) >= 1);
  });

  test('timestamps and duplicate-key errors keep their shape', async () => {
    const conf = await Conference.create({ title: 'Stamp Conf', slug: 'stamp-conf', announcedBy: 'a' });
    const cohort = await CourseCohort.create({ courseType: 'conference', courseId: conf._id, cohortId: `${conf.eventId}-1`, year: 2026, batchNo: 1 });
    assert.ok(cohort.createdAt instanceof Date && cohort.updatedAt instanceof Date);
    await new Promise((r) => setTimeout(r, 15));
    await cohort.save();
    assert.equal((await CourseCohort.findById(cohort._id)).updatedAt.getTime(), cohort.updatedAt.getTime(), 'an unchanged save keeps updatedAt');
    cohort.title = 'Changed';
    await cohort.save();
    assert.ok(cohort.updatedAt.getTime() > cohort.createdAt.getTime());
    const viaUpdate = await CourseCohort.findByIdAndUpdate(cohort._id, { isCurrent: true }, { new: true });
    assert.equal(viaUpdate.isCurrent, true, 'findByIdAndUpdate with new:true returns the updated document');
    assert.ok(viaUpdate.updatedAt.getTime() >= cohort.updatedAt.getTime(), 'update queries touch updatedAt');
    const before = await CourseCohort.findByIdAndUpdate(cohort._id, { isCurrent: false });
    assert.equal(before.isCurrent, true, 'without new:true the previous document is returned');

    await assert.rejects(
      Conference.create({ title: 'Dup Slug', slug: 'stamp-conf', announcedBy: 'a' }),
      (err) => err.code === 11000 && err.keyPattern?.slug === 1 && err.keyValue?.slug === 'stamp-conf'
    );
    await assert.rejects(
      CourseCohort.create({ courseType: 'conference', courseId: conf._id, cohortId: `${conf.eventId}-9`, year: 2026, batchNo: 1 }),
      (err) => err.code === 11000 && String(err.errmsg || err.message).length > 0
    );
    // updateMany applies the plain update document as $set.
    const res = await CourseCohort.updateMany({ courseId: conf._id }, { isCurrent: false, title: 'Bulk' });
    assert.equal(res.matchedCount, 1);
    assert.equal((await CourseCohort.findById(cohort._id)).title, 'Bulk');
    const deleted = await cohort.deleteOne();
    assert.equal(deleted.deletedCount, 1);
    assert.equal(await CourseCohort.countDocuments({ _id: cohort._id }), 0);
  });
});
