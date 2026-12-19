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
  const { Booking, holdSeats, holdsLapsed, markBookingPaid, seatsLeft } = await import('./models/Booking.js');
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
    // The sweep that tells open pages: it sees each lapse in exactly one window, and not a hold still running.
    const at = (min: number) => new Date(Date.now() + min * 60_000);
    await ago(14.9);
    assert.deepEqual(
      [await holdsLapsed(at(-0.5), at(0)), await holdsLapsed(at(0), at(0.5)), await holdsLapsed(at(0.5), at(1))],
      [false, true, false],
      'a hold 14.9 min old lapses in the next half minute, once',
    );
    await Booking.updateOne({ _id: a._id }, { paymentMode: 'pay_at_venue', paymentStatus: 'pending' });
    assert.equal(await holdsLapsed(at(0), at(0.5)), false, 'a pay-at-venue reservation never lapses');
    await Booking.updateOne({ _id: a._id }, { paymentMode: 'razorpay', paymentStatus: 'failed' });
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
    assert.deepEqual([first, again].filter(Boolean), ['refunded'], 'one of the two refunds, whichever lands first');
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

test('food: priced from the menu, held with the seats, per-booking and stock limits, the last one to one buyer', { skip: !local && 'set TEST_MONGODB_URI to a local database' }, async () => {
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', RESEND_API_KEY: '', EMAIL_FROM: '', FRONTEND_URL: 'http://localhost', NODE_ENV: 'development' });
  const { razorpay } = await import('./config/razorpay.js');
  const { PassTier } = await import('./models/PassTier.js');
  const { FoodItem } = await import('./models/FoodItem.js');
  const { Booking, holdSeats, markBookingPaid, publicFood } = await import('./models/Booking.js');
  await mongoose.connect(uri!);
  try {
    await Promise.all([Booking.deleteMany({}), PassTier.deleteMany({}), FoodItem.deleteMany({})]);
    await PassTier.create([
      { tierId: 'normal', name: 'Normal', priceInr: 100, seatCap: 50 },
      { tierId: 'premium', name: 'Premium', priceInr: 300, seatCap: 50 },
    ]);
    const chai = String((await FoodItem.create({ name: 'Chai', category: 'Drinks', priceInr: 50, stockCap: 3, maxPerBooking: 2 }))._id);
    const sandwich = String((await FoodItem.create({ name: 'Sandwich', category: 'Veg', priceInr: 249 }))._id); // no stock cap
    const refunds: unknown[] = [];
    razorpay().payments.refund = (async (...args: unknown[]) => void refunds.push(args)) as never;
    const buyer = { fullName: 'Test Buyer', phone: '+919876543210', email: 'buyer@example.com', seats: 1 };
    const order = (passTier: 'normal' | 'premium', food: { foodItemId: string; quantity: number }[], extra = {}) => holdSeats({ ...buyer, passTier, ...extra }, food);

    assert.equal((await order('normal', [{ foodItemId: chai, quantity: 3 }])).problem, 'You can add up to 2 × Chai per booking');
    const a = (await order('normal', [{ foodItemId: chai, quantity: 2 }, { foodItemId: sandwich, quantity: 1 }], { razorpayOrderId: 'order_food_a' })).booking!;
    assert.deepEqual([a.foodTotalInr, a.totalAmountInr], [349, 449], 'food 2×50 + 249, plus the 100 seat, all from the database');
    assert.deepEqual(a.foodItems.map((f) => [f.name, f.priceInr, f.quantity]), [['Chai', 50, 2], ['Sandwich', 249, 1]]);
    assert.equal((await order('normal', [{ foodItemId: chai, quantity: 2 }])).problem, 'Only 1 × Chai left');

    // The last chai, wanted from two tiers at once: one gets it.
    const race = await Promise.all([order('normal', [{ foodItemId: chai, quantity: 1 }]), order('premium', [{ foodItemId: chai, quantity: 1 }])]);
    assert.deepEqual(race.map((r) => !!r.booking).sort(), [false, true]);
    assert.equal(race.find((r) => !r.booking)!.problem, 'Chai just sold out');
    assert.equal((await publicFood()).food.find((f) => f.id === chai)?.stockRemaining, 0);

    await FoodItem.updateOne({ _id: sandwich }, { isActive: false });
    assert.equal((await order('normal', [{ foodItemId: sandwich, quantity: 1 }])).problem, 'Sandwich is no longer available');
    assert.deepEqual((await publicFood()).food.map((f) => f.name), ['Chai'], 'paused items leave the public menu');

    // a's checkout lapses: its 2 chai go to someone else, so its late payment is refunded though a seat is free.
    await Booking.collection.updateOne({ _id: a._id }, { $set: { createdAt: new Date(Date.now() - 20 * 60_000) } });
    assert.ok((await order('premium', [{ foodItemId: chai, quantity: 2 }])).booking);
    assert.equal(await markBookingPaid('order_food_a', 44900, { razorpayPaymentId: 'pay_food_a' }), 'refunded');
    assert.equal(refunds.length, 1);
  } finally {
    await mongoose.disconnect();
  }
});

