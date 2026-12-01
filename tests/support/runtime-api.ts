import { Client, Connection } from '@temporalio/client';
import { createDb } from '@aicos/database';
import type { TestDatabase } from './db.js';
import { startRustApi } from './native-api.js';

/** Rust API and separate clients for asserting database and workflow side effects. */
export async function startRuntimeApi(db: TestDatabase, taskQueue: string) {
  const api = await startRustApi(db, { taskQueue });
  let connection: Connection;
  try {
    connection = await Connection.connect({
      address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    });
  } catch (error) {
    await api.close();
    throw error;
  }
  const storage = createDb(db.runtimeUrl, { max: 4 });
  return {
    ...api,
    storage,
    temporal: new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'aicos' }),
    async close() {
      await Promise.all([api.close(), connection.close(), storage.destroy()]);
    },
  };
}
export type RuntimeApi = Awaited<ReturnType<typeof startRuntimeApi>>;
