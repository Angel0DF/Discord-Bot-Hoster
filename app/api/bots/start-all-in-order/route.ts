import { NextResponse } from 'next/server';
import { startBotsInOrder } from '@/lib/runner';

export async function POST() {
  return NextResponse.json(startBotsInOrder());
}
