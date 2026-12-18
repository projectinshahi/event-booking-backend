import type { Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { EVENT, PASS_TIERS } from '../config/passes.js';
import { razorpay, verifySignature } from '../config/razorpay.js';
import { emailField, verifiedEmail } from './otpController.js';
import { adminFrom } from '../middleware/adminAuth.js';
import { attendeeFrom, startAttendeeSession } from '../middleware/attendeeAuth.js';
import {
  Booking,
  FOCUS_AREAS,
  PAYMENT_MODES,
  bookingsChanged,
  holdSeats,
  markBookingPaid,
  publicPasses,
  seatsLeft,
  type BookingDoc,
} from '../models/Booking.js';

// "+91 98765 43210", "098765 43210", "919876543210" -> "+919876543210"
export const indianMobile = z
  .string()
  .transform((s) => '+91' + s.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, ''))
  .pipe(z.string().regex(/^\+91[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number'));

export const createOrderSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  phone: indianMobile,
  email: emailField,
  /** From POST /api/bookings/verify-otp; must vouch for this same email. */
  emailVerificationToken: z.string('Verify your email first').min(1, 'Verify your email first'),
  passTier: z.enum(PASS_TIERS),
  seats: z.coerce.number().int().min(1).max(50).default(1), // and the tier's own limit, checked in holdSeats
  focusArea: z.enum(FOCUS_AREAS).default('General'),
  paymentMode: z.enum(PAYMENT_MODES).default('razorpay'),
});

const verifyPaymentSchema = z.object({
  bookingCode: z.string().trim().toUpperCase().min(1),
  razorpayOrderId: z.string().min(1),
  razorpayPaymentId: z.string().min(1),
  razorpaySignature: z.string().min(1),
});

export function toReceipt(b: BookingDoc) {
  return {
    bookingCode: b.bookingCode,
    fullName: b.fullName,
    email: b.email,
    phone: b.phone,
    passTier: b.passTier,
    passName: b.passName,
    seats: b.seats,
    unitPriceInr: b.unitPriceInr,
    totalAmountInr: b.totalAmountInr,
    focusArea: b.focusArea,
    paymentMode: b.paymentMode,
    paymentStatus: b.paymentStatus,
    paymentMethod: b.paymentMethod ?? null,
    razorpayPaymentId: b.razorpayPaymentId ?? null,
    paidAt: b.paidAt ?? null,
    // The pass's QR payload. Whoever holds the booking code already holds the pass; check-in is one-time.
    qrToken: b.paymentStatus === 'paid' ? (b.qrToken ?? null) : null,
    checkedIn: b.checkedIn,
    event: EVENT,
  };
}

// Types for the Next.js frontend.
export type CreateOrderInput = z.input<typeof createOrderSchema>;
export type BookingReceipt = ReturnType<typeof toReceipt>;

export async function listPasses(_req: Request, res: Response) {
  res.json(await publicPasses());
}

export async function createOrder(req: Request, res: Response) {
  const { emailVerificationToken, ...input } = createOrderSchema.parse(req.body);
  if (verifiedEmail(emailVerificationToken) !== input.email) {
    return res.status(401).json({ error: 'Please verify your email again before paying', emailUnverified: true });
  }

  // Saved (and its seats held) only if they're still free, even against simultaneous checkouts.
  const { tier, seatsRemaining, booking } = await holdSeats({ ...input, emailVerified: true });
  if (!tier) return res.status(404).json({ error: 'This pass is not available' });
  if (!booking) {
    const error =
      input.seats > tier.maxSeatsPerBooking && input.seats <= seatsRemaining
        ? `You can book up to ${tier.maxSeatsPerBooking} ${tier.maxSeatsPerBooking === 1 ? 'seat' : 'seats'} of ${tier.name} at a time`
        : seatsRemaining
          ? `Only ${seatsRemaining} ${seatsRemaining === 1 ? 'seat is' : 'seats are'} left for ${tier.name}`
          : `${tier.name} is sold out`;
    return res.status(409).json({ error, seatsRemaining });
  }
  bookingsChanged(); // its seats are held: until the venue, or for the checkout

  if (input.paymentMode === 'pay_at_venue') {
    const text = [
      `Hi! I've reserved a seat for the ${EVENT.name} (${EVENT.date}, ${EVENT.venue}).`,
      `Booking: ${booking.bookingCode}`,
      `Name: ${booking.fullName}`,
      `Pass: ${booking.passName} x ${booking.seats}`,
      `Amount: ₹${booking.totalAmountInr}`,
    ].join('\n');
    const number = (process.env.ORGANIZER_WHATSAPP ?? '').replace(/\D/g, '');
    return res.status(201).json({
      bookingCode: booking.bookingCode,
      booking: toReceipt(booking),
      whatsappConfirmUrl: `https://wa.me/${number}?text=${encodeURIComponent(text)}`,
    });
  }

  const amount = booking.totalAmountInr * 100;
  let order;
  try {
    order = await razorpay().orders.create({
      amount,
      currency: 'INR',
      receipt: booking.bookingCode,
      notes: { bookingCode: booking.bookingCode, passTier: booking.passTier, phone: booking.phone, email: booking.email, fullName: booking.fullName },
    });
  } catch (err) {
    await Booking.deleteOne({ _id: booking._id }); // no checkout, so nothing to hold its seats for
    bookingsChanged();
    throw err;
  }
  booking.razorpayOrderId = order.id;
  await booking.save();

  res.status(201).json({
    bookingCode: booking.bookingCode,
    orderId: order.id,
    amount,
    currency: 'INR',
    keyId: process.env.RAZORPAY_KEY_ID,
    booking: toReceipt(booking),
  });
}

/** The checkout's seat hold ran out before the payment came through, and the seats went meanwhile. */
const refundedSoldOut = async (res: Response, b: BookingDoc) =>
  res.status(409).json({
    error: `${b.passName} sold out before your payment came through, so we've refunded it in full. It reaches your account in 5-7 working days.`,
    seatsRemaining: await seatsLeft(b.passTier),
    refunded: true,
  });

export async function verifyPayment(req: Request, res: Response) {
  const { bookingCode, razorpayOrderId, razorpayPaymentId, razorpaySignature } = verifyPaymentSchema.parse(req.body);

  const booking = await Booking.findOne({ bookingCode, razorpayOrderId });
  if (!booking) return res.status(404).json({ error: 'Booking not found for this order' });

  if (!verifySignature(`${razorpayOrderId}|${razorpayPaymentId}`, razorpaySignature, process.env.RAZORPAY_KEY_SECRET!)) {
    return res.status(400).json({ error: 'Invalid payment signature' });
  }
  if (booking.paymentStatus === 'paid') {
    startAttendeeSession(res, booking.email, booking.bookingCode); // webhook got there first
    return res.json({ receipt: toReceipt(booking) });
  }
  if (booking.paymentStatus === 'refunded') return refundedSoldOut(res, booking);

  const payment = await razorpay().payments.fetch(razorpayPaymentId);
  const amountPaise = Number(payment.amount);
  if (
    payment.order_id !== razorpayOrderId ||
    payment.currency !== 'INR' ||
    amountPaise !== booking.totalAmountInr * 100 ||
    !['captured', 'authorized'].includes(payment.status)
  ) {
    return res.status(400).json({ error: 'Payment does not match this booking', paymentStatus: payment.status });
  }

  const settled = await markBookingPaid(razorpayOrderId, amountPaise, {
    razorpayPaymentId,
    razorpaySignature,
    paymentMethod: payment.method,
  });
  // null: a concurrent webhook settled it first, as paid or refunded.
  const paid = settled === 'refunded' ? null : (settled ?? (await Booking.findById(booking._id)));
  if (paid?.paymentStatus !== 'paid') return refundedSoldOut(res, booking);

  // This browser just paid: log it into /my-pass (the email was proven by OTP before the order existed).
  startAttendeeSession(res, booking.email, booking.bookingCode);
  res.json({ receipt: toReceipt(paid) });
}

/**
 * Booking codes are short enough to guess, so a receipt (email, phone, QR) needs proof it's yours: an organizer or
 * staff session, the buyer's /my-pass session for the booking's email, or ?t=<the pass's QR token> (the emailed link).
 */
export function canViewBooking(req: Request, booking: Pick<BookingDoc, 'email' | 'qrToken'>): boolean {
  if (adminFrom(req)) return true;
  if (attendeeFrom(req)?.email === booking.email) return true;
  const t = req.query.t;
  if (typeof t !== 'string' || !booking.qrToken) return false; // unpaid bookings have no QR token yet
  const given = Buffer.from(t);
  const expected = Buffer.from(booking.qrToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function getBooking(req: Request, res: Response) {
  const booking = await Booking.findOne({ bookingCode: String(req.params.bookingCode).toUpperCase() });
  if (booking && canViewBooking(req, booking)) return res.json({ receipt: toReceipt(booking) });
  // Staff get a real "not found". Everyone else gets one answer for "no such code" and "not yours", so a guess learns nothing.
  if (!booking && adminFrom(req)) return res.status(404).json({ error: 'Booking not found' });
  res.status(401).json({ error: 'Unauthorized' });
}
