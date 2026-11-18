import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { endSessionUrl } from '@/server/oidc';
import { clearSession, readSession } from '@/server/session';

/** POST only (from a form) so a cross-site link cannot sign the user out. */
export async function POST(): Promise<NextResponse> {
  const jar = await cookies();
  const session = await readSession(jar);
  clearSession(jar);
  return NextResponse.redirect(await endSessionUrl(session), 303);
}
