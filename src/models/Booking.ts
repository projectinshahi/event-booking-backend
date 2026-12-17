import { Schema, model, type InferSchemaType } from 'mongoose';
import { randomBytes } from 'node:crypto';
import { sendPassEmail } from '../config/email.js';
import { bookingsChanged } from '../lib/liveEvents.js';
import { PASS_TIERS } from '../config/passes.js';

export const FOCUS_AREAS = ['Relationships', 'Career & Life', 'Inner Peace', 'General'] as const;
export const PAYMENT_MODES = ['razorpay', 'pay_at_venue'] as const;
export const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded'] as const;

// Random, not sequential, so the public lookup endpoint can't be enumerated. No 0/O/1/I.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newBookingCode = () => 'WS-DEC24-' + [...randomBytes(6)].map((b) => CODE_CHARS[b % 32]).join('');

const bookingSchema = new Schema(
  {
    bookingCode: { type: String, required: true, unique: true, default: newBookingCode },
    fullName: { type: String, required: true, trim: true, maxlength: 100 },
    phone: { type: String, required: true, match: /^\+91[6-9]\d{9}$/ },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254, index: true },
    emailVerified: { type: Boolean, default: false },
    focusArea: { type: String, enum: FOCUS_AREAS, default: 'General' },
    passTier: { type: String, enum: PASS_TIERS, required: true },
    passName: { type: String, required: true },
    unitPriceInr: { type: Number, required: true, min: 0 },
    seats: { type: Number, default: 1, min: 1, max: 5 },
    totalAmountInr: { type: Number, required: true, min: 0 },
    paymentMode: { type: String, enum: PAYMENT_MODES, default: 'razorpay' },
    paymentStatus: { type: String, enum: PAYMENT_STATUSES, default: 'pending', index: true },
    razorpayOrderId: { type: String, unique: true, sparse: true },
    razorpayPaymentId: { type: String, index: true, sparse: true },
    razorpaySignature: String,
    paymentMethod: String,
    paidAt: Date,
    // Set only on the switch to paid (see markPaid): an unpaid booking has no scannable pass.
    qrToken: { type: String, unique: true, sparse: true },
    checkedIn: { type: Boolean, default: false },
    checkedInAt: { type: Date, default: null },
    checkedInBy: String, // admin email
  },
  { timestamps: true },
);

export type BookingDoc = InferSchemaType<typeof bookingSchema>;
export const Booking = model('Booking', bookingSchema);

// Every route to "paid" goes through here: /verify-payment, the webhook and the organizer's manual mark-paid.
// The status filter means only the first caller flips the booking, so the QR token is minted and the pass
// emailed exactly once. The email is fire-and-forget: a mail outage never fails a payment.
export async function markPaid(filter: Record<string, unknown>, fields: Record<string, string | undefined>) {
  const booking = await Booking.findOneAndUpdate(
    { ...filter, paymentStatus: { $in: ['pending', 'failed'] } },
    { $set: { ...fields, paymentStatus: 'paid', paidAt: new Date(), qrToken: randomBytes(16).toString('hex') } },
    { returnDocument: 'after' },
  );
  if (booking) bookingsChanged();
  if (booking) sendPassEmail(booking).catch((err) => console.error(`Pass email failed for ${booking.bookingCode}:`, err));
  return booking;
}

// The amount sits in the filter, so a mismatched Razorpay payment can never flip a booking to paid.
export const markBookingPaid = (
  razorpayOrderId: string,
  amountPaise: number,
  fields: { razorpayPaymentId: string; paymentMethod?: string; razorpaySignature?: string },
) => markPaid({ razorpayOrderId, totalAmountInr: amountPaise / 100 }, fields);

const CHECKOUT_HOLD_MINUTES = 15;

// Seats count as taken when paid, reserved to pay at the venue, or mid-checkout (recent pending).
export async function seatsTakenByTier(): Promise<Record<string, number>> {
  const rows = await Booking.aggregate<{ _id: string; seats: number }>([
    {
      $match: {
        $or: [
          { paymentStatus: 'paid' },
          { paymentStatus: 'pending', paymentMode: 'pay_at_venue' },
          { paymentStatus: 'pending', createdAt: { $gt: new Date(Date.now() - CHECKOUT_HOLD_MINUTES * 60_000) } },
        ],
      },
    },
    { $group: { _id: '$passTier', seats: { $sum: '$seats' } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, r.seats]));
}
