import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { addProduct, fakeOjo, ojoDue, sell, shopServer, uid, until } from './helpers.ts';

type Ojo = Awaited<ReturnType<typeof fakeOjo>>;
async function connected(t: any, x: { stores?: number[]; goods?: boolean; float?: number } = {}) {
  const ojo = await fakeOjo(x), s = await shopServer(), now = { s };
  t.after(async () => { await now.s.stop(); ojo.close(); });
  /** Closes the app, does something to its files if asked, and opens it again. */
  const restart = async (between?: () => void) => { await now.s.stop(true); between?.(); now.s = await shopServer({ dir: s.dir }); await now.s.login(1, '1234'); return now.s; };
  await s.post('/api/ojo/connect', { url: ojo.url, key: ojo.key, store: x.stores?.at(-1) });
  if (x.goods) await s.put('/api/settings', { ojo: { goods: true } });
  await s.post('/api/shift/open', { float: x.float ?? 100_000 });
  return { ojo, s, restart };
}
const back = (s: any, saleUid: string, lines: any[], x: any = {}) => s.post('/api/refund', { uid: uid(), saleUid, lines, method: 'cash', reason: 'Changed mind', ...x });
const kinds = (o: Ojo) => o.kept().map((l) => l.path === '/api/transactions' ? l.body.kind : l.path.split('/').at(-1));

