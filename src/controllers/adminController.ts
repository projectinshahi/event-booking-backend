import type { Request, Response } from 'express';
import { z } from 'zod';
import { passQr, passUrl, sendPassEmail } from '../config/email.js';
import { PASS_TIERS } from '../config/passes.js';
import { razorpay } from '../config/razorpay.js';
import {
  Booking,
  PAYMENT_STATUSES,
  UNPAID,
  bookingsChanged,
  holdLapsed,
  holdSeats,
  livePasses,
  markBookingPaid,
  markPaid as recordPayment,
  publicFood,
  seatsTakenByTier,
  ticketTier,
  type BookingDoc,
} from '../models/Booking.js';
import { checkoutAnswer, createOrderSchema, indianMobile, seatsProblem, settleCheckout } from './bookingController.js';
import { emailField, verifiedEmail } from './otpController.js';
import { PassTier } from '../models/PassTier.js';
import { FoodItem } from '../models/FoodItem.js';
import { broadcastLiveEvent, passKey } from '../lib/liveEvents.js';

/** A booking as organizers and staff see it: no QR secrets, so nobody can print a pass from the dashboard. */
function forAdmin(b: BookingDoc & { razorpaySignature?: unknown; __v?: unknown }) {
  const { razorpaySignature: _s, __v: _v, qrToken: _q, ...rest } = b;
  return { ...rest, holdExpired: holdLapsed(b), passes: (b.passes ?? []).map(({ qrToken: _t, ...p }) => p) };
}

const GUESTS_IN = { $size: { $filter: { input: { $ifNull: ['$passes', []] }, cond: '$$this.checkedIn' } } };

// checkedInSeats counts guests (passes checked in), not bookings: a 3-seat booking admits three people.
// amountInr is seats and food together; foodInr is the food part of it.
type Totals = { bookings: number; seats: number; amountInr: number; foodInr: number; checkedInSeats: number };
const add = (into: Record<string, Totals>, key: string, r: Totals) => {
  const t = (into[key] ??= { bookings: 0, seats: 0, amountInr: 0, foodInr: 0, checkedInSeats: 0 });
  t.bookings += r.bookings;
  t.seats += r.seats;
  t.amountInr += r.amountInr;
  t.foodInr += r.foodInr;
  t.checkedInSeats += r.checkedInSeats;
};

