import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Conference } from '../models/Conference.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

describe('existing public-site flows keep working', () => {
  let srv;
  let adminToken;
  let event;

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    adminToken = await srv.login('admin', ADMIN_PASSWORD);
    event = await Conference.create({
      title: 'Smoke Conf', slug: 'smoke-conf', subdomain: 'smoke', eventId: 'EVT-SMOKE', announcedBy: 'admin',
      visibility: 'public', eventDate: new Date(Date.now() + 30 * 86400000)
    });
  });
  after(async () => { await srv.stop(); });

  test('health, API root and public reads', async () => {
    assert.equal((await srv.api('GET', '/health')).status, 200);
    assert.equal((await srv.api('GET', '/api/')).data.message, 'Stream Conferences API');
    const conferences = await srv.api('GET', '/api/conferences');
    assert.equal(conferences.status, 200);
    assert.ok(Array.isArray(conferences.data));
    for (const url of ['/api/gallery', '/api/venues', '/api/blogs', '/api/media-partners', '/api/collaborators', '/api/exhibitors', '/api/sponsors/all', '/api/people', '/api/mentors', '/api/brochure/main']) {
      const res = await srv.api('GET', url);
      assert.equal(res.status, 200, `${url} -> ${res.status}`);
    }
  });

  test('the event microsite resolves by subdomain and registration link', async () => {
    const bySub = await srv.api('GET', '/api/events/by-subdomain/smoke');
    assert.equal(bySub.status, 200, JSON.stringify(bySub.data));
    assert.equal(bySub.data.title, 'Smoke Conf');
    const link = await srv.api('GET', '/api/registrations/link/smoke');
    assert.equal(link.status, 200);
    assert.equal((await srv.api('GET', '/api/events/by-subdomain/does-not-exist')).status, 404);
  });

  test('registration: validated, stored, and visible to the admin only', async () => {
    const base = {
      fullName: 'Sam Smoke', name: 'Dr. Sam Smoke', email: 'sam@test.dev', institution: 'U', country: 'India',
      category: 'Academic - Delegate (Regular)', eventId: event._id.toString(), eventType: 'conference'
    };
    assert.equal((await srv.api('POST', '/api/registrations/register', { json: { ...base, email: 'a@x.com,b@y.com' } })).status, 400);
    assert.equal((await srv.api('POST', '/api/registrations/register', { json: { ...base, email: 'not-an-email' } })).status, 400);
    assert.equal((await srv.api('POST', '/api/registrations/register', { json: { fullName: 'x' } })).status, 400);

    const ok = await srv.api('POST', '/api/registrations/register', { json: base });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.eventTitle, 'Smoke Conf');

    assert.equal((await srv.api('GET', '/api/registrations')).status, 401);
    const list = await srv.api('GET', '/api/registrations', { token: adminToken });
    assert.ok(list.data.some((r) => r.email === 'sam@test.dev'));
  });

  test('registration e-mail HTML-escapes whatever the visitor typed', async () => {
    const attack = '<img src=x onerror=alert(1)>';
    const res = await srv.api('POST', '/api/registrations/register', {
      json: {
        fullName: attack, name: attack, email: 'xss@test.dev', institution: 'U', country: 'India', category: attack,
        eventId: event._id.toString(), eventType: 'conference'
      }
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.doesNotMatch(srv.logs(), /onerror=alert/, 'raw markup must never reach the outgoing e-mail log line');
  });

  test('contact form and brochure request work; the lists are private', async () => {
    const contact = await srv.api('POST', '/api/contacts/send', {
      json: { name: 'Cara Contact', email: 'cara@test.dev', message: 'Hello!', eventId: event._id.toString() }
    });
    assert.equal(contact.status, 201, JSON.stringify(contact.data));
    assert.equal((await srv.api('GET', '/api/contacts')).status, 401);
    assert.ok((await srv.api('GET', '/api/contacts', { token: adminToken })).data.some((c) => c.email === 'cara@test.dev'));

    const brochure = await srv.api('POST', '/api/brochure-requests', {
      json: { fullName: 'Bo Brochure', email: 'bo@test.dev', eventId: event._id.toString(), eventType: 'conference' }
    });
    assert.equal(brochure.status, 201, JSON.stringify(brochure.data));
    assert.equal((await srv.api('GET', '/api/brochure-requests')).status, 401);
    assert.ok((await srv.api('GET', `/api/brochure-requests?eventId=${event._id}`, { token: adminToken })).data.some((b) => b.email === 'bo@test.dev'));
  });

  test('visitor chat works for visitors and its staff views need a sign-in', async () => {
    const session = await srv.api('POST', '/api/chat/session', {
      json: { visitorId: 'visitor-http-1', visitorName: 'Vee', conferenceId: event._id.toString() }
    });
    assert.ok(session.status < 300, JSON.stringify(session.data));
    const sent = await srv.api('POST', '/api/chat/visitor/message', {
      json: { visitorId: 'visitor-http-1', text: 'Is there a student discount?', visitorName: 'Vee', conferenceId: event._id.toString() }
    });
    assert.ok(sent.status < 300, JSON.stringify(sent.data));
    const history = await srv.api('GET', `/api/chat/visitor/visitor-http-1/history?conferenceId=${event._id}`);
    assert.equal(history.status, 200);

    assert.equal((await srv.api('GET', '/api/chat/sessions')).status, 401);
    const sessions = await srv.api('GET', '/api/chat/sessions', { token: adminToken });
    assert.equal(sessions.status, 200);
    assert.ok(sessions.data.length >= 1);
    const messages = await srv.api('GET', `/api/chat/sessions/${sessions.data[0]._id}/messages`, { token: adminToken });
    assert.equal(messages.status, 200);
  });

  test('admin can run the content workflows the hub uses (gallery, stats, own profile)', async () => {
    const item = await srv.api('POST', '/api/gallery', { token: adminToken, json: { title: 'Pic', image: '/uploads/x.png' } });
    assert.equal(item.status, 201);
    assert.ok((await srv.api('GET', '/api/gallery')).data.some((g) => g.title === 'Pic'));
    assert.equal((await srv.api('DELETE', `/api/gallery/${item.data._id}`, { token: adminToken })).status, 200);

    const stats = await srv.api('GET', '/api/stats', { token: adminToken });
    assert.equal(stats.status, 200);
    assert.ok(stats.data.counts.conferences >= 1);

    const me = await srv.api('GET', '/api/auth/me', { token: adminToken });
    assert.equal(me.data.username, 'admin');
    const updated = await srv.api('PUT', '/api/auth/me', { token: adminToken, json: { name: 'Admin Person', phone: '+911234567890' } });
    assert.equal(updated.status, 200);

    const changed = await srv.api('POST', '/api/auth/change-password', {
      token: adminToken, json: { currentPassword: ADMIN_PASSWORD, newPassword: 'ChangedPass#2026' }
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    assert.equal((await srv.api('POST', '/api/auth/login', { json: { username: 'admin', password: 'ChangedPass#2026' } })).status, 200);
  });

  test('request body limits: small for visitors, large for signed-in staff, malformed JSON is a 400', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024);
    const anonymous = await srv.api('POST', '/api/contacts/send', { json: { name: 'n', email: 'a@b.co', message: big } });
    assert.equal(anonymous.status, 413);

    const staff = await srv.api('POST', '/api/gallery', { token: adminToken, json: { title: 'Large image', image: big } });
    assert.equal(staff.status, 201, 'signed-in team members must still be able to send large payloads');
    await srv.api('DELETE', `/api/gallery/${staff.data._id}`, { token: adminToken });

    const malformed = await srv.api('POST', '/api/contacts/send', { raw: '{"name":', headers: { 'content-type': 'application/json' } });
    assert.equal(malformed.status, 400);
  });

  test('responses carry security headers and are never cached; the framework banner is gone', async () => {
    const res = await srv.api('GET', '/api/conferences');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  });
});

