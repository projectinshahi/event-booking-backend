import type { Request, Response } from 'express';
import { z } from 'zod';
import { PASS_TIERS } from '../config/passes.js';
import { Booking, PAYMENT_STATUSES, livePasses, markPaid as recordPayment, seatsTakenByTier } from '../models/Booking.js';
import { PassTier } from '../models/PassTier.js';
import { broadcastLiveEvent } from '../lib/liveEvents.js';

const ADMIN_FIELDS = '-razorpaySignature -__v';

// checkedInSeats counts guests, not bookings: a 3-seat booking admits three people.
type Totals = { bookings: number; seats: number; amountInr: number; checkedInSeats: number };
const add = (into: Record<string, Totals>, key: string, r: Totals) => {
  const t = (into[key] ??= { bookings: 0, seats: 0, amountInr: 0, checkedInSeats: 0 });
  t.bookings += r.bookings;
  t.seats += r.seats;
  t.amountInr += r.amountInr;
  t.checkedInSeats += r.checkedInSeats;
};

export async function getSummary(_req: Request, res: Response) {
  const [rows, tiers, checkedIn] = await Promise.all([
    Booking.aggregate<Totals & { _id: { tier: string; status: string } }>([
      {
        $group: {
          _id: { tier: '$passTier', status: '$paymentStatus' },
          bookings: { $sum: 1 },
          seats: { $sum: '$seats' },
          amountInr: { $sum: '$totalAmountInr' },
          checkedInSeats: { $sum: { $cond: ['$checkedIn', '$seats', 0] } },
        },
      },
    ]),
    PassTier.find().sort({ priceInr: 1 }).lean(),
    Booking.countDocuments({ checkedIn: true }),
  ]);

  const byStatus: Record<string, Totals> = {};
  const byTier: Record<string, { name: string; priceInr: number; seatCap: number; byStatus: Record<string, Totals> }> =
    Object.fromEntries(tiers.map((t) => [t.tierId, { name: t.name, priceInr: t.priceInr, seatCap: t.seatCap, byStatus: {} }]));

  for (const r of rows) {
    add(byStatus, r._id.status, r);
    if (byTier[r._id.tier]) add(byTier[r._id.tier].byStatus, r._id.status, r);
  }

  res.json({
    totalBookings: rows.reduce((n, r) => n + r.bookings, 0),
    paidBookings: byStatus.paid?.bookings ?? 0,
    paidSeats: byStatus.paid?.seats ?? 0,
    pendingBookings: byStatus.pending?.bookings ?? 0,
    failedBookings: byStatus.failed?.bookings ?? 0,
    totalCollectedInr: byStatus.paid?.amountInr ?? 0,
    checkedIn,
    checkedInSeats: byStatus.paid?.checkedInSeats ?? 0,
    byStatus,
    byTier,
  });
}

const listQuery = z.object({
  tier: z.enum(PASS_TIERS).optional(),
  status: z.enum(PAYMENT_STATUSES).optional(),
  search: z.string().trim().max(50).optional(),
});

export async function listBookings(req: Request, res: Response) {
  const { tier, status, search } = listQuery.parse(req.query);
  const filter: Record<string, unknown> = {};
  if (tier) filter.passTier = tier;
  if (status) filter.paymentStatus = status;
  if (search) {
    const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ bookingCode: re }, { fullName: re }, { phone: re }, { email: re }, { razorpayPaymentId: re }];
  }
  // ponytail: no pagination; one workshop is a few hundred rows. Add skip/limit past a few thousand.
  const bookings = await Booking.find(filter).select(ADMIN_FIELDS).sort({ createdAt: -1 }).lean();
  res.json({ count: bookings.length, bookings });
}

const bookingCodeBody = z.object({ bookingCode: z.string().trim().toUpperCase().min(1).max(30) });

