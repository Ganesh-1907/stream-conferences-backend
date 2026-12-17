import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { User } from '../models/User.js';
import { startServer, ADMIN_PASSWORD } from './helpers.js';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

describe('password reset (OTP) hardening', () => {
  let srv;

  const armOtp = (otp, overrides = {}) => User.updateOne({ username: 'admin' }, {
    $set: { resetOtp: sha256(otp), resetOtpExpiry: new Date(Date.now() + 10 * 60 * 1000), resetOtpAttempts: 0, ...overrides }
  });
  const verify = (otp) => srv.api('POST', '/api/auth/verify-otp', { json: { username: 'admin', otp } });

  before(async () => {
    srv = await startServer();
    await srv.connectDb();
  });
  after(async () => { await srv.stop(); });

  test('the code is stored only as a hash, never logged, and the reply masks the address', async () => {
    const res = await srv.api('POST', '/api/auth/forgot-password', { json: { username: 'admin' } });
    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.match(res.data.email, /^a\*\*\*@/, 'address must be masked');
    assert.ok(!res.data.message.includes('@'));

    const user = await User.findOne({ username: 'admin' }).lean();
    assert.match(user.resetOtp, /^[0-9a-f]{64}$/, 'OTP must be stored as a SHA-256 hash, not 6 digits');
    assert.equal(user.resetOtpAttempts, 0);
    assert.doesNotMatch(srv.logs(), /OTP:\s*\d/, 'the code must not appear in the server log');

    const unknown = await srv.api('POST', '/api/auth/forgot-password', { json: { username: 'no-such-user' } });
    assert.equal(unknown.status, 200, 'unknown accounts get the same generic success reply');
    assert.equal(unknown.data.success, true);
  });

  test('after 5 wrong guesses the code is dead, even if the right one is then entered', async () => {
    await armOtp('123456');
    for (let i = 0; i < 5; i += 1) {
      const wrong = await verify(String(111110 + i));
      assert.equal(wrong.status, 400);
    }
    const lockedOut = await verify('123456');
    assert.equal(lockedOut.status, 400, 'the correct code must not work after the attempt limit');
    const reset = await srv.api('POST', '/api/auth/reset-password', {
      json: { username: 'admin', otp: '123456', password: 'ShouldNotWork#1' }
    });
    assert.equal(reset.status, 400);
  });

  test('a correct code verifies, resets the password once, and cannot be reused', async () => {
    await armOtp('654321');
    const verified = await verify('654321');
    assert.equal(verified.status, 200);
    assert.ok(verified.data.token);

    const reset = await srv.api('POST', '/api/auth/reset-password', {
      json: { username: 'admin', otp: '654321', password: 'BrandNewPass#1' }
    });
    assert.equal(reset.status, 200);

    assert.equal((await srv.api('POST', '/api/auth/login', { json: { username: 'admin', password: 'BrandNewPass#1' } })).status, 200);
    assert.equal((await srv.api('POST', '/api/auth/login', { json: { username: 'admin', password: ADMIN_PASSWORD } })).status, 401);

    const reuse = await srv.api('POST', '/api/auth/reset-password', {
      json: { username: 'admin', otp: '654321', password: 'AnotherPass#1' }
    });
    assert.equal(reuse.status, 400, 'a used code must not work again');
    const user = await User.findOne({ username: 'admin' }).lean();
    assert.equal(user.isTempPassword, false);
  });

  test('an expired code is refused', async () => {
    await armOtp('222222', { resetOtpExpiry: new Date(Date.now() - 1000) });
    assert.equal((await verify('222222')).status, 400);
  });
});