export async function getSummary(_req: Request, res: Response) {
  const [rows, tiers, checkedIn, taken, ordered, menu] = await Promise.all([
    Booking.aggregate<Totals & { _id: { tier: string; status: string } }>([
      {
        $group: {
          _id: { tier: '$passTier', status: '$paymentStatus' },
          bookings: { $sum: 1 },
          seats: { $sum: '$seats' },
          amountInr: { $sum: '$totalAmountInr' },
          foodInr: { $sum: { $ifNull: ['$foodTotalInr', 0] } },
          checkedInSeats: { $sum: GUESTS_IN },
        },
      },
    ]),
    PassTier.find().sort({ priceInr: 1 }).lean(),
    Booking.countDocuments({ 'passes.checkedIn': true }), // bookings with at least one guest in
    seatsTakenByTier(),
    // The kitchen's list: what paid bookings pre-ordered, by item. Each line keeps its name, so deleted items too.
    Booking.aggregate<{ _id: unknown; name: string; quantity: number }>([
      { $match: { paymentStatus: 'paid' } },
      { $unwind: '$foodItems' },
      { $group: { _id: '$foodItems.foodItemId', name: { $last: '$foodItems.name' }, quantity: { $sum: '$foodItems.quantity' } } },
    ]),
    FoodItem.find({}, 'name imageUrl isActive').sort({ sortOrder: 1, name: 1 }).lean(),
  ]);

  const byStatus: Record<string, Totals> = {};
  const byTier: Record<string, { name: string; priceInr: number; seatCap: number; byStatus: Record<string, Totals> }> =
    Object.fromEntries(tiers.map((t) => [t.tierId, { name: t.name, priceInr: t.priceInr, seatCap: t.seatCap, byStatus: {} }]));

  for (const r of rows) {
    add(byStatus, r._id.status, r);
    if (byTier[r._id.tier]) add(byTier[r._id.tier].byStatus, r._id.status, r);
  }
  // The room: the ticket's seats, plus any sold on other tiers back when there were several.
  const ticket = ticketTier(tiers);
  const capacity = tiers.reduce((n, t) => n + (t === ticket ? t.seatCap : (byTier[t.tierId].byStatus.paid?.seats ?? 0)), 0);
  // Every item on the menu (paused ones only if ordered), then ordered items since deleted from it.
  const qty = new Map(ordered.map((o) => [String(o._id), o.quantity]));
  const food = [
    ...menu
      .filter((m) => m.isActive || qty.has(String(m._id)))
      .map((m) => ({ id: String(m._id), name: m.name, imageUrl: m.imageUrl, quantity: qty.get(String(m._id)) ?? 0 })),
    ...ordered
      .filter((o) => !menu.some((m) => String(m._id) === String(o._id)))
      .map((o) => ({ id: String(o._id), name: o.name, imageUrl: '', quantity: o.quantity })),
  ];

  res.json({
    totalBookings: rows.reduce((n, r) => n + r.bookings, 0),
    paidBookings: byStatus.paid?.bookings ?? 0,
    paidSeats: byStatus.paid?.seats ?? 0,
    pendingBookings: byStatus.pending?.bookings ?? 0,
    failedBookings: byStatus.failed?.bookings ?? 0,
    totalCollectedInr: byStatus.paid?.amountInr ?? 0,
    foodCollectedInr: byStatus.paid?.foodInr ?? 0,
    checkedIn,
    checkedInSeats: byStatus.paid?.checkedInSeats ?? 0,
    capacity,
    // The one ticket, as the dashboard shows it. seatsRemaining: what's left to sell, mid-checkout holds taken out.
    ticket: ticket
      ? { priceInr: ticket.priceInr, seatCap: ticket.seatCap, seatsRemaining: Math.max(0, ticket.seatCap - (taken[ticket.tierId] ?? 0)), onSale: ticket.active }
      : null,
    food,
    foodItems: ordered.reduce((n, o) => n + o.quantity, 0),
    byStatus,
    byTier,
  });
}

const listQuery = z.object({
  tier: z.enum(PASS_TIERS).optional(),
  status: z.enum(PAYMENT_STATUSES).optional(),
  search: z.string().trim().max(50).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(), // a page: the dashboard's latest few, the ledger's 100
  before: z.coerce.date().optional(), // the ledger's next page: older than its last row
  since: z.coerce.date().optional(), // the ledger's live refresh: every row from its oldest on, plus new ones
});

export async function listBookings(req: Request, res: Response) {
  const { tier, status, search, limit, before, since } = listQuery.parse(req.query);
  const filter: Record<string, unknown> = {};
  if (tier) filter.passTier = tier;
  if (status) filter.paymentStatus = status;
  if (search) {
    const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ bookingCode: re }, { 'passes.passCode': re }, { fullName: re }, { phone: re }, { email: re }, { razorpayPaymentId: re }];
  }
  // No window and no limit: every match (the CSV export).
  // ponytail: `before` is the createdAt alone; two bookings in the same millisecond across a page edge could skip one.
  const window = before || since ? { createdAt: { ...(before && { $lt: before }), ...(since && { $gte: since }) } } : {};
  const [bookings, total] = await Promise.all([
    Booking.find({ ...filter, ...window }).sort({ createdAt: -1, _id: -1 }).limit(limit ?? 0).lean(),
    Booking.countDocuments(filter),
  ]);
  res.json({ count: bookings.length, total, bookings: bookings.map(forAdmin) });
}

const passCodeBody = z.object({ passCode: z.string().trim().toUpperCase().min(1).max(40) });

const verifyQuery = z
  .object({
    token: z.string().trim().max(64).optional(),
    passCode: z.string().trim().toUpperCase().max(40).optional(),
    bookingCode: z.string().trim().toUpperCase().max(30).optional(),
  })
  .refine((q) => q.token || q.passCode || q.bookingCode, 'Send a token, passCode or bookingCode');

/**
 * GET /checkin/verify?token=<a pass's QR token> (a scan), ?passCode= or ?bookingCode= (typed). Read-only: confirm
 * does the check-in. passCode is the pass that was asked about; null for a booking code, where the door takes
 * the next guest not yet in. The booking's own token, the QR of a pass from before per-seat passes, is pass 1.
 */
