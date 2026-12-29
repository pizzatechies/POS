import type { Row } from './db.ts';
import { type App, fail } from './app.ts';
import { getSale } from './sales.ts';

interface Call { path: string; body: Row; /** Part of a bigger Ojo plan. Skipped when the shop's plan does not have it. */ extra?: boolean }
/** Nothing can be sent for now. Everything stays in the queue. */
class Wait extends Error {}
/** Ojo Sentinels will never take this one. It is set aside for the owner to see. */
class Refused extends Error {}

const METHOD: Record<string, string> = { cash: 'cash', mobile: 'mobile_money', card: 'card' };
const SALES = '/api/transactions', STOCK = '/api/inventory/movements';
const cut = (s: unknown, n: number) => String(s ?? '').slice(0, n);

/**
 * Tells Ojo Sentinels what happens at the tills, once the owner connects it in Settings. Pizza POS never needs it: selling
 * does not wait for it, and while it is switched off nothing is sent. Jobs.ts queues, this sends in the order things happened.
 */
export class Ojo {
  app: App;
  private going: Promise<void> | null = null; private ended = false; private next = 0; private tries = 0; private stuck = { id: 0, n: 0 };
  constructor(app: App) { this.app = app; }
  get cfg() { return this.app.settings.ojo; }
  get on() { return this.cfg.on && this.app.device.mode === 'shop'; }

