import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { readAllRows } from '@/lib/admin/read-all-rows';
import { isReadOnlyPreview } from '@/lib/preview-mode';
import { markOrderShipped } from '@/lib/shipping/mark-order-shipped';
import { authenticateStore, ordersXml, pagination, parseDate, type StoreOrder, type StoreItem } from '@/lib/shipping/shipstation-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const reply = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
function authorize(req: Request, query: URLSearchParams) {
  const status = authenticateStore(req.headers, query);
  if (status === 200) return null;
  return new Response(status === 503 ? 'Store unavailable.' : 'Unauthorized.', {
    status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...(status === 401 ? { 'WWW-Authenticate': 'Basic' } : {}) },
  });
}
export async function GET(req: Request) {
  const query = new URL(req.url).searchParams;
  const denied = authorize(req, query);
  if (denied) return denied;
  if (query.get('action') !== 'export') return reply('Invalid action.', 400);
  let start: string | undefined, end: string | undefined;
  try {
    start = parseDate(query.get('start_date')); end = parseDate(query.get('end_date'));
    pagination(0, query.get('page'));
    if (start && end && start > end) return reply('Invalid date range.', 400);
  } catch { return reply('Invalid export parameters.', 400); }
  try {
    const admin = createAdminClient();
    const candidates = await readAllRows<StoreOrder>((from, to) => {
      let q = admin.from('orders').select('id, order_number, customer_email, status, fulfillment_status, total, tax, shipping_cost, shipping_address, billing_address, business_name, created_at, updated_at')
        .eq('status', 'paid').not('fulfillment_status', 'in', '(shipped,delivered)');
      if (start) q = q.gte('updated_at', start);
      if (end) q = q.lte('updated_at', end);
      return q.order('updated_at', { ascending: true }).order('id', { ascending: true }).range(from, to);
    });
    if (candidates.error) throw new Error('Read failed');
    const excluded = new Set<string>();
    for (const table of ['local_shipments', 'vendor_orders']) {
      const rows = await readAllRows<{ order_id: string }>((from, to) => admin.from(table).select('order_id').neq('status', 'cancelled').order('id').range(from, to));
      if (rows.error) throw new Error('Read failed');
      rows.data.forEach(row => excluded.add(row.order_id));
    }
    const eligible = candidates.data.filter(o => !excluded.has(o.id));
    const { pages, offset } = pagination(eligible.length, query.get('page'));
    const orders = eligible.slice(offset, offset + 50);
    const items = orders.length ? await readAllRows<StoreItem>((from, to) => admin.from('order_items')
      .select('order_id, product_sku, product_name, quantity, unit_price').in('order_id', orders.map(o => o.id)).order('id').range(from, to)) : { data: [], error: null };
    if (items.error) throw new Error('Read failed');
    return new Response(ordersXml(orders, items.data, pages), { headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
  } catch { return reply('Could not export orders.', 500); }
}
async function formBody(req: Request) {
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return new URLSearchParams();
  const reader = req.body?.getReader();
  if (!reader) return new URLSearchParams();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 30 * 1024) { await reader.cancel(); throw new Error('Body too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
export async function POST(req: Request) {
  const query = new URL(req.url).searchParams;
  const denied = authorize(req, query);
  if (denied) return denied;
  if (query.get('action') !== 'shipnotify') return reply('Invalid action.', 400);
  if (isReadOnlyPreview()) return reply('Shipping unavailable in preview.', 409);
  let form: URLSearchParams;
  try { form = await formBody(req); } catch { return reply('Invalid notification.', 400); }
  const param = (key: string) => (query.get(key) ?? form.get(key) ?? '').trim();
  const order = param('order_number'), tracking = param('tracking_number'), carrier = param('carrier'), service = param('service');
  if (!order || order.length > 200 || carrier.length > 200 || service.length > 200 || !/^[a-zA-Z0-9 -]{3,100}$/.test(tracking)) return reply('Invalid notification parameters.', 400);
  try {
    const result = await markOrderShipped(order, tracking, carrier || undefined);
    if (result.kind === 'not_found') return result.lookupFailed ? reply('Could not update shipping status.', 500) : reply('Order not found.', 404);
    if (result.kind === 'conflict') return reply('Order requires the per-item workflow or is not paid.', 409);
    if (result.kind === 'invalid') return reply('Could not update shipping status.', 500);
    return reply('OK');
  } catch { return reply('Could not update shipping status.', 500); }
}