test('per-seat passes: minted once on payment, checked in one at a time, older bookings backfilled', { skip: !local && 'set TEST_MONGODB_URI to a local database' }, async () => {
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', RESEND_API_KEY: '', EMAIL_FROM: '', FRONTEND_URL: 'http://localhost', NODE_ENV: 'development' });
  const { PassTier } = await import('./models/PassTier.js');
  const { Booking, backfillPasses, holdSeats, markBookingPaid } = await import('./models/Booking.js');
  const admin = await import('./controllers/adminController.js');
  const { toReceipt } = await import('./controllers/bookingController.js');
  const { liveStream } = await import('./lib/liveEvents.js');
  const { EventEmitter } = await import('node:events');
  // A visitor's open pass page, listening on the public stream.
  const tab = new EventEmitter();
  const stream = Object.assign(new EventEmitter(), { out: '', destroyed: false, writableEnded: false, writableLength: 0, writeHead() {}, end() {}, destroy() {}, write(c: string) { this.out += c; return true; } });
  liveStream('public')(tab as never, stream as never);
  const checkIns = () => [...stream.out.matchAll(/event: checkin:updated\ndata: (.*)\n/g)].map((m) => JSON.parse(m[1]));
  // The controllers, as Express would call them.
  const call = async (fn: (req: never, res: never) => unknown, req: Record<string, unknown>, role = 'staff') => {
    const res = { code: 200, body: undefined as never as Record<string, any>, status(c: number) { this.code = c; return this; }, json(b: never) { this.body = b; return this; } };
    await fn({ body: {}, query: {}, admin: { email: `${role}@x.in`, role }, ...req } as never, res as never);
    return res;
  };
  await mongoose.connect(uri!);
  try {
    await Promise.all([Booking.deleteMany({}), PassTier.deleteMany({})]);
    await PassTier.create({ tierId: 'normal', name: 'Normal Pass', priceInr: 999, seatCap: 20, maxSeatsPerBooking: 5 });
    const buyer = { fullName: 'Riya Group', phone: '+919876543210', email: 'riya@example.com', passTier: 'normal' as const };
    const held = (await holdSeats({ ...buyer, seats: 5, razorpayOrderId: 'order_5' })).booking!;
    assert.equal(held.passes.length, 0, 'no passes before payment');

    // The browser's verify and two webhook deliveries race: one flip, five passes.
    await Promise.all([1, 2, 3].map(() => markBookingPaid('order_5', 499500, { razorpayPaymentId: 'pay_5' })));
    const paid = (await Booking.findById(held._id).lean())!;
    const code = paid.bookingCode;
    assert.deepEqual(paid.passes.map((p) => p.passCode), [1, 2, 3, 4, 5].map((i) => `${code}-${i}`));
    const tokens = paid.passes.map((p) => p.qrToken);
    assert.ok(tokens.every((t) => /^[a-f0-9]{32}$/.test(t)) && new Set(tokens).size === 5, 'five distinct scannable tokens');
    assert.ok(!tokens.includes(paid.qrToken!), "the page link's token is no pass's QR");

    // A scan: the exact pass, and the response carries no QR secrets.
    const seen = await call(admin.verifyCheckIn, { query: { token: tokens[2] } });
    assert.equal(seen.body.passCode, `${code}-3`);
    assert.ok(!JSON.stringify(seen.body).match(/[a-f0-9]{32}/), 'no tokens in admin responses');

    // Pass 1 in; the same QR again is refused with who and when; two phones on pass 2 at once: one wins.
    const first = await call(admin.confirmCheckIn, { body: { passCode: `${code}-1` } });
    assert.deepEqual([first.code, first.body.arrived, first.body.totalSeats, first.body.pass.seatIndex], [200, 1, 5, 1]);
    const again = await call(admin.confirmCheckIn, { body: { passCode: `${code}-1`.toLowerCase() } });
    assert.equal(again.code, 409);
    assert.deepEqual(
      [again.body.alreadyCheckedIn, again.body.passCode, again.body.guestName, again.body.seatIndex, again.body.totalSeats, again.body.checkedInBy],
      [true, `${code}-1`, 'Riya Group', 1, 5, 'staff@x.in'],
    );
    assert.ok(new Date(again.body.checkedInAt).getTime() > Date.now() - 60_000, 'when');
    const race = await Promise.all([1, 2].map(() => call(admin.confirmCheckIn, { body: { passCode: `${code}-2` } })));
    assert.deepEqual(race.map((r) => r.code).sort(), [200, 409]);
    const summary = await call(admin.getSummary, {});
    assert.equal(summary.body.checkedInSeats, 2, 'guests, counted by pass');

    // Undo is the organizer's, and only for that pass.
    assert.equal((await call(admin.undoCheckIn, { body: { passCode: `${code}-2` } })).code, 403);
    const undone = await call(admin.undoCheckIn, { body: { passCode: `${code}-2` } }, 'organizer');
    assert.deepEqual(undone.body.booking.passes.map((p: { checkedIn: boolean }) => p.checkedIn), [true, false, false, false, false]);

    // Each write told the visitors' stream, by the key only the pass's own receipt holds; refusals told nothing.
    const keys = toReceipt(paid as never).passes.map((p) => p.key);
    assert.deepEqual(checkIns().map((e) => [keys.indexOf(e.pass) + 1, e.checkedIn, !!e.checkedInAt]), [[1, true, true], [2, true, true], [2, false, false]]);
    assert.ok(![code, 'Riya', 'riya@', '98765', ...tokens].some((s) => stream.out.includes(s)), 'no booking code, name, contact or QR secret on the public stream');
    tab.emit('close');

    // An unpaid booking has nothing to scan.
    const unpaid = (await holdSeats({ ...buyer, seats: 2 })).booking!;
    assert.equal((await call(admin.confirmCheckIn, { body: { passCode: `${unpaid.bookingCode}-1` } })).code, 404);

    // Bookings from before per-seat passes, as they sit in the database.
    const legacy = (doc: Record<string, unknown>) =>
      Booking.collection.insertOne({ ...buyer, passName: 'Normal Pass', unitPriceInr: 999, totalAmountInr: 999, paymentMode: 'razorpay', createdAt: new Date(), ...doc });
    const at = new Date('2026-12-24T04:00:00Z');
    await legacy({ bookingCode: 'WS-DEC24-OLDIN3', seats: 3, paymentStatus: 'paid', qrToken: 'c'.repeat(32), checkedIn: true, checkedInAt: at, checkedInBy: 'door@x.in' });
    await legacy({ bookingCode: 'WS-DEC24-OLDOUT', seats: 2, paymentStatus: 'paid', qrToken: 'd'.repeat(32), checkedIn: false, checkedInAt: null });
    await legacy({ bookingCode: 'WS-DEC24-OLDPND', seats: 2, paymentStatus: 'pending', checkedIn: false, checkedInAt: null });
    assert.equal(await backfillPasses(), 2);
    const inside = (await Booking.collection.findOne({ bookingCode: 'WS-DEC24-OLDIN3' }))!;
    assert.deepEqual(inside.passes.map((p: { passCode: string; checkedIn: boolean; checkedInBy: string }) => [p.passCode, p.checkedIn, p.checkedInBy]), [1, 2, 3].map((i) => [`WS-DEC24-OLDIN3-${i}`, true, 'door@x.in']));
    assert.equal(inside.passes[0].checkedInAt.getTime(), at.getTime(), 'arrival time kept');
    assert.ok(!('checkedIn' in inside) && inside.qrToken === 'c'.repeat(32), 'old fields gone, page link kept');
    assert.ok(!('checkedIn' in (await Booking.collection.findOne({ bookingCode: 'WS-DEC24-OLDPND' }))!), 'unpaid: old fields gone');
    const before = (await Booking.collection.findOne({ bookingCode: 'WS-DEC24-OLDOUT' }))!.passes;
    assert.equal(await backfillPasses(), 0, 'rerun: nothing to do');
    assert.deepEqual((await Booking.collection.findOne({ bookingCode: 'WS-DEC24-OLDOUT' }))!.passes, before, 'and nothing changed');

    // The QR printed before the change still works: it is pass 1, and pass 1 only.
    const old = await call(admin.verifyCheckIn, { query: { token: 'd'.repeat(32) } });
    assert.equal(old.body.passCode, 'WS-DEC24-OLDOUT-1');
    assert.equal((await call(admin.confirmCheckIn, { body: { passCode: old.body.passCode } })).body.arrived, 1);
  } finally {
    await mongoose.disconnect();
  }
});

