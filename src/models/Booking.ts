import { Schema, model, type InferSchemaType, type Types } from 'mongoose';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sendPassEmail } from '../config/email.js';
import { razorpay } from '../config/razorpay.js';
import { broadcastLiveEvent, listening, liveState } from '../lib/liveEvents.js';
import { PASS_TIERS, type PassTierId } from '../config/passes.js';
import { FoodItem } from './FoodItem.js';
import { PassTier } from './PassTier.js';

export const FOCUS_AREAS = ['Relationships', 'Career & Life', 'Inner Peace', 'General'] as const;
export const PAYMENT_MODES = ['razorpay', 'pay_at_venue'] as const;
export const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded'] as const;
export const BOOKING_SOURCES = ['public', 'admin_manual'] as const;

// Random, not sequential, so the public lookup endpoint can't be enumerated. No 0/O/1/I.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newBookingCode = () => 'WS-DEC24-' + [...randomBytes(6)].map((b) => CODE_CHARS[b % 32]).join('');

const token = () => randomBytes(16).toString('hex'); // 32 hex chars: what the door scanner accepts

// One per seat: each guest walks in on their own QR. The code is the booking's plus the seat number.
const passSchema = new Schema(
  {
    passCode: { type: String, required: true }, // WS-DEC24-XXXXXX-2
    qrToken: { type: String, required: true }, // the QR's secret: a pass can be forwarded without the booking's link
    seatIndex: { type: Number, required: true, min: 1 },
    checkedIn: { type: Boolean, default: false },
    checkedInAt: { type: Date, default: null },
    checkedInBy: { type: String, default: null }, // admin email
  },
  { _id: false },
);
const newPasses = (bookingCode: string, seats: number) =>
  Array.from({ length: seats }, (_, i) => ({ passCode: `${bookingCode}-${i + 1}`, qrToken: token(), seatIndex: i + 1 }));

// A food pre-order line: name and price are a snapshot, so a later menu edit doesn't change what was paid.
const foodLineSchema = new Schema(
  {
    foodItemId: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true },
    priceInr: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1, max: 50 },
  },
  { _id: false },
);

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
    foodItems: { type: [foodLineSchema], default: [] },
    foodTotalInr: { type: Number, default: 0, min: 0 },
    // Seats (unitPriceInr × seats) plus foodTotalInr, all from the database's prices at order time.
    totalAmountInr: { type: Number, required: true, min: 0 },
    paymentMode: { type: String, enum: PAYMENT_MODES, default: 'razorpay' },
    paymentStatus: { type: String, enum: PAYMENT_STATUSES, default: 'pending', index: true },
    razorpayOrderId: { type: String, unique: true, sparse: true },
    razorpayPaymentId: { type: String, index: true, sparse: true },
    razorpaySignature: String,
    paymentMethod: String,
    paymentRef: { type: String, trim: true, maxlength: 100 }, // staff tickets: the UPI UTR or a cash note
    paidAt: Date,
    // Both set only on the switch to paid (see markPaid): an unpaid booking has nothing to scan.
    // qrToken unlocks the buyer's pass page (?t= in the email). It is no pass's QR, so forwarding a pass shares
    // only that pass. On bookings from before per-seat passes it was the one QR, and still admits pass 1.
    qrToken: { type: String, unique: true, sparse: true },
    passes: { type: [passSchema], default: [] },
    // Tickets staff issue from the dashboard (walk-ins, guests, cash or UPI taken offline), and who issued them.
    source: { type: String, enum: BOOKING_SOURCES, default: 'public' },
    createdBy: String, // admin email
    notes: { type: String, trim: true, maxlength: 300 },
    // A guest of the organizer: seats and food are held like any booking's, but nothing is charged, so both totals
    // are 0 and revenue doesn't count it. What it would have cost stays in unitPriceInr and the food lines.
    isComplimentary: { type: Boolean, default: false },
  },
  { timestamps: true },
);
bookingSchema.index({ 'passes.qrToken': 1 });
bookingSchema.index({ 'passes.passCode': 1 });
bookingSchema.index({ createdAt: -1, _id: -1 }); // the ledger and Recent Bookings, newest first, and the holds' time window

export type BookingDoc = InferSchemaType<typeof bookingSchema>;
export const Booking = model('Booking', bookingSchema);

