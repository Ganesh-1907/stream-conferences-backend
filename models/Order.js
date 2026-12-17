import mongoose from 'mongoose';

const orderSchema = new mongoose.Schema({
  orderId: { type: String, required: true, unique: true },
  paymentId: { type: String },
  signature: { type: String },
  title: { type: String },
  fullName: { type: String },
  name: { type: String, required: true },
  email: { type: String, required: true },
  phone: { type: String },
  address: { type: String },
  country: { type: String },
  category: { type: String, required: true },
  accommodation: { type: String, default: '' },
  accommodationFee: { type: Number, default: 0 },
  addons: { type: mongoose.Schema.Types.Mixed, default: [] },
  registrationFee: { type: Number, default: 0 },
  amount: { type: Number, required: true },
  currency: { type: String, default: 'INR' },
  originalCurrency: { type: String, default: 'USD' },
  originalAmount: { type: Number },
  registrationId: { type: String },
  eventId: { type: String },
  eventType: { type: String, enum: ['conference', 'webinar'], default: 'conference' },
  eventTitle: { type: String },
  eventSlug: { type: String },
  cohortId: { type: String },
  status: { type: String, enum: ['pending', 'paid', 'failed'], default: 'pending' },
  mode: { type: String, enum: ['razorpay', 'stripe', 'mock'], default: 'razorpay' },
  paidAt: { type: Date },
  createdAt: { type: Date, default: Date.now }
});

export const Order = mongoose.models.Order || mongoose.model('Order', orderSchema);
