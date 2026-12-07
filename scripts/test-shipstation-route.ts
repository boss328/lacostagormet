import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import * as protocol from '../src/lib/shipping/shipstation-store';
import { readAllRows } from '../src/lib/admin/read-all-rows';
import { renderOrderShipped } from '../src/lib/email/templates/order-shipped';
import { detectCarrier } from '../src/lib/email/carrier';
const require = createRequire(import.meta.url);
function execute(file: string, modules: Record<string, unknown>): any {
  const compiled = ts.transpileModule(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)((name: string) => {
    if (!(name in modules)) throw new Error(`Unmocked boundary: ${name}`);
    return modules[name];
  }, module, module.exports);
  return module.exports;
}
function harness(count = 1) {
  const address = { first_name: 'Fixture', last_name: 'Buyer', address1: 'Fixture', city: 'Fixture', state: 'CA', zip: '00000' };
  const orders = Array.from({ length: count }, (_, i) => ({ id: String(i).padStart(4, '0'), order_number: `ORDER-${i}`, status: 'paid', fulfillment_status: 'unfulfilled', customer_email: 'fixture@example.test', total: 12.5, tax: 1, shipping_cost: 2, shipping_address: address, billing_address: address, business_name: 'A & B', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-06T12:00:00.000Z' }));
  const state = { orders, local_shipments: [] as any[], vendor_orders: [] as any[], order_items: orders.flatMap(o => [1, 2].map(i => ({ order_id: o.id, product_sku: `SKU-${i}`, product_name: 'Coffee ]]>&<>', quantity: i, unit_price: 2.5 }))), preview: false, rpcError: '', readError: false, emails: [] as any[], writes: 0, calls: 0, env: { SHIPSTATION_STORE_USERNAME: 'fixture-user', SHIPSTATION_STORE_PASSWORD: 'fixture-pass' } as Record<string, string | undefined> };
  const db = {
    from(table: string) {
      state.calls++;
      const filters: Array<(row: any) => boolean> = [];
      const sorts: string[] = [];
      let from = 0, to = Infinity, single = false;
      const builder: any = {
        select: () => builder,
        eq: (key: string, value: unknown) => { filters.push(r => r[key] === value); return builder; },
        neq: (key: string, value: unknown) => { filters.push(r => r[key] !== value); return builder; },
        not: (key: string, op: string, value: string) => { assert.equal(op, 'in'); filters.push(r => !value.slice(1, -1).split(',').includes(r[key])); return builder; },
        in: (key: string, values: unknown[]) => { filters.push(r => values.includes(r[key])); return builder; },
        gte: (key: string, value: string) => { assert.equal(key, 'updated_at'); filters.push(r => r[key] >= value); return builder; },
        lte: (key: string, value: string) => { assert.equal(key, 'updated_at'); filters.push(r => r[key] <= value); return builder; },
        order: (key: string) => { sorts.push(key); return builder; },
        range: (a: number, b: number) => { from = a; to = b; return builder; },
        maybeSingle: () => { single = true; return builder; },
        then: (resolve: (result: unknown) => void) => {
          const rows = (state[table as 'orders'] as any[]).filter(row => filters.every(f => f(row))).sort((a, b) => {
            for (const key of sorts) { const comparison = String(a[key]).localeCompare(String(b[key])); if (comparison) return comparison; } return 0;
          }).slice(from, to + 1);
          resolve({ data: single ? rows[0] ?? null : rows, error: state.readError ? { message: 'internal fixture failure' } : null });
        },
      };
      return builder;
    },
    async rpc(name: string, args: any) {
      assert.equal(name, 'shipping_mark_order_manual');
      if (state.rpcError) return { data: null, error: { code: state.rpcError, message: 'private database message' } };
      const order = state.orders.find(o => o.id === args.p_order_id)!;
      if (order.fulfillment_status === 'shipped') return { data: false, error: null };
      order.fulfillment_status = 'shipped'; state.writes++;
      return { data: true, error: null };
    },
  };
  const modules: Record<string, unknown> = {
    'server-only': {}, 'next/server': require('next/server'),
    '@/lib/supabase/admin': { createAdminClient: () => db },
    '@/lib/admin/read-all-rows': { readAllRows },
    '@/lib/preview-mode': { isReadOnlyPreview: () => state.preview },
    '@/lib/shipping/shipstation-store': { ...protocol, authenticateStore: (headers: Headers, query: URLSearchParams) => protocol.authenticateStore(headers, query, state.env) },
    '@/lib/email/send': { sendTransactionalEmail: async (email: any) => { state.emails.push(email); return { ok: true }; } },
    '@/lib/email/templates/order-shipped': { renderOrderShipped }, '@/lib/email/carrier': { detectCarrier },
    '@/lib/admin/shipping-access': { shippingWriteError: async () => null },
  };
  modules['@/lib/shipping/mark-order-shipped'] = execute('src/lib/shipping/mark-order-shipped.ts', modules);
  const route = execute('src/app/api/shipstation/route.ts', modules);
  const admin = execute('src/app/api/admin/orders/[orderNumber]/ship/route.ts', modules);
  async function request(method = 'GET', query = 'action=export', options: { auth?: string; body?: string; type?: string } = {}) {
    const headers: Record<string, string> = {};
    if (options.auth !== 'none') headers.authorization = `Basic ${Buffer.from(options.auth ?? 'fixture-user:fixture-pass').toString('base64')}`;
    if (options.type) headers['content-type'] = options.type;
    const response: Response = await route[method](new Request(`https://example.test/api/shipstation?${query}`, { method, headers, body: options.body }));
    const body = await response.clone().text();
    for (const secret of ['fixture-user', 'fixture-pass', 'private database message']) assert.ok(!body.includes(secret));
    return response;
  }
  return { state, request, admin };
}
const notification = 'action=shipnotify&order_number=ORDER-0&carrier=FixtureCarrier&service=Ground&tracking_number=TRACK123';
test('export XML shape, all items, escaping, money and dates', async () => {
  const h = harness(); const response = await h.request();
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'text/xml; charset=utf-8');
  const xml = await response.text(); assert.equal(XMLValidator.validate(xml), true);
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
  const order = new XMLParser({ parseTagValue: false }).parse(xml).Orders.Order;
  assert.equal(order.OrderID, '0000'); assert.equal(order.OrderNumber, 'ORDER-0'); assert.equal(order.OrderStatus, 'paid');
  assert.equal(order.OrderDate, '12/01/2026 00:00'); assert.equal(order.LastModified, '12/06/2026 12:00');
  assert.equal(order.OrderTotal, '12.50'); assert.equal(order.TaxAmount, '1.00'); assert.equal(order.ShippingAmount, '2.00');
  assert.equal(order.CustomerCode, 'fixture@example.test'); assert.equal(order.Customer.CustomerCode, order.CustomerCode);
  assert.equal(order.Customer.ShipTo.Country, 'US'); assert.equal(order.Customer.BillTo.Company, 'A & B');
  assert.equal(order.Items.Item.length, 2); assert.equal(order.Items.Item[0].Name, 'Coffee ]]>&<>'); assert.equal(order.Items.Item[0].UnitPrice, '2.50');
});
test('filters statuses and active local/supplier work before paging', async () => {
  const h = harness(56);
  h.state.orders[0].status = 'pending'; h.state.orders[1].fulfillment_status = 'shipped'; h.state.orders[2].fulfillment_status = 'delivered';
  h.state.local_shipments.push({ order_id: '0003', status: 'draft' }, { order_id: '0005', status: 'cancelled' });
  h.state.vendor_orders.push({ order_id: '0004', status: 'shipped' });
  const xml = await (await h.request()).text(); assert.match(xml, /pages="2"/); assert.equal((xml.match(/<Order>/g) ?? []).length, 50);
  for (let i = 0; i < 5; i++) assert.ok(!xml.includes(`<![CDATA[ORDER-${i}]]>`));
  assert.ok(xml.includes('<![CDATA[ORDER-5]]>'));
  const second = await (await h.request('GET', 'action=export&page=2')).text(); assert.match(second, /ORDER-55/); assert.equal((second.match(/<Order>/g) ?? []).length, 1);
  assert.match(await (await h.request('GET', 'action=export&page=3')).text(), /<Orders pages="2"\/>/);
});
test('inclusive updated_at bounds, invalid dates and pages', async () => {
  const h = harness();
  for (const bounds of ['start_date=12%2F06%2F2026%2012%3A00&end_date=12%2F06%2F2026%2012%3A00', 'start_date=2026-12-06T12:00:00Z']) assert.match(await (await h.request('GET', `action=export&${bounds}`)).text(), /<Order>/);
  assert.match(await (await h.request('GET', 'action=export&end_date=2026-12-01T00:00:00Z')).text(), /<Orders pages="1"\/>/);
  for (const query of ['start_date=bad', 'page=0', 'start_date=2026-12-07T00:00:00Z&end_date=2026-12-01T00:00:00Z']) assert.equal((await h.request('GET', `action=export&${query}`)).status, 400);
});
test('auth precedes actions and storage for both methods and fails closed', async () => {
  for (const method of ['GET', 'POST']) {
    for (const auth of ['none', 'wrong:fixture-pass', 'fixture-user:wrong']) {
      const h = harness(); const response = await h.request(method, 'action=unknown', { auth });
      assert.equal(response.status, 401); assert.equal(response.headers.get('www-authenticate'), 'Basic'); assert.equal(h.state.calls, 0);
    }
    const h = harness(); h.state.env = {}; assert.equal((await h.request(method)).status, 503); assert.equal(h.state.calls, 0);
    assert.equal((await harness().request(method, '')).status, 400);
  }
});
test('shipnotify changes once, emails once, and accepts form fallback', async () => {
  const h = harness(); const response = await h.request('POST', notification);
  assert.equal(response.status, 200); assert.equal(await response.text(), 'OK');
  assert.equal(h.state.writes, 1); assert.equal(h.state.emails.length, 1); assert.equal(h.state.emails[0].idempotencyKey, 'whole-order-shipped/0000');
  assert.match(h.state.emails[0].text, /FixtureCarrier/);
  assert.equal((await h.request('POST', notification.replace('TRACK123', 'DIFFERENT'))).status, 200); assert.equal(h.state.emails.length, 1);
  const form = harness(); assert.equal((await form.request('POST', 'action=shipnotify', { body: notification, type: 'application/x-www-form-urlencoded' })).status, 200);
  assert.equal(form.state.writes, 1);
});
test('shipnotify accepts empty or omitted carrier and service with XML body and emails once', async () => {
  for (const optional of ['&carrier=&service=', '&carrier=%20%20&service=%20%20', '']) {
    const h = harness();
    const query = `action=shipnotify&order_number=ORDER-0&tracking_number=123456789012${optional}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await h.request('POST', query, { body: '<ShipNotice />', type: 'text/xml' });
      assert.equal(response.status, 200); assert.equal(await response.text(), 'OK');
    }
    assert.equal(h.state.orders[0].fulfillment_status, 'shipped');
    assert.equal(h.state.writes, 1); assert.equal(h.state.emails.length, 1);
    assert.match(h.state.emails[0].text, /FedEx/);
  }
});
test('shipnotify safe errors, body cap, XML ignored, preview and read failures', async () => {
  assert.equal((await harness().request('POST', notification.replace('ORDER-0', 'UNKNOWN'))).status, 404);
  for (const query of [
    notification.replace('TRACK123', '!'), 'action=shipnotify',
    notification.replace('&order_number=ORDER-0', ''),
    notification.replace('ORDER-0', '%20'), notification.replace('ORDER-0', 'x'.repeat(201)),
    notification.replace('FixtureCarrier', 'x'.repeat(201)), notification.replace('Ground', 'x'.repeat(201)),
  ]) {
    const h = harness();
    assert.equal((await h.request('POST', query)).status, 400);
    assert.equal(h.state.calls, 0); assert.equal(h.state.writes, 0); assert.equal(h.state.emails.length, 0);
  }
  assert.equal((await harness().request('POST', 'action=shipnotify', { body: notification, type: 'text/xml' })).status, 400);
  assert.equal((await harness().request('POST', notification, { body: 'x'.repeat(31000), type: 'application/x-www-form-urlencoded' })).status, 400);
  for (const [code, status] of [['P0001', 409], ['OTHER', 500]] as const) { const h = harness(); h.state.rpcError = code; assert.equal((await h.request('POST', notification)).status, status); assert.equal(h.state.emails.length, 0); }
  const h = harness(); h.state.preview = true; assert.equal((await h.request('POST', notification)).status, 409); assert.equal(h.state.calls, 0); assert.equal((await h.request()).status, 200);
  h.state.readError = true; assert.equal((await h.request()).status, 500);
  h.state.preview = false; assert.equal((await h.request('POST', notification)).status, 500);
});
test('admin response compatibility and double marking through shared helper', async () => {
  const h = harness();
  const adminRequest = (tracking: string) => h.admin.POST(new Request('https://example.test', { method: 'POST', body: JSON.stringify({ tracking_number: tracking }) }), { params: { orderNumber: 'ORDER-0' } });
  assert.equal((await adminRequest('!')).status, 400);
  h.state.rpcError = 'P0001'; const conflict = await adminRequest('TRACK123'); assert.equal(conflict.status, 400); assert.deepEqual(await conflict.json(), { errorMessage: 'private database message' });
  h.state.rpcError = ''; assert.deepEqual(await (await adminRequest('TRACK123')).json(), { success: true });
  assert.equal((await h.request('POST', notification)).status, 200); assert.equal(h.state.emails.length, 1);
});
