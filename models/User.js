import mongoose from 'mongoose';
import { hashPassword, isHashed } from '../services/password.js';

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  email: { type: String },
  name: { type: String, default: '' },
  phone: { type: String, default: '' },
  role: { type: String, required: true, enum: ['admin', 'mentor'] },
  resetToken: { type: String },
  resetTokenExpiry: { type: Date },
  resetOtp: { type: String },
  resetOtpExpiry: { type: Date },
  isTempPassword: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true }
});

// Passwords are never stored in plain text: any new or changed password is hashed on save.
userSchema.pre('save', async function hashPasswordBeforeSave(next) {
  try {
    if (this.isModified('password') && !isHashed(this.password)) {
      this.password = await hashPassword(this.password);
    }
    next();
  } catch (err) {
    next(err);
  }
});

export const User = mongoose.models.User || mongoose.model('User', userSchema);
