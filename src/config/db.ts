import mongoose from 'mongoose';
import { setTimeout as sleep } from 'node:timers/promises';

// What Atlas does to a server whose IP isn't on its list: every node ends the TLS handshake ("SSL alert number 80").
const ATLAS_HINT =
  "\nOn MongoDB Atlas, check Network Access: this server's IP must be on the list (on Render: the service's outbound IPs, or 0.0.0.0/0).";

// Retries only the first connection; after that the driver reconnects on its own.
export async function connectDB(uri = process.env.MONGODB_URI, attempts = 5) {
  if (!uri) throw new Error('MONGODB_URI is not set');
  for (let i = 1; ; i++) {
    try {
      await mongoose.connect(uri);
      console.log('MongoDB connected');
      return;
    } catch (err) {
      const { name, message } = err as Error;
      if (i >= attempts) {
        // A plain Error: Node would print the driver's error with its whole topology, hundreds of lines.
        const hint = name.endsWith('ServerSelectionError') ? ATLAS_HINT : ''; // Mongoose's or the driver's
        throw new Error(`MongoDB connect failed after ${attempts} tries: ${message}${hint}`);
      }
      console.warn(`MongoDB connect failed (${i}/${attempts}): ${message}. Retrying in ${i * 2}s`);
      await sleep(i * 2000);
    }
  }
}

export const disconnectDB = () => mongoose.disconnect();
