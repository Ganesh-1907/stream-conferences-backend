// Regression tests for the "simple content" collections: blogs, venues, exhibitors, collaborators,
// media partners and the gallery. They pin the exact HTTP behaviour (status codes, response
// shapes, ownership rules, hooks that assign ids) so a library upgrade cannot change it silently.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../models/User.js';
import { MentorProfile } from '../models/MentorProfile.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const MISSING_ID = '64b64b64b64b64b64b64b64b'; // valid ObjectId that matches nothing

async function makeMentor(username, name) {
  await User.create({ username, email: username, password: 'MentorPass#1', role: 'mentor', name });
}

describe('blogs', () => {
  let srv;
  let admin;
  let mentor;
  let other;
  let adminBlog;
  let mentorBlog;

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    await makeMentor('blog.mentor@test.dev', 'Blog Mentor');
    await makeMentor('blog.other@test.dev', 'Other Mentor');
    admin = await srv.login('admin', ADMIN_PASSWORD);
    mentor = await srv.login('blog.mentor@test.dev', 'MentorPass#1');
    other = await srv.login('blog.other@test.dev', 'MentorPass#1');
  });
  after(async () => { await srv.stop(); });

  test('creating needs a sign-in and all required fields; ids are assigned by the save hook', async () => {
    const payload = { title: 'First post', label: 'News', copy: 'Short copy', content: '<p>Body</p>', bannerUrl: '/uploads/b.png' };
    assert.equal((await srv.api('POST', '/api/blogs', { json: payload })).status, 401);
    // A blog without the required fields fails validation (the handler maps that to a 500).
    assert.equal((await srv.api('POST', '/api/blogs', { token: admin, json: { title: 'only a title' } })).status, 500);

    const first = await srv.api('POST', '/api/blogs', { token: admin, json: payload });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    adminBlog = first.data;
    assert.match(adminBlog.eventId, /^SCB\d{5}$/);
    assert.equal(adminBlog.announcedBy, 'admin');
    assert.equal(adminBlog.bannerUrl, '/uploads/b.png');
    assert.equal(adminBlog.title, 'First post');
    assert.ok(adminBlog.createdAt);

    const second = await srv.api('POST', '/api/blogs', { token: mentor, json: { title: 'Mentor post', label: 'Tips', copy: 'c', content: 'x' } });
    assert.equal(second.status, 201, JSON.stringify(second.data));
    mentorBlog = second.data;
    assert.equal(mentorBlog.announcedBy, 'blog.mentor@test.dev');
    assert.equal(mentorBlog.bannerUrl, '');
    const n1 = Number(adminBlog.eventId.slice(3));
    const n2 = Number(mentorBlog.eventId.slice(3));
    assert.equal(n2, n1 + 1, 'sequence numbers increase by one');
  });

  test('the public list shows every blog with author names; a mentor only sees their own', async () => {
    const pub = await srv.api('GET', '/api/blogs');
    assert.equal(pub.status, 200);
    assert.equal(pub.data.length, 2);
    assert.equal(pub.data[0].title, 'Mentor post', 'newest first');
    const byTitle = Object.fromEntries(pub.data.map((b) => [b.title, b]));
    assert.equal(byTitle['First post'].authorName, 'admin');
    assert.equal(byTitle['Mentor post'].authorName, 'Blog Mentor');

    // A mentor profile name wins over the account name.
    await MentorProfile.create({ username: 'blog.mentor@test.dev', fullName: 'Prof. Blog Mentor', email: 'blog.mentor@test.dev' });
    const again = await srv.api('GET', '/api/blogs');
    assert.equal(again.data.find((b) => b.title === 'Mentor post').authorName, 'Prof. Blog Mentor');

    const own = await srv.api('GET', '/api/blogs', { token: mentor });
    assert.deepEqual(own.data.map((b) => b.title), ['Mentor post']);
    const others = await srv.api('GET', '/api/blogs', { token: other });
    assert.deepEqual(others.data, []);
    const adminList = await srv.api('GET', '/api/blogs', { token: admin });
    assert.equal(adminList.data.length, 2);
  });

  test('editing: owners and admins only; unchanged fields and the id survive', async () => {
    assert.equal((await srv.api('PUT', `/api/blogs/${adminBlog._id}`, { json: { title: 'x' } })).status, 401);
    assert.equal((await srv.api('PUT', `/api/blogs/${adminBlog._id}`, { token: mentor, json: { title: 'hijack' } })).status, 403);
    assert.equal((await srv.api('PUT', `/api/blogs/${MISSING_ID}`, { token: admin, json: { title: 'x' } })).status, 404);

    const edited = await srv.api('PUT', `/api/blogs/${mentorBlog._id}`, { token: mentor, json: { title: 'Mentor post v2', copy: 'new copy' } });
    assert.equal(edited.status, 200, JSON.stringify(edited.data));
    assert.equal(edited.data.title, 'Mentor post v2');
    assert.equal(edited.data.copy, 'new copy');
    assert.equal(edited.data.label, 'Tips');
    assert.equal(edited.data.eventId, mentorBlog.eventId);

    const byAdmin = await srv.api('PUT', `/api/blogs/${mentorBlog._id}`, { token: admin, json: { bannerUrl: '/uploads/new.png' } });
    assert.equal(byAdmin.status, 200);
    assert.equal(byAdmin.data.bannerUrl, '/uploads/new.png');
    assert.equal(byAdmin.data.title, 'Mentor post v2');
  });

  test('deleting: owners and admins only, and a missing blog is a 404', async () => {
    assert.equal((await srv.api('DELETE', `/api/blogs/${adminBlog._id}`)).status, 401);
    assert.equal((await srv.api('DELETE', `/api/blogs/${adminBlog._id}`, { token: other })).status, 403);
    assert.equal((await srv.api('DELETE', `/api/blogs/${MISSING_ID}`, { token: admin })).status, 404);
    // A malformed id is a cast error, reported as a server error (unchanged behaviour).
    assert.equal((await srv.api('DELETE', '/api/blogs/not-an-id', { token: admin })).status, 500);

    assert.deepEqual((await srv.api('DELETE', `/api/blogs/${mentorBlog._id}`, { token: mentor })).data, { success: true });
    assert.deepEqual((await srv.api('DELETE', `/api/blogs/${adminBlog._id}`, { token: admin })).data, { success: true });
    assert.equal((await srv.api('GET', '/api/blogs')).data.length, 0);

    // The id counter keeps counting from what exists: a new blog after deleting everything restarts at 1.
    const fresh = await srv.api('POST', '/api/blogs', { token: admin, json: { title: 't', label: 'l', copy: 'c', content: 'x' } });
    assert.equal(fresh.data.eventId, 'SCB00001');
  });
});

