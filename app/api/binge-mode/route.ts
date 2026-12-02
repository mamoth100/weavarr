import { NextResponse } from 'next/server';
import { getBingeShowIds, readBingeConfig, setBingeMode } from '@/lib/bingeMode';

// Never statically cache - this always reflects live local state.
export const dynamic = 'force-dynamic';

/** Which shows have Binge Mode on, plus the two settings the Library needs to describe it. */
export async function GET() {
  try {
    const [shows, cfg] = await Promise.all([getBingeShowIds(), readBingeConfig()]);
    return NextResponse.json({ shows, ...cfg });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

/** Turns Binge Mode on or off for one show. Turning it on answers with the episodes it went to get. */
export async function POST(request: Request) {
  const { seriesId, enabled } = await request.json();
  const id = Number(seriesId);
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'seriesId required' }, { status: 400 });
  if (typeof enabled !== 'boolean') return NextResponse.json({ error: 'enabled must be true or false' }, { status: 400 });
  try {
    return NextResponse.json(await setBingeMode(id, enabled));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