test('without Ojo Sentinels nothing is sent, kept or missing', async (t) => {
  const s = await shopServer(), p = await addProduct(s), out: string[] = []; t.after(() => s.stop());
  s.app.fetch = (async (u: any) => { out.push(String(u)); throw new TypeError('no'); }) as any;
  await s.post('/api/shift/open', { float: 0 });
  const sale = await sell(s, [{ productId: p.id, qty: 1000 }], 6000); assert.equal(sale.status, 200);
  await back(s, sale.data.uid, [{ n: 1, qty: 1000 }]); await s.post('/api/shift/close', { counted: 0 });
  await s.run.service.ojo.flush();
  assert.deepEqual(out, []); assert.equal(s.app.db.get('SELECT count(*) n FROM ojo')!.n, 0);
  assert.equal((await s.get('/api/status')).ojo.on, false);
  assert.equal((await s.call('POST', '/api/ojo/on', { on: true })).status, 409, 'it has to be connected first');
});
test('connecting checks the address, the key and the store, and keeps the key secret', async (t) => {
  const ojo = await fakeOjo(), s = await shopServer(); t.after(async () => { await s.stop(); ojo.close(); });
  const go = (x: any) => s.call('POST', '/api/ojo/connect', { url: ojo.url, key: ojo.key, ...x });
  assert.match((await go({ url: 'http://ojo.example.com' })).data.error, /https/); assert.match((await go({ key: '' })).data.error, /device key/);
  assert.match((await go({ key: 'wrong' })).data.error, /does not accept this key/);
  ojo.page = true; assert.match((await go({})).data.error, /no Ojo Sentinels at this address/); ojo.page = false;
  ojo.down = true; assert.match((await go({})).data.error, /not answering/); ojo.down = false;
  ojo.stores = []; assert.match((await go({})).data.error, /Add your store/); assert.equal(s.app.settings.ojo.on, false);
  ojo.stores = [2, 3]; assert.deepEqual((await go({})).data, { stores: [2, 3], store: 0 }); assert.equal(s.app.settings.ojo.on, false, 'the owner chooses');
  assert.equal((await go({ store: 3, url: `${ojo.url}/signin` })).data.store, 3); assert.equal(s.app.settings.ojo.on, true); assert.equal(s.app.settings.ojo.url, ojo.url);
  assert.ok(!JSON.stringify([await s.get('/api/boot'), await s.get('/api/ojo'), await s.get('/api/status')]).includes(ojo.key));
  assert.deepEqual(ojo.sales(), [], 'looking for stores records nothing');
  // The saved key never goes to a different address.
  const other = await fakeOjo(); t.after(() => other.close());
  assert.equal((await s.call('POST', '/api/ojo/connect', { url: other.url })).status, 400); assert.equal(other.asked, 0);
  await s.put('/api/settings', { ojo: { url: other.url, on: false, store: 9, goods: true } }); const { from, ...kept } = s.app.settings.ojo; assert.deepEqual(kept, { on: true, url: ojo.url, store: 3, goods: true }); assert.ok(from > 0);
});
test('a day at the till arrives in order, with who, where, how and why', async (t) => {
  const { ojo, s } = await connected(t), p = await addProduct(s);
  const c = await s.post('/api/customers', { name: 'Achieng', card: 'C-9' }), line = [{ productId: p.id, qty: 2000 }];
  const a = (await sell(s, line, 12000)).data;
  const b = (await sell(s, [{ ...line[0], disc: { kind: 'amt', value: 2000 } }], 10000, { customerId: c.id, payments: [{ method: 'mobile', amount: 10000, ref: 'TLQ7XK2M9A' }] })).data;
  await s.post('/api/shift/cash', { amount: -5000, reason: 'Taken to the bank' }); await s.post('/api/shift/cash', { amount: 3000, reason: 'More change' });
  await back(s, b.uid, [{ n: 1, qty: 1000 }], { restock: false }); await s.post('/api/shift/close', { counted: 105_000 });
  await ojoDue(s);
  assert.deepEqual(kinds(ojo), ['open', 'sale', 'sale', 'discount', 'cash_drop', 'refund', 'reconcile']);
  const [open, one, two, disc, drop, ref, count] = ojo.kept().map(({ body: { idempotency_key, ...body } }) => body), at = new Date(a.at).toISOString(), who = { store_id: 1, register_id: 'T1', cashier: 'Amina' };
  assert.deepEqual(open, { ...who, opening_float: 1000 });
  assert.deepEqual(one, { ...who, kind: 'sale', amount: 120, method: 'cash', receipt_no: 'T1-000001', payment_ref: '', occurred_at: at, items: [] });
  assert.equal(two.method, 'mobile_money', 'the name Ojo matches M-Pesa payments by'); assert.equal(two.payment_ref, 'TLQ7XK2M9A'); assert.equal(two.amount, 100);
  assert.deepEqual([disc.amount, disc.reference], [20, 'T1-000002']); assert.deepEqual([drop.amount, drop.method, drop.reason], [50, 'cash', 'Taken to the bank']);
  assert.deepEqual([ref.amount, ref.reference, ref.receipt_no, ref.reason, ref.goods_returned, ref.customer_ref, ref.method], [50, 'T1-000002', 'T1-000003', 'Changed mind', false, 'C-9', 'cash']);
  // Ojo works out: opening cash + cash sales - refunds - cash taken out. Cash put in counts as opening cash.
  assert.equal(count.opening_float + one.amount - drop.amount - ref.amount, count.counted); assert.ok(count.since <= at);
  assert.deepEqual(await s.get('/api/status').then((x: any) => x.ojo), { on: true, ok: true, waiting: 0, refused: 0 });
});
test('selling never waits for Ojo Sentinels, and what it missed arrives once', async (t) => {
  const { ojo, s: first, restart } = await connected(t); let s = first; const p = await addProduct(s), line = [{ productId: p.id, qty: 1000 }];
  await ojoDue(s); ojo.down = true;
  for (let i = 0; i < 3; i++) assert.equal((await sell(s, line, 6000)).status, 200);
  s.run.service.ojo.retryNow(); await s.run.service.ojo.flush();
  const st = await s.get('/api/ojo'); assert.equal(st.ok, false); assert.match(st.error, /not answering/); assert.equal(st.waiting, 3);
  s = await restart();
  // A Wi-Fi sign-in page answers "200 OK" to everything. It must not pass for Ojo.
  ojo.down = false; ojo.page = true; await s.run.service.ojo.flush(); assert.equal((await s.get('/api/ojo')).waiting, 3); ojo.page = false;
  await ojoDue(s); assert.deepEqual(ojo.sales().map((x) => x.receipt_no), ['T1-000001', 'T1-000002', 'T1-000003']);
});
test('closing the app while a sale is on its way does not send it twice', async (t) => {
  const { ojo, s: first, restart } = await connected(t), p = await addProduct(first); await ojoDue(first); ojo.slow = 400;
  await sell(first, [{ productId: p.id, qty: 1000 }], 6000, { payments: [{ method: 'card', amount: 2000 }, { method: 'cash', amount: 4000 }] }); const asked = ojo.asked; void first.run.service.ojo.flush(); await until(() => ojo.asked > asked);
  const s = await restart(); ojo.slow = 0; assert.equal(ojo.sales().length, 1); await ojoDue(s); assert.deepEqual(ojo.sales().map((x) => x.receipt_no), ['T1-000001', 'T1-000001-2']);
});
test('when the answer gets lost, the same thing is sent again under the same key and counts once', async (t) => {
  const { ojo, s } = await connected(t), p = await addProduct(s), line = [{ productId: p.id, qty: 1000 }]; await ojoDue(s);
  ojo.lose = 2; const asked = ojo.asked; await sell(s, line, 6000); await ojoDue(s);
  assert.equal(ojo.asked - asked, 3); assert.equal(ojo.sales().length, 1); assert.equal((await s.get('/api/ojo')).waiting, 0);
  // Two equal sales, and the two halves of one, are different things.
  await sell(s, line, 6000); const two = (await sell(s, line, 6000, { payments: [{ method: 'mobile', amount: 4000, ref: 'TLQ7XK2M9B' }, { method: 'cash', amount: 2000 }] })).data; await back(s, two.uid, [{ n: 1, qty: 1000 }]);
  await s.post('/api/shift/cash', { amount: -1000, reason: 'Bank' }); await s.post('/api/shift/close', { counted: 0 }); await ojoDue(s);
  const keys = ojo.kept().map((l) => l.body.idempotency_key); assert.deepEqual(kinds(ojo), ['open', 'sale', 'sale', 'sale', 'sale', 'refund', 'refund', 'cash_drop', 'reconcile']); assert.ok(keys.every((k) => typeof k === 'string' && k.length > 5 && k.length <= 80)); assert.equal(new Set(keys).size, keys.length);
});
test('a sale paid two ways is two amounts, and a refund goes back against each', async (t) => {
  const { ojo, s } = await connected(t, { goods: true }), p = await addProduct(s, { sku: 'MILK' });
  const sale = (await sell(s, [{ productId: p.id, qty: 4000 }], 24000, { payments: [{ method: 'mobile', amount: 10000, ref: 'ABC123' }, { method: 'cash', amount: 14000 }] })).data;
  await back(s, sale.uid, [{ n: 1, qty: 1000 }]); await back(s, sale.uid, [{ n: 1, qty: 3000 }]); await ojoDue(s);
  const [m, c, r1, r2, r3] = ojo.sales();
  assert.deepEqual([m.method, m.amount, m.receipt_no, m.payment_ref], ['mobile_money', 100, 'T1-000001', 'ABC123']); assert.deepEqual([c.method, c.amount, c.receipt_no, c.payment_ref], ['cash', 140, 'T1-000001-2', '']);
  // The goods are counted once. The second amount names them without moving any, so refunds against it can be checked.
  assert.deepEqual(m.items, [{ sku: 'MILK', name: 'Fresh milk 500ml', quantity: 4, price: 60 }]); assert.deepEqual(c.items, [{ sku: 'MILK', name: 'Fresh milk 500ml', quantity: 0, price: 60 }]); assert.equal(c.items_presented, 0); assert.equal('items_presented' in m, false);
  assert.deepEqual([r1, r2, r3].map((r) => [r.amount, r.reference, r.receipt_no, r.items[0].quantity]), [[60, 'T1-000001', 'T1-000002', 1], [40, 'T1-000001', 'T1-000003', 3], [140, 'T1-000001-2', 'T1-000003-2', 0]]);
});
test('what Ojo Sentinels refuses is set aside, shown, and can be sent again', async (t) => {
  const { ojo, s } = await connected(t), p = await addProduct(s), line = [{ productId: p.id, qty: 1000 }]; await ojoDue(s);
  ojo.locked.add('T1'); await sell(s, line, 6000); await ojoDue(s); ojo.locked.clear(); await sell(s, line, 6000); await ojoDue(s);
  assert.deepEqual(ojo.sales().map((x) => x.receipt_no), ['T1-000002'], 'the next sale is not held up');
  const st = await s.get('/api/ojo'); assert.equal(st.refused, 1); assert.deepEqual([st.notes[0].what, st.notes[0].refused], ['T1-000001', true]); assert.match(st.notes[0].error, /locked/);
  await s.post('/api/ojo/again'); await ojoDue(s); assert.equal(ojo.sales().length, 2); assert.equal((await s.get('/api/ojo')).notes.length, 0);
  ojo.suspended.add('Amina'); await sell(s, line, 6000); await ojoDue(s); await s.post('/api/ojo/clear'); assert.deepEqual((await s.get('/api/ojo')).notes, []); ojo.suspended.clear();
  // An error on Ojo's side is tried a few times, then set aside so that it cannot hold up the rest.
  ojo.broken = 5; await sell(s, line, 6000); await sell(s, line, 6000); await ojoDue(s); assert.equal((await s.get('/api/ojo')).refused, 1); assert.equal(ojo.sales().at(-1).receipt_no, 'T1-000005');
  // A key that was turned off, or a store that is gone, stops everything until it is put right. Nothing is lost.
  ojo.key = 'dev-key-2'; await sell(s, line, 6000); s.run.service.ojo.retryNow(); await s.run.service.ojo.flush(); assert.match((await s.get('/api/ojo')).error, /no longer accepts/);
  await s.post('/api/ojo/connect', { url: ojo.url, key: ojo.key }); await ojoDue(s); assert.equal(ojo.sales().at(-1).receipt_no, 'T1-000006');
});
test('the smallest Ojo plan has no till log, and sales still arrive', async (t) => {
  const { ojo, s } = await connected(t), p = await addProduct(s); ojo.plan = 'basic';
  await sell(s, [{ productId: p.id, qty: 1000 }], 6000); await s.post('/api/shift/close', { counted: 106_000 }); await ojoDue(s);
  assert.deepEqual(kinds(ojo), ['sale', 'reconcile']); assert.equal((await s.get('/api/ojo')).notes.length, 0);
});
test('goods and deliveries are sent only when the owner says so', async (t) => {
  const { ojo, s } = await connected(t), milk = await addProduct(s, { sku: 'MILK', codes: ['6161100600012'] }), kale = await addProduct(s, { name: 'Kale', price: 12000, weighed: true, unit: 'kg', codes: ['4011'] });
  await s.post('/api/stock/receive', { lines: [{ productId: milk.id, qty: 24000 }] }); await sell(s, [{ productId: milk.id, qty: 1000 }], 6000); await ojoDue(s);
  assert.deepEqual(kinds(ojo), ['open', 'sale']); assert.deepEqual(ojo.sales()[0].items, []);
  await s.put('/api/settings', { ojo: { goods: true } }); ojo.products = new Set(['MILK', '4011']);
  await s.post('/api/stock/receive', { supplier: 'Brookside', lines: [{ productId: milk.id, qty: 24000 }] }); await s.post('/api/stock/adjust', { productId: milk.id, qty: 2000, kind: 'damage', note: 'Dropped' });
  await s.post('/api/stock/receive', { lines: [{ productId: kale.id, qty: 12345 }] });
  await sell(s, [{ productId: milk.id, qty: 2000, disc: { kind: 'pct', value: 50 } }, { productId: kale.id, qty: 350 }], 10200); await ojoDue(s);
  const [inn, out, veg] = ojo.log.filter((l) => l.path === '/api/inventory/movements').map((l) => l.body);
  assert.deepEqual([inn.sku, inn.kind, inn.quantity], ['MILK', 'receipt', 24]); assert.match(inn.reference, /Brookside, Amina/); assert.deepEqual([out.kind, out.quantity], ['adjustment', -2]); assert.match(out.reference, /damage: Dropped, Amina/); assert.deepEqual([veg.sku, veg.barcode, veg.quantity], ['4011', '4011', 12.345]);
  assert.deepEqual(ojo.sales().at(-2).items, [{ sku: 'MILK', barcode: '6161100600012', name: 'Fresh milk 500ml', quantity: 2, price: 30 }, { sku: '4011', barcode: '4011', name: 'Kale', quantity: 0.35, price: 120 }]);
  ojo.products = new Set(['MILK']); await sell(s, [{ productId: kale.id, qty: 350 }], 4200); await ojoDue(s);
  // Ojo holds a sale with a product it does not know. That is shown, and is not a failure.
  const st = await s.get('/api/ojo'); assert.equal(st.refused, 0); assert.match(st.notes[0].error, /Unregistered product\(s\): 4011/); assert.equal(st.notes[0].refused, false);
});
test('nothing from before it was switched on is sent, except a sale that is refunded later', async (t) => {
  const { ojo, s } = await connected(t), p = await addProduct(s), line = [{ productId: p.id, qty: 1000 }]; await ojoDue(s);
  await s.post('/api/ojo/on', { on: false }); const quiet = ojo.asked; const old = (await sell(s, line, 6000)).data; await sell(s, line, 6000); await s.run.service.ojo.flush(); assert.equal(ojo.asked, quiet);
  await new Promise((r) => setTimeout(r, 5)); await s.post('/api/ojo/on', { on: true }); await sell(s, line, 6000); await ojoDue(s); assert.deepEqual(ojo.sales().map((x) => x.receipt_no), ['T1-000003']);
  await back(s, old.uid, [{ n: 1, qty: 1000 }]); await s.post('/api/shift/close', { counted: 0 }); await ojoDue(s);
  assert.deepEqual(ojo.sales().slice(1).map((x) => [x.kind, x.receipt_no]), [['sale', 'T1-000001'], ['refund', 'T1-000004']]); assert.equal(kinds(ojo).includes('reconcile'), false, 'Ojo missed part of that shift, so its cash-up would look wrong');
});
test('a till that was cut off reports through the shop computer, each cash-up after its own sales', async (t) => {
  const { ojo, s } = await connected(t), p = await addProduct(s), line = [{ productId: p.id, qty: 1000 }], till = await shopServer({ setup: null }); t.after(() => till.stop());
  await till.post('/api/join', { url: s.run.url, code: (await s.post('/api/tills/code')).code, name: 'Express' }); await till.login(1, '1234'); await ojoDue(s);
  const real = till.app.fetch; till.app.fetch = (async () => { throw new TypeError('cut off'); }) as any;
  let now = Date.now(); till.app.now = () => (now += 1000);
  // Two shifts in one outage, more than one batch of sales.
  for (const n of [30, 60]) { await till.post('/api/shift/open', { float: 0 }); for (let i = 0; i < n; i++) await sell(till, line, 6000); await till.post('/api/shift/cash', { amount: -1000, reason: 'Float' }); await till.post('/api/shift/close', { counted: n * 6000 - 1000 }); }
  assert.equal(till.app.db.get('SELECT count(*) n FROM ojo')!.n, 0, 'only the shop computer reports'); till.app.fetch = real;
  await until(() => s.app.db.get("SELECT count(*) n FROM shift WHERE till='T2' AND closed IS NOT NULL")!.n === 2, 20_000); await ojoDue(s);
  const mine = ojo.kept().filter((l) => l.body.register_id === 'T2').map((l) => l.body), closes = mine.flatMap((b, i) => ('counted' in b ? [i] : [])); assert.equal(closes.length, 2);
  let from = 0; for (const [k, i] of closes.entries()) { const own = mine.slice(from, i); from = i + 1; const sum = (x: string) => own.filter((b) => b.kind === x).reduce((a, b) => a + b.amount, 0); assert.equal(own.filter((b) => b.kind === 'sale').length, [30, 60][k]); assert.equal(sum('sale') - sum('cash_drop'), mine[i].counted); }
});
test('an earlier version is upgraded, and going back to a backup sends nothing twice', async (t) => {
  const { ojo, s: first, restart } = await connected(t); let s = first; const p = await addProduct(s), line = [{ productId: p.id, qty: 1000 }];
  await ojoDue(s); await sell(s, line, 6000); ojo.down = true; const name = (await s.post('/api/backups')).files[0].name; ojo.down = false; await ojoDue(s); assert.equal(ojo.sales().length, 1);
  await s.post('/api/backups/restore', { name }); s = await restart(); assert.equal((await s.get('/api/sales')).length, 1); await ojoDue(s); assert.equal(ojo.sales().length, 1);
  s = await restart(() => { const db = new DatabaseSync(join(s.dir, 'pos.db')); db.exec('DROP TABLE ojo; PRAGMA user_version=1'); db.close(); });
  await sell(s, line, 6000); await ojoDue(s); assert.equal(ojo.sales().length, 2);
});