describe('venues', () => {
  let srv;
  let admin;
  let mentor;

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    await makeMentor('venue.mentor@test.dev', 'Venue Mentor');
    admin = await srv.login('admin', ADMIN_PASSWORD);
    mentor = await srv.login('venue.mentor@test.dev', 'MentorPass#1');
  });
  after(async () => { await srv.stop(); });

  test('create / list (sorted by name) / update / delete', async () => {
    assert.equal((await srv.api('POST', '/api/venues', { json: { name: 'Hall' } })).status, 401);
    assert.equal((await srv.api('POST', '/api/venues', { token: mentor, json: { name: 'Hall' } })).status, 403, 'venues are admin-only');
    assert.equal((await srv.api('POST', '/api/venues', { token: admin, json: {} })).status, 400);

    const b = await srv.api('POST', '/api/venues', { token: admin, json: { name: 'Beta Hall', address: '1 Road', locationUrl: 'https://maps.test/b' } });
    assert.equal(b.status, 201, JSON.stringify(b.data));
    assert.equal(b.data.isActive, true);
    assert.equal(b.data.createdBy, 'admin');
    assert.equal(b.data.address, '1 Road');
    const a = await srv.api('POST', '/api/venues', { token: admin, json: { name: 'Alpha Hall' } });
    assert.equal(a.data.address, '');
    assert.equal(a.data.locationUrl, '');

    const list = await srv.api('GET', '/api/venues');
    assert.deepEqual(list.data.map((v) => v.name), ['Alpha Hall', 'Beta Hall']);

    const updated = await srv.api('PUT', `/api/venues/${b.data._id}`, { token: admin, json: { name: 'Beta Centre', isActive: 0 } });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
    assert.equal(updated.data.name, 'Beta Centre');
    assert.equal(updated.data.isActive, false, 'isActive is coerced to a boolean');
    assert.equal(updated.data.address, '1 Road');
    assert.equal((await srv.api('PUT', `/api/venues/${MISSING_ID}`, { token: admin, json: { name: 'x' } })).status, 404);

    assert.deepEqual((await srv.api('DELETE', `/api/venues/${a.data._id}`, { token: admin })).data, { success: true });
    assert.equal((await srv.api('DELETE', `/api/venues/${a.data._id}`, { token: admin })).status, 404);
    assert.equal((await srv.api('GET', '/api/venues')).data.length, 1);
  });
});

