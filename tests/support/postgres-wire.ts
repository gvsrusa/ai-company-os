import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';

/** Count real PostgreSQL result rows on an isolated test client's plaintext connection. */
export async function observePostgres(databaseUrl: string) {
  const target = new URL(databaseUrl);
  const statements: string[] = [];
  const rowsPerCommand: number[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const database = connect(Number(target.port || 5432), target.hostname);
    sockets.add(client);
    sockets.add(database);
    for (const [socket, peer] of [
      [client, database],
      [database, client],
    ] as const) {
      socket.on('error', () => peer.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        peer.destroy();
      });
    }
    let front = Buffer.alloc(0);
    let back = Buffer.alloc(0);
    let start = true;
    let rowCount = 0;
    client.on('data', (chunk) => {
      front = Buffer.concat([front, chunk]);
      for (;;) {
        const offset = start ? 0 : 1;
        if (front.length < offset + 4) break;
        const end = offset + front.readUInt32BE(offset);
        if (front.length < end) break;
        if (!start && front[0] === 0x50) {
          // Parse packets have two NUL-terminated strings: statement name and SQL.
          const sql = front.indexOf(0, 5) + 1;
          statements.push(front.toString('utf8', sql, front.indexOf(0, sql)));
        }
        front = front.subarray(end);
        start = false;
      }
    });
    database.on('data', (chunk) => {
      back = Buffer.concat([back, chunk]);
      while (back.length >= 5) {
        const end = 1 + back.readUInt32BE(1);
        if (back.length < end) break;
        if (back[0] === 0x44) rowCount++; // DataRow
        if (back[0] === 0x43 || back[0] === 0x45) {
          rowsPerCommand.push(rowCount);
          rowCount = 0;
        }
        back = back.subarray(end);
      }
    });
    client.pipe(database);
    database.pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('PostgreSQL observer has no port');
  const url = new URL(databaseUrl);
  url.hostname = address.address;
  url.port = String(address.port);
  url.searchParams.set('sslmode', 'disable');
  return {
    url: url.toString(),
    statements,
    rowsPerCommand,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