export async function verifyCheckIn(req: Request, res: Response) {
  const { token, passCode, bookingCode } = verifyQuery.parse(req.query);
  const filter = token ? { $or: [{ 'passes.qrToken': token }, { qrToken: token }] } : passCode ? { 'passes.passCode': passCode } : { bookingCode };
  const booking = await Booking.findOne(filter).lean();
  if (!booking) return res.status(404).json({ error: token ? 'No pass matches this QR code' : passCode ? 'Pass not found' : 'Booking not found' });
  const pass = token ? (booking.passes.find((p) => p.qrToken === token) ?? booking.passes[0]) : booking.passes.find((p) => p.passCode === passCode);
  res.json({ booking: forAdmin(booking), passCode: pass?.passCode ?? null });
}

const guestsIn = (b: Pick<BookingDoc, 'passes'>) => b.passes.filter((p) => p.checkedIn).length;

/** After either check-in write: organizers' screens refetch, and the guest's open pass page flips this one pass. */
function checkInChanged(pass: BookingDoc['passes'][number]) {
  broadcastLiveEvent('admin', 'checkin:updated');
  broadcastLiveEvent('public', 'checkin:updated', { pass: passKey(pass.qrToken), checkedIn: pass.checkedIn, checkedInAt: pass.checkedInAt ?? null });
}

// The single atomic update is the one-time lock: if the same pass (or a screenshot of it) is scanned twice, even
// at the same instant on two phones, exactly one request matches it with checkedIn: false. Other passes of the
// booking are untouched: each guest walks in once, on their own QR.
export async function confirmCheckIn(req: Request, res: Response) {
  const { passCode } = passCodeBody.parse(req.body);
  const booking = await Booking.findOneAndUpdate(
    { paymentStatus: 'paid', passes: { $elemMatch: { passCode, checkedIn: false } } },
    { $set: { 'passes.$.checkedIn': true, 'passes.$.checkedInAt': new Date(), 'passes.$.checkedInBy': req.admin!.email } },
    { returnDocument: 'after' },
  ).lean();
  if (booking) {
    const pass = booking.passes.find((p) => p.passCode === passCode)!;
    checkInChanged(pass);
    const { qrToken: _t, ...shown } = pass;
    return res.json({ booking: forAdmin(booking), pass: shown, arrived: guestsIn(booking), totalSeats: booking.passes.length });
  }

  const current = await Booking.findOne({ 'passes.passCode': passCode }).lean();
  const pass = current?.passes.find((p) => p.passCode === passCode);
  if (!current || !pass) return res.status(404).json({ error: 'Pass not found' });
  if (pass.checkedIn) {
    return res.status(409).json({
      error: `Pass ${pass.seatIndex} of ${current.passes.length} was already checked in`,
      alreadyCheckedIn: true,
      checkedInAt: pass.checkedInAt,
      checkedInBy: pass.checkedInBy ?? null,
      passCode,
      guestName: current.fullName,
      seatIndex: pass.seatIndex,
      totalSeats: current.passes.length,
      booking: forAdmin(current),
    });
  }
  res.status(409).json({ error: 'Payment not received for this booking yet', booking: forAdmin(current) });
}

// Organizer only, for a mis-scan at the door: staff can't reopen a used pass. Undoes this one pass.
export async function undoCheckIn(req: Request, res: Response) {
  if (req.admin!.role !== 'organizer') return res.status(403).json({ error: 'Only the organizer can undo a check-in' });
  const { passCode } = passCodeBody.parse(req.body);
  const booking = await Booking.findOneAndUpdate(
    { 'passes.passCode': passCode },
    { $set: { 'passes.$.checkedIn': false, 'passes.$.checkedInAt': null, 'passes.$.checkedInBy': null } },
    { returnDocument: 'after' },
  ).lean();
  if (!booking) return res.status(404).json({ error: 'Pass not found' });
  checkInChanged(booking.passes.find((p) => p.passCode === passCode)!);
  res.json({ booking: forAdmin(booking) });
}