  private async ask(method: string, path: string, body?: Row, to = { url: this.cfg.url, key: this.app.db.secret('ojoKey') }) {
    let res: Response;
    try {
      // Redirects are not followed, so the key only ever goes to the address the owner entered.
      res = await this.app.fetch(to.url + path, { method, redirect: 'manual', signal: AbortSignal.timeout(20_000), headers: { Accept: 'application/json', 'X-API-Key': to.key, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    } catch { throw new Wait('Ojo Sentinels is not answering. Check the internet connection and the address.'); }
    const data: any = await res.json().catch(() => null), d = data?.detail;
    return { status: res.status, data, detail: typeof d === 'string' ? d : Array.isArray(d) ? d.map((x) => x?.msg).join(', ') : `Ojo Sentinels answered ${res.status}.` };
  }

  /** Checks the address and the key, and finds the store. With several stores, the owner is asked which one this is. */
  async connect(x: { url?: string; key?: string; store?: number }) {
    let url = String(x.url || this.cfg.url).trim();
    try { url = new URL(/^\w+:\/\//.test(url) ? url : `https://${url}`).origin; } catch { fail('Enter the web address of Ojo Sentinels.'); }
    if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) fail('The address of Ojo Sentinels has to start with https://, so that nobody can read the key on the way.');
    const key = String(x.key ?? '').trim() || (url === this.cfg.url ? this.app.db.secret('ojoKey') : '');
    if (!key) fail('Paste the device key from Ojo Sentinels.');
    const stores: number[] = [];
    try {
      const me = await this.ask('GET', '/api/auth/me', undefined, { url, key });
      if (me.status === 401) fail('Ojo Sentinels does not accept this key. Copy it again, or make a new one.');
      if (me.data?.suspended) fail(me.detail);
      if (!me.data?.role) fail('There is no Ojo Sentinels at this address.');
      if (me.data.role !== 'device') fail('That is not a device key. Make one in Ojo Sentinels: Setup, Devices & integrations.');
      // A device cannot list the stores. A kind of sale that does not exist tells them apart: it is never recorded, and a missing store is "not found".
      for (let id = 1; id <= Math.max(5, (stores.at(-1) ?? 0) + 5); id++) {
        const r = await this.ask('POST', SALES, { store_id: id, kind: 'check', amount: 0, cashier: 'Pizza POS' }, { url, key });
        if (r.status === 422) stores.push(id); else if (r.status !== 404) fail(r.detail, 502);
      }
    } catch (e) { if (e instanceof Wait) fail(e.message, 502); throw e; }
    if (!stores.length) fail('Add your store in Ojo Sentinels first: Setup, Stores. Then connect again.', 409);
    const store = stores.length === 1 ? stores[0] : stores.find((n) => n === Number(x.store)) ?? 0;
    if (store) {
      this.app.db.tx(() => { this.app.db.setSecret('ojoKey', key); this.app.saveSettings({ ojo: { ...this.cfg, url, store, on: true, from: this.cfg.on ? this.cfg.from : this.app.now() } }); });
      this.retryNow();
    }
    return { stores, store };
  }
  turnOn(on: boolean) {
    if (on && !(this.cfg.store && this.app.db.secret('ojoKey'))) fail('Connect Ojo Sentinels first.', 409);
    if (on !== this.cfg.on) this.app.saveSettings({ ojo: { ...this.cfg, on, from: this.app.now() } });
    this.retryNow();
  }
  retryNow() { this.next = 0; this.tries = 0; }

  /** Sends what is waiting, oldest first. Stops at the first thing that cannot be sent yet, because the order matters. */
  flush(): Promise<void> {
    if (this.ended || !this.on || this.app.now() < this.next) return Promise.resolve();
    return (this.going ??= this.send().finally(() => { this.going = null; }));
  }
  /** Before the app closes: lets the one on its way finish, so it is not sent again at the next start. */
  async finish() { this.ended = true; await Promise.race([this.going, new Promise((ok) => setTimeout(ok, 3000).unref())]); }
  private async send() {
    const { db } = this.app;
    try {
      for (let row; !this.ended && this.on && (row = db.get("SELECT * FROM ojo WHERE state='waiting' ORDER BY id LIMIT 1"));) {
        let note: string | null = null, state = 'sent';
        try {
          for (const [step, c] of [...this.calls(row.kind, row.uid).entries()].slice(row.step)) {
            // When an answer gets lost, the same thing goes out again. Its key tells Ojo Sentinels not to count it twice.
            note = (await this.tell(c, row.id, `${row.kind}:${row.uid}:${step}`)) || note;
            db.run('UPDATE ojo SET step=step+1 WHERE id=?', row.id);
            if (this.ended) return;
          }
        } catch (e) { if (!(e instanceof Refused)) throw e; note = e.message; state = 'refused'; }
        db.update('ojo', row.id, { state, error: note && cut(note, 300) });
        this.tries = 0;
        this.app.status.ojo = { ok: true, at: this.app.now() };
      }
    } catch (e: any) {
      this.next = this.app.now() + Math.min(15_000 * 2 ** this.tries++, 300_000);
      this.app.status.ojo = { ...this.app.status.ojo, ok: false, error: e.message };
      if (!(e instanceof Wait)) console.error(e);
    }
  }
  /** Returns what Ojo Sentinels remarked, such as a sale it is holding for the owner. */
  private async tell(c: Call, id: number, key: string): Promise<string | null> {
    const { status, data, detail } = await this.ask('POST', c.path, { store_id: this.cfg.store, idempotency_key: key, ...c.body });
    // Held (202) and blocked (409) sales are on Ojo's books, waiting for the owner there.
    if ([200, 201, 202, 409].includes(status) && data?.id) return status === 202 || status === 409 ? data.detail ?? data.status_note ?? null : null;
    if (status === 402 && c.extra) return null;
    if (status === 401) throw new Wait('Ojo Sentinels no longer accepts the key. Make a new one there and connect again.');
    if (status === 404 && !(c.path === STOCK && /^product /.test(detail))) throw new Wait(`Ojo Sentinels has no store ${this.cfg.store}. Connect again to choose the store.`);
    // 423: the owner locked this till. 403: they suspended this cashier, or the whole business is suspended.
    if ([400, 404, 409, 413, 422, 423].includes(status) || (status === 403 && !data?.suspended && !/^role /.test(detail))) throw new Refused(detail);
    if (status === 500) {
      this.stuck = { id, n: this.stuck.id === id ? this.stuck.n + 1 : 1 };
      if (this.stuck.n >= 5) throw new Refused(detail);
    }
    if (status >= 300 && status < 400) throw new Wait('Ojo Sentinels has moved to another address. Enter the new one and connect again.');
    throw new Wait(status < 300 ? 'Something other than Ojo Sentinels answered. Is this computer signed in to the Wi-Fi?' : detail);
  }

  private major(n: number, places = this.app.settings.decimals) { return Number((n / 10 ** this.app.settings.decimals).toFixed(places)); }

  private calls(kind: string, uid: string): Call[] {
    if (kind === 'sale') return this.sale(uid);
    if (kind === 'stock') return this.stock(uid);
    const { db } = this.app;
    if (kind === 'cash') {
      const m = db.get('SELECT m.*, s.till FROM cash_move m JOIN shift s ON s.uid=m.shift_uid WHERE m.uid=?', uid);
      if (!m || m.amount > 0) return []; // Cash put in is added to the opening cash when the till closes.
      const who = { register_id: m.till, cashier: cut(m.staff_name, 120) };
      if (!m.amount) return [{ path: '/api/revenue/tills/events', body: { ...who, kind: 'no_sale', reason: `${m.reason}, ${new Date(m.at).toLocaleString(this.app.settings.locale, { dateStyle: 'short', timeStyle: 'short' })}` }, extra: true }];
      return [{ path: SALES, body: { ...who, kind: 'cash_drop', amount: this.major(-m.amount), method: 'cash', reason: cut(m.reason, 200), occurred_at: new Date(m.at).toISOString() } }];
    }
    const s = db.get('SELECT * FROM shift WHERE uid=?', uid);
    if (!s) return [];
    const who = { register_id: s.till, cashier: cut(s.staff_name, 120) };
    if (kind === 'open') return [{ path: '/api/revenue/tills/open', body: { ...who, opening_float: this.major(s.float) }, extra: true }];
    const added = db.get('SELECT coalesce(sum(amount),0) n FROM cash_move WHERE shift_uid=? AND amount>0', uid)!.n;
    return [{ path: '/api/money/reconcile', body: { ...who, counted: this.major(s.counted), opening_float: this.major(s.float + added), since: new Date(s.opened).toISOString() } }];
  }

  /** Ojo Sentinels keeps one payment for each sale, so a sale paid two ways is sent as two amounts with their own receipt numbers. */
  private parts(sale: Row) {
    let to = 0;
    return sale.payments.map((p: Row, i: number) => ({ receipt: i ? `${sale.no}-${i + 1}` : sale.no, kind: p.kind, ref: p.ref ?? '', amount: p.amount, to: (to += p.amount) }));
  }
  /** The goods count once, with the first amount. Later amounts name them with a quantity of 0, so refunds against them can be checked. */
  private goods(sale: Row, first: boolean) {
    if (!this.cfg.goods) return { items: [] };
    const items = sale.items.map((i: Row) => {
      const sku = this.app.db.get('SELECT sku FROM product WHERE id=?', i.product_id)?.sku, barcode = this.barcode(i.product_id);
      return { sku: sku ?? barcode, barcode, name: i.name, quantity: first ? i.qty / 1000 : 0, price: this.major((i.total * 1000) / i.qty, 4) };
    });
    return { items, ...(first ? {} : { items_presented: 0 }) };
  }
  private barcode(id: number | null): string | undefined { return this.app.db.get('SELECT code FROM barcode WHERE product_id=? ORDER BY code', id)?.code; }

  private sale(uid: string): Call[] {
    const { db } = this.app, s = getSale(this.app, uid);
    if (!s) return []; // Gone since this computer went back to a backup.
    const who = { register_id: s.till, cashier: cut(s.staff_name, 120), occurred_at: new Date(s.at).toISOString() }, of = (kind: string) => METHOD[kind] ?? kind;
    if (s.kind === 'sale') return [
      ...this.parts(s).map((p: Row, i: number) => ({ path: SALES, body: { ...who, kind: 'sale', amount: this.major(p.amount), method: of(p.kind), receipt_no: p.receipt, payment_ref: p.ref, ...this.goods(s, !i) } })),
      ...(s.discount > 0 ? [{ path: SALES, body: { ...who, kind: 'discount', amount: this.major(s.discount), reference: s.no } }] : []),
    ];
    // A refund is set against the amounts of the original sale in turn, starting after what earlier refunds used up.
    const sale = getSale(this.app, s.ref_uid), parts = sale ? this.parts(sale) : [], pieces: { amount: number; reference: string }[] = [];
    let left = s.payments.reduce((a: number, p: Row) => a + p.amount, 0);
    let at = db.get("SELECT coalesce(sum(p.amount),0) n FROM sale s JOIN payment p ON p.sale_uid=s.uid WHERE s.ref_uid=? AND s.kind='refund' AND (s.at, s.uid) < (?, ?)", s.ref_uid, s.at, s.uid)!.n;
    for (const p of parts) { const amount = Math.min(left, p.to - at); if (amount > 0) { pieces.push({ amount, reference: p.receipt }); left -= amount; at += amount; } }
    if (left || !pieces.length) { if (pieces.length) pieces.at(-1)!.amount += left; else pieces.push({ amount: left, reference: parts.at(-1)?.receipt ?? '' }); }
    const back = s.restock !== 0;
    return pieces.map((p, i) => ({ path: SALES, body: {
      ...who, kind: 'refund', amount: this.major(p.amount), method: of(s.payments[0]?.kind), receipt_no: i ? `${s.no}-${i + 1}` : s.no, reference: p.reference, reason: cut(String(s.reason ?? '').replace(/^\d*\|/, ''), 200),
      customer_ref: cut(s.customer?.card ?? s.customer_name, 80), goods_returned: back, ...(back ? this.goods(s, !i) : { items: [] }),
    } }));
  }

  private stock(uid: string): Call[] {
    const [at, id] = uid.split('-').map(Number), m = this.app.db.get('SELECT m.*, p.sku FROM stock_move m JOIN product p ON p.id=m.product_id WHERE m.id=? AND m.at=?', id, at);
    const barcode = m && this.barcode(m.product_id), sku = m?.sku ?? barcode, quantity = m ? m.qty / 1000 : 0;
    if (!m || !sku || !quantity) return [];
    const inn = m.kind === 'delivery' || m.kind === 'opening', why = inn ? [m.ref ?? 'opening stock', m.supplier] : [m.note ? `${m.kind}: ${m.note}` : m.kind];
    return [{ path: STOCK, body: { sku, barcode, kind: inn && quantity > 0 ? 'receipt' : 'adjustment', quantity, reference: cut([...why, m.staff_name].filter(Boolean).join(', '), 120) } }];
  }

  /** For Settings: what is waiting, and what Ojo Sentinels had something to say about. */
  report() {
    const { db } = this.app, what = (r: Row) => r.kind === 'sale' ? db.get('SELECT no FROM sale WHERE uid=?', r.uid)?.no
      : r.kind === 'stock' ? db.get('SELECT p.name FROM stock_move m JOIN product p ON p.id=m.product_id WHERE m.id=?', Number(r.uid.split('-')[1]))?.name
      : r.kind === 'cash' ? 'Cash out' : r.kind === 'open' ? 'Opening the till' : 'Cash-up';
    return { ...this.counts(), at: this.app.status.ojo?.at, error: this.app.status.ojo?.ok === false ? this.app.status.ojo.error : null,
      notes: db.all('SELECT * FROM ojo WHERE error IS NOT NULL ORDER BY id DESC LIMIT 50').map((r) => ({ id: r.id, what: what(r) ?? '', error: r.error, refused: r.state === 'refused' })) };
  }
  counts() {
    const n = (sql: string) => this.app.db.get(sql)!.n;
    return { on: this.cfg.on, ok: this.app.status.ojo?.ok !== false, waiting: n("SELECT count(*) n FROM ojo WHERE state='waiting'"), refused: n("SELECT count(*) n FROM ojo WHERE error IS NOT NULL AND state='refused'") };
  }
  again() { this.app.db.run("UPDATE ojo SET state='waiting', error=NULL WHERE error IS NOT NULL AND state='refused'"); this.retryNow(); }
  clear() { this.app.db.run("UPDATE ojo SET state='sent', error=NULL WHERE error IS NOT NULL"); }
}