const verifyQuery = z
  .object({ token: z.string().trim().max(64).optional(), bookingCode: z.string().trim().toUpperCase().max(30).optional() })
  .refine((q) => q.token || q.bookingCode, 'Send a token or bookingCode');

// GET /checkin/verify?token=<qrToken> (a scan) or ?bookingCode=... (typed). Read-only: confirm does the check-in.
export async function verifyCheckIn(req: Request, res: Response) {
  const { token, bookingCode } = verifyQuery.parse(req.query);
  const booking = await Booking.findOne(token ? { qrToken: token } : { bookingCode }).select(ADMIN_FIELDS).lean();
  if (!booking) return res.status(404).json({ error: token ? 'No pass matches this QR code' : 'Booking not found' });
  res.json({ booking });
}

// The single atomic update is the one-time lock: if the same pass (or a screenshot of it) is scanned
// twice, even at the same instant on two phones, exactly one request matches checkedIn: false.
export async function confirmCheckIn(req: Request, res: Response) {
  const { bookingCode } = bookingCodeBody.parse(req.body);
  const booking = await Booking.findOneAndUpdate(
    { bookingCode, checkedIn: false, paymentStatus: 'paid' },
    { $set: { checkedIn: true, checkedInAt: new Date(), checkedInBy: req.admin!.email } },
    { returnDocument: 'after' },
  )
    .select(ADMIN_FIELDS)
    .lean();
  if (booking) {
    broadcastLiveEvent('admin', 'checkin:updated');
    return res.json({ booking });
  }

  const current = await Booking.findOne({ bookingCode }).select(ADMIN_FIELDS).lean();
  if (!current) return res.status(404).json({ error: 'Booking not found' });
  if (current.checkedIn) {
    return res.status(409).json({
      error: 'This pass has already been used',
      alreadyCheckedIn: true,
      checkedInAt: current.checkedInAt,
      checkedInBy: current.checkedInBy ?? null,
      booking: current,
    });
  }
  res.status(409).json({ error: 'Payment not received for this booking yet', booking: current });
}

// Organizer only, for a mis-tap at the door: staff can't reopen a used pass.
export async function undoCheckIn(req: Request, res: Response) {
  if (req.admin!.role !== 'organizer') return res.status(403).json({ error: 'Only the organizer can undo a check-in' });
  const { bookingCode } = bookingCodeBody.parse(req.body);
  const booking = await Booking.findOneAndUpdate(
    { bookingCode },
    { $set: { checkedIn: false, checkedInAt: null }, $unset: { checkedInBy: 1 } },
    { returnDocument: 'after' },
  )
    .select(ADMIN_FIELDS)
    .lean();
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  broadcastLiveEvent('admin', 'checkin:updated');
  res.json({ booking });
}

// Cash or direct UPI collected outside Razorpay (at the door, or over the phone helpline).
// Same path as a Razorpay payment: only an unpaid booking flips, and it gets its QR pass and email.
export async function markPaid(req: Request, res: Response) {
  const { paymentMethod } = z.object({ paymentMethod: z.enum(['cash', 'upi_direct']).default('cash') }).parse(req.body ?? {});
  const bookingCode = String(req.params.bookingCode).toUpperCase();
  const booking = await recordPayment({ bookingCode }, { paymentMethod });
  if (booking) return res.json({ booking });
  const exists = await Booking.exists({ bookingCode });
  res.status(exists ? 409 : 404).json({ error: exists ? 'Booking is already paid or refunded' : 'Booking not found' });
}

// Unlike public GET /api/passes, includes inactive tiers so the organizer can switch them back on.
export async function listAllPasses(_req: Request, res: Response) {
  const [tiers, taken] = await Promise.all([PassTier.find().sort({ priceInr: 1 }).lean(), seatsTakenByTier()]);
  res.json({
    passes: tiers.map((t) => ({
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
  broadcastLiveEvent('admin', 'passes:updated');
  livePasses.changed();
  res.json({ pass: tier });
}
