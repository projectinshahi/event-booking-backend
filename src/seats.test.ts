import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';

// Needs a throwaway local MongoDB, since it wipes the bookings and tiers it finds:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017/seats-test npm test
const uri = process.env.TEST_MONGODB_URI;
const local = !!uri && /^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri);

test('seat rules: per-booking limit, failed checkouts keep their hold, late payments kept or refunded', { skip: !local && 'set TEST_MONGODB_URI to a local database' }, async () => {
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', RESEND_API_KEY: '', EMAIL_FROM: '', FRONTEND_URL: 'http://localhost', NODE_ENV: 'development' });
  const { razorpay } = await import('./config/razorpay.js');
  const { PassTier } = await import('./models/PassTier.js');
  const { Booking, holdSeats, markBookingPaid, seatsLeft } = await import('./models/Booking.js');
  await mongoose.connect(uri!);
  try {
    await Promise.all([Booking.deleteMany({}), PassTier.deleteMany({})]);
    await PassTier.create({ tierId: 'premium', name: 'Premium', priceInr: 100, seatCap: 6, maxSeatsPerBooking: 3 });
    const refunds: unknown[][] = [];
    razorpay().payments.refund = (async (...args: unknown[]) => void refunds.push(args)) as never;

    const buyer = { fullName: 'Test Buyer', phone: '+919876543210', email: 'buyer@example.com', passTier: 'premium' as const };
    assert.equal((await holdSeats({ ...buyer, seats: 4 })).booking, null, 'over the per-booking limit');
    const a = (await holdSeats({ ...buyer, seats: 3, razorpayOrderId: 'order_a' })).booking!;
    assert.equal(a.totalAmountInr, 300, 'price from the tier');

    await Booking.updateOne({ _id: a._id }, { paymentStatus: 'failed' });
    assert.equal(await seatsLeft('premium'), 3, 'a failed payment still holds its seats while the buyer can retry');

    // Its hold lapses: the seats are free, and a late payment takes them back while they still fit.
    const ago = (min: number) => Booking.collection.updateOne({ _id: a._id }, { $set: { createdAt: new Date(Date.now() - min * 60_000) } });
    await ago(20);
    assert.equal(await seatsLeft('premium'), 6);
    assert.equal(((await markBookingPaid('order_a', 30000, { razorpayPaymentId: 'pay_a' })) as { paymentStatus?: string })?.paymentStatus, 'paid');

    // Another lapsed checkout, but its seats went to someone else meanwhile: refunded in full, once.
    const b = (await holdSeats({ ...buyer, seats: 3, razorpayOrderId: 'order_b' })).booking!;
    await Booking.collection.updateOne({ _id: b._id }, { $set: { createdAt: new Date(Date.now() - 20 * 60_000) } });
    assert.ok((await holdSeats({ ...buyer, seats: 3 })).booking, 'the lapsed seats are free to book');
    const [first, again] = await Promise.all([
      markBookingPaid('order_b', 30000, { razorpayPaymentId: 'pay_b' }),
      markBookingPaid('order_b', 30000, { razorpayPaymentId: 'pay_b' }), // the webhook, at the same moment
    ]);
    assert.deepEqual([first, again], ['refunded', null]);
    assert.equal(refunds.length, 1);
    assert.equal((refunds[0][1] as { amount: number }).amount, 30000);
    assert.equal((await Booking.findById(b._id))?.paymentStatus, 'refunded');
    assert.equal(await seatsLeft('premium'), 0, 'the refunded booking holds nothing');

    // A payment inside its hold is kept even with the tier full: those seats were its own.
    await PassTier.updateOne({ tierId: 'premium' }, { seatCap: 9 });
    const c = (await holdSeats({ ...buyer, seats: 3, razorpayOrderId: 'order_c' })).booking!;
    assert.equal(await seatsLeft('premium'), 0);
    assert.equal(((await markBookingPaid('order_c', 30000, { razorpayPaymentId: 'pay_c' })) as { _id?: unknown })?._id?.toString(), c._id.toString());
  } finally {
    await mongoose.disconnect();
  }
});
