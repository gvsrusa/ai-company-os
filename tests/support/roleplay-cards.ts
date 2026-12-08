import { crc32, deflateSync } from 'node:zlib';

/**
 * Cowork 05c (ADR-0240): build real character-card files for tests. A PNG carries the card as
 * base64 JSON in a `tEXt` (or zlib-compressed `zTXt`) chunk named `chara` or `ccv3`.
 */
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const kind = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([kind, data])) >>> 0);
  return Buffer.concat([len, kind, data, crc]);
}

/** A 1×1 PNG with the given extra chunks before IEND. */
export function png(...chunks: Buffer[]): Buffer {
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const idat = deflateSync(Buffer.from([0, 0, 0, 0, 0]));
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    ...chunks,
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function cardText(keyword: 'chara' | 'ccv3', card: unknown): Buffer {
  return chunk(
    'tEXt',
    Buffer.concat([
      Buffer.from(`${keyword}\0`, 'latin1'),
      Buffer.from(Buffer.from(JSON.stringify(card)).toString('base64'), 'latin1'),
    ]),
  );
}

export function compressedText(keyword: string, raw: Buffer): Buffer {
  return chunk(
    'zTXt',
    Buffer.concat([Buffer.from(`${keyword}\0\0`, 'latin1'), deflateSync(raw, { level: 9 })]),
  );
}

/** A SillyTavern v2 card with world information and fields that are never imported. */
export function v2Card(name = 'Captain Mira') {
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name,
      description: 'Commands the survey ship Lantern.',
      personality: 'Calm, exacting, dry humour.',
      scenario: 'The bridge, during a long survey.',
      first_mes: 'Welcome aboard, {{user}}. Report.',
      mes_example: '',
      system_prompt: 'Stay in character as the captain.',
      creator_notes: 'NOT-IMPORTED-NOTE',
      post_history_instructions: 'NOT-IMPORTED-PHI',
      alternate_greetings: ['Hello'],
      tags: ['scifi'],
      creator: 'someone',
      character_version: '1',
      extensions: { regex_scripts: [{ findRegex: 'x', replaceString: 'y' }] },
      api_key: 'sk-test-never-echoed',
      character_book: {
        name: 'Lantern',
        scan_depth: 3,
        entries: [
          {
            keys: ['bridge'],
            content: 'The bridge has three stations.',
            enabled: true,
            insertion_order: 1,
          },
          { keys: ['engine'], content: 'DISABLED-ENTRY', enabled: false },
        ],
      },
    },
  };
}

export const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64');