// Cash, direct UPI or a bank transfer collected outside Razorpay (at the door, over the phone helpline).
// Same path as a Razorpay payment: only an unpaid booking flips, and it gets its QR pass and email.
export async function markPaid(req: Request, res: Response) {
  const { paymentMethod } = z.object({ paymentMethod: z.enum(['cash', 'upi_direct', 'bank_transfer']).default('cash') }).parse(req.body ?? {});
  const bookingCode = String(req.params.bookingCode).toUpperCase();
  const booking = await recordPayment({ bookingCode }, { paymentMethod });
  if (booking) return res.json({ booking: forAdmin(booking.toObject()) });
  const exists = await Booking.exists({ bookingCode });
  res.status(exists ? 409 : 404).json({ error: exists ? 'Booking is already paid or refunded' : 'Booking not found' });
}

const manualTicket = z
  .object({
    guestName: z.string().trim().min(2).max(100),
    whatsapp: indianMobile,
    email: emailField,
    /** From POST /otp/verify: the guest proved the email, as a public booking does. */
    emailVerificationToken: z.string('Verify the guest\'s email first').min(1, 'Verify the guest\'s email first'),
    passTierId: z.enum(PASS_TIERS),
    seats: z.coerce.number().int().min(1).max(50), // and the tier's own limit, checked in holdSeats
    foodItems: createOrderSchema.shape.foodItems,
    paymentMethod: z.enum(['cash', 'upi']),
    /** A cash note ("Received by Rahul"), for matching the day's takings. */
    paymentRef: z.string().trim().max(100).default(''),
    notes: z.string().trim().max(300).default(''),
    sendEmail: z.boolean().default(true),
  })
  .strict();

/**
 * A ticket issued by staff at the desk, once the guest has proved their email by OTP. The same road as a public
 * booking: holdSeats claims the seats and food at the database's prices (409 if they just ran out). Cash is paid
 * there and then: markPaid mints one pass per seat, emails them and updates every open screen. UPI gets a standard
 * Razorpay order for the exact total, paid in Razorpay Checkout on the desk's screen; the seats are held like a
 * public checkout's until it's paid (Checkout's answer, the webhook, or the desk asking) or released. `link` is the
 * guest's pass page, for staff to WhatsApp.
 */
export async function createTicket(req: Request, res: Response) {
  const t = manualTicket.parse(req.body);
  if (verifiedEmail(t.emailVerificationToken) !== t.email) {
    return res.status(400).json({ error: "Verify the guest's email again", emailUnverified: true }); // not 401: the dashboard reads that as signed out
  }
  const cash = t.paymentMethod === 'cash';
  const { tier, seatsRemaining, booking, problem } = await holdSeats(
    {
      fullName: t.guestName,
      phone: t.whatsapp,
      email: t.email,
      passTier: t.passTierId,
      seats: t.seats,
      emailVerified: true,
      paymentMode: cash ? 'pay_at_venue' : 'razorpay', // razorpay: a checkout's hold, so an abandoned checkout's seats come free
      paymentMethod: t.paymentMethod,
      paymentRef: (cash && t.paymentRef) || undefined,
      source: 'admin_manual',
      createdBy: req.admin!.email,
      notes: t.notes,
    },
    t.foodItems,
  );
  if (!tier) return res.status(404).json({ error: 'This pass is not available' });
  if (problem) return res.status(409).json({ error: problem, seatsRemaining, ...(await publicFood()) });
  if (!booking) return res.status(409).json({ error: seatsProblem(tier, t.seats, seatsRemaining), seatsRemaining });
  if (cash) {
    const paid = (await recordPayment({ _id: booking._id }, { paymentMethod: 'cash' }, { email: t.sendEmail }))!;
    return res.status(201).json(await issued(paid.toObject()));
  }

  let order;
  try {
    order = await razorpay().orders.create({
      amount: booking.totalAmountInr * 100,
      currency: 'INR',
      receipt: booking.bookingCode,
      notes: { bookingCode: booking.bookingCode, source: 'desk' }, // the webhook's mark: refund it if the desk released it
    });
  } catch (err) {
    await Booking.deleteOne({ _id: booking._id }); // no order, so nothing to hold its seats for
    bookingsChanged();
    // Staff only: Razorpay's own words (a wrong key, say) beat "try again".
    const why = (err as { error?: { description?: string } })?.error?.description;
    return res.status(502).json({ error: why ? `Razorpay refused the payment: ${why}` : "Couldn't reach Razorpay. Try again." });
  }
  booking.razorpayOrderId = order.id;
  await booking.save();
  bookingsChanged(); // its seats are held for the checkout
  res.status(201).json({
    booking: forAdmin(booking.toObject()),
    passes: [],
    checkout: { orderId: order.id, amount: Number(order.amount), currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID },
  });
}

