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
  // A USB scanner is a keyboard that types fast: 13 digits and Enter, with the cursor anywhere.
  const cart = async (want: string) => { let now = ''; for (let i = 0; i < 60 && now !== want; i++) { await new Promise((ok) => setTimeout(ok, 100)); now = await win.webContents.executeJavaScript("[...document.querySelectorAll('.cart .line')].map((l) => l.querySelector('.q').textContent + ' ' + l.children[1].textContent).join('; ')"); } must(now === want, `scanned: "${now}" instead of "${want}"`); };
  // Real key presses, sent through the browser engine because this window is never shown.
  const engine = win.webContents.debugger; engine.attach(); await engine.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const type = async (key: string, code: string, text: string, n: number) => { for (const x of ['keyDown', 'keyUp']) await engine.sendCommand('Input.dispatchKeyEvent', { type: x, key, code, windowsVirtualKeyCode: n, ...(x === 'keyDown' ? { text } : {}) }); };
  const scan = async (code: string) => { for (const c of code) await type(c, `Digit${c}`, c, c.charCodeAt(0)); await type('Enter', 'Enter', '\r', 13); };
  await scan('6161100100015'); await cart('1 Fresh milk 500ml');
  await win.webContents.executeJavaScript("document.querySelector('.cart .line').focus()"); await scan('6161100100015'); await scan('6161100400025'); await cart('2 Fresh milk 500ml; 1 Sugar 1kg');
  // A scanner on a serial cable, where the build machine has a pretend one: POS_SERIAL is "the port the app opens,the other end of the cable".
  const [port, far] = (process.env.POS_SERIAL ?? '').split(','), list = (await Promise.race([win.webContents.executeJavaScript('window.posDesktop.serial(null)'), new Promise<any>((_, no) => setTimeout(() => no(new Error('Smoke check failed: asking for the serial ports never answered')), 10_000))])).ports as { name: string }[];
  if (port) {
    must(list.some((p) => p.name === port || `/dev/${p.name}` === port), `serial ports: ${JSON.stringify(list)}`);
    await win.webContents.executeJavaScript(`localStorage.setItem('scanner-cable', ${JSON.stringify(JSON.stringify({ name: list.find((p) => port.endsWith(p.name))!.name, baud: 9600, format: '8N1' }))}); sessionStorage.clear()`);
    await win.loadURL(`${run.url}/?cable`); await new Promise((ok) => setTimeout(ok, 3000));
    writeFileSync(far, '6161100100015\r\n'); await cart('1 Fresh milk 500ml'); writeFileSync(far, '6161100400025\r'); await cart('1 Fresh milk 500ml; 1 Sugar 1kg');
  }
  writeFileSync(file, JSON.stringify({ ok: true, ...seen, keyboardScanner: true, cableScanner: port ? true : 'not tried', serialPorts: list.length, platform: process.platform, arch: process.arch, electron: process.versions.electron, node: process.versions.node, printers: (await win.webContents.getPrintersAsync()).length }, null, 1));
}
