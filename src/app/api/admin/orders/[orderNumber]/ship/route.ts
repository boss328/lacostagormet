import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { shippingWriteError } from '@/lib/admin/shipping-access';
import { markOrderShipped } from '@/lib/shipping/mark-order-shipped';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Existing whole-order control is only valid when there are no split shipments. */
export async function POST(req: NextRequest, { params }: { params: { orderNumber: string } }) {
  const denied = await shippingWriteError(req);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  const tracking = typeof body.tracking_number === 'string' ? body.tracking_number.trim() : '';
  const result = await markOrderShipped(params.orderNumber, tracking);
  if (result.kind === 'not_found') return NextResponse.json({ errorMessage: 'Order not found.' }, { status: 404 });
  if (result.kind === 'invalid' || result.kind === 'conflict') return NextResponse.json({ errorMessage: result.message }, { status: 400 });
  return NextResponse.json({ success: true, warning: result.kind === 'shipped' && !result.emailOk ? 'Order marked shipped; customer email could not be sent.' : undefined });
}