/** A paid desk ticket as its issuer sees it: the booking, the passes' QR images and the guest's pass page link. */
const issued = async (b: BookingDoc) => ({ booking: forAdmin(b), passes: await passImages(b), link: passUrl(b.bookingCode, b.qrToken!) });

/** The desk's own UPI ticket, by its code. Its issuer's only: the paid answer carries the passes' QR images. */
const deskPayment = (req: Request) =>
  Booking.findOne({
    bookingCode: String(req.params.bookingCode).toUpperCase(),
    createdBy: req.admin!.email,
    source: 'admin_manual',
    razorpayOrderId: { $exists: true },
  });

/** POST: Razorpay Checkout's signed answer on the desk's screen. Verified like a public one; paid comes back with the passes. */
export async function verifyDeskPayment(req: Request, res: Response) {
  const answer = checkoutAnswer.parse(req.body);
  const booking = await deskPayment(req);
  if (!booking || booking.razorpayOrderId !== answer.razorpayOrderId) return res.status(404).json({ error: 'This payment was released' });
  const settled = await settleCheckout(booking, answer);
  if ('error' in settled) return res.status(400).json(settled);
  if (settled.booking.paymentStatus !== 'paid') {
    return res.status(409).json({ error: 'The last seats went before the payment came through, so it was refunded in full.', refunded: true });
  }
  res.json(await issued(settled.booking.toObject()));
}

/**
 * GET: the desk asks while its Checkout is closed but the booking still unpaid (and on each live signal). The
 * webhook settles payments, but it can't reach a laptop in development and can be late, so this asks Razorpay.
 */
export async function deskPaymentStatus(req: Request, res: Response) {
  let booking = await deskPayment(req);
  if (!booking) return res.status(404).json({ error: 'This payment was released' });
  if (booking.paymentStatus === 'pending' || booking.paymentStatus === 'failed') {
    const { items } = await razorpay().orders.fetchPayments(booking.razorpayOrderId!);
    const payment = items.find((p) => p.status === 'captured' || p.status === 'authorized');
    if (payment) {
      await markBookingPaid(booking.razorpayOrderId!, Number(payment.amount), { razorpayPaymentId: payment.id, paymentMethod: payment.method });
      booking = (await Booking.findById(booking._id))!;
    }
  }
  const b = booking.toObject();
  res.json(b.paymentStatus === 'paid' ? await issued(b) : { booking: forAdmin(b), passes: [] });
}

/**
 * DELETE: the guest switched to cash or walked away. With nothing paid on the order, the booking and its seat hold
 * go; 409 if a payment came in. An order can't be closed, so a payment that lands later (a UPI request approved
 * after the window closed) finds no booking, and the webhook refunds it.
 */
export async function releaseDeskPayment(req: Request, res: Response) {
  const booking = await deskPayment(req);
  if (!booking) return res.json({ ok: true }); // already gone
  if (booking.paymentStatus === 'paid') return res.status(409).json({ error: 'The payment already came in', ...(await issued(booking.toObject())) });
  const { items } = await razorpay().orders.fetchPayments(booking.razorpayOrderId!);
  if (items.some((p) => p.status === 'captured' || p.status === 'authorized')) return res.status(409).json({ error: 'The payment just came in', paying: true });
  await Booking.deleteOne({ _id: booking._id, paymentStatus: UNPAID });
  bookingsChanged();
  res.json({ ok: true });
}

/** The passes' QR codes as PNG data URLs, for staff to hand over or WhatsApp right away. Only for whoever issued them. */
const passImages = (b: BookingDoc) =>
  Promise.all(
    b.passes.map(async (p) => ({
      passCode: p.passCode,
      seatIndex: p.seatIndex,
      qrPng: `data:image/png;base64,${(await passQr(b.bookingCode, p.qrToken, { scale: 10 })).toString('base64')}`,
    })),
  );

