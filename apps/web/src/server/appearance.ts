import { requireSession } from './api';
import { appearanceKeyFor } from './appearance-key';

/** The signed-in person's opaque device-appearance key (see appearance-key.ts). */
export async function appearancePersonKey(): Promise<string> {
  return appearanceKeyFor((await requireSession()).sub);
}
