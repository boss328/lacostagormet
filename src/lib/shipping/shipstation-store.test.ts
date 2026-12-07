import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticateStore, cdata, formatDate, parseDate, statusMap, pagination } from './shipstation-store';

test('CDATA preserves text, splits terminators and removes invalid XML characters', () => {
  assert.equal(cdata('a]]>&<>\x00\x01\uD800\u{1F600}\t\n'), '<![CDATA[a]]]]><![CDATA[>&<>\u{1F600}\t\n]]>');
  assert.equal(cdata(null), '<![CDATA[]]>');
});
test('dates use UTC and strict calendar validation', () => {
  assert.equal(formatDate('2026-12-06T13:04:59Z'), '12/06/2026 13:04');
  assert.equal(parseDate('12/06/2026 13:04'), '2026-12-06T13:04:00.000Z');
  assert.equal(parseDate('2026-12-06T13:04:00-02:00'), '2026-12-06T15:04:00.000Z');
  assert.equal(parseDate(null), undefined);
  for (const input of ['bad', '02/30/2026 00:00', '12/06/2026 24:00', '2026-02-30T00:00:00Z']) assert.throws(() => parseDate(input));
});
test('status mapping', () => {
  for (const [status, fulfillment, expected] of [['paid', 'unfulfilled', 'paid'], ['paid', 'shipped', 'shipped'], ['paid', 'delivered', 'shipped'], ['cancelled', 'unfulfilled', 'cancelled'], ['refunded', 'unfulfilled', 'cancelled'], ['payment_held', 'unfulfilled', 'on_hold'], ['pending', 'unfulfilled', 'unpaid']]) assert.equal(statusMap(status, fulfillment), expected);
});
test('pagination includes empty and out of range pages', () => {
  assert.deepEqual(pagination(0, null), { page: 1, pages: 1, offset: 0 });
  assert.deepEqual(pagination(51, '2'), { page: 2, pages: 2, offset: 50 });
  assert.equal(pagination(50, '3').pages, 1);
  for (const page of ['0', '-1', '1.5', '', 'abc', '9007199254740992']) assert.throws(() => pagination(1, page));
});
test('authentication accepts all transports and fails closed without throwing on lengths', () => {
  const env = { SHIPSTATION_STORE_USERNAME: 'fixture-user', SHIPSTATION_STORE_PASSWORD: 'fixture-pass' };
  const query = new URLSearchParams();
  assert.equal(authenticateStore(new Headers({ authorization: `Basic ${Buffer.from('fixture-user:fixture-pass').toString('base64')}` }), query, env), 200);
  assert.equal(authenticateStore(new Headers({ 'SS-UserName': 'fixture-user', 'SS-Password': 'fixture-pass' }), query, env), 200);
  assert.equal(authenticateStore(new Headers(), new URLSearchParams({ 'SS-UserName': 'fixture-user', 'SS-Password': 'fixture-pass' }), env), 200);
  for (const [user, pass] of [['x', 'fixture-pass'], ['fixture-user', 'x'], ['', ''], ['fixture-user', 'x'.repeat(10000)]]) assert.equal(authenticateStore(new Headers({ 'SS-UserName': user, 'SS-Password': pass }), query, env), 401);
  for (const closed of [{}, { ...env, SHIPSTATION_STORE_USERNAME: ' ' }, { ...env, SHIPSTATION_STORE_PASSWORD: '' }]) assert.equal(authenticateStore(new Headers(), query, closed), 503);
});
