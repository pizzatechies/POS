import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import type { Running } from '../server/main.ts';

/** Sets up a shop, searches, sells and looks at the real window, all inside the packaged app. Throws if anything is off. */
export async function smoke(win: BrowserWindow, run: Running, file: string) {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(run.url + path, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }), set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await r.json();
    if (!r.ok) throw new Error(`${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const must = (ok: unknown, what: string) => { if (!ok) throw new Error(`Smoke check failed: ${what}`); };
  await call('POST', '/api/setup', { shop: 'Smoke Test Mart', country: 'KE', currency: 'KES', decimals: 2, locale: 'en-KE', language: 'en', owner: 'Test', pin: '1234', demo: true });
  await call('POST', '/api/login', { id: 1, pin: '1234' });
  const [milk] = (await call('GET', '/api/products?q=fresh%20mil')).rows;
  must(milk?.name === 'Fresh milk 500ml', 'name search');
  await call('POST', '/api/shift/open', { float: 0 });
  const sale = await call('POST', '/api/checkout', { uid: randomUUID(), lines: [{ productId: milk.id, qty: 2000 }], total: 12000, payments: [{ method: 'cash', amount: 12000 }] });
  must(sale.no === 'T1-000001' && (await call('GET', '/api/scan/6161100100015')).product.stock === 58_000, 'sale and stock');
  must((await call('POST', '/api/backups')).files.length === 1, 'backup');
  await win.webContents.session.cookies.set({ url: run.url, name: 'pos', value: cookie.split('=')[1], httpOnly: true, sameSite: 'strict' });
  await win.loadURL(run.url);
  const seen = await win.webContents.executeJavaScript(`new Promise((ok) => { const end = Date.now() + 15000; const look = () => { const tiles = document.querySelectorAll('.tile').length, by = document.querySelector('.by a'); if ((tiles && by) || Date.now() > end) ok({ tiles, by: by && by.href, text: by && by.textContent, logo: !!document.querySelector('.by img')?.naturalWidth, desktop: typeof window.posDesktop?.print }); else setTimeout(look, 100); }; look(); })`);
  must(seen.tiles > 10 && seen.by === 'https://pizzatechnologies.dpdns.org/' && seen.text === 'Pizza Technologies' && seen.logo && seen.desktop === 'function', `window: ${JSON.stringify(seen)}`);
  writeFileSync(file, JSON.stringify({ ok: true, ...seen, platform: process.platform, arch: process.arch, electron: process.versions.electron, node: process.versions.node, printers: (await win.webContents.getPrintersAsync()).length }, null, 1));
}
