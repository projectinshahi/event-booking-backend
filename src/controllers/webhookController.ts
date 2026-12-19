import type { Request, Response } from 'express';
import { razorpay, verifySignature } from '../config/razorpay.js';
import { Booking, bookingsChanged, markBookingPaid } from '../models/Booking.js';
import { WebhookLog } from '../models/WebhookLog.js';

// req.body is the raw Buffer (express.raw is mounted on this route in server.ts).
export async function razorpayWebhook(req: Request, res: Response) {
  if (!Buffer.isBuffer(req.body) || !verifySignature(req.body, req.get('x-razorpay-signature'), process.env.RAZORPAY_WEBHOOK_SECRET!)) {
    return res.status(400).json({ error: 'Invalid signature' });
  }

  const eventId = req.get('x-razorpay-event-id');
  if (eventId && (await WebhookLog.exists({ razorpayEventId: eventId }))) {
    return res.json({ status: 'duplicate' });
  }

  const event = JSON.parse(req.body.toString('utf8'));
  const payment = event.payload?.payment?.entity;

  if (payment?.order_id) {
    switch (event.event) {
      case 'payment.captured':
      case 'order.paid': {
        const settled = await markBookingPaid(String(payment.order_id), Number(payment.amount), {
          razorpayPaymentId: payment.id,
          paymentMethod: payment.method,
        });
        // A desk checkout released (the guest switched to cash) before this payment came in: there's no booking to
        // admit, so the money goes back. Once, on the capture (order.paid follows for the same payment). Only a desk
        // order carries source 'desk', so another app's order on the same Razorpay account is left alone.
        if (event.event === 'payment.captured' && settled === null && !(await Booking.exists({ razorpayOrderId: payment.order_id }))) {
          const order = await razorpay().orders.fetch(payment.order_id);
          if (order.notes?.source === 'desk') {
            await razorpay().payments.refund(payment.id, { amount: Number(payment.amount), notes: { bookingCode: String(order.notes.bookingCode), reason: 'Released at the desk' } });
          }
        }
        break;
      }
      case 'payment.failed': {
        // Only a pending booking can fail; a later successful retry on the same order still flips it to paid.
        const failed = await Booking.updateOne(
          { razorpayOrderId: payment.order_id, paymentStatus: 'pending' },
          { $set: { paymentStatus: 'failed', razorpayPaymentId: payment.id, paymentMethod: payment.method } },
        );
        if (failed.modifiedCount) bookingsChanged(); // organizers see it; its seats stay held while the buyer can retry
        break;
      }
    }
  }

  // Logged after processing: if the DB throws above, we answer 500 and Razorpay retries instead of the event being lost.
  if (eventId) {
    await WebhookLog.updateOne({ razorpayEventId: eventId }, { $setOnInsert: { event: event.event } }, { upsert: true });
  }
  res.json({ status: 'ok' });
}
