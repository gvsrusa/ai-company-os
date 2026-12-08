import qrcode from 'qrcode-generator';

/** QR modules (true = dark) for `text`, error correction M, smallest version that fits. */
export function qrCells(text: string): boolean[][] {
  const q = qrcode(0, 'M') as ReturnType<typeof qrcode> & {
    getModuleCount(): number;
    isDark(row: number, col: number): boolean;
  };
  q.addData(text, 'Byte');
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}
