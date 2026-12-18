import { Schema, model, type InferSchemaType } from 'mongoose';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sendPassEmail } from '../config/email.js';
import { razorpay } from '../config/razorpay.js';
import { broadcastLiveEvent, liveState } from '../lib/liveEvents.js';
import { PASS_TIERS, type PassTierId } from '../config/passes.js';
import { PassTier } from './PassTier.js';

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
    seats: { type: Number, default: 1, min: 1, max: 50 },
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

const UNPAID = { $in: ['pending', 'failed'] satisfies (typeof PAYMENT_STATUSES)[number][] };

/**
 * A Razorpay payment for an order, from /verify-payment or the webhook. The amount sits in the filter, so a
 * mismatched payment can never flip a booking to paid. The checkout held its seats for CHECKOUT_HOLD_MINUTES; a
 * payment after that (a checkout left open, a slow UPI approval) keeps them only if they're still free, and is
 * otherwise refunded in full. Returns the paid booking, 'refunded', or null when it was already settled.
 * A refund Razorpay refuses throws, so the webhook answers 500 and Razorpay sends it again.
 */
export async function markBookingPaid(
  razorpayOrderId: string,
  amountPaise: number,
  fields: { razorpayPaymentId: string; paymentMethod?: string; razorpaySignature?: string },
) {
  const filter = { razorpayOrderId, totalAmountInr: amountPaise / 100 };
  const found = await Booking.findOne({ ...filter, paymentStatus: UNPAID }, 'passTier').lean();
  if (!found) return null;
  // Queued with the tier's checkouts, so nobody takes the seats between the count and the decision.
  // ponytail: one process; a late payment and a checkout on a second one (a deploy's overlap) could both take the last seat.
  return oneAtATime(found.passTier, async () => {
    const open = await Booking.findOne({ ...filter, paymentStatus: UNPAID }).lean(); // settled while queued?
    if (!open) return null;
    if (open.createdAt > holdStart() || (await seatsLeft(open.passTier)) >= open.seats) return markPaid(filter, fields);
    await razorpay().payments.refund(fields.razorpayPaymentId, {
      amount: amountPaise,
      notes: { bookingCode: open.bookingCode, reason: 'Sold out before the payment came through' },
    });
    await Booking.updateOne({ _id: open._id }, { $set: { ...fields, paymentStatus: 'refunded' } });
    bookingsChanged();
    return 'refunded' as const;
  });
}

const CHECKOUT_HOLD_MINUTES = 15;
const holdStart = () => new Date(Date.now() - CHECKOUT_HOLD_MINUTES * 60_000);

/** Seats left in a tier, paused or not. */
export async function seatsLeft(tierId: PassTierId) {
  const [tier, taken] = await Promise.all([PassTier.findOne({ tierId }, 'seatCap').lean(), seatsTakenByTier()]);
  return Math.max(0, (tier?.seatCap ?? 0) - (taken[tierId] ?? 0));
}

// Seats count as taken when paid, reserved to pay at the venue, or mid-checkout: a recent order, even one whose
// payment failed, since Razorpay lets the buyer try again on the same order.
export async function seatsTakenByTier(): Promise<Record<string, number>> {
  const rows = await Booking.aggregate<{ _id: string; seats: number }>([
    {
      $match: {
        $or: [
          { paymentStatus: 'paid' },
          { paymentStatus: 'pending', paymentMode: 'pay_at_venue' },
          { paymentStatus: UNPAID, createdAt: { $gt: holdStart() } },
        ],
      },
    },
    { $group: { _id: '$passTier', seats: { $sum: '$seats' } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, r.seats]));
}

/** GET /api/passes, and what visitors' live streams carry: every tier, cheapest first. */
export async function publicPasses() {
  const [tiers, taken] = await Promise.all([
    PassTier.find().sort({ priceInr: 1 }).lean(), // paused tiers too: the site shows them as sold out
    seatsTakenByTier(),
  ]);
  return {
    passes: tiers.map((t) => ({
      tierId: t.tierId,
      name: t.name,
      tagline: t.tagline,
      priceInr: t.priceInr,
      perks: t.perks,
      seatCap: t.seatCap,
      maxSeatsPerBooking: t.maxSeatsPerBooking,
      isActive: t.active,
      seatsRemaining: Math.max(0, t.seatCap - (taken[t.tierId] ?? 0)),
    })),
  };
}

/** The pass list on every visitor's live stream. `livePasses.changed()` after seats or tiers change. */
export const livePasses = liveState('public', 'passes:updated', publicPasses);

/** Seat counts moved (a checkout started or failed, a booking turned paid): visitors get fresh counts, organizers refetch. */
export function bookingsChanged() {
  broadcastLiveEvent('admin', 'bookings:updated');
  livePasses.changed();
}

const HOLD_TRIES = 10;
const tierQueues = new Map<string, Promise<unknown>>();

/** Runs `job` after every earlier job for `key` in this process has settled. */
function oneAtATime<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (tierQueues.get(key) ?? Promise.resolve()).then(job);
  tierQueues.set(key, run.catch(() => {}));
  return run;
}

/**
 * Saves a booking only if its tier still has the seats, even when checkouts for the last seat land at the same
 * instant: the booking is saved, then the tier's `rev` bumped from the value read before counting. Two checkouts
 * that counted the same seats can't both bump it; the loser deletes its booking and counts again, now seeing
 * the winner's. Within this process a tier's checkouts also queue, so they never collide and nobody counts a
 * booking that is about to be rolled back; the claim is for a second process (a deploy's overlap).
 * Price comes from the tier, never the request. `booking` is null when the seats don't fit, or are more than
 * the tier allows in one booking.
 */
export const holdSeats = (fields: { passTier: PassTierId; seats: number } & Partial<BookingDoc>) =>
  oneAtATime(fields.passTier, () => claimSeats(fields));

async function claimSeats(fields: { passTier: PassTierId; seats: number } & Partial<BookingDoc>) {
  for (let attempt = 1; ; attempt++) {
    const tier = await PassTier.findOne({ tierId: fields.passTier }).lean();
    if (!tier) return { tier, seatsRemaining: 0, booking: null };
    const seatsRemaining = tier.active ? Math.max(0, tier.seatCap - ((await seatsTakenByTier())[tier.tierId] ?? 0)) : 0;
    if (fields.seats > Math.min(seatsRemaining, tier.maxSeatsPerBooking)) return { tier, seatsRemaining, booking: null };

    const booking = await Booking.create({ ...fields, passName: tier.name, unitPriceInr: tier.priceInr, totalAmountInr: tier.priceInr * fields.seats });
    const claim = await PassTier.updateOne({ _id: tier._id, rev: tier.rev ?? null }, { $inc: { rev: 1 } }); // null matches tiers from before rev
    if (claim.modifiedCount) return { tier, seatsRemaining, booking };

    await Booking.deleteOne({ _id: booking._id });
    if (attempt === HOLD_TRIES) {
      throw Object.assign(new Error('Lots of people are booking this pass right now. Please try again.'), { status: 409, expose: true });
    }
    await sleep(Math.random() * 25 * attempt); // spread out the checkouts that collided
  }
}
