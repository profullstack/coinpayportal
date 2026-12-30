/** RFC 9728 path-suffixed form for the old address https://<host>/api/mcp. */
import { NextResponse } from 'next/server';
import { LEGACY_MCP_PATH, protectedResourceMetadata } from '@/lib/mcp/resource';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json(protectedResourceMetadata(LEGACY_MCP_PATH), {
    headers: { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' },
  });
}