/** Sends a paid booking's passes email again: the guest lost it, or it went to spam. */
export async function resendPassEmail(req: Request, res: Response) {
  const booking = await Booking.findOne({ bookingCode: String(req.params.bookingCode).toUpperCase() }).lean();
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  if (booking.paymentStatus !== 'paid' || !booking.passes.length) return res.status(409).json({ error: 'Passes are issued once the booking is paid' });
  try {
    await sendPassEmail(booking);
  } catch (e) {
    console.error(`Pass email failed for ${booking.bookingCode}:`, e);
    return res.status(502).json({ error: "The email didn't go out. Try again in a minute." });
  }
  res.json({ ok: true, email: booking.email });
}

// Unlike public GET /api/passes, includes inactive tiers so the organizer can switch them back on.
export async function listAllPasses(_req: Request, res: Response) {
  const [tiers, taken] = await Promise.all([PassTier.find().sort({ priceInr: 1 }).lean(), seatsTakenByTier()]);
  const ticket = ticketTier(tiers);
  res.json({
    passes: tiers.map((t) => ({
      isTicket: t === ticket,
      tierId: t.tierId,
      name: t.name,
      tagline: t.tagline,
      priceInr: t.priceInr,
      seatCap: t.seatCap,
      maxSeatsPerBooking: t.maxSeatsPerBooking,
      perks: t.perks,
      active: t.active,
      seatsTaken: taken[t.tierId] ?? 0,
    })),
  });
}

const perkInput = z
  .object({
    // '' or null: a plain text line. A key the site doesn't know shows a check mark.
    icon: z
      .string()
      .regex(/^([a-z][a-z0-9-]{0,39})?$/, 'Unknown icon')
      .nullish()
      .transform((v) => v ?? ''),
    text: z.string().trim().max(120),
  })
  .strict();

export const passUpdate = z
  .object({
    name: z.string().trim().min(1).max(60),
    tagline: z.string().trim().max(80),
    priceInr: z.number().int().min(1),
    seatCap: z.number().int().min(0),
    maxSeatsPerBooking: z.number().int().min(1).max(50),
    // No perks at all is fine. Blank rows are dropped rather than refused.
    perks: z
      .array(perkInput)
      .max(20)
      .transform((perks) => perks.filter((p) => p.text)),
    active: z.boolean(),
  })
  .partial()
  .strict();

export async function updatePass(req: Request, res: Response) {
  const tierId = z.enum(PASS_TIERS).parse(req.params.tierId);
  const update = passUpdate.parse(req.body);
  if (update.seatCap !== undefined) {
    // Seats already sold, reserved or mid-checkout can't be taken back by shrinking the cap. An unchanged cap
    // passes even if it's already short (a failed payment later marked paid), so other edits still save.
    const [seatsTaken, current] = await Promise.all([seatsTakenByTier().then((t) => t[tierId] ?? 0), PassTier.findOne({ tierId }).lean()]);
    if (update.seatCap < seatsTaken && update.seatCap !== current?.seatCap) {
      return res.status(400).json({ error: `Seat cap can't go below the ${seatsTaken} seats already booked`, seatsTaken });
    }
  }
  // Existing bookings keep their price snapshot; only new orders see the change.
  // The rev bump sends a checkout that read the tier before this edit back to read it again (see holdSeats).
  const tier = await PassTier.findOneAndUpdate({ tierId }, { $set: update, $inc: { rev: 1 } }, { returnDocument: 'after', runValidators: true }).lean();
  if (!tier) return res.status(404).json({ error: 'Pass tier not found (run npm run seed)' });
  // One ticket: the tier saved here is the only one that can be on sale (see ticketTier). Without timestamps, so
  // this one stays the "saved last" ticket while sales are paused.
  await PassTier.updateMany({ tierId: { $ne: tierId }, active: true }, { $set: { active: false }, $inc: { rev: 1 } }, { timestamps: false });
  broadcastLiveEvent('admin', 'passes:updated');
  livePasses.changed();
  res.json({ pass: tier });
}