test('food photos: uploaded through this server to wabi-sabi/food, the old one deleted when replaced or the item goes', { skip: !local && 'set TEST_MONGODB_URI to a local database' }, async () => {
  const { default: express } = await import('express');
  const { FoodItem } = await import('./models/FoodItem.js');
  const food = await import('./controllers/foodController.js');
  // Cloudinary, faked at fetch: every call is recorded, nothing leaves this machine.
  const calls: { action: string; auth: string | null; form: Record<string, FormDataEntryValue> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (!u.startsWith('https://api.cloudinary.com/')) return realFetch(url, init);
    const action = u.split('/').at(-1)!;
    calls.push({ action, auth: new Headers(init?.headers).get('authorization'), form: Object.fromEntries((init!.body as FormData).entries()) });
    const n = calls.length;
    return Response.json(action === 'upload' ? { secure_url: `https://res.cloudinary.com/demo/image/upload/v1/wabi-sabi/food/p${n}.png`, public_id: `wabi-sabi/food/p${n}` } : { result: 'ok' });
  }) as typeof fetch;
  const server = express().post('/up', food.uploadFoodImageHandler).listen(0);
  const up = (file: Blob) => {
    const body = new FormData();
    body.append('image', file, 'dish');
    return realFetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/up`, { method: 'POST', body }).then(async (r) => [r.status, await r.json()] as const);
  };
  const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
  const call = async (fn: (req: never, res: never) => unknown, req: Record<string, unknown>) => {
    const res = { code: 200, body: undefined as never as Record<string, any>, status(c: number) { this.code = c; return this; }, json(b: never) { this.body = b; return this; } };
    await fn({ body: {}, params: {}, ...req } as never, res as never);
    return res;
  };
  const settle = () => new Promise((r) => setTimeout(r, 50)); // deletes don't hold up the save
  await mongoose.connect(uri!);
  try {
    await FoodItem.deleteMany({});
    delete process.env.CLOUDINARY_API_SECRET;
    assert.equal((await up(png))[0], 501, 'not configured: says so');
    Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'key1', CLOUDINARY_API_SECRET: 'shh-secret' });

    const [status, first] = await up(png);
    assert.equal(status, 200);
    assert.deepEqual(first, { imageUrl: 'https://res.cloudinary.com/demo/image/upload/f_auto/v1/wabi-sabi/food/p1.png', publicId: 'wabi-sabi/food/p1' });
    assert.equal(calls[0].auth, `Basic ${Buffer.from('key1:shh-secret').toString('base64')}`);
    assert.equal(calls[0].form.folder, 'wabi-sabi/food');
    assert.equal(calls[0].form.transformation, 'c_fill,g_auto,h_600,w_600/q_auto');
    assert.equal((calls[0].form.file as File).type, 'image/png');
    assert.ok(!JSON.stringify(first).includes('shh-secret'));
    assert.deepEqual((await up(new Blob(['<svg/>'], { type: 'image/svg+xml' })))[0], 415, 'only JPG, PNG, WebP, AVIF');
    assert.deepEqual(await up(new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: 'image/jpeg' })), [413, { error: 'That image is over 5 MB.' }]);
    assert.equal(calls.length, 1, 'refused files never reach Cloudinary');

    const dish = { name: 'Masala Chai', category: 'Drinks', priceInr: 60, imageUrl: first.imageUrl, imagePublicId: first.publicId };
    const id = String((await call(food.createFood, { body: dish })).body.item._id);
    await call(food.updateFood, { params: { id }, body: { ...dish, name: 'Kadak Chai' } });
    await settle();
    assert.equal(calls.length, 1, 'other edits keep the photo');

    const [, second] = await up(png);
    await call(food.updateFood, { params: { id }, body: { imageUrl: second.imageUrl, imagePublicId: second.publicId } });
    await settle();
    assert.deepEqual(calls.slice(2).map((c) => [c.action, c.form.public_id]), [['destroy', 'wabi-sabi/food/p1']], 'replaced: the old photo goes');
    await assert.rejects(call(food.updateFood, { params: { id }, body: { imagePublicId: 'other-app/logo' } }), /Not a menu photo/, 'never anything outside wabi-sabi/food');

    await call(food.deleteFood, { params: { id } });
    await settle();
    assert.deepEqual(calls.slice(3).map((c) => [c.action, c.form.public_id]), [['destroy', 'wabi-sabi/food/p2']], 'deleted item: its photo goes');
  } finally {
    globalThis.fetch = realFetch;
    server.close();
    await mongoose.disconnect();
  }
});

test('manual tickets: OTP first; cash is paid at once, UPI by Razorpay Checkout on an order; same seats, food, passes and email as a public booking', { skip: !local && 'set TEST_MONGODB_URI to a local database' }, async () => {
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', RAZORPAY_WEBHOOK_SECRET: 'whsec_x', JWT_SECRET: 'test-secret-that-is-at-least-32-characters-long', RESEND_API_KEY: 're_test', EMAIL_FROM: 'Wabi <t@example.com>', FRONTEND_URL: 'http://localhost', NODE_ENV: 'development' });
  const { createHmac } = await import('node:crypto');
  const jwt = (await import('jsonwebtoken')).default;
  const { razorpay } = await import('./config/razorpay.js');
  const { PassTier } = await import('./models/PassTier.js');
  const { FoodItem } = await import('./models/FoodItem.js');
  const { Booking, seatsLeft } = await import('./models/Booking.js');
  const admin = await import('./controllers/adminController.js');
  const { razorpayWebhook } = await import('./controllers/webhookController.js');
  // Razorpay's orders and payments, faked: `pay` puts a captured UPI payment on an order, as Checkout would.
  type Payment = { id: string; order_id: string; amount: number; currency: string; status: string; method: string };
  const orders = new Map<string, { made: Record<string, any>; payments: Payment[] }>();
  const rzp = razorpay();
  rzp.orders.create = (async (made: Record<string, any>) => {
    const id = `order_${orders.size + 1}`;
    orders.set(id, { made, payments: [] });
    return { id, amount: made.amount, currency: made.currency, status: 'created' };
  }) as never;
  rzp.orders.fetchPayments = (async (id: string) => ({ items: orders.get(id)!.payments })) as never;
  rzp.orders.fetch = (async (id: string) => ({ id, notes: orders.get(id)!.made.notes })) as never;
  rzp.payments.fetch = (async (id: string) => [...orders.values()].flatMap((o) => o.payments).find((p) => p.id === id)) as never;
  const refunds: [string, { amount: number }][] = [];
  rzp.payments.refund = (async (id: string, o: { amount: number }) => void refunds.push([id, o])) as never;
  const pay = (orderId: string, amount: number) =>
    orders.get(orderId)!.payments.push({ id: `pay_${orderId}`, order_id: orderId, amount, currency: 'INR', status: 'captured', method: 'upi' });
  /** Checkout's handler answer for a paid order, signed with the key secret as Razorpay signs it. */
  const answer = (orderId: string) => ({
    razorpayOrderId: orderId,
    razorpayPaymentId: `pay_${orderId}`,
    razorpaySignature: createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!).update(`${orderId}|pay_${orderId}`).digest('hex'),
  });
  /** What POST /otp/verify hands back for an email. */
  const proof = (email: string) => jwt.sign({ email }, process.env.JWT_SECRET!, { audience: 'email-verify' });
  const mails: { to: string; subject: string; attachments?: unknown[] }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith('https://api.resend.com/')) return realFetch(url, init);
    mails.push(JSON.parse(String(init!.body)));
    return Response.json({ id: 'x' });
  }) as typeof fetch;
  const call = async (fn: (req: never, res: never) => unknown, req: Record<string, unknown>) => {
    const res = { code: 200, body: undefined as never as Record<string, any>, status(c: number) { this.code = c; return this; }, json(b: never) { this.body = b; return this; } };
    await fn({ body: {}, query: {}, params: {}, admin: { email: 'desk@x.in', role: 'staff' }, ...req } as never, res as never);
    return res;
  };
  const settle = () => new Promise((r) => setTimeout(r, 50)); // the pass email is fire-and-forget
  await mongoose.connect(uri!);
  try {
    await Promise.all([Booking.deleteMany({}), PassTier.deleteMany({}), FoodItem.deleteMany({})]);
    await PassTier.create({ tierId: 'standard', name: 'Standard Pass', priceInr: 1499, seatCap: 6, maxSeatsPerBooking: 3 });
    const chai = await FoodItem.create({ name: 'Masala Chai', category: 'Drinks', priceInr: 60, stockCap: 3 });
    const wrap = await FoodItem.create({ name: 'Paneer Wrap', category: 'Veg', priceInr: 249 });
    const guest = { guestName: 'Walk-in Riya', whatsapp: '98765 43210', email: 'Riya@Example.com', emailVerificationToken: proof('riya@example.com'), passTierId: 'standard' };
    const food = [{ foodItemId: String(chai._id), quantity: 2 }, { foodItemId: String(wrap._id), quantity: 1 }];
    const summary = async () => (await call(admin.getSummary, {})).body;
    const as = (email: string) => ({ admin: { email, role: 'staff' } });
    const verify = (bookingCode: string, body: object, email = 'desk@x.in') => call(admin.verifyDeskPayment, { params: { bookingCode }, body, ...as(email) });
    const poll = (bookingCode: string, email = 'desk@x.in') => call(admin.deskPaymentStatus, { params: { bookingCode }, ...as(email) });
    const release = (bookingCode: string) => call(admin.releaseDeskPayment, { params: { bookingCode } });
    /** Razorpay's webhook for a payment on an order: payment.captured, then order.paid for the same payment. */
    const hook = (orderId: string, amount: number, event = 'payment.captured') => {
      const body = Buffer.from(JSON.stringify({
        event,
        payload: { payment: { entity: { id: `pay_${orderId}`, amount, currency: 'INR', status: 'captured', method: 'upi', order_id: orderId } } },
      }));
      const signature = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET!).update(body).digest('hex');
      return call(razorpayWebhook, { body, get: (h: string) => (h === 'x-razorpay-signature' ? signature : undefined) });
    };

    // The guest proves their email first, for cash as for UPI: no proof, or one for another email, holds nothing.
    const { emailVerificationToken: _proof, ...unproved } = guest;
    await assert.rejects(call(admin.createTicket, { body: { ...unproved, seats: 1, paymentMethod: 'cash' } }), /Verify the guest/);
    const someoneElse = await call(admin.createTicket, { body: { ...guest, emailVerificationToken: proof('someone@else.com'), seats: 1, paymentMethod: 'cash' } });
    assert.deepEqual([someoneElse.code, someoneElse.body.emailUnverified], [400, true]);
    await assert.rejects(call(admin.createTicket, { body: { ...guest, seats: 1, paymentMethod: 'upi', paymentStatus: 'pending' } }), /Unrecognized key/, 'no Paid/Pending: Razorpay says when UPI is paid');
    assert.equal(await seatsLeft('standard'), 6);

    // Cash, 3 seats, 2 food items: priced by the server, 3 passes, emailed, seats and stock taken.
    const cash = await call(admin.createTicket, { body: { ...guest, seats: 3, foodItems: food, paymentMethod: 'cash', paymentRef: ' Received by Rahul ' } });
    assert.equal(cash.code, 201);
    const b = cash.body.booking;
    assert.deepEqual([b.paymentStatus, b.paymentMethod, b.paymentRef, b.source, b.createdBy, b.phone, b.email], ['paid', 'cash', 'Received by Rahul', 'admin_manual', 'desk@x.in', '+919876543210', 'riya@example.com']);
    assert.equal(cash.body.link, `http://localhost/pass/${b.bookingCode}?t=${(await Booking.findById(b._id).lean())!.qrToken}`, "the guest's pass page, to WhatsApp");
    assert.deepEqual([b.foodTotalInr, b.totalAmountInr], [369, 3 * 1499 + 369]);
    assert.deepEqual(cash.body.passes.map((p: { passCode: string }) => p.passCode), [1, 2, 3].map((i) => `${b.bookingCode}-${i}`));
    assert.equal(new Set(cash.body.passes.map((p: { qrPng: string }) => p.qrPng)).size, 3, '3 different QR images');
    assert.ok(cash.body.passes.every((p: { qrPng: string }) => p.qrPng.startsWith('data:image/png;base64,iVBOR')));
    assert.ok(!JSON.stringify(b).match(/"qrToken"/), 'the booking itself still carries no QR secrets');
    await settle();
    assert.deepEqual(mails.map((m) => [m.to, m.subject, m.attachments?.length]), [['riya@example.com', `Your Wabi-Sabi passes (3): ${b.bookingCode}`, 3]]);
    assert.equal(await seatsLeft('standard'), 3);
    const s1 = await summary();
    assert.deepEqual([s1.paidSeats, s1.totalCollectedInr, s1.foodCollectedInr], [3, 4866, 369]);
    const kitchen = (s: Record<string, any>) => [s.foodItems, s.food.map((f: { name: string; quantity: number }) => `${f.quantity} ${f.name}`)];
    assert.deepEqual(kitchen(s1), [3, ['2 Masala Chai', '1 Paneer Wrap']]);
    assert.deepEqual(s1.ticket, { priceInr: 1499, seatCap: 6, seatsRemaining: 3, onSale: true });

    // Stock and seats are the public rules: 1 chai left, and the client's totals are refused outright.
    const tooMuch = await call(admin.createTicket, { body: { ...guest, seats: 1, foodItems: [{ foodItemId: String(chai._id), quantity: 2 }], paymentMethod: 'upi' } });
    assert.deepEqual([tooMuch.code, tooMuch.body.error], [409, 'Only 1 × Masala Chai left']);
    assert.equal(tooMuch.body.food.find((f: { name: string }) => f.name === 'Masala Chai').stockRemaining, 1, 'with the fresh menu');
    await assert.rejects(call(admin.createTicket, { body: { ...guest, seats: 1, paymentMethod: 'cash', totalAmountInr: 1 } }), /Unrecognized key/);
    assert.equal((await call(admin.createTicket, { body: { ...guest, seats: 4, paymentMethod: 'cash' } })).body.error, 'Only 3 seats are left');

    // Cash or UPI only: card, bank transfer and complimentary are refused.
    for (const paymentMethod of ['card', 'bank_transfer', 'complimentary']) {
      await assert.rejects(call(admin.createTicket, { body: { ...guest, seats: 1, paymentMethod } }), /expected one of \\"cash\\"\|\\"upi\\"/);
    }

    // UPI, 2 seats + food: a standard Razorpay order for the exact total, paid in Checkout on the desk's screen.
    // Seats held like a public checkout's, no passes yet.
    const total = 2 * 1499 + 2 * 249;
    const upi = await call(admin.createTicket, { body: { ...guest, seats: 2, foodItems: [{ foodItemId: String(wrap._id), quantity: 2 }], paymentMethod: 'upi', paymentRef: 'ignored for UPI' } });
    const c = upi.body.booking;
    assert.deepEqual([upi.code, c.paymentStatus, c.paymentMethod, c.paymentMode, c.paymentRef, c.totalAmountInr, c.passes.length, upi.body.passes.length], [201, 'pending', 'upi', 'razorpay', undefined, total, 0, 0]);
    const { made } = orders.get(c.razorpayOrderId)!;
    assert.deepEqual(made, { amount: total * 100, currency: 'INR', receipt: c.bookingCode, notes: { bookingCode: c.bookingCode, source: 'desk' } });
    assert.deepEqual(upi.body.checkout, { orderId: c.razorpayOrderId, amount: total * 100, currency: 'INR', keyId: 'rzp_test_x' }, 'what Checkout opens with');
    assert.equal(await seatsLeft('standard'), 1, 'held while Checkout is open');
    const unpaid = await summary();
    assert.deepEqual([unpaid.ticket.seatsRemaining, ...kitchen(unpaid)], [1, 3, ['2 Masala Chai', '1 Paneer Wrap']], 'held seats, but no food to make yet');
    assert.deepEqual([(await poll(c.bookingCode)).body.booking.paymentStatus, (await poll(c.bookingCode)).body.passes.length], ['pending', 0]);
    assert.equal((await poll(c.bookingCode, 'other@x.in')).code, 404, "another login can't pull these passes");

    // The guest pays in Checkout. Its answer is checked like a public one (the signature, then the payment itself at
    // Razorpay) and the passes come back, as for cash. Emailed once paid.
    pay(c.razorpayOrderId, total * 100);
    assert.deepEqual((await verify(c.bookingCode, { ...answer(c.razorpayOrderId), razorpaySignature: 'ab'.repeat(32) })).body, { error: 'Invalid payment signature' });
    assert.equal((await verify(c.bookingCode, answer(c.razorpayOrderId), 'other@x.in')).code, 404, 'nor from another login');
    assert.equal((await verify(c.bookingCode, { ...answer(c.razorpayOrderId), razorpayOrderId: 'order_x' })).code, 404, "another order's answer");
    const landed = await verify(c.bookingCode, answer(c.razorpayOrderId));
    const lb = landed.body.booking;
    assert.deepEqual([landed.code, lb.paymentStatus, lb.paymentMethod, lb.razorpayPaymentId, lb.passes.length, landed.body.passes.length], [200, 'paid', 'upi', `pay_${c.razorpayOrderId}`, 2, 2]);
    assert.ok(landed.body.link.startsWith(`http://localhost/pass/${c.bookingCode}?t=`));
    await settle();
    assert.deepEqual(mails.map((m) => m.subject).slice(1), [`Your Wabi-Sabi passes (2): ${c.bookingCode}`]);
    assert.equal(await seatsLeft('standard'), 1);
    const s2 = await summary();
    assert.deepEqual([s2.paidSeats, s2.totalCollectedInr, s2.foodCollectedInr], [5, 4866 + total, 369 + 498]);
    assert.deepEqual(kitchen(s2), [5, ['2 Masala Chai', '3 Paneer Wrap']]);
    await FoodItem.deleteOne({ _id: chai._id });
    assert.deepEqual(kitchen(await summary()), [5, ['3 Paneer Wrap', '2 Masala Chai']], 'taken off the menu, still to make');
    const latest = (await call(admin.listBookings, { query: { limit: '1' } })).body;
    assert.deepEqual([latest.count, latest.bookings[0].bookingCode], [1, c.bookingCode], "the dashboard's newest first");
    // The same answer again (a double tap) and Razorpay's webhooks for the payment: nothing doubled, nothing refunded.
    assert.equal((await verify(c.bookingCode, answer(c.razorpayOrderId))).body.passes.length, 2);
    for (const event of ['payment.captured', 'order.paid']) assert.equal((await hook(c.razorpayOrderId, total * 100, event)).body.status, 'ok');
    await settle();
    assert.deepEqual([mails.length, refunds.length], [2, 0]);

    // Checkout closed, then Release & change method: with nothing paid on the order, the booking and its seat go.
    const walkedAway = (await call(admin.createTicket, { body: { ...guest, seats: 1, paymentMethod: 'upi' } })).body.booking;
    assert.equal(await seatsLeft('standard'), 0);
    assert.equal((await call(admin.createTicket, { body: { ...guest, seats: 1, paymentMethod: 'cash' } })).body.error, 'All seats are sold out');
    assert.deepEqual((await release(walkedAway.bookingCode)).body, { ok: true });
    assert.deepEqual([await Booking.exists({ _id: walkedAway._id }), await seatsLeft('standard')], [null, 1]);
    assert.equal((await poll(walkedAway.bookingCode)).code, 404);
    // A payment still on its way (a UPI request approved after the window closed) finds no booking: the webhook
    // refunds it, once.
    pay(walkedAway.razorpayOrderId, 149900);
    for (const event of ['payment.captured', 'order.paid']) assert.equal((await hook(walkedAway.razorpayOrderId, 149900, event)).body.status, 'ok');
    assert.deepEqual(refunds.map(([id, o]) => [id, o.amount]), [[`pay_${walkedAway.razorpayOrderId}`, 149900]]);
    // Another app's order on the same Razorpay account: no booking, no desk mark, left alone.
    orders.set('order_elsewhere', { made: { notes: {} }, payments: [] });
    assert.equal((await hook('order_elsewhere', 5000)).body.status, 'ok');
    assert.equal(refunds.length, 1);

    // Paid just as staff hit Release: refused, the payment stands. Razorpay's webhook settles it by its order (the
    // same road as a public booking) and the desk's next ask has the pass.
    const later = (await call(admin.createTicket, { body: { ...guest, seats: 1, paymentMethod: 'upi' } })).body.booking;
    assert.equal((await call(admin.resendPassEmail, { params: { bookingCode: later.bookingCode } })).code, 409, 'no passes before it is paid');
    pay(later.razorpayOrderId, 149900);
    const tooLate = await release(later.bookingCode);
    assert.deepEqual([tooLate.code, tooLate.body.paying, await seatsLeft('standard')], [409, true, 0]);
    assert.equal((await hook(later.razorpayOrderId, 149900)).body.status, 'ok');
    assert.equal((await Booking.findById(later._id).lean())!.paymentStatus, 'paid', 'the webhook marked it paid');
    assert.deepEqual([(await poll(later.bookingCode)).body.passes.length, (await release(later.bookingCode)).code], [1, 409]);
    await settle();
    assert.equal(mails.at(-1)!.subject, `Your Wabi-Sabi pass: ${later.bookingCode}`);
    assert.equal(refunds.length, 1);

    // Resend: the same email again.
    const again = await call(admin.resendPassEmail, { params: { bookingCode: c.bookingCode.toLowerCase() } });
    assert.deepEqual([again.code, again.body.email], [200, 'riya@example.com']);
    assert.equal(mails.at(-1)!.subject, `Your Wabi-Sabi passes (2): ${c.bookingCode}`);

    // The door: a manual pass scans like any other.
    const token = (await Booking.findOne({ bookingCode: b.bookingCode }).lean())!.passes[1].qrToken;
    const seen = await call(admin.verifyCheckIn, { query: { token } });
    assert.equal(seen.body.passCode, `${b.bookingCode}-2`);
    const inside = await call(admin.confirmCheckIn, { body: { passCode: seen.body.passCode } });
    assert.deepEqual([inside.code, inside.body.arrived, inside.body.totalSeats], [200, 1, 3]);

    // The ledger in pages, newest first: the next page is older than the last row, a live refresh every row from the
    // oldest shown on. Unpaid checkouts past their 15 minutes read as expired.
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    await Booking.collection.insertMany([1, 2, 3, 4, 5].map((n) => ({ bookingCode: `WS-DEC24-PAGE0${n}`, fullName: 'Page', email: 'p@x.in', phone: '+919876543210', passTier: 'standard', passName: 'Standard Pass', seats: 1, unitPriceInr: 1499, totalAmountInr: 1499, paymentStatus: 'pending', paymentMode: 'razorpay', createdAt: ago(60 + n) })));
    const list = async (query: object) => (await call(admin.listBookings, { query })).body;
    const codes = (r: Record<string, any>) => r.bookings.map((x: { bookingCode: string }) => x.bookingCode.slice(-2));
    const page1 = await list({ search: 'PAGE0', limit: 2 });
    assert.deepEqual([codes(page1), page1.total], [['01', '02'], 5]);
    const page2 = await list({ search: 'PAGE0', limit: 2, before: page1.bookings[1].createdAt });
    assert.deepEqual(codes(page2), ['03', '04']);
    const refreshed = await list({ search: 'PAGE0', since: page2.bookings[1].createdAt });
    assert.deepEqual(codes(refreshed), ['01', '02', '03', '04']);
    assert.ok(refreshed.bookings.every((x: { holdExpired: boolean }) => x.holdExpired));
    assert.equal((await list({ status: 'paid', limit: 1 })).bookings[0].holdExpired, false);
  } finally {
    globalThis.fetch = realFetch;
    await mongoose.disconnect();
  }
});

