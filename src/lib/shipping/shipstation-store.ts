import { createHash, timingSafeEqual } from 'node:crypto';

export function authenticateStore(headers: Headers, query: URLSearchParams, env: Record<string, string | undefined> = process.env): 200 | 401 | 503 {
  const user = env.SHIPSTATION_STORE_USERNAME;
  const pass = env.SHIPSTATION_STORE_PASSWORD;
  if (!user?.trim() || !pass?.trim()) return 503;
  let suppliedUser = headers.get('SS-UserName') ?? query.get('SS-UserName') ?? '';
  let suppliedPass = headers.get('SS-Password') ?? query.get('SS-Password') ?? '';
  const basic = headers.get('authorization');
  if (basic && /^Basic\s/i.test(basic)) {
    const decoded = Buffer.from(basic.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    suppliedUser = colon < 0 ? '' : decoded.slice(0, colon);
    suppliedPass = colon < 0 ? '' : decoded.slice(colon + 1);
  }
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const userOk = timingSafeEqual(digest(user), digest(suppliedUser));
  const passOk = timingSafeEqual(digest(pass), digest(suppliedPass));
  return userOk && passOk ? 200 : 401;
}

export function cdata(value: unknown): string {
  const clean = String(value ?? '').replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
  return `<![CDATA[${clean.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;
}
export function formatDate(value: string | Date): string {
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}/${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}
export function parseDate(value: string | null): string | undefined {
  if (value === null || value === '') return undefined;
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/.exec(value);
  let date: Date;
  if (match) {
    const [, month, day, year, hour, minute] = match;
    date = new Date(`${year}-${month}-${day}T${hour}:${minute}:00Z`);
    if (!Number.isFinite(date.getTime()) || formatDate(date) !== value) throw new Error('Invalid date');
  } else {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error('Invalid date');
    date = new Date(value);
    const day = Number(value.slice(8, 10));
    const month = Number(value.slice(5, 7));
    const year = Number(value.slice(0, 4));
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) throw new Error('Invalid date');
  }
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid date');
  return date.toISOString();
}
export function statusMap(status: string, fulfillment: string): string {
  if (['cancelled', 'refunded'].includes(status)) return 'cancelled';
  if (['shipped', 'delivered'].includes(fulfillment)) return 'shipped';
  if (status === 'paid') return 'paid';
  return status === 'payment_held' ? 'on_hold' : 'unpaid';
}
export function pagination(total: number, value: string | null) {
  const page = value === null ? 1 : Number(value);
  if ((value !== null && !/^[1-9]\d*$/.test(value)) || !Number.isSafeInteger(page)) throw new Error('Invalid page');
  return { page, pages: Math.max(1, Math.ceil(total / 50)), offset: (page - 1) * 50 };
}
type Address = Partial<Record<'first_name' | 'last_name' | 'address1' | 'address2' | 'city' | 'state' | 'zip' | 'country' | 'phone', string>>;
export type StoreOrder = {
  id: string; order_number: string; customer_email: string; status: string; fulfillment_status: string;
  total: number; tax: number; shipping_cost: number; shipping_address: Address | null; billing_address: Address | null;
  business_name: string | null; created_at: string; updated_at: string;
};
export type StoreItem = { order_id: string; product_sku: string; product_name: string; quantity: number; unit_price: number };
const tag = (name: string, value: unknown) => `<${name}>${cdata(value)}</${name}>`;
function addressXml(address: Address | null, company: string | null) {
  const a = address ?? {};
  return tag('Name', [a.first_name, a.last_name].filter(Boolean).join(' ')) + tag('Company', company) +
    tag('Address1', a.address1) + tag('Address2', a.address2) + tag('City', a.city) + tag('State', a.state) +
    tag('PostalCode', a.zip) + tag('Country', a.country || 'US') + tag('Phone', a.phone);
}
export function ordersXml(orders: StoreOrder[], items: StoreItem[], pages: number) {
  return '<?xml version="1.0" encoding="utf-8"?>' + (orders.length ? `<Orders pages="${pages}">` + orders.map(o =>
    '<Order>' + tag('OrderID', o.id) + tag('OrderNumber', o.order_number) + tag('OrderDate', formatDate(o.created_at)) +
    tag('OrderStatus', statusMap(o.status, o.fulfillment_status)) + tag('LastModified', formatDate(o.updated_at)) +
    tag('ShippingMethod', '') + tag('OrderTotal', Number(o.total).toFixed(2)) + tag('TaxAmount', Number(o.tax).toFixed(2)) +
    tag('ShippingAmount', Number(o.shipping_cost).toFixed(2)) + tag('CustomerCode', o.customer_email) +
    '<Customer>' + tag('CustomerCode', o.customer_email) + '<BillTo>' + addressXml(o.billing_address ?? o.shipping_address, o.business_name) +
    '</BillTo><ShipTo>' + addressXml(o.shipping_address, o.business_name) + '</ShipTo></Customer><Items>' +
    items.filter(i => i.order_id === o.id).map(i => '<Item>' + tag('SKU', i.product_sku) + tag('Name', i.product_name) +
      tag('Quantity', i.quantity) + tag('UnitPrice', Number(i.unit_price).toFixed(2)) + '</Item>').join('') + '</Items></Order>'
  ).join('') + '</Orders>' : `<Orders pages="${pages}"/>`);
}
