// Integration test (node:test): avvia il server reale e verifica il flusso
// PAY-FIRST → training (simulato) → consegna dall'admin. Usa fetch/FormData/Blob.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const SECRET = 'testsecret';
const ADMIN = 'segreta';
const ADMIN_AUTH = 'Basic ' + Buffer.from('admin:' + ADMIN).toString('base64');

function cleanData() {
  try { fs.rmSync(path.join(ROOT, 'data'), { recursive: true, force: true }); } catch {}
}

function startServer(env, { expectExit = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, ...env } });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout avvio: ' + err)); }, 8000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('photodin backend')) { clearTimeout(timer); resolve(child); } });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (expectExit) resolve({ code, err });
      else if (!out.includes('photodin backend')) reject(new Error('server uscito: ' + err));
    });
  });
}

const makeJpeg = () =>
  sharp({ create: { width: 800, height: 1000, channels: 3, background: '#789' } }).jpeg().toBuffer();

function photosForm(jpeg, n, withConsent = true) {
  const fd = new FormData();
  if (withConsent) { fd.append('consent', 'true'); fd.append('subjectClass', 'man'); }
  for (let i = 0; i < n; i++) fd.append('photos', new Blob([jpeg], { type: 'image/jpeg' }), `${i}.jpg`);
  return fd;
}

function resultsForm(jpeg, n) {
  const fd = new FormData();
  for (let i = 0; i < n; i++) fd.append('photos', new Blob([jpeg], { type: 'image/jpeg' }), `r${i}.jpg`);
  return fd;
}

