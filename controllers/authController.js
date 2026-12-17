import crypto from 'crypto';
import { User } from '../models/User.js';
import { sendMail } from '../services/mail.js';
import { MentorProfile } from '../models/MentorProfile.js';
import { getUserContext, invalidateAuthCache } from '../middleware/auth.js';
import { verifyPassword, hashPassword } from '../services/password.js';
import { encryptPassword } from '../services/passwordVault.js';
import { signToken, tokenExpiresAt } from '../services/authTokens.js';
import { esc, maskContact, isEmail } from '../services/html.js';

const ADMIN_BASE = process.env.ADMIN_BASE || 'http://localhost:5175';
const MAX_OTP_ATTEMPTS = 5;
const OTP_VALID_MS = 60 * 60 * 1000; // 1 hour

// Request-body values must be plain non-empty strings. Objects/arrays (e.g. {"$ne": null}) would
// otherwise be passed into Mongo queries as operators and match accounts the caller knows nothing about.
const isText = (value) => typeof value === 'string' && value.length > 0;

const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp).trim()).digest('hex');

function sameHash(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// A throw-away hash so a sign-in for an unknown user takes as long as one for a real user
// (otherwise response time would reveal which usernames exist).
const dummyHashPromise = hashPassword(crypto.randomBytes(16).toString('hex'));

/**
 * Checks a 6-digit reset code. A wrong guess is counted; after MAX_OTP_ATTEMPTS wrong guesses
 * the code is dead and a new one must be requested, so it cannot be brute-forced.
 */
async function otpMatches(user, otp) {
  if (!user || !user.resetOtp || !user.resetOtpExpiry || user.resetOtpExpiry.getTime() < Date.now()) return false;
  if ((user.resetOtpAttempts || 0) >= MAX_OTP_ATTEMPTS) return false;
  if (sameHash(hashOtp(otp), user.resetOtp)) return true;
  await User.updateOne({ _id: user._id }, { $inc: { resetOtpAttempts: 1 } });
  return false;
}

export async function login(req, res) {
  const { username, password } = req.body || {};
  try {
    if (!isText(username) || !isText(password)) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    const user = await User.findOne({
      $or: [
        { username: username },
        { email: username }
      ]
    });
    const check = user
      ? await verifyPassword(password, user.password)
      : (await verifyPassword(password, await dummyHashPromise), { valid: false });
    if (!user || !check.valid) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    if (check.needsUpgrade) {
      // Old plain-text password that just matched: replace it with a hash.
      const upgrade = { password: await hashPassword(password) };
      if (user.role === 'mentor') upgrade.passwordCipher = encryptPassword(password);
      await User.updateOne({ _id: user._id }, { $set: upgrade });
    }
    if (user.isActive === false) {
      return res.status(403).json({ error: 'Your account has been deactivated. Please contact the administrator.' });
    }
    const token = signToken(user);
    res.json({
      success: true,
      token,
      expiresAt: tokenExpiresAt(token),
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        role: user.role,
        isTempPassword: user.isTempPassword || false
      }
    });
  } catch (error) {
    console.error('Login endpoint error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function forgotPassword(req, res) {
  const { username, email } = req.body || {};
  const identifier = username || email;
  try {
    if (!isText(identifier)) {
      return res.status(400).json({ error: 'Username or email address is required' });
    }

    const genericReply = {
      success: true,
      message: 'If the account exists, a password reset email has been dispatched.',
      email: maskContact(identifier)
    };

    const user = await User.findOne({
      $or: [
        { username: identifier },
        { email: identifier }
      ]
    });

    if (!user) {
      return res.json(genericReply);
    }

    if (user.isActive === false) {
      return res.status(403).json({
        error: 'This account has been deactivated. Please contact the administrator.'
      });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const otp = String(crypto.randomInt(100000, 1000000));
    const expiry = new Date(Date.now() + OTP_VALID_MS);

    user.resetToken = token;
    user.resetTokenExpiry = expiry;
    user.resetOtp = hashOtp(otp); // only a hash is stored
    user.resetOtpExpiry = expiry;
    user.resetOtpAttempts = 0;
    await user.save();

    const resetUrl = `${ADMIN_BASE}/reset-password?token=${token}`;
    const recipient = user.email || user.username || process.env.ADMIN_EMAIL;

    const mailRes = await sendMail({
      to: recipient,
      subject: 'Stream Conferences Password Reset - OTP & Verification Link',
      html: `
        <div style="font-family: 'Times New Roman', Times, serif; max-width: 520px; margin: 0 auto; line-height: 1.6; color: #333333;">
          <h2 style="color: #0e7490;">Reset Your Password</h2>
          <p>Hi ${esc(user.username)},</p>
          <p>We received a request to reset your password for the Stream Conferences Portal.</p>

          <div style="background: #f0fdfa; border: 1px solid #99f6e4; padding: 18px; border-radius: 10px; margin: 24px 0; text-align: center;">
            <p style="margin: 0 0 6px 0; font-size: 13px; color: #0f766e; font-weight: bold; text-transform: uppercase; letter-spacing: 1px;">Your 6-Digit OTP Code</p>
            <p style="font-size: 32px; font-weight: 900; letter-spacing: 6px; color: #0f766e; margin: 0; font-family: 'Times New Roman', Times, serif;">${otp}</p>
            <p style="margin: 6px 0 0 0; font-size: 12px; color: #6b7280;">Valid for 1 hour</p>
          </div>

          <p style="margin-top: 20px;">Alternatively, you can click the button below to directly reset your password in your web browser:</p>
          <p style="margin: 24px 0; text-align: center;">
            <a href="${esc(resetUrl)}" style="background: #0e7490; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-weight: bold; display: inline-block;">Reset Password Directly</a>
          </p>
          <p style="color: #666; font-size: 13px;">If you did not request this password reset, please ignore this email.</p>
        </div>
      `,
      text: `Hi ${user.username},\n\nYour 6-Digit OTP for password reset is: ${otp}\n\nAlternatively, reset your password here: ${resetUrl}\n\nThis OTP and link expire in 1 hour.`
    });

    // Never log the code itself.
    console.log(`[Auth] Password reset initiated for ${user.username} - Email sent: ${mailRes.sent}`);

    res.json({
      success: true,
      message: 'If the account exists, a password reset email has been dispatched.',
      email: maskContact(recipient)
    });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function verifyOtp(req, res) {
  const { username, email, otp } = req.body || {};
  const identifier = username || email;
  try {
    if (!isText(identifier) || !(isText(otp) || typeof otp === 'number')) {
      return res.status(400).json({ error: 'Username/email and OTP code are required' });
    }

    const user = await User.findOne({
      $or: [{ username: identifier }, { email: identifier }]
    });

    if (!(await otpMatches(user, otp))) {
      return res.status(400).json({ error: 'Invalid or expired OTP code. Please check and try again.' });
    }

    if (user.isActive === false) {
      return res.status(403).json({ error: 'This account has been deactivated. Please contact the administrator.' });
    }

    res.json({
      success: true,
      message: 'OTP verified successfully.',
      token: user.resetToken
    });
  } catch (error) {
    console.error('Verify OTP error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function resetPassword(req, res) {
  const { token, otp, email, username, password } = req.body || {};
  try {
    if (!isText(password)) {
      return res.status(400).json({ error: 'New password is required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    let user = null;

    if (otp) {
      const identifier = username || email;
      if (!isText(identifier)) {
        return res.status(400).json({ error: 'Username or email is required with OTP' });
      }
      user = await User.findOne({ $or: [{ username: identifier }, { email: identifier }] });
      if (!(await otpMatches(user, otp))) {
        return res.status(400).json({ error: 'Invalid or expired OTP code' });
      }
    } else if (isText(token)) {
      user = await User.findOne({ resetToken: token });
      if (!user || !user.resetTokenExpiry || user.resetTokenExpiry.getTime() < Date.now()) {
        return res.status(400).json({ error: 'Reset link is invalid or has expired' });
      }
    } else {
      return res.status(400).json({ error: 'Reset token or OTP is required' });
    }

    // Update password
    user.password = password;
    user.resetToken = undefined;
    user.resetTokenExpiry = undefined;
    user.resetOtp = undefined;
    user.resetOtpExpiry = undefined;
    user.resetOtpAttempts = 0;
    user.isTempPassword = false;
    await user.save();

    res.json({
      success: true,
      message: 'Password updated successfully. You can now log in.'
    });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function registerMentor(req, res) {
  const { email, firstName, lastName } = req.body || {};
  try {
    if (!isText(email) || !isText(firstName) || !isText(lastName)) {
      return res.status(400).json({ error: 'First name, last name and email are required' });
    }
    if (!isEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }
    // Check if user already exists
    const existingUser = await User.findOne({
      $or: [
        { username: email },
        { email: email }
      ]
    });
    if (existingUser) {
      return res.status(400).json({ error: 'A user with this email already exists' });
    }

    // Generate a random temporary password (cryptographically secure)
    const generatedPassword = crypto.randomBytes(9).toString('base64url');

    // Create User
    const newUser = new User({
      username: email,
      email: email,
      password: generatedPassword,
      role: 'mentor',
      isTempPassword: true
    });
    await newUser.save();

    // Create Mentor Profile
    const newProfile = new MentorProfile({
      username: email,
      fullName: `${firstName} ${lastName}`,
      email: email
    });
    await newProfile.save();

    // Send email with credentials
    const adminLink = process.env.ADMIN_BASE || 'http://localhost:5175';
    await sendMail({
      to: email,
      subject: 'Your Stream Conferences Mentor Credentials',
      html: `
        <div style="font-family: 'Times New Roman', Times, serif; max-width: 520px; margin: 0 auto; line-height: 1.6;">
          <h2 style="color: #0e7490;">Welcome to Stream Conferences</h2>
          <p>Hi ${esc(firstName)} ${esc(lastName)},</p>
          <p>You have been registered as a Mentor on Stream Conferences. Here are your temporary login credentials:</p>
          <div style="background: #f3f4f6; padding: 16px; border-radius: 8px; margin: 20px 0; font-family: 'Times New Roman', Times, serif; color: #1f2937;">
            <p style="margin: 4px 0;"><strong>Username / Email:</strong> ${esc(email)}</p>
            <p style="margin: 4px 0;"><strong>Temporary Password:</strong> ${esc(generatedPassword)}</p>
          </div>
          <p>Please log in to the admin console using the link below, update your password, and set up your profile.</p>
          <p style="margin: 28px 0;">
            <a href="${esc(adminLink)}" style="background: #0e7490; color: #ffffff; text-decoration: none; padding: 12px 22px; border-radius: 6px; font-weight: bold; display: inline-block;">Go to Admin Panel</a>
          </p>
          <p style="color: #666; font-size: 13px;">If you did not request this, please contact support.</p>
        </div>
      `,
      text: `Hi ${firstName} ${lastName},\n\nYou have been registered as a Mentor. Your username is ${email} and password is ${generatedPassword}.\n\nAccess the Admin Panel here: ${adminLink}`
    });

    res.json({ success: true, message: 'Registration successful! Credentials have been sent to your email.' });
  } catch (error) {
    console.error('Register mentor error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function changePassword(req, res) {
  const { username } = getUserContext(req);
  const { newPassword, currentPassword } = req.body || {};
  try {
    if (!username) {
      return res.status(401).json({ error: 'Unauthorized: please sign in' });
    }
    if (!isText(currentPassword)) {
      return res.status(400).json({ error: 'Current password is required' });
    }
    if (!isText(newPassword) || newPassword.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long' });
    }
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!(await verifyPassword(currentPassword, user.password)).valid) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ error: 'New password must be different from the current password' });
    }
    user.password = newPassword;
    user.isTempPassword = false;
    await user.save();
    res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

// Returns the basic profile (name, email, phone, role) of the logged-in user.
// Mentors keep their name/phone on their MentorProfile; admins keep them on the User document.
export async function getMe(req, res) {
  const { username } = getUserContext(req);
  try {
    const user = await User.findOne({ username }).lean();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    let name = user.name || user.username;
    let phone = user.phone || '';
    if (user.role === 'mentor') {
      const profile = await MentorProfile.findOne({ username: user.username }).lean();
      name = profile?.fullName || user.name || user.username;
      phone = profile?.phone || user.phone || '';
    }
    res.json({
      username: user.username,
      email: user.email || '',
      role: user.role,
      name,
      phone
    });
  } catch (error) {
    console.error('Get me error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

// Lets the logged-in user edit their own name and mobile number. Email/username is never changed here.
export async function updateMe(req, res) {
  const { username } = getUserContext(req);
  const { name, phone } = req.body || {};
  try {
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (name.trim().length > 100) {
      return res.status(400).json({ error: 'Name must be 100 characters or fewer' });
    }
    const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
    if (cleanPhone && !/^\+?[0-9\s()-]{6,20}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Enter a valid mobile number' });
    }
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    user.name = name.trim();
    user.phone = cleanPhone;
    await user.save();
    if (user.role === 'mentor') {
      await MentorProfile.findOneAndUpdate(
        { username: user.username },
        { $set: { fullName: user.name, phone: cleanPhone, updatedAt: new Date() }, $setOnInsert: { email: user.email || user.username } },
        { upsert: true }
      );
    }
    res.json({ success: true, name: user.name, phone: user.phone, email: user.email || '' });
  } catch (error) {
    console.error('Update me error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function toggleMentorStatus(req, res) {
  const { username } = req.params;
  try {
    const user = await User.findOne({
      $or: [{ username }, { email: username }],
      role: 'mentor'
    });
    if (!user) {
      return res.status(404).json({ error: 'Mentor user account not found' });
    }
    const currentStatus = user.isActive !== false;
    user.isActive = !currentStatus;
    await user.save();
    // A deactivated mentor loses API access immediately, not when the auth cache next expires.
    invalidateAuthCache(user.username);
    res.json({
      success: true,
      message: `Mentor ${user.isActive ? 'activated' : 'deactivated'} successfully`,
      isActive: user.isActive
    });
  } catch (error) {
    console.error('Toggle mentor status error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
