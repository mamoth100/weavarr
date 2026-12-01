import { NextResponse } from 'next/server';
import { getComponentVersions } from '@/lib/componentVersions';

// Never statically cache: this reflects live state of other apps, and a Docker build has no settings to ask them with.
export const dynamic = 'force-dynamic';

/**
 * Installed and latest version of every connected app, for Settings > Status.
 * Its own endpoint so the rest of the Status page does not wait on each app
 * and on the outside release lookups.
 */
export async function GET() {
  return NextResponse.json({ components: await getComponentVersions() });
}
