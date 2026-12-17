import mongoose from 'mongoose';
import { hashPassword, isHashed } from '../services/password.js';
import { encryptPassword } from '../services/passwordVault.js';

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  // Encrypted copy of a MENTOR's password for the admin Mentors page (see services/passwordVault.js).
  // Never returned unless a route asks for it with .select('+passwordCipher').
  passwordCipher: { type: String, select: false },
  email: { type: String },
  name: { type: String, default: '' },
  phone: { type: String, default: '' },
  role: { type: String, required: true, enum: ['admin', 'mentor'] },
  resetToken: { type: String },
  resetTokenExpiry: { type: Date },
  resetOtp: { type: String },
  resetOtpExpiry: { type: Date },
  resetOtpAttempts: { type: Number, default: 0 },
  isTempPassword: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true }
});

// Passwords are never stored in plain text: any new or changed password is hashed on save.
// (An async hook has no `next` callback: a thrown error rejects save(), exactly like next(err) did.)
userSchema.pre('save', async function hashPasswordBeforeSave() {
  if (this.isModified('password') && !isHashed(this.password)) {
    // Mentors only: keep an encrypted copy so an admin can view it. Admin passwords stay hash-only.
    if (this.role === 'mentor') this.passwordCipher = encryptPassword(this.password);
    this.password = await hashPassword(this.password);
  }
});

export const User = mongoose.models.User || mongoose.model('User', userSchema);