// Every route to "paid" goes through here: /verify-payment, the webhook and the organizer's manual mark-paid.
// The status filter means only the first caller flips the booking, so its passes (one per seat) are minted and
// emailed exactly once, however many times Razorpay repeats the webhook. The email is fire-and-forget: a mail
// outage never fails a payment.
export async function markPaid(filter: Record<string, unknown>, fields: Record<string, string | undefined>, { email = true } = {}) {
  const open = await Booking.findOne({ ...filter, paymentStatus: UNPAID }, 'bookingCode seats').lean(); // neither ever changes
  if (!open) return null;
  const booking = await Booking.findOneAndUpdate(
    { _id: open._id, paymentStatus: UNPAID },
    { $set: { ...fields, paymentStatus: 'paid', paidAt: new Date(), qrToken: token(), passes: newPasses(open.bookingCode, open.seats) } },
    { returnDocument: 'after' },
  );
  if (booking) bookingsChanged();
  if (booking && email) sendPassEmail(booking).catch((err) => console.error(`Pass email failed for ${booking.bookingCode}:`, err));
  return booking;
}

export const UNPAID = { $in: ['pending', 'failed'] satisfies (typeof PAYMENT_STATUSES)[number][] };

const LEGACY_CHECKIN = { checkedIn: '', checkedInAt: '', checkedInBy: '' };

/**
 * Paid bookings from before per-seat passes get theirs: one per seat, all checked in if the booking was. The
 * booking's qrToken stays, so a pass downloaded earlier still opens the page and still admits pass 1. Safe to
 * rerun: a booking that has passes is skipped. The native driver, since the old fields left the schema.
 */
export async function backfillPasses() {
  const legacy = await Booking.collection.find({ paymentStatus: 'paid', 'passes.0': { $exists: false } }).toArray();
  for (const b of legacy) {
    const was = b.checkedIn ? { checkedIn: true, checkedInAt: b.checkedInAt ?? null, checkedInBy: b.checkedInBy ?? null } : {};
    const passes = newPasses(b.bookingCode, b.seats ?? 1).map((p) => ({ ...p, checkedIn: false, checkedInAt: null, checkedInBy: null, ...was }));
    await Booking.collection.updateOne(
      { _id: b._id, 'passes.0': { $exists: false } },
      { $set: { passes, qrToken: b.qrToken ?? token() }, $unset: LEGACY_CHECKIN },
    );
  }
  await Booking.collection.updateMany({ checkedIn: { $exists: true } }, { $unset: LEGACY_CHECKIN }); // unpaid: nothing to carry over
  return legacy.length;
}

/**
 * A Razorpay payment for an order (/verify-payment or the webhook) or a desk's UPI QR (the webhook or the desk's poll). The amount sits in the filter, so a
 * mismatched payment can never flip a booking to paid. The checkout held its seats and food for
 * CHECKOUT_HOLD_MINUTES; a payment after that (a checkout left open, a slow UPI approval) keeps them only if
 * they're still free, and is otherwise refunded in full. Returns the paid booking, 'refunded', or null when it
 * was already settled. A refund Razorpay refuses throws, so the webhook answers 500 and Razorpay sends it again.
 */