describe('CORS allow-list (optional, via CORS_ORIGINS)', () => {
  test('allows listed and wildcard origins, withholds everything else, exposes the renewed-token header', async () => {
    const srv = await startServer({ CORS_ORIGINS: 'https://admin.good.test,https://*.good.test,http://localhost:5175' });
    try {
      const allow = async (origin) => (await srv.api('GET', '/api/conferences', { headers: { origin } })).headers.get('access-control-allow-origin');
      assert.equal(await allow('https://admin.good.test'), 'https://admin.good.test');
      assert.equal(await allow('https://summit.good.test'), 'https://summit.good.test');
      assert.equal(await allow('http://localhost:5175'), 'http://localhost:5175');
      assert.equal(await allow('https://evil.example'), null);
      assert.equal(await allow('https://good.test.evil.example'), null);
      assert.equal(await allow('https://evilgood.test'), null);
      const exposed = (await srv.api('GET', '/api/conferences', { headers: { origin: 'https://admin.good.test' } })).headers.get('access-control-expose-headers');
      assert.match(exposed || '', /X-Refreshed-Token/i);
    } finally {
      await srv.stop();
    }
  });

  test('with no CORS_ORIGINS set, every site can still reach the public API (previous behaviour)', async () => {
    const srv = await startServer();
    try {
      const res = await srv.api('GET', '/api/conferences', { headers: { origin: 'https://any-event-site.example' } });
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://any-event-site.example');
    } finally {
      await srv.stop();
    }
  });
});
