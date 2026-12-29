import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { start, type Running } from '../server/main.ts';

export const uid = () => randomUUID();
export async function shopServer(x: { setup?: any; port?: number; dir?: string } = {}) {
  const dir = x.dir ?? mkdtempSync(join(tmpdir(), 'pos-'));
  const run = await start({ dir, web: join(import.meta.dirname, '../dist/web'), port: x.port ?? 0, host: '127.0.0.1', quiet: true });
  const c = client(run);
  if (x.setup !== null && !x.dir) {
    await c.post('/api/setup', { shop: 'Test Mart', country: 'KE', currency: 'KES', decimals: 2, locale: 'en-KE', language: 'en', owner: 'Amina', pin: '1234', ...x.setup });
    await c.login(1, '1234');
  }
  return { ...c, run, dir, app: run.service.app, stop: async (keep = false) => { await run.close(); if (!keep) rmSync(dir, { recursive: true, force: true }); } };
}
export function client(run: Pick<Running, 'url'>) {
  let cookie = '';
  const call = async (method: string, path: string, body?: any): Promise<{ status: number; data: any; headers: Headers }> => {
    const raw = typeof body === 'string';
    const r = await fetch(run.url + path, { method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}) }, body: raw ? body : body === undefined ? undefined : JSON.stringify(body) });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await r.text();
    return { status: r.status, headers: r.headers, data: r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  };
  const ok = async (method: string, path: string, body?: any) => { const r = await call(method, path, body); if (r.status !== 200) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  return { call, get: (p: string) => ok('GET', p), post: (p: string, b: any = {}) => ok('POST', p, b), put: (p: string, b: any) => ok('PUT', p, b), del: (p: string) => ok('DELETE', p), login: (id: number, pin: string) => ok('POST', '/api/login', { id, pin }) };
}
export type Shop = Awaited<ReturnType<typeof shopServer>>;
export async function addProduct(s: Shop, x: any = {}) { return s.post('/api/products', { name: 'Fresh milk 500ml', price: 6000, stock: 100_000, codes: [], ...x }); }
export async function sell(s: Pick<Shop, 'call'>, lines: any[], total: number, x: any = {}) {
  return s.call('POST', '/api/checkout', { uid: uid(), lines, total, payments: [{ method: 'cash', amount: total }], ...x });
}
export const until = async (fn: () => any, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Waited too long for: ' + fn); await new Promise((r) => setTimeout(r, 50)); } };

/** Sends everything that is due, and returns once it is done, whether this call or the app's own timer did it. */
export const sendDue = (s: Pick<Shop, 'run' | 'app'>) => until(async () => { await s.run.service.jobs.run(); return !s.app.db.get('SELECT 1 FROM job WHERE due<=?', s.app.now()); });

/** Stands in for KRA in tests only. Checks what we send the way the real unit does, and refuses gaps in invoice numbers. */
export async function fakeKra() {
  const log: { path: string; body: any; headers: any }[] = [], items = new Set<string>();
  const k = { log, items, down: false, dropReply: false, refuse: '' as string, last: 0, tellsLast: false, stockLast: 0, url: '', close: () => server.close(), sales: () => log.filter((l) => /saveTrnsSalesOsdc|saveSales/.test(l.path)).map((l) => l.body), stock: () => log.filter((l) => /insertStockIO|saveStockItems/.test(l.path)).map((l) => l.body) };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (k.down) return void req.socket.destroy();
    const body = JSON.parse(raw), path = req.url!, send = (resultCd: string, data: any = null, resultMsg = 'It is succeeded') => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ resultCd, resultMsg, resultDt: '20261228120000', data })); };
    log.push({ path, body, headers: req.headers });
    if (/selectInit/.test(path)) return send('000', { info: { tin: body.tin, taxprNm: 'TEST MART LTD', sdcId: 'KRACU0100000001', mrcNo: 'WIS01000150', cmcKey: 'secret-cmc-key', ...(k.tellsLast ? { lastSaleInvcNo: k.last } : {}) } });
    if (/saveItems?$/.test(path)) { items.add(body.itemCd); return send('000'); }
    if (/selectItem/.test(path)) return send('000', { itemClsList: [{ itemClsCd: '5013170000', itemClsNm: 'Milk', itemClsLvl: 4, taxTyCd: 'A', useYn: 'Y' }] });
    if (/saveTrnsSalesOsdc|saveSales/.test(path)) {
      if (k.refuse) { const m = k.refuse; k.refuse = ''; return send('910', null, m); }
      if (body.itemList.some((i: any) => !items.has(i.itemCd))) return send('910', null, 'Item is not registered');
      if (body.invcNo < k.last) return send('994', null, 'Overlapped data');
      if (body.invcNo !== k.last + 1 && body.invcNo !== k.last) return send('910', null, `Expected invoice ${k.last + 1}, got ${body.invcNo}`);
      if (k.dropReply) { k.dropReply = false; return void req.socket.destroy(); }
      k.last = body.invcNo;
      return send('000', /saveSales/.test(path) ? { rcptNo: k.last, totRcptNo: k.last, intrlData: 'GZGGIZLYTJSSD7YLYLGIIG6FCY', rcptSign: 'TQZMKL57AGBMSTPO', VSCURcptPbctDate: '20261228150405', sdcId: 'KRACU0400000009', mrcNo: 'W' }
        : { 'curRcptNo ': String(k.last), 'totRcptNo ': String(k.last), intrlData: 'EAHSAV6ECUUXSY6PCCJYAUP6MI', rcptSign: 'QUII27MATATSHFRB', sdcDateTime: '20261228150405' });
    }
    if (/insertStockIO|saveStockItems/.test(path) && body.sarNo <= k.stockLast) return send('994', null, 'Overlapped data');
    send('000');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  k.url = `http://127.0.0.1:${(server.address() as any).port}`;
  return k;
}
/** Sends the app's KRA traffic to the simulated server. Everything else goes out normally. */
export function useKra(s: Shop, kra: { url: string }) { s.app.fetch = ((u: any, o: any) => fetch(String(u).replace(/^https:\/\/etims-api(-sbx)?\.kra\.go\.ke\/etims-api/, kra.url), o)) as any; }
export async function etimsShop(kra: Awaited<ReturnType<typeof fakeKra>>, x: any = {}) {
  const s = await shopServer();
  useKra(s, kra);
  await s.put('/api/settings', { etims: { ...s.app.settings.etims, itemClass: '5013170000', offline: x.offline ?? 'stop', taxable: x.taxable ?? 'inclusive' } });
  await s.post('/api/etims/activate', { pin: 'P051234567X', branch: '00', serial: 'DVC-1', unit: x.unit ?? 'oscu', env: 'sandbox', vscuUrl: kra.url });
  await s.post('/api/etims/on', { on: true });
  await s.post('/api/shift/open', { float: 100000 });
  return s;
}

