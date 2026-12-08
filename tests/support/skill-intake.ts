import { createHash } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';

/**
 * Cowork 06b test inputs: SKILL.md text, uploaded entries and ZIP archives built the way a Unix
 * zip tool writes them (mode in the external attributes), so tests exercise the real intake.
 */
export const sha = (s: string | Buffer) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

export const skillMd = (name: string, opts: { description?: string; extra?: string } = {}) =>
  `---\nname: ${name}\ndescription: ${opts.description ?? `Use ${name} for the task.`}\n${
    opts.extra ?? ''
  }---\n# ${name}\n\nFollow the ${name} checklist.\n`;

export const entry = (path: string, content: string | Buffer, executable = false) => ({
  path,
  type: 'file' as const,
  executable,
  contentBase64: Buffer.from(content).toString('base64'),
});

/** A ZIP of `[name, unix mode, bytes]`; entries are deflated. */
export function zip(entries: [string, number, string | Buffer][]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, mode, content] of entries) {
    const data = Buffer.from(content);
    const body = deflateRawSync(data);
    const crc = crc32(data) >>> 0;
    const n = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    parts.push(local, n, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0300 | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(n.length, 28);
    cd.writeUInt32LE((mode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, n);
    offset += 30 + n.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

export const FILE = 0o100644;
export const EXEC = 0o100755;
export const LINK = 0o120777;
