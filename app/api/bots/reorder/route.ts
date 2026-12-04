import { NextResponse } from 'next/server';
import { getAllBots, saveBots } from '@/lib/storage';

export async function POST(request: Request) {
  const { orders } = await request.json();
  if (!Array.isArray(orders)) {
    return NextResponse.json({ success: false, error: 'Formato ordini non valido' }, { status: 400 });
  }

  const bots = getAllBots();
  for (const bot of bots) {
    const order = orders.find((item) => item?.id === bot.id);
    if (Number.isFinite(order?.bootOrder)) bot.bootOrder = order.bootOrder;
    if (Number.isFinite(order?.startDelay)) bot.startDelay = order.startDelay;
    if (order) bot.updatedAt = new Date().toISOString();
  }
  saveBots(bots);
  return NextResponse.json({ success: true });
}
