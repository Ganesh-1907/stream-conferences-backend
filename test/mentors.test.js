// Regression tests for mentor accounts and profiles: registration, the public/team views of the
// profile list, "my profile" upsert, the admin edit (password, rename, activation), the admin
// delete, the own-details update and the status toggle. Pinned on the current behaviour.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../models/User.js';
import { MentorProfile } from '../models/MentorProfile.js';
import { isHashed } from '../services/password.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const PASS = 'MentorPass#1';

describe('mentor accounts and profiles', () => {
  let srv;
  let admin;
  let ada; // registered through the API, has a profile
  let adaToken;
  const ADA = 'ada.mentor@test.dev';
  const NOPROFILE = 'noprofile.mentor@test.dev';

  async function setPassword(username, password) {
    const user = await User.findOne({ username });
    user.password = password;
    await user.save();
  }

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    admin = await srv.login('admin', ADMIN_PASSWORD);
  });
  after(async () => { await srv.stop(); });

  test('register: creates the account and an empty profile (hashed password, temp flag)', async () => {
    assert.equal((await srv.api('POST', '/api/auth/register-mentor', { json: { email: ADA, firstName: 'Ada', lastName: 'Lovelace' } })).status, 401);
    assert.equal((await srv.api('POST', '/api/auth/register-mentor', { token: admin, json: { email: 'bad', firstName: 'a', lastName: 'b' } })).status, 400);
    const res = await srv.api('POST', '/api/auth/register-mentor', { token: admin, json: { email: ADA, firstName: 'Ada', lastName: 'Lovelace' } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal((await srv.api('POST', '/api/auth/register-mentor', { token: admin, json: { email: ADA, firstName: 'Ada', lastName: 'Lovelace' } })).status, 400, 'no duplicates');

    ada = await User.findOne({ username: ADA }).lean();
    assert.equal(ada.role, 'mentor');
    assert.equal(ada.isTempPassword, true);
    assert.equal(ada.isActive, true);
    assert.ok(isHashed(ada.password), 'the password is stored hashed');
    const profile = await MentorProfile.findOne({ username: ADA }).lean();
    assert.equal(profile.fullName, 'Ada Lovelace');
    assert.equal(profile.email, ADA);
    assert.deepEqual(profile.expertise, []);

    await setPassword(ADA, PASS);
    adaToken = await srv.login(ADA, PASS);
    assert.ok(isHashed((await User.findOne({ username: ADA }).lean()).password), 'a re-save does not store plain text');
  });

  test('the public list: profiles without phone numbers plus a fallback row for mentors without a profile', async () => {
    await User.create({ username: NOPROFILE, email: NOPROFILE, password: PASS, role: 'mentor' });
    await MentorProfile.updateOne({ username: ADA }, { $set: { phone: '+911111111111', title: 'Dr', bio: 'Bio' } });

    const pub = await srv.api('GET', '/api/mentors');
    assert.equal(pub.status, 200);
    const adaRow = pub.data.find((m) => m.username === ADA);
    assert.equal(adaRow.fullName, 'Ada Lovelace');
    assert.equal(adaRow.title, 'Dr');
    assert.equal(adaRow.phone, undefined, 'phone numbers are for the team only');
    assert.equal(adaRow.isActive, true);
    assert.equal(adaRow.id, undefined, 'this schema does not expose the id virtual');
    assert.equal(typeof adaRow._id, 'string');
    const fallback = pub.data.find((m) => m.username === NOPROFILE);
    assert.deepEqual(
      Object.keys(fallback).sort(),
      ['_id', 'avatar', 'bio', 'email', 'fullName', 'isActive', 'title', 'username'].sort()
    );
    assert.equal(fallback.fullName, NOPROFILE);
    assert.equal(typeof fallback._id, 'string');

    const team = await srv.api('GET', '/api/mentors', { token: admin });
    assert.equal(team.data.find((m) => m.username === ADA).phone, '+911111111111');

    const one = await srv.api('GET', `/api/mentors/${encodeURIComponent(ADA)}`);
    assert.equal(one.status, 200);
    assert.equal(one.data.fullName, 'Ada Lovelace');
    assert.equal(one.data.phone, undefined);
    assert.equal((await srv.api('GET', `/api/mentors/${encodeURIComponent(ADA)}`, { token: adaToken })).data.phone, '+911111111111');
    assert.equal((await srv.api('GET', '/api/mentors/nobody@test.dev')).status, 404);
  });

  test('my profile: read, replace (upsert with defaults) and the missing-profile cases', async () => {
    assert.equal((await srv.api('GET', '/api/mentors/me')).status, 401);
    const mine = await srv.api('GET', '/api/mentors/me', { token: adaToken });
    assert.equal(mine.status, 200);
    assert.equal(mine.data.fullName, 'Ada Lovelace');
    const noProfileToken = await srv.login(NOPROFILE, PASS);
    assert.deepEqual((await srv.api('GET', '/api/mentors/me', { token: noProfileToken })).data, { error: 'Profile not found' });

    const before = new Date(mine.data.updatedAt).getTime();
    await new Promise((r) => setTimeout(r, 15));
    const body = {
      fullName: 'Ada L.', title: 'Prof', bio: 'Pioneer', avatar: '/a.png', email: ADA, phone: '+912222222222',
      location: 'London', linkedin: 'https://li.test/ada', website: 'https://ada.test',
      expertise: ['Math', 'Computing'],
      education: [{ degree: 'MSc', institution: 'U', year: '1840' }],
      experiences: [{ title: 'Analyst', organization: 'Engine Co', duration: '1y', description: 'Notes' }],
      certifications: [{ name: 'Cert', issuer: 'Body', year: '1850' }]
    };
    const put = await srv.api('PUT', '/api/mentors/me', { token: adaToken, json: body });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    assert.equal(put.data.fullName, 'Ada L.', 'the response is the updated profile');
    assert.equal(put.data.username, ADA, 'the existing profile was updated, not duplicated');
    assert.deepEqual(put.data.expertise, ['Math', 'Computing']);
    assert.equal(put.data.education[0].degree, 'MSc');
    assert.ok(put.data.education[0]._id);
    assert.equal(put.data.experiences[0].organization, 'Engine Co');
    assert.equal(put.data.certifications[0].issuer, 'Body');
    assert.ok(new Date(put.data.updatedAt).getTime() > before);
    assert.equal(await MentorProfile.countDocuments({ $or: [{ username: ADA }, { email: ADA }] }), 1);

    // Fields that are left out are reset to empty values (the whole profile is replaced).
    const sparse = await srv.api('PUT', '/api/mentors/me', { token: adaToken, json: { fullName: 'Ada Only', expertise: 'not-an-array' } });
    assert.equal(sparse.status, 200);
    assert.equal(sparse.data.fullName, 'Ada Only');
    assert.equal(sparse.data.title, '');
    assert.deepEqual(sparse.data.expertise, []);
    assert.deepEqual(sparse.data.education, []);

    // A mentor without a profile gets one created by the upsert (matched afterwards through the e-mail).
    const created = await srv.api('PUT', '/api/mentors/me', { token: noProfileToken, json: { fullName: 'No Profile Yet', email: NOPROFILE, expertise: ['X'] } });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.fullName, 'No Profile Yet');
    assert.equal(created.data.email, NOPROFILE);
    assert.deepEqual(created.data.expertise, ['X']);
    assert.equal(created.data.bio, '', 'schema defaults are applied on insert');
    assert.equal((await srv.api('GET', '/api/mentors/me', { token: noProfileToken })).data.fullName, 'No Profile Yet');
  });

  test('own details: the sign-in account and the profile are updated together (upsert with $setOnInsert)', async () => {
    const C = 'detail.mentor@test.dev';
    await User.create({ username: C, email: C, password: PASS, role: 'mentor' });
    const token = await srv.login(C, PASS);
    assert.equal((await srv.api('PUT', '/api/auth/me', { token, json: { name: 'Cee Detail', phone: 'not a phone' } })).status, 400);
    const res = await srv.api('PUT', '/api/auth/me', { token, json: { name: '  Cee Detail  ', phone: '+91 98765 43210' } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(res.data, { success: true, name: 'Cee Detail', phone: '+91 98765 43210', email: C });
    const profile = await MentorProfile.findOne({ username: C }).lean();
    assert.equal(profile.fullName, 'Cee Detail');
    assert.equal(profile.phone, '+91 98765 43210');
    assert.equal(profile.email, C, '$setOnInsert fills the e-mail only when the profile is created');
    assert.ok(profile.updatedAt instanceof Date);

    const again = await srv.api('PUT', '/api/auth/me', { token, json: { name: 'Cee Renamed', phone: '' } });
    assert.equal(again.status, 200);
    const reread = await MentorProfile.findOne({ username: C }).lean();
    assert.equal(reread.fullName, 'Cee Renamed');
    assert.equal(reread.phone, '');
    assert.equal(await MentorProfile.countDocuments({ username: C }), 1);
    const me = await srv.api('GET', '/api/auth/me', { token });
    assert.equal(me.data.name, 'Cee Renamed');
  });

  test('admin edit: new password is hashed and works, rename moves the login, conflicts are refused, access is admin-only', async () => {
    assert.equal((await srv.api('PUT', `/api/mentors/${ADA}`, { json: { title: 'x' } })).status, 401);
    assert.equal((await srv.api('PUT', `/api/mentors/${ADA}`, { token: adaToken, json: { title: 'x' } })).status, 403);

    const edited = await srv.api('PUT', `/api/mentors/${ADA}`, {
      token: admin,
      json: { firstName: 'Augusta', lastName: 'Ada', title: 'Countess', bio: 'Edited', avatar: '/new.png', phone: '+913333333333', location: 'Paris', linkedin: 'li', website: 'w', password: 'BrandNew#Pass1' }
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.data));
    assert.equal(edited.data.success, true);
    assert.equal(edited.data.mentor.fullName, 'Augusta Ada');
    assert.equal(edited.data.mentor.title, 'Countess');
    assert.equal(edited.data.mentor.phone, '+913333333333');
    assert.equal(edited.data.mentor.isActive, true);
    assert.equal(edited.data.mentor.username, ADA);
    const stored = await User.findOne({ username: ADA }).lean();
    assert.ok(isHashed(stored.password));
    assert.notEqual(stored.password, 'BrandNew#Pass1');
    assert.equal((await srv.api('POST', '/api/auth/login', { json: { username: ADA, password: PASS } })).status, 401, 'the old password stops working');
    assert.equal((await srv.api('POST', '/api/auth/login', { json: { username: ADA, password: 'BrandNew#Pass1' } })).status, 200);

    // The admin can read the mentor's password back (encrypted at rest); nobody else can.
    assert.equal(edited.data.mentor.password, 'BrandNew#Pass1');
    const cipherRow = await User.findOne({ username: ADA }).select('+passwordCipher').lean();
    assert.match(cipherRow.passwordCipher, /^v1\$/, 'an encrypted copy is stored');
    assert.ok(!cipherRow.passwordCipher.includes('BrandNew#Pass1'), 'the copy is not plain text');
    assert.equal((await User.findOne({ username: ADA }).lean()).passwordCipher, undefined, 'hidden unless asked for');
    const adminList = await srv.api('GET', '/api/mentors', { token: admin });
    assert.equal(adminList.data.find((m) => m.username === ADA).password, 'BrandNew#Pass1');
    assert.equal(
      (await srv.api('GET', '/api/mentors')).data.some((m) => 'password' in m || 'passwordCipher' in m),
      false,
      'the public list never carries passwords'
    );
    assert.equal(
      (await srv.api('GET', '/api/mentors', { token: adaToken })).data.some((m) => 'password' in m || 'passwordCipher' in m),
      false,
      'mentors cannot read each other\'s passwords'
    );
    // An edit that leaves the password out keeps the stored copy.
    const keep = await srv.api('PUT', `/api/mentors/${ADA}`, { token: admin, json: { title: 'Still Countess' } });
    assert.equal(keep.data.mentor.password, 'BrandNew#Pass1');

    // A rename (through email / newUsername) moves the login and the profile; clashes are refused.
    const clash = await srv.api('PUT', `/api/mentors/${ADA}`, { token: admin, json: { email: NOPROFILE } });
    assert.equal(clash.status, 400);
    assert.match(clash.data.error, /already exists/);
    const renamed = await srv.api('PUT', `/api/mentors/${ADA}`, { token: admin, json: { newUsername: 'ada.renamed@test.dev' } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
    assert.equal(renamed.data.mentor.username, 'ada.renamed@test.dev');
    assert.equal(renamed.data.mentor.email, 'ada.renamed@test.dev');
    assert.equal(await User.countDocuments({ username: ADA }), 0);
    const moved = await User.findOne({ username: 'ada.renamed@test.dev' }).lean();
    assert.equal(moved.email, 'ada.renamed@test.dev');
    assert.equal((await srv.api('POST', '/api/auth/login', { json: { username: 'ada.renamed@test.dev', password: 'BrandNew#Pass1' } })).status, 200);

    // Deactivating blocks the sign-in; the response and the stored flag agree.
    const off = await srv.api('PUT', '/api/mentors/ada.renamed@test.dev', { token: admin, json: { isActive: false } });
    assert.equal(off.data.mentor.isActive, false);
    assert.equal((await User.findOne({ username: 'ada.renamed@test.dev' }).lean()).isActive, false);
    assert.equal((await srv.api('POST', '/api/auth/login', { json: { username: 'ada.renamed@test.dev', password: 'BrandNew#Pass1' } })).status, 403);

    // A profile that has no account yet is created by the edit.
    const ghost = await srv.api('PUT', '/api/mentors/ghost@test.dev', { token: admin, json: { fullName: 'Ghost Writer', bio: 'Boo' } });
    assert.equal(ghost.status, 200, JSON.stringify(ghost.data));
    assert.equal(ghost.data.mentor.username, 'ghost@test.dev');
    assert.equal(ghost.data.mentor.fullName, 'Ghost Writer');
    assert.equal(ghost.data.mentor.isActive, true);
    assert.equal(await User.countDocuments({ username: 'ghost@test.dev' }), 0);
  });

  test('toggle status flips the account and reports the new state', async () => {
    assert.equal((await srv.api('PUT', `/api/auth/mentors/${NOPROFILE}/toggle-status`, { json: {} })).status, 401);
    const off = await srv.api('PUT', `/api/auth/mentors/${NOPROFILE}/toggle-status`, { token: admin, json: {} });
    assert.deepEqual(off.data, { success: true, message: 'Mentor deactivated successfully', isActive: false });
    const on = await srv.api('PUT', `/api/auth/mentors/${NOPROFILE}/toggle-status`, { token: admin, json: {} });
    assert.deepEqual(on.data, { success: true, message: 'Mentor activated successfully', isActive: true });
    assert.equal((await srv.api('PUT', '/api/auth/mentors/nobody@test.dev/toggle-status', { token: admin, json: {} })).status, 404);
  });

  test('admin delete removes the account and the profile (and only mentors)', async () => {
    const victim = 'ada.renamed@test.dev';
    assert.equal((await srv.api('DELETE', `/api/mentors/${victim}`)).status, 401);
    const mentorToken = await srv.login(NOPROFILE, PASS);
    assert.equal((await srv.api('DELETE', `/api/mentors/${victim}`, { token: mentorToken })).status, 403);

    assert.equal(await User.countDocuments({ username: victim }), 1);
    assert.equal(await MentorProfile.countDocuments({ username: victim }), 1);
    const res = await srv.api('DELETE', `/api/mentors/${victim}`, { token: admin });
    assert.deepEqual(res.data, { success: true, message: 'Mentor deleted successfully' });
    assert.equal(await User.countDocuments({ username: victim }), 0);
    assert.equal(await MentorProfile.countDocuments({ username: victim }), 0);
    assert.equal((await srv.api('GET', '/api/mentors')).data.some((m) => m.username === victim), false);

    // Deleting an unknown mentor is still a success, and an admin account can never be removed this way.
    assert.equal((await srv.api('DELETE', '/api/mentors/never-existed@test.dev', { token: admin })).status, 200);
    assert.equal((await srv.api('DELETE', '/api/mentors/admin', { token: admin })).status, 200);
    assert.equal(await User.countDocuments({ username: 'admin', role: 'admin' }), 1);
  });
});