/** Stands in for Ojo Sentinels in tests only. It answers the way the real server does, checked against its own code. */
export async function fakeOjo(x: { stores?: number[] } = {}) {
  const log: { path: string; body: any; status: number }[] = [];
  const o = {
    log, key: 'dev-key-1', stores: x.stores ?? [1], down: false, page: false, plan: 'premium', slow: 0, locked: new Set<string>(), suspended: new Set<string>(), products: null as Set<string> | null, broken: 0, /** Answers that get lost on the way back. */ lose: 0, asked: 0, url: '', close: () => { server.closeAllConnections(); server.close(); },
    /** What Ojo kept: the calls it accepted, without the ones that only look for stores. */
    kept: () => log.filter((l) => l.status < 300 && l.body), sales: () => log.filter((l) => l.status < 300 && l.path === '/api/transactions').map((l) => l.body),
  };
  const known = new Map<string, [number, any]>();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    o.asked++;
    if (o.down) return void req.socket.destroy();
    if (o.page) { res.setHeader('Content-Type', 'text/html'); return void res.end('<h1>Sign in to the Wi-Fi</h1>'); }
    const body = raw ? JSON.parse(raw) : null, path = req.url!, send = (status: number, data: any) => { const key = body?.idempotency_key, again = known.get(key); if (again) [status, data] = again; else log.push({ path, body, status }); if (key && status < 300) known.set(key, [status, data]); if (body?.cashier && o.lose) { o.lose--; return void req.socket.destroy(); } res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
    if (req.headers['x-api-key'] !== o.key) return send(401, { detail: 'invalid or expired token' });
    if (path === '/api/auth/me') return send(200, { id: 7, username: 'device.till.ab12', full_name: 'Tills', role: 'device', store_id: null, business: 'main' });
    if (o.plan === 'basic' && path.startsWith('/api/revenue')) return send(402, { detail: 'Revenue Integrity is not part of the Basic plan.', feature: 'revenue' });
    if (!o.stores.includes(body.store_id)) return send(404, { detail: 'store not found' });
    if (o.broken) { o.broken--; return send(500, { detail: 'Internal Server Error' }); }
    if (path === '/api/transactions' && !['sale', 'refund', 'void', 'discount', 'cash_drop', 'payout'].includes(body.kind)) return send(422, { detail: 'kind must be one of [...]' });
    if (o.locked.has(body.register_id)) return send(423, { detail: `Register ${body.register_id} is locked.` });
    if (o.suspended.has(body.cashier)) return send(403, { detail: `${body.cashier} is suspended.` });
    if (o.slow) await new Promise((r) => setTimeout(r, o.slow));
    const id = log.length + 1, unknown = body.kind === 'sale' && o.products ? (body.items ?? []).filter((i: any) => !o.products!.has(i.sku)) : [];
    if (path === '/api/inventory/movements') return o.products && !o.products.has(body.sku) ? send(404, { detail: `product ${body.sku} not found` }) : send(201, { id });
    if (unknown.length) return send(202, { id, status: 'held', status_note: `Unregistered product(s): ${unknown.map((i: any) => i.sku).join(', ')}.` });
    send(201, { id, status: 'completed', status_note: '' });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  o.url = `http://127.0.0.1:${(server.address() as any).port}`;
  return o;
}
/** Sends whatever is waiting for Ojo Sentinels now, instead of at the next tick. */
export const ojoDue = (s: Pick<Shop, 'run' | 'app'>) => until(async () => { s.run.service.ojo.retryNow(); await s.run.service.ojo.flush(); return !s.app.db.get("SELECT 1 FROM ojo WHERE state='waiting'"); });
