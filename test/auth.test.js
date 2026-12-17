import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import { User } from '../models/User.js';
import { MentorProfile } from '../models/MentorProfile.js';
import { startServer, ADMIN_PASSWORD, JWT_SECRET, sleep } from './helpers.js';

const ISSUER = 'stream-conferences';
const signed = (claims, opts = {}) =>
  jwt.sign(claims, JWT_SECRET, { algorithm: 'HS256', issuer: ISSUER, expiresIn: 3600, ...opts });

const TEAM_ONLY_GETS = [
  '/api/orders',
  '/api/registrations',
  '/api/contacts',
  '/api/abstracts',
  '/api/stats',
  '/api/brochure-requests',
  '/api/chat/sessions',
  '/api/uploads/status'
];

function onceConnected(socket) {
  return new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
}

describe('authentication and authorisation', () => {
  let srv;
  let adminToken;

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    adminToken = await srv.login('admin', ADMIN_PASSWORD);
  });
  after(async () => { await srv.stop(); });

  test('sign-in refuses wrong, unknown and old default passwords', async () => {
    for (const [username, password] of [['admin', 'wrong'], ['nobody', 'x'], ['admin', 'admin123']]) {
      const res = await srv.api('POST', '/api/auth/login', { json: { username, password } });
      assert.equal(res.status, 401, `${username}/${password}`);
    }
  });

  test('sign-in returns a signed token, flags the first-run admin, and never returns the password', async () => {
    const res = await srv.api('POST', '/api/auth/login', { json: { username: 'admin', password: ADMIN_PASSWORD } });
    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.equal(res.data.user.role, 'admin');
    assert.equal(res.data.user.isTempPassword, true, 'the generated first admin must change the password');
    assert.ok(!JSON.stringify(res.data).includes('scrypt$'));
    const decoded = jwt.verify(res.data.token, JWT_SECRET, { algorithms: ['HS256'], issuer: ISSUER });
    assert.equal(decoded.username, 'admin');
    assert.equal(decoded.role, 'admin');
  });

  test('role headers and ?role= can no longer impersonate an admin', async () => {
    for (const url of TEAM_ONLY_GETS) {
      const viaHeaders = await srv.api('GET', url, { headers: { 'x-user-role': 'admin', 'x-user-name': 'admin' } });
      assert.equal(viaHeaders.status, 401, `${url} with spoofed headers`);
      const viaQuery = await srv.api('GET', `${url}?role=admin&username=admin`);
      assert.equal(viaQuery.status, 401, `${url} with ?role=admin`);
      const anonymous = await srv.api('GET', url);
      assert.equal(anonymous.status, 401, `${url} anonymous`);
    }
  });

  test('a real admin token is accepted on those same endpoints', async () => {
    for (const url of TEAM_ONLY_GETS) {
      const res = await srv.api('GET', url, { token: adminToken });
      assert.equal(res.status, 200, `${url} -> ${res.status} ${JSON.stringify(res.data)}`);
    }
  });

  test('state-changing endpoints reject anonymous and spoofed callers', async () => {
    const spoof = { 'x-user-role': 'admin', 'x-user-name': 'admin' };
    const attempts = [
      ['POST', '/api/gallery', { title: 'x', image: 'y' }],
      ['DELETE', '/api/gallery/64b000000000000000000000'],
      ['POST', '/api/conferences', { title: 'Hack' }],
      ['PUT', '/api/conferences/64b000000000000000000000', { title: 'Hack' }],
      ['DELETE', '/api/conferences/64b000000000000000000000'],
      ['POST', '/api/auth/register-mentor', { email: 'a@b.co', firstName: 'a', lastName: 'b' }],
      ['POST', '/api/uploads'],
      ['PUT', '/api/mentors/admin', { fullName: 'x' }],
      ['POST', '/api/chat/sessions/64b000000000000000000000/messages', { text: 'hi' }]
    ];
    for (const [method, url, json] of attempts) {
      const res = await srv.api(method, url, { json, headers: spoof });
      assert.equal(res.status, 401, `${method} ${url}`);
    }
  });

  test('forged, tampered, expired, unsigned and unknown-user tokens are all rejected', async () => {
    const [header, payload, signature] = adminToken.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({
      ...JSON.parse(Buffer.from(payload, 'base64url').toString()),
      role: 'admin', username: 'admin', exp: 9999999999
    })).toString('base64url');
    const candidates = {
      tamperedPayload: `${header}.${forgedPayload}.${signature}`,
      wrongSecret: jwt.sign({ username: 'admin', role: 'admin' }, 'another-secret'.padEnd(64, 'y'), { algorithm: 'HS256', issuer: ISSUER, expiresIn: 3600 }),
      expired: signed({ username: 'admin', role: 'admin' }, { expiresIn: -10 }),
      wrongIssuer: signed({ username: 'admin', role: 'admin' }, { issuer: 'someone-else' }),
      unsigned: `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ username: 'admin', role: 'admin' })).toString('base64url')}.`,
      unknownUser: signed({ username: 'ghost-user', role: 'admin' }),
      garbage: 'abc.def.ghi'
    };
    for (const [name, token] of Object.entries(candidates)) {
      const res = await srv.api('GET', '/api/stats', { token });
      assert.equal(res.status, 401, name);
    }
  });

  test('a token past half of its life is renewed; a fresh one is left alone', async () => {
    const adminDoc = await User.findOne({ username: 'admin' }).lean();
    const old = signed({ username: 'admin', role: 'admin' }, { subject: String(adminDoc._id), expiresIn: 600 });
    const res = await srv.api('GET', '/api/stats', { token: old });
    assert.equal(res.status, 200);
    const renewed = res.headers.get('x-refreshed-token');
    assert.ok(renewed, 'expected X-Refreshed-Token');
    const payload = jwt.verify(renewed, JWT_SECRET);
    assert.ok(payload.exp - Date.now() / 1000 > 7 * 3600);

    const fresh = await srv.api('GET', '/api/stats', { token: adminToken });
    assert.equal(fresh.headers.get('x-refreshed-token'), null);
  });

  test('mentor accounts: limited to their role, and cut off immediately when deactivated', async () => {
    const email = 'mentor.one@test.dev';
    const created = await srv.api('POST', '/api/auth/register-mentor', {
      token: adminToken, json: { email, firstName: 'Mentor', lastName: 'One' }
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));

    // The temporary password is only ever e-mailed; set a known one for the test.
    const mentor = await User.findOne({ username: email });
    assert.equal(mentor.isTempPassword, true);
    mentor.password = 'MentorPass#1';
    await mentor.save();

    const mentorToken = await srv.login(email, 'MentorPass#1');
    assert.equal((await srv.api('GET', '/api/stats', { token: mentorToken })).status, 200);
    assert.equal((await srv.api('GET', '/api/orders', { token: mentorToken })).status, 403, 'mentors are not admins');
    assert.equal((await srv.api('POST', '/api/auth/register-mentor', {
      token: mentorToken, json: { email: 'x@y.co', firstName: 'x', lastName: 'y' }
    })).status, 403);

    const toggled = await srv.api('PUT', `/api/auth/mentors/${encodeURIComponent(email)}/toggle-status`, { token: adminToken });
    assert.equal(toggled.status, 200);
    assert.equal(toggled.data.isActive, false);
    assert.equal((await srv.api('GET', '/api/stats', { token: mentorToken })).status, 401, 'deactivated mentor keeps working?');
    const relogin = await srv.api('POST', '/api/auth/login', { json: { username: email, password: 'MentorPass#1' } });
    assert.equal(relogin.status, 403);
  });

  test('phone numbers are hidden from the public people / mentor endpoints but not from the team', async () => {
    const username = 'phone.person@test.dev';
    await User.create({ username, email: username, password: 'Phone#Pass1', role: 'mentor' });
    await MentorProfile.create({ username, fullName: 'Phone Person', email: username, phone: '+919999999999' });

    const anonPeople = await srv.api('GET', '/api/people');
    assert.equal(anonPeople.status, 200);
    assert.equal(anonPeople.data.find((p) => p.username === username).phone, '');
    const teamPeople = await srv.api('GET', '/api/people', { token: adminToken });
    assert.equal(teamPeople.data.find((p) => p.username === username).phone, '+919999999999');

    const anonProfile = await srv.api('GET', `/api/mentors/${encodeURIComponent(username)}`);
    assert.equal(anonProfile.status, 200);
    assert.equal(anonProfile.data.phone, undefined);
    assert.equal(anonProfile.data.email, username, 'public email display must keep working');
    const teamProfile = await srv.api('GET', `/api/mentors/${encodeURIComponent(username)}`, { token: adminToken });
    assert.equal(teamProfile.data.phone, '+919999999999');

    const anonList = await srv.api('GET', '/api/mentors');
    assert.equal(anonList.data.find((m) => m.username === username).phone, undefined);
  });

  test('operator objects in the sign-in body cannot match accounts', async () => {
    const a = await srv.api('POST', '/api/auth/login', { json: { username: { $ne: null }, password: { $ne: null } } });
    assert.equal(a.status, 401);
    const b = await srv.api('POST', '/api/auth/login', {
      raw: '{"username":{"$gt":""},"password":"x"}', headers: { 'content-type': 'application/json' }
    });
    assert.equal(b.status, 401);
  });

  test('chat socket: only a valid token joins the staff room; ?role=admin is just a visitor', async () => {
    const staff = ioClient(srv.baseUrl, { auth: { token: adminToken }, transports: ['websocket'] });
    const spoof = ioClient(srv.baseUrl, { query: { role: 'admin', username: 'admin' }, transports: ['websocket'] });
    const badToken = ioClient(srv.baseUrl, { auth: { token: 'not-a-real-token' }, query: { role: 'admin' }, transports: ['websocket'] });
    const visitor = ioClient(srv.baseUrl, { transports: ['websocket'] });
    const received = { staff: 0, spoof: 0, badToken: 0 };
    staff.on('admin:message', () => { received.staff += 1; });
    spoof.on('admin:message', () => { received.spoof += 1; });
    badToken.on('admin:message', () => { received.badToken += 1; });
    try {
      await Promise.all([staff, spoof, badToken, visitor].map(onceConnected));
      visitor.emit('visitor:message', { visitorId: 'visitor-socket-test', text: 'Hello team', visitorName: 'Vee' });
      await sleep(1500);
      assert.equal(received.staff, 1, 'real staff member should receive the visitor message');
      assert.equal(received.spoof, 0, 'query-string role must not grant staff access');
      assert.equal(received.badToken, 0, 'an invalid token must not grant staff access');
    } finally {
      [staff, spoof, badToken, visitor].forEach((s) => s.close());
    }
  });
});

describe('rate limiting', () => {
  test('repeated failed sign-ins are throttled, even for the right password afterwards', async () => {
    const srv = await startServer();
    try {
      let blockedAt = null;
      let last;
      for (let i = 1; i <= 24; i += 1) {
        last = await srv.api('POST', '/api/auth/login', { json: { username: 'admin', password: `wrong-${i}` } });
        if (last.status === 429 && blockedAt === null) blockedAt = i;
      }
      assert.ok(blockedAt !== null && blockedAt <= 21, `first 429 at attempt ${blockedAt}`);
      assert.equal(last.status, 429);
      const right = await srv.api('POST', '/api/auth/login', { json: { username: 'admin', password: ADMIN_PASSWORD } });
      assert.equal(right.status, 429);
    } finally {
      await srv.stop();
    }
  });
});
