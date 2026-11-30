import { llmsTxt } from '@/lib/agent-md';
import { holdGuard } from '@/lib/hold';

export const dynamic = 'force-dynamic';
export async function GET() {
  const held = await holdGuard(); if (held) return held;
  return new Response(llmsTxt(), { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
}