async function waitStatus(base, id, token, want, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const o = await (await fetch(`${base}/api/orders/${id}?t=${token}`)).json();
    if (o.status === want) return o;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

async function waitEmailSent(id, ms = 3000) {
  const file = path.join(ROOT, 'data', 'orders.json');
  const t0 = Date.now();
  let o;
  while (Date.now() - t0 < ms) {
    try { o = JSON.parse(fs.readFileSync(file, 'utf8'))[id]; if (o && o.emailSent) return o; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  return o;
}

test('il server NON parte senza CALLBACK_SECRET (exit 1)', async () => {
  const r = await startServer({ CALLBACK_SECRET: '', TEST_MODE: '1', PORT: '4131' }, { expectExit: true });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /CALLBACK_SECRET/);
});

test('flusso PAY-FIRST → training (mock) → consegna admin', async (t) => {
  cleanData();
  const PORT = '4130';
  const BASE = `http://localhost:${PORT}`;
  const child = await startServer({
    CALLBACK_SECRET: SECRET, TEST_MODE: '1', PUBLIC_BASE_URL: BASE, PORT, ADMIN_PASSWORD: ADMIN,
  });
  t.after(() => { child.kill(); cleanData(); });

  // --- crea ordine SENZA foto ---
  let r = await fetch(`${BASE}/api/orders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ package: 'standard' }),
  });
  assert.strictEqual(r.status, 200, 'creazione ordine');
  const { orderId, token, status } = await r.json();
  assert.strictEqual(status, 'awaiting_payment');
  assert.ok(orderId && token && token.length >= 24);

  // --- pacchetto non valido → 400 (whitelist) ---
  assert.strictEqual((await fetch(`${BASE}/api/orders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ package: 'hacker' }),
  })).status, 400);

  // --- gate token su GET ---
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}`)).status, 403);
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}?t=${token}`)).status, 200);
  assert.strictEqual((await fetch(`${BASE}/api/orders/nonesiste?t=x`)).status, 403, 'no oracolo esistenza');

  // --- anteprima rimossa, checkout senza token, admin protetto ---
  assert.strictEqual((await fetch(`${BASE}/api/preview`, { method: 'POST' })).status, 404);
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/checkout/stripe`, { method: 'POST' })).status, 403);
  assert.strictEqual((await fetch(`${BASE}/api/admin/orders`)).status, 401, 'admin senza auth → 401');

  // --- CSP rigorosa ---
  const home = await fetch(`${BASE}/`);
  assert.match(home.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.strictEqual(home.headers.get('referrer-policy'), 'no-referrer');

  // --- upload PRIMA del pagamento → 402 ---
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/photos?t=${token}`, { method: 'POST', body: photosForm(await makeJpeg(), 15) })).status, 402);

  // --- simula pagamento (dev-pay) ---
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/dev-pay?t=${token}`, { method: 'POST' })).status, 200);

  const jpeg = await makeJpeg();
  // --- senza consenso / troppe / troppo poche → 400 ---
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/photos?t=${token}`, { method: 'POST', body: photosForm(jpeg, 15, false) })).status, 400, 'senza consenso');
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/photos?t=${token}`, { method: 'POST', body: photosForm(jpeg, 31) })).status, 400, '31 foto');
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/photos?t=${token}`, { method: 'POST', body: photosForm(jpeg, 3) })).status, 400, '3 foto');

  // --- upload valido (15 foto) → 200, training simulato → lora_ready ---
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/photos?t=${token}`, { method: 'POST', body: photosForm(jpeg, 15) })).status, 200, 'upload valido');
  const ready = await waitStatus(BASE, orderId, token, 'lora_ready');
  assert.ok(ready, 'ordine arrivato a lora_ready');

  // --- secondo upload bloccato ---
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/photos?t=${token}`, { method: 'POST', body: photosForm(jpeg, 15) })).status, 409, 'doppio upload bloccato');

  // --- CONSEGNA: admin carica le foto finite ---
  assert.strictEqual((await fetch(`${BASE}/api/admin/orders/${orderId}/complete`, { method: 'POST', body: resultsForm(jpeg, 5) })).status, 401, 'complete senza auth → 401');
  const comp = await fetch(`${BASE}/api/admin/orders/${orderId}/complete`, { method: 'POST', headers: { Authorization: ADMIN_AUTH }, body: resultsForm(jpeg, 5) });
  assert.strictEqual(comp.status, 200, 'complete con auth');
  assert.strictEqual((await comp.json()).results, 5);

  // --- il cliente vede completato + 5 foto ---
  const fin = await (await fetch(`${BASE}/api/orders/${orderId}?t=${token}`)).json();
  assert.strictEqual(fin.status, 'completed', 'ordine completato');
  assert.strictEqual(fin.images.length, 5, '5 foto consegnate');

  // --- foto consegnata: serve col token, 403 senza ---
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/result/0?t=${token}`)).status, 200, 'risultato con token');
  assert.strictEqual((await fetch(`${BASE}/api/orders/${orderId}/result/0`)).status, 403, 'risultato senza token');

  // --- email di consegna inviata (con retry) ---
  const order = await waitEmailSent(orderId);
  assert.strictEqual(order.notified, true);
  assert.strictEqual(order.emailSent, true, 'emailSent dopo invio');
});

test('dev-pay è DISATTIVO in produzione anche con TEST_MODE=1 (#8)', async (t) => {
  cleanData();
  const PORT = '4132';
  const BASE = `http://localhost:${PORT}`;
  const child = await startServer({
    NODE_ENV: 'production', CALLBACK_SECRET: SECRET, TEST_MODE: '1', PUBLIC_BASE_URL: 'http://x', PORT,
  });
  t.after(() => { child.kill(); cleanData(); });

  const created = await (await fetch(`${BASE}/api/orders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'a@b.it', package: 'standard', consent: true }),
  })).json();
  assert.strictEqual(created.devPay, false, 'devPay falso in produzione');

  const r = await fetch(`${BASE}/api/orders/${created.orderId}/dev-pay?t=${created.token}`, { method: 'POST' });
  assert.strictEqual(r.status, 403, 'dev-pay bloccato in produzione');
});