test('one ticket: pausing keeps it the ticket, saving it closes any other tier, capacity is the room', { skip: !local && 'set TEST_MONGODB_URI to a local database' }, async () => {
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', RESEND_API_KEY: '', EMAIL_FROM: '', FRONTEND_URL: 'http://localhost', NODE_ENV: 'development' });
  const { PassTier } = await import('./models/PassTier.js');
  const { Booking, publicPasses } = await import('./models/Booking.js');
  const admin = await import('./controllers/adminController.js');
  const call = async (fn: (req: never, res: never) => unknown, req: Record<string, unknown>) => {
    const res = { code: 200, body: undefined as never as Record<string, any>, status(c: number) { this.code = c; return this; }, json(b: never) { this.body = b; return this; } };
    await fn({ body: {}, query: {}, params: {}, ...req } as never, res as never);
    return res;
  };
  const ticket = async () => (await publicPasses()).passes.filter((p) => p.isTicket).map((p) => [p.tierId, p.isActive]);
  await mongoose.connect(uri!);
  try {
    await Promise.all([Booking.deleteMany({}), PassTier.deleteMany({})]);
    // The seed's state: all three on sale. The cheapest is the ticket.
    await PassTier.create([
      { tierId: 'normal', name: 'Normal Pass', priceInr: 999, seatCap: 40 },
      { tierId: 'standard', name: 'Standard Pass', priceInr: 1499, seatCap: 30 },
      { tierId: 'premium', name: 'Premium Pass', priceInr: 2499, seatCap: 15 },
    ]);
    assert.deepEqual(await ticket(), [['normal', true]]);

    // Priced above another tier, then paused: still the same ticket, and nothing else went on sale.
    const saved = await call(admin.updatePass, { params: { tierId: 'normal' }, body: { priceInr: 1999, active: false, perks: [{ icon: 'coffee', text: 'Tea' }] } });
    assert.equal(saved.code, 200);
    assert.deepEqual(await ticket(), [['normal', false]]);
    assert.deepEqual((await PassTier.find({ active: true }).lean()).map((t) => t.tierId), [], 'the hidden tiers were closed');
    assert.deepEqual((await call(admin.listAllPasses, {})).body.passes.filter((p: { isTicket: boolean }) => p.isTicket).map((p: { tierId: string }) => p.tierId), ['normal']);

    // Reopened: on sale, alone. A seat once sold on another tier still counts in the room.
    await call(admin.updatePass, { params: { tierId: 'normal' }, body: { active: true } });
    assert.deepEqual(await ticket(), [['normal', true]]);
    await Booking.collection.insertOne({ bookingCode: 'WS-DEC24-OLD001', fullName: 'Old', email: 'o@x.in', phone: '+919876543210', passTier: 'premium', passName: 'Premium Pass', seats: 2, unitPriceInr: 2499, totalAmountInr: 4998, paymentStatus: 'paid', paymentMode: 'razorpay', createdAt: new Date() });
    assert.equal((await call(admin.getSummary, {})).body.capacity, 40 + 2);
  } finally {
    await mongoose.disconnect();
  }
});
