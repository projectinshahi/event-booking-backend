import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Request, Response } from 'express';
import { broadcastLiveEvent, closeLiveStreams, liveState, liveStream, type LiveState } from './lib/liveEvents.js';

function connect(channel: 'public' | 'admin', state?: LiveState) {
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), { headers: {} as Record<string, string>, out: '', ended: false, destroyed: false, writableEnded: false, writableLength: 0 }) as Record<string, any>;
  res.writeHead = (_status: number, h: Record<string, string>) => Object.assign(res.headers, h);
  res.write = (chunk: string) => ((res.out += chunk), true);
  res.end = () => (res.ended = res.writableEnded = true);
  res.destroy = () => (res.destroyed = true);
  liveStream(channel, ...(state ? [state] : []))(req as unknown as Request, res as unknown as Response);
  const frames = () => [...res.out.matchAll(/id: (\d+)\nevent: (\S+)\ndata: (.*)\n\n/g)].map(([, id, event, data]) => ({ id: Number(id), event, data: JSON.parse(data) }));
  return { req, res, frames, got: (e: string) => frames().some((f) => f.event === e) };
}

test('live events: each channel gets only its own events, closed streams drop out, shutdown ends the rest', () => {
  const visitor = connect('public');
  const organizer = connect('admin');
  assert.equal(visitor.res.headers['Content-Type'], 'text/event-stream');
  assert.match(visitor.res.headers['Cache-Control'], /no-transform/);
  assert.ok(visitor.res.out.startsWith('retry: 3000\n\n'));

  broadcastLiveEvent('admin', 'checkin:updated');
  assert.ok(organizer.got('checkin:updated') && !visitor.got('checkin:updated'), 'admin events stay on the admin channel');
  assert.equal(organizer.frames()[0].data, null, 'admin events are bare signals');

  broadcastLiveEvent('both', 'passes:updated');
  assert.ok(organizer.got('passes:updated') && visitor.got('passes:updated'), "'both' reaches both");
  const [a, b] = organizer.frames();
  assert.ok(b.id > a.id, 'ids increase');

  visitor.req.emit('close');
  broadcastLiveEvent('public', 'bookings:updated');
  assert.ok(!visitor.got('bookings:updated'), 'a closed tab is no longer written to');

  closeLiveStreams();
  assert.ok(organizer.res.ended, 'shutdown ends open streams');
  broadcastLiveEvent('admin', 'bookings:updated');
  assert.ok(!organizer.got('bookings:updated'));
});

test('live state: one read per burst, a copy on connect, never a copy read before the last change', async () => {
  let reads = 0;
  let value = 'v1';
  const state = liveState('public', 'passes:updated', async () => (reads++, { value }));

  state.changed(); // nobody listening: no read
  await sleep(200);
  assert.equal(reads, 0);

  const first = connect('public', state);
  await sleep(10);
  assert.deepEqual(first.frames().map((f) => f.data), [{ value: 'v1' }], 'a new connection gets the current copy');
  const second = connect('public', state);
  await sleep(10);
  assert.equal(reads, 1, 'reconnects share the fresh copy');
  assert.equal(second.frames().length, 1);

  value = 'v2';
  for (let i = 0; i < 10; i++) state.changed(); // ten checkouts in one burst
  await sleep(200);
  assert.equal(reads, 2, 'ten changes, one read');
  assert.deepEqual(first.frames().map((f) => f.data.value), ['v1', 'v2'], 'one message per burst, with the data in it');

  // A change that commits while a copy is being read: that copy is already old and must not be reused.
  let release!: () => void;
  const slow = liveState('public', 'passes:updated', () => {
    const seen = { value }; // what the database held when this read began
    return new Promise((r) => (release = () => r(seen)));
  });
  value = 'old';
  const third = connect('public', slow); // read 1 starts
  await sleep(5);
  value = 'new';
  slow.changed(); // commits mid-read
  release(); // read 1 answers 'old'
  await sleep(200);
  release(); // the burst's read 2: 'new'
  await sleep(10);
  assert.deepEqual(third.frames().map((f) => f.data.value), ['old', 'new'], 'the burst read again instead of reusing read 1');
  const fourth = connect('public', slow); // no read needed: read 2 is current
  await sleep(10);
  assert.deepEqual(fourth.frames().map((f) => f.data.value), ['new']);
  closeLiveStreams();
});

test('live events: a dead or backed-up socket is dropped, the rest still get the message', () => {
  const dead = connect('public');
  const stuck = connect('public');
  const fine = connect('public');
  dead.res.write = () => {
    throw new Error('EPIPE');
  };
  stuck.res.writableLength = 1 << 20;
  broadcastLiveEvent('public', 'passes:updated');
  assert.ok(dead.res.destroyed && stuck.res.destroyed, 'dropped');
  assert.ok(fine.got('passes:updated'), 'the others are unaffected');
  dead.res.write = (chunk: string) => ((dead.res.out += chunk), true);
  broadcastLiveEvent('public', 'checkin:updated');
  assert.ok(!dead.got('checkin:updated'), 'and never written to again');
  closeLiveStreams();
});