export async function markBookingPaid(
  razorpayOrderId: string,
  amountPaise: number,
  fields: { razorpayPaymentId: string; paymentMethod?: string; razorpaySignature?: string },
) {
  const filter = { razorpayOrderId, totalAmountInr: amountPaise / 100 };
  if (!(await Booking.exists({ ...filter, paymentStatus: UNPAID }))) return null;
  // Queued with the checkouts, so nobody takes the seats or food between the count and the decision.
  // ponytail: one process; a late payment and a checkout on a second one (a deploy's overlap) could both take the last seat.
  return oneAtATime(async () => {
    const open = await Booking.findOne({ ...filter, paymentStatus: UNPAID }).lean(); // settled while queued?
    if (!open) return null;
    if (open.createdAt > holdStart() || (await stillFits(open))) return markPaid(filter, fields);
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
const HOLD_MS = CHECKOUT_HOLD_MINUTES * 60_000;
const holdStart = () => new Date(Date.now() - HOLD_MS);

// Seats and food count as taken when paid, reserved to pay at the venue, or mid-checkout: a recent order, even
// one whose payment failed, since Razorpay lets the buyer try again on the same order.
const held = () => ({
  $match: {
    $or: [
      { paymentStatus: 'paid' },
      { paymentStatus: 'pending', paymentMode: 'pay_at_venue' },
      { paymentStatus: UNPAID, createdAt: { $gt: holdStart() } },
    ],
  },
});

/** A checkout whose hold ran out unpaid: its seats and food are free again (a late payment may still land). */
export const holdLapsed = (b: Pick<BookingDoc, 'paymentStatus' | 'paymentMode' | 'createdAt'>) =>
  (b.paymentStatus === 'pending' || b.paymentStatus === 'failed') &&
  !(b.paymentStatus === 'pending' && b.paymentMode === 'pay_at_venue') &&
  b.createdAt <= holdStart();

/** Whether a checkout's hold (see `held`) ran out in (since, until]: its seats and food came free with no write. */
export async function holdsLapsed(since: Date, until: Date) {
  return Boolean(
    await Booking.exists({
      paymentStatus: UNPAID,
      $nor: [{ paymentStatus: 'pending', paymentMode: 'pay_at_venue' }],
      createdAt: { $gt: new Date(since.getTime() - HOLD_MS), $lte: new Date(until.getTime() - HOLD_MS) },
    }),
  );
}

// A lapsed hold changes the counts without a write, so nothing else would tell the open pages a sold-out tier
// has seats again. One sweep for the whole server; it reads only while someone is listening.
// ponytail: up to HOLD_SWEEP_MS late; a timer per hold if seconds ever matter.
const HOLD_SWEEP_MS = 15_000;
let sweptUntil = new Date();
setInterval(() => {
  const since = sweptUntil;
  sweptUntil = new Date();
  if (!listening()) return;
  holdsLapsed(since, sweptUntil).then(
    (lapsed) => lapsed && bookingsChanged(),
    (err) => console.error('Hold sweep failed:', err),
  );
}, HOLD_SWEEP_MS).unref();

export async function seatsTakenByTier(): Promise<Record<string, number>> {
  const rows = await Booking.aggregate<{ _id: string; seats: number }>([held(), { $group: { _id: '$passTier', seats: { $sum: '$seats' } } }]);
  return Object.fromEntries(rows.map((r) => [r._id, r.seats]));
}

/** Food item id -> how many are taken. */
export async function foodTaken(): Promise<Record<string, number>> {
  const rows = await Booking.aggregate<{ _id: Types.ObjectId; n: number }>([
    held(),
    { $unwind: '$foodItems' },
    { $group: { _id: '$foodItems.foodItemId', n: { $sum: '$foodItems.quantity' } } },
  ]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
}

/** Seats left in a tier, paused or not. */
export async function seatsLeft(tierId: PassTierId) {
  const [tier, taken] = await Promise.all([PassTier.findOne({ tierId }, 'seatCap').lean(), seatsTakenByTier()]);
  return Math.max(0, (tier?.seatCap ?? 0) - (taken[tierId] ?? 0));
}

/** How many of a food item can still be ordered. Infinity: no stock cap. */
const stockLeft = (item: { _id: unknown; stockCap?: number | null }, taken: Record<string, number>) =>
  item.stockCap == null ? Infinity : Math.max(0, item.stockCap - (taken[String(item._id)] ?? 0));

/** A booking whose hold lapsed: are its seats and food still free? A deleted item has no stock left to guard. */
async function stillFits(b: Pick<BookingDoc, 'passTier' | 'seats' | 'foodItems'>) {
  const lines = b.foodItems ?? [];
  const [seats, items, taken] = await Promise.all([
    seatsLeft(b.passTier),
    FoodItem.find({ _id: { $in: lines.map((l) => l.foodItemId) } }).lean(),
    lines.length ? foodTaken() : {},
  ]);
  return seats >= b.seats && lines.every((l) => l.quantity <= stockLeft(items.find((i) => i._id.equals(l.foodItemId)) ?? { _id: null }, taken));
}

/**
 * The one ticket the site sells; nobody sees tiers any more. The tier on sale (the cheapest, if several), else the
 * one saved last, so pausing sales keeps the same ticket. `tiers`: cheapest first.
 */
export const ticketTier = <T extends { active: boolean; updatedAt?: Date | null }>(tiers: T[]): T | undefined =>
  tiers.find((t) => t.active) ?? [...tiers].sort((a, b) => +(b.updatedAt ?? 0) - +(a.updatedAt ?? 0))[0];

/** GET /api/passes, and what visitors' live streams carry: every tier, cheapest first. */
export async function publicPasses() {
  const [tiers, taken] = await Promise.all([
    PassTier.find().sort({ priceInr: 1 }).lean(), // paused tiers too: the site shows them as sold out
    seatsTakenByTier(),
  ]);
  const ticket = ticketTier(tiers);
  return {
    passes: tiers.map((t) => ({
      isTicket: t === ticket,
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

/** GET /api/food, and the visitors' live streams: what's on sale, in menu order. stockRemaining null: unlimited. */
export async function publicFood() {
  const [items, taken] = await Promise.all([FoodItem.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean(), foodTaken()]);
  return {
    food: items.map((i) => ({
      id: String(i._id),
      name: i.name,
      description: i.description,
      category: i.category,
      isVeg: i.isVeg,
      priceInr: i.priceInr,
      imageUrl: i.imageUrl,
      maxPerBooking: i.maxPerBooking,
      stockRemaining: i.stockCap == null ? null : stockLeft(i, taken),
    })),
  };
}

/** The pass list and the menu on every visitor's live stream. `.changed()` after seats, food or their settings change. */
export const livePasses = liveState('public', 'passes:updated', publicPasses);
export const liveFood = liveState('public', 'food:updated', publicFood);

/** Seats or food moved (a checkout started or failed, a booking turned paid): visitors get fresh counts, organizers refetch. */
export function bookingsChanged() {
  broadcastLiveEvent('admin', 'bookings:updated');
  livePasses.changed();
  liveFood.changed();
}

const HOLD_TRIES = 10;
let checkouts: Promise<unknown> = Promise.resolve();

/**
 * Runs `job` after every earlier checkout in this process has settled.
 * ponytail: one queue for every tier and item, since one order can take both; per-item queues if checkouts back up.
 */
function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  const run = checkouts.then(job);
  checkouts = run.catch(() => {});
  return run;
}

export type FoodOrder = { foodItemId: string; quantity: number }[];

/**
 * Saves a booking only if its tier still has the seats and the menu the food, even when checkouts for the last
 * ones land at the same instant: the booking is saved, then the `rev` of the tier and of each item bumped from
 * the value read before counting. Two checkouts that counted the same seats or food can't both bump it; the
 * loser deletes its booking and counts again, now seeing the winner's. Within this process checkouts also
 * queue, so they never collide and nobody counts a booking that is about to be rolled back; the claim is for a
 * second process (a deploy's overlap). Prices come from the database, never the request.
 * `booking` is null when the seats don't fit or exceed the tier's limit, or `problem` says what's wrong with the food.
 */
export const holdSeats = (fields: { passTier: PassTierId; seats: number } & Partial<BookingDoc>, food: FoodOrder = []) =>
  oneAtATime(() => claimSeats(fields, food));

async function claimSeats(fields: { passTier: PassTierId; seats: number } & Partial<BookingDoc>, food: FoodOrder) {
  for (let attempt = 1; ; attempt++) {
    const [tier, items] = await Promise.all([
      PassTier.findOne({ tierId: fields.passTier }).lean(),
      food.length ? FoodItem.find({ _id: { $in: food.map((f) => f.foodItemId) } }).lean() : [],
    ]);
    if (!tier) return { tier, seatsRemaining: 0, booking: null };
    const seatsRemaining = tier.active ? Math.max(0, tier.seatCap - ((await seatsTakenByTier())[tier.tierId] ?? 0)) : 0;
    if (fields.seats > Math.min(seatsRemaining, tier.maxSeatsPerBooking)) return { tier, seatsRemaining, booking: null };

    const taken = food.length ? await foodTaken() : {};
    const lines = [];
    for (const f of food) {
      const i = items.find((x) => String(x._id) === f.foodItemId);
      const left = i ? stockLeft(i, taken) : 0;
      const problem = !i?.isActive
        ? `${i?.name ?? 'An item in your order'} is no longer available`
        : f.quantity > i.maxPerBooking
          ? `You can add up to ${i.maxPerBooking} × ${i.name} per booking`
          : f.quantity > left
            ? left ? `Only ${left} × ${i.name} left` : `${i.name} just sold out`
            : '';
      if (problem) return { tier, seatsRemaining, booking: null, problem };
      lines.push({ foodItemId: i!._id, name: i!.name, priceInr: i!.priceInr, quantity: f.quantity });
    }
    const foodTotalInr = fields.isComplimentary ? 0 : lines.reduce((sum, l) => sum + l.priceInr * l.quantity, 0);

    const booking = await Booking.create({
      ...fields,
      passName: tier.name,
      unitPriceInr: tier.priceInr,
      foodItems: lines,
      foodTotalInr,
      totalAmountInr: fields.isComplimentary ? 0 : tier.priceInr * fields.seats + foodTotalInr,
    });
    const claims = await Promise.all([
      PassTier.updateOne({ _id: tier._id, rev: tier.rev ?? null }, { $inc: { rev: 1 } }), // null matches tiers from before rev
      ...items.map((i) => FoodItem.updateOne({ _id: i._id, rev: i.rev ?? null }, { $inc: { rev: 1 } })),
    ]);
    if (claims.every((c) => c.modifiedCount)) return { tier, seatsRemaining, booking };

    await Booking.deleteOne({ _id: booking._id });
    if (attempt === HOLD_TRIES) {
      throw Object.assign(new Error('Lots of people are booking this pass right now. Please try again.'), { status: 409, expose: true });
    }
    await sleep(Math.random() * 25 * attempt); // spread out the checkouts that collided
  }
}
