import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { sendTransactionalEmail } from '@/lib/email/send';
import { renderOrderShipped } from '@/lib/email/templates/order-shipped';
import { detectCarrier } from '@/lib/email/carrier';

export type MarkOrderShippedResult =
  | { kind: 'not_found'; lookupFailed?: boolean }
  | { kind: 'unchanged' }
  | { kind: 'invalid' | 'conflict'; message: string }
  | { kind: 'shipped'; emailOk: boolean };

export async function markOrderShipped(orderNumber: string, tracking: string, carrier?: string): Promise<MarkOrderShippedResult> {
  tracking = tracking.trim();
  if (!/^[a-zA-Z0-9 -]{3,100}$/.test(tracking)) return { kind: 'invalid', message: 'Enter a valid tracking number.' };
  const admin = createAdminClient();
  const { data: order, error: lookupError } = await admin.from('orders')
    .select('id, customer_email, shipping_address')
    .eq('order_number', orderNumber).maybeSingle();
  // Preserve the admin route's legacy lookup response; the store maps storage errors to 500.
  if (!order || lookupError) return { kind: 'not_found', lookupFailed: Boolean(lookupError) };
  const { data: changed, error } = await admin.rpc('shipping_mark_order_manual', {
    p_order_id: order.id, p_tracking: tracking,
  });
  if (error) return { kind: error.code === 'P0001' ? 'conflict' : 'invalid', message: error.code === 'P0001' ? error.message : 'Could not update shipping status.' };
  if (!changed) return { kind: 'unchanged' };
  const detected = detectCarrier(tracking);
  const template = renderOrderShipped({
    orderNumber: orderNumber, customerEmail: order.customer_email,
    firstName: order.shipping_address?.first_name ?? null, trackingNumber: tracking,
    carrier: detected?.carrier ?? carrier ?? null, trackingUrl: detected?.trackingUrl ?? null,
  });
  const sent = await sendTransactionalEmail({
    to: order.customer_email, subject: `Your La Costa Gourmet order #${orderNumber} has shipped`,
    html: template.html, text: template.text, idempotencyKey: `whole-order-shipped/${order.id}`,
    tags: [{ name: 'type', value: 'order_shipped' }],
  });
  return { kind: 'shipped', emailOk: sent.ok };
}