// Exhibitors, collaborators and media partners share one shape: { name, logo, description }.
for (const { label, url } of [
  { label: 'exhibitors', url: '/api/exhibitors' },
  { label: 'collaborators', url: '/api/collaborators' },
  { label: 'media partners', url: '/api/media-partners' }
]) {
  describe(label, () => {
    let srv;
    let admin;
    let mentor;

    before(async () => {
      srv = await startServer();
      await srv.connectDb();
      await makeMentor('partner.mentor@test.dev', 'Partner Mentor');
      admin = await srv.login('admin', ADMIN_PASSWORD);
      mentor = await srv.login('partner.mentor@test.dev', 'MentorPass#1');
    });
    after(async () => { await srv.stop(); });

    test('create / list (newest first) / update / delete, with ownership recorded', async () => {
      assert.equal((await srv.api('POST', url, { json: { name: 'Acme' } })).status, 401);
      assert.equal((await srv.api('POST', url, { token: admin, json: { logo: '/l.png' } })).status, 400, 'a name is required');

      const one = await srv.api('POST', url, { token: admin, json: { name: 'Acme', logo: '/l.png', description: 'First' } });
      assert.equal(one.status, 201, JSON.stringify(one.data));
      assert.equal(one.data.createdBy, 'admin');
      assert.equal(one.data.logo, '/l.png');
      await new Promise((r) => setTimeout(r, 15));
      const two = await srv.api('POST', url, { token: mentor, json: { name: 'Zed' } });
      assert.equal(two.status, 201, JSON.stringify(two.data));
      assert.equal(two.data.createdBy, 'partner.mentor@test.dev');
      assert.equal(two.data.logo, '');
      assert.equal(two.data.description, '');

      const list = await srv.api('GET', url);
      assert.equal(list.status, 200);
      assert.deepEqual(list.data.map((i) => i.name), ['Zed', 'Acme']);

      const updated = await srv.api('PUT', `${url}/${one.data._id}`, { token: admin, json: { description: 'Changed' } });
      assert.equal(updated.status, 200, JSON.stringify(updated.data));
      assert.equal(updated.data.description, 'Changed');
      assert.equal(updated.data.name, 'Acme');
      assert.equal((await srv.api('PUT', `${url}/${MISSING_ID}`, { token: admin, json: { name: 'x' } })).status, 404);
      assert.equal((await srv.api('PUT', `${url}/${one.data._id}`, { json: { name: 'x' } })).status, 401);

      assert.deepEqual((await srv.api('DELETE', `${url}/${one.data._id}`, { token: admin })).data, { success: true });
      assert.equal((await srv.api('DELETE', `${url}/${one.data._id}`, { token: admin })).status, 404);
      assert.deepEqual((await srv.api('GET', url)).data.map((i) => i.name), ['Zed']);
    });
  });
}

describe('gallery', () => {
  let srv;
  let admin;

  before(async () => {
    srv = await startServer();
    admin = await srv.login('admin', ADMIN_PASSWORD);
  });
  after(async () => { await srv.stop(); });

  test('create needs a title and an image; the list is newest first; delete removes', async () => {
    assert.equal((await srv.api('POST', '/api/gallery', { json: { title: 'x', image: '/x.png' } })).status, 401);
    assert.equal((await srv.api('POST', '/api/gallery', { token: admin, json: { title: 'no image' } })).status, 400);
    assert.equal((await srv.api('POST', '/api/gallery', { token: admin, json: { image: '/x.png' } })).status, 400);

    const a = await srv.api('POST', '/api/gallery', { token: admin, json: { title: 'Older', image: '/a.png', description: 'd' } });
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.equal(a.data.description, 'd');
    assert.equal(a.data.createdBy, 'admin');
    await new Promise((r) => setTimeout(r, 15));
    const b = await srv.api('POST', '/api/gallery', { token: admin, json: { title: 'Newer', image: '/b.png' } });
    assert.equal(b.data.description, '');

    assert.deepEqual((await srv.api('GET', '/api/gallery')).data.map((g) => g.title), ['Newer', 'Older']);
    assert.deepEqual((await srv.api('DELETE', `/api/gallery/${a.data._id}`, { token: admin })).data, { success: true });
    assert.equal((await srv.api('DELETE', `/api/gallery/${a.data._id}`, { token: admin })).status, 404);
    assert.deepEqual((await srv.api('GET', '/api/gallery')).data.map((g) => g.title), ['Newer']);
  });
});
