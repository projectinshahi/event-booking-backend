import type { Request, Response } from 'express';
import { createHash } from 'node:crypto';

// Server-Sent Events. The visitors' stream carries the public pass list and menu themselves (see liveState), read once per
// burst of changes however many tabs are open. The organizers' stream carries bare "something changed"
// signals: each screen refetches through its authorized endpoint, so no booking data rides a stream that
// outlived its session.
// ponytail: in-memory, so one server process. Running several instances needs Redis pub/sub between them.

type Channel = 'public' | 'admin';
export type LiveEvent = 'passes:updated' | 'food:updated' | 'bookings:updated' | 'checkin:updated';

const clients: Record<Channel, Set<Response>> = { public: new Set(), admin: new Set() };
const MAX_PUBLIC = 2000; // anyone can open one; past this, new visitors just miss live updates (503, no retry)
const HEARTBEAT_MS = 25_000;
const MAX_BACKLOG = 64 * 1024; // bytes queued for a socket that stopped reading (a phone that lost signal)
const COALESCE_MS = 150;
const COPY_TTL_MS = 5_000; // reconnects within this share one read (unless a change came in)
let seq = 0;

const frame = (event: LiveEvent, data: unknown) => `id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function drop(res: Response) {
  clients.public.delete(res);
  clients.admin.delete(res);
  res.destroy();
}

/** Writes to one stream. A gone or hopelessly backed-up one is dropped, so it can't stall broadcasts or grow. */
function send(res: Response, chunk: string) {
  if (!res.destroyed && !res.writableEnded && res.writableLength <= MAX_BACKLOG) {
    try {
      res.write(chunk);
      return;
    } catch {
      // dropped below
    }
  }
  drop(res);
}

/** GET handler for one channel (admin's is mounted behind adminAuth). Each of `states` is sent to each new connection. */
export const liveStream = (channel: Channel, ...states: LiveState[]) => (req: Request, res: Response) => {
  if (channel === 'public' && clients.public.size >= MAX_PUBLIC) {
    res.status(503).json({ error: 'Live updates are busy right now' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform', // no-transform: no proxy may gzip (and so hold back) events
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n'); // sends the headers now, and sets the browser's reconnect delay after a drop
  clients[channel].add(res);
  res.on('error', () => drop(res));
  req.on('close', () => drop(res));
  for (const state of states) state.sendTo(res);
};

/** Anyone on either stream: work done only to tell them can be skipped when this is false. */
export const listening = () => clients.public.size + clients.admin.size > 0;

/** `data` null is a bare signal: the screen refetches. */
export function broadcastLiveEvent(channel: Channel | 'both', event: LiveEvent, data: unknown = null) {
  const message = frame(event, data);
  for (const c of channel === 'both' ? (['public', 'admin'] as const) : [channel]) {
    for (const res of clients[c]) send(res, message);
  }
}

/**
 * A pass's name on the visitors' stream: a hash of its QR secret, so only a page that holds the pass (its receipt
 * carries the same key) can tell which one a check-in was. Says nothing about who.
 */
export const passKey = (qrToken: string) => createHash('sha256').update(qrToken).digest('hex').slice(0, 32);

export type LiveState = ReturnType<typeof liveState>;

/**
 * State every listener on a channel sees, pushed whole. Call `changed()` after the write commits: calls within
 * 150ms share one `read()` and one message, so ten checkouts in a second are one update, not ten. Nobody
 * listening: no read at all. New connections get the latest copy at once. Reads run one at a time, so an
 * older copy never lands after a newer one.
 */
export function liveState(channel: Channel, event: LiveEvent, read: () => Promise<unknown>) {
  let version = 0; // bumped by changed(): a copy read before the latest change is stale
  let copy: { version: number; at: number; data: unknown } | null = null;
  let queued = false;
  let queue = Promise.resolve();
  const latest = async () => {
    if (copy?.version !== version || Date.now() - copy.at > COPY_TTL_MS) copy = { version, at: Date.now(), data: await read() };
    return copy.data;
  };
  const enqueue = (job: () => Promise<void>) => {
    queue = queue.then(job).catch((err) => console.error(`Live ${event} failed:`, err));
  };
  return {
    changed() {
      version++;
      if (queued) return;
      queued = true;
      setTimeout(() => {
        queued = false;
        enqueue(async () => {
          if (clients[channel].size) broadcastLiveEvent(channel, event, await latest());
        });
      }, COALESCE_MS).unref();
    },
    sendTo(res: Response) {
      enqueue(async () => {
        const data = await latest();
        if (clients[channel].has(res)) send(res, frame(event, data));
      });
    },
  };
}

/** Ends every stream so server.close() isn't held open by them; browsers reconnect to the next process. */
export function closeLiveStreams() {
  for (const set of Object.values(clients)) {
    for (const res of set) res.end();
    set.clear();
  }
}

// One timer for every stream: a comment line every 25s keeps Render's and other proxies' idle timeouts from
// cutting quiet streams, and surfaces dead sockets.
setInterval(() => {
  for (const set of Object.values(clients)) for (const res of set) send(res, ': heartbeat\n\n');
}, HEARTBEAT_MS).unref();
