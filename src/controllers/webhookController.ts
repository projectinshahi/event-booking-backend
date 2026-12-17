import type { Request, Response } from 'express';
import { verifySignature } from '../config/razorpay.js';
import { Booking, markBookingPaid } from '../models/Booking.js';
import { WebhookLog } from '../models/WebhookLog.js';
import { bookingsChanged } from '../lib/liveEvents.js';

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
      case 'order.paid':
        await markBookingPaid(payment.order_id, Number(payment.amount), {
          razorpayPaymentId: payment.id,
          paymentMethod: payment.method,
        });
        break;
      case 'payment.failed': {
        // Only a pending booking can fail; a later successful retry on the same order still flips it to paid.
        const failed = await Booking.updateOne(
          { razorpayOrderId: payment.order_id, paymentStatus: 'pending' },
          { $set: { paymentStatus: 'failed', razorpayPaymentId: payment.id, paymentMethod: payment.method } },
        );
        if (failed.modifiedCount) bookingsChanged(); // its held seats are free again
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
