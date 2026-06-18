// server.js — backend photodin (fal + Stripe)
require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { STYLE_CATALOG } = require('./styles');
const pay = require('./payments');
const email = require('./email');
const falapi = require('./fal'); // training LoRA su fal (attivo solo con FAL_KEY)

const app = express();
// trust proxy DEVE combaciare col deploy reale: il rate limiter usa req.ip, e
// se ci fidiamo di X-Forwarded-For senza un proxy davanti, un attaccante può
// falsificarlo e aggirare il limite. Default 1 (ngrok = 1 hop). Imposta:
//   TRUST_PROXY=false  → nessun proxy (usa l'IP della connessione)
//   TRUST_PROXY=2      → due hop di proxy fidati
const TP = process.env.TRUST_PROXY ?? '1';
app.set('trust proxy', TP === 'false' ? false : (/^\d+$/.test(TP) ? parseInt(TP, 10) : TP));

// Header di sicurezza + CSP. script-src 'self' (niente inline) è la vera difesa
// anti-XSS: per questo gli script delle pagine sono in /app.js e /grazie.js.
// img-src consente le foto generate (CDN/S3 con host variabili).
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"], // attributi style statici nelle pagine
      imgSrc: ["'self'", 'https:', 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
    },
  },
}));
const PUBLIC_URL = process.env.PUBLIC_BASE_URL || '';
// Modalità test: training simulato, niente chiamate esterne.
const TEST_MODE = process.env.TEST_MODE === '1';
const IS_PROD = process.env.NODE_ENV === 'production';
// Avvio senza pagamento: utile in sviluppo. In PRODUZIONE è SEMPRE disabilitato,
// qualunque sia la env (niente generazioni gratuite per chi conosce un orderId).
const ALLOW_DEV_PAY = !IS_PROD && (TEST_MODE || process.env.ALLOW_DEV_PAY === '1');

// --- Storage su file (niente DB esterno in fase di validazione) ---
// DATA_DIR configurabile: su host con filesystem effimero (es. Render) va
// puntato a un DISCO PERSISTENTE montato (es. /var/data), altrimenti ordini e
// foto si perdono a ogni redeploy.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOADS = path.join(DATA_DIR, 'uploads');
const RESULTS = path.join(DATA_DIR, 'results'); // foto FINITE caricate dall'admin
const TMP_UPLOADS = path.join(DATA_DIR, 'tmp'); // staging per i file multipart
const DB = path.join(DATA_DIR, 'orders.json');
fs.mkdirSync(UPLOADS, { recursive: true });
fs.mkdirSync(RESULTS, { recursive: true });
fs.mkdirSync(TMP_UPLOADS, { recursive: true });
// Svuota i temporanei orfani all'avvio (residui di upload interrotti/crash).
try { for (const fn of fs.readdirSync(TMP_UPLOADS)) fs.unlinkSync(path.join(TMP_UPLOADS, fn)); } catch (e) {}
if (!fs.existsSync(DB)) fs.writeFileSync(DB, '{}');
const load = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
// Scrittura ATOMICA (tmp + rename): un crash a metà scrittura non può più
// corrompere orders.json e perdere tutti gli ordini.
const save = (d) => {
  const tmp = DB + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, DB);
};
// REGOLA: tra load() e save() non ci devono MAI essere await, altrimenti due
// richieste concorrenti si sovrascrivono (lost update). Tutte le mutazioni
// sotto seguono questo pattern: load → modifica sincrona → save.
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// Segreto di servizio OBBLIGATORIO: il server non parte senza. (Riservato per
// firmare eventuali webhook/integrazioni interne; lo teniamo come requisito.)
const CB_SECRET = process.env.CALLBACK_SECRET || '';
if (!CB_SECRET) {
  console.error('FATAL: CALLBACK_SECRET non impostato. Genera una stringa casuale lunga (es. `openssl rand -hex 32`) e mettila in .env. Il server non parte senza.');
  process.exit(1);
}
// Verifica il token segreto dell'ordine (confronto a tempo costante).
function tokenOk(order, supplied) {
  if (!order || !order.token) return false;
  const got = Buffer.from(String(supplied || ''));
  const exp = Buffer.from(order.token);
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

// Accetta solo URL http(s) assolute (anti XSS/SSRF nelle immagini dei callback).
function isHttpUrl(u) {
  try {
    const p = new URL(String(u));
    return p.protocol === 'http:' || p.protocol === 'https:';
  } catch { return false; }
}

// --- Admin (sola lettura ordini), protetto da HTTP Basic Auth ---
// Si attiva SOLO se imposti ADMIN_PASSWORD. Senza, /admin risponde 503.
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
function adminAuth(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send('Admin non configurato: imposta ADMIN_PASSWORD.');
  const m = (req.headers.authorization || '').match(/^Basic (.+)$/);
  if (m) {
    const [u, p] = Buffer.from(m[1], 'base64').toString().split(':');
    const pBuf = Buffer.from(p || ''), expBuf = Buffer.from(ADMIN_PASSWORD);
    const pOk = pBuf.length === expBuf.length && crypto.timingSafeEqual(pBuf, expBuf);
    if (u === ADMIN_USER && pOk) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="photodin admin"');
  return res.status(401).send('Autenticazione richiesta.');
}

// Email a cui mandare gli allarmi (ordini pagati con generazione fallita).
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';
function alertAdmin(subject, text) {
  if (!ADMIN_EMAIL) return Promise.resolve();
  return email.sendEmail({ to: ADMIN_EMAIL, subject: `[photodin] ${subject}`, html: `<pre>${text}</pre>` })
    .catch((e) => console.error('alertAdmin:', e.message));
}

// Invio dell'email di consegna con RETRY serio: emailSent viene messo a true SOLO
// se l'invio riesce (o se l'email è disabilitata: in quel caso sendEmail risolve
// senza inviare). Se fallisce, emailSent resta false e il watchdog ritenta.
// Idempotente: non reinvia se già inviata.
async function sendCompletionEmail(orderId) {
  const o = load()[orderId];
  if (!o || o.emailSent) return;
  const link = `${PUBLIC_URL}/grazie.html?order=${o.id}&t=${encodeURIComponent(o.token || '')}`;
  try {
    await email.sendPhotosReadyEmail(o, link);
    const db = load();
    if (db[orderId]) { db[orderId].emailSent = true; save(db); }
  } catch (e) {
    const db = load();
    if (db[orderId]) { db[orderId].emailAttempts = (db[orderId].emailAttempts || 0) + 1; save(db); }
    console.error(`[${orderId}] invio email consegna fallito (tentativo ${(o.emailAttempts || 0) + 1}), ritento dal watchdog:`, e.response?.data || e.message);
  }
}

// Controllo qualità input: foto piccole/sgranate → somiglianza scarsa e
// risultati "AI". Richiediamo almeno 512px sul lato corto (i selfie moderni
// sono ≥1080px, quindi blocca solo screenshot/thumbnail/foto compresse da chat).
const MIN_SIDE = parseInt(process.env.MIN_PHOTO_SIDE || '512', 10);
// Lato lungo massimo dell'immagine inviata al training: riduce peso upload/costo
// senza perdere qualità utile per gli headshot.
const MAX_SIDE = parseInt(process.env.MAX_PHOTO_SIDE || '2048', 10);

// Numero di foto richieste per allenare il LoRA. Non si scarta niente: si
// "sistemano" tutte (raddrizza, toglie metadati, ridimensiona) e si allena su queste.
const PHOTOS_MIN_UPLOAD = parseInt(process.env.PHOTOS_MIN_UPLOAD || '15', 10);

// Normalizza una foto: corregge l'orientamento EXIF, ridimensiona entro MAX_SIDE,
// re-encoda in JPEG e RIMUOVE i metadati (EXIF/GPS) — un dato in meno verso il fornitore AI
// e una difesa contro file "polyglot" (sharp/libvips decodifica e ri-codifica).
async function normalizePhoto(srcPath, destPath) {
  await sharp(srcPath, { failOn: 'error', limitInputPixels: 268402689 }) // ~16k×16k, anti decompression bomb
    .rotate() // applica l'orientamento EXIF
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 92 })
    .toFile(destPath); // sharp non copia i metadati salvo .withMetadata()
}

// Rimuove i file temporanei di multer (da chiamare su ogni uscita di /api/orders).
function rmTemp(files) {
  (files || []).forEach((f) => { try { fs.unlinkSync(f.path); } catch (e) {} });
}

// ============================================================
// IMPORTANTE: il webhook Stripe deve ricevere il body RAW,
// quindi va registrato PRIMA di express.json().
// ============================================================
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = pay.verifyStripeWebhook(req.body, req.headers['stripe-signature']);
  } catch (e) {
    console.error('Webhook Stripe non valido:', e.message);
    return res.status(400).send(`Webhook error: ${e.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const orderId = session.metadata?.orderId;
    const o = load()[orderId];
    if (!o) {
      console.error(`[stripe] sessione completata per ordine sconosciuto: ${orderId}`);
    } else {
      // NON fidarsi del solo evento "completed": verifica che sia davvero pagato,
      // con importo e valuta ESATTI del pacchetto. Evita di avviare generazioni
      // costose su sessioni non pagate (metodi async) o manomesse.
      const expected = pay.priceCents(o.package);
      const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
      const amountOk = session.amount_total === expected;
      const currencyOk = (session.currency || '').toLowerCase() === 'eur';
      if (!paid) {
        console.warn(`[${orderId}] webhook: payment_status='${session.payment_status}', non avvio.`);
      } else if (!amountOk || !currencyOk) {
        console.error(`[${orderId}] webhook: importo/valuta non corrispondono (atteso ${expected} eur, ricevuto ${session.amount_total} ${session.currency}).`);
        alertAdmin(`Pagamento sospetto: ${orderId}`,
          `Importo/valuta non corrispondenti.\nAtteso: ${expected} eur (${o.package}).\nRicevuto: ${session.amount_total} ${session.currency}.\nGenerazione NON avviata.`);
      } else {
        // Email raccolta da Stripe in checkout → la salviamo per la consegna.
        const stripeEmail = session.customer_details?.email || session.customer_email || '';
        if (stripeEmail) {
          const db = load();
          if (db[orderId] && !db[orderId].email) { db[orderId].email = stripeEmail; save(db); }
        }
        // Pagamento valido → marca 'paid'. La generazione partirà quando il
        // cliente carica le foto sulla pagina di caricamento.
        markPaid(orderId, 'stripe');
      }
    }
  }
  res.json({ received: true });
});

app.use(express.json());
app.use('/', express.static(path.join(__dirname, 'public')));

// ============================================================
// ADMIN: pagina e API di sola lettura per verificare gli ordini.
// Protette da Basic Auth (ADMIN_USER / ADMIN_PASSWORD). La pagina NON sta in
// /public (sarebbe pubblica): la serviamo solo dopo l'auth.
// ============================================================
app.get('/admin', adminAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'admin.html'));
});
app.get('/api/admin/orders', adminAuth, (req, res) => {
  const db = load();
  const orders = Object.values(db).map((o) => ({
    id: o.id,
    status: o.status,
    package: o.package,
    email: o.email || '',
    backend: o.backend || '',
    createdAt: o.createdAt || null,
    paidAt: o.paidAt || null,
    completedAt: o.completedAt || null,
    photoCount: o.photoCount || 0,
    progress: `${o.promptsDone || 0}/${o.promptsTotal || 0}`,
    loraUrl: o.loraUrl || null,
    trigger: o.trigger || null,
    emailSent: !!o.emailSent,
    cleaned: !!o.cleaned,
    link: o.token ? `${PUBLIC_URL}/grazie.html?order=${o.id}&t=${encodeURIComponent(o.token)}` : null,
  })).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  res.json({ count: orders.length, orders });
});

// Dettaglio di un singolo ordine: include i puntatori alle foto di INPUT (servite
// dalla route protetta qui sotto) e gli URL delle foto GENERATE.
app.get('/api/admin/orders/:id', adminAuth, (req, res) => {
  const o = load()[req.params.id];
  if (!o) return res.status(404).json({ error: 'Ordine non trovato.' });
  const nPhotos = o.cleaned ? 0 : (o.photoCount || 0);
  res.json({
    id: o.id,
    status: o.status,
    package: o.package,
    email: o.email || '',
    subjectClass: o.subjectClass || null,
    backend: o.backend || '',
    trigger: o.trigger || null,
    createdAt: o.createdAt || null,
    paidAt: o.paidAt || null,
    completedAt: o.completedAt || null,
    consentAt: o.consentAt || null,
    photoCount: o.photoCount || 0,
    photos: Array.from({ length: nPhotos }, (_, i) => `/api/admin/orders/${o.id}/photo/${i}`),
    images: Array.from({ length: o.cleaned ? 0 : (o.resultCount || 0) }, (_, i) =>
      `${PUBLIC_URL}/api/orders/${o.id}/result/${i}?t=${encodeURIComponent(o.token || '')}`),
    loraUrl: o.loraUrl || null,
    configUrl: o.configUrl || null,
    progress: `${o.promptsDone || 0}/${o.promptsTotal || 0}`,
    emailSent: !!o.emailSent,
    cleaned: !!o.cleaned,
    link: o.token ? `${PUBLIC_URL}/grazie.html?order=${o.id}&t=${encodeURIComponent(o.token)}` : null,
  });
});

// Serve una singola foto di INPUT del cliente (protetta). L'ID ordine è generato
// da newId() → solo [a-z0-9], e l'indice è un intero limitato: niente path traversal.
app.get('/api/admin/orders/:id/photo/:idx', adminAuth, (req, res) => {
  const id = req.params.id;
  const idx = parseInt(req.params.idx, 10);
  if (!/^[a-z0-9]+$/i.test(id) || !Number.isInteger(idx) || idx < 0 || idx > 99) {
    return res.status(400).end();
  }
  const file = path.join(UPLOADS, id, `${idx}.jpg`);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.type('jpeg').sendFile(file);
});

// Upload delle foto FINITE (admin): limiti più ampi del caricamento cliente.
const resultsUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TMP_UPLOADS),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex')),
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 200 },
});
function uploadResults(req, res, next) {
  resultsUpload.array('photos', 200)(req, res, (err) => {
    if (err) {
      rmTemp(req.files);
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Una foto supera il limite di 25MB.'
        : err.code === 'LIMIT_FILE_COUNT' ? 'Troppe foto (massimo 200).'
        : 'Upload non valido.';
      return res.status(400).json({ error: msg });
    }
    next();
  });
}

// Completa un ordine: carichi le foto FINITE (le hai generate tu), il sito le
// salva, segna l'ordine 'completed' e invia l'email di consegna al cliente.
app.post('/api/admin/orders/:id/complete', adminAuth, uploadResults, async (req, res) => {
  try {
    const o = load()[req.params.id];
    if (!o) { rmTemp(req.files); return res.status(404).json({ error: 'Ordine non trovato.' }); }
    if (o.cleaned) { rmTemp(req.files); return res.status(410).json({ error: 'Ordine scaduto: dati cancellati (GDPR).' }); }
    if (!req.files || !req.files.length) return res.status(400).json({ error: 'Carica almeno una foto finita.' });

    const dir = path.join(RESULTS, o.id);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    fs.mkdirSync(dir, { recursive: true });
    try {
      for (let i = 0; i < req.files.length; i++) {
        await sharp(req.files[i].path, { failOn: 'error', limitInputPixels: 268402689 })
          .rotate().jpeg({ quality: 95 }).toFile(path.join(dir, `${i}.jpg`)); // niente metadati
      }
    } catch (imgErr) {
      rmTemp(req.files);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      return res.status(400).json({ error: 'Una delle foto finite non è leggibile (usa JPEG/PNG).' });
    }
    rmTemp(req.files);

    const n = req.files.length;
    const db = load();
    if (!db[o.id]) return res.status(404).json({ error: 'Ordine non trovato.' });
    db[o.id].resultCount = n;
    db[o.id].images = [];
    db[o.id].promptsTotal = n;
    db[o.id].promptsDone = n;
    db[o.id].status = 'completed';
    db[o.id].completedAt = new Date().toISOString();
    db[o.id].notified = true;
    db[o.id].emailSent = false; // lo mette true sendCompletionEmail (con retry dal watchdog)
    save(db);
    console.log(`[${o.id}] completato dall'admin: ${n} foto finite → invio email`);
    sendCompletionEmail(o.id).catch((e) => console.error('email consegna:', e.message));
    res.json({ ok: true, orderId: o.id, results: n });
  } catch (e) {
    rmTemp(req.files);
    console.error('complete:', e.message);
    res.status(500).json({ error: 'Errore nel completamento dell\'ordine.' });
  }
});

// diskStorage invece di memoryStorage: i file vanno su disco a stream, così una
// richiesta con 30 foto da 12MB non tiene mai ~360MB in RAM (DoS di memoria).
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TMP_UPLOADS),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex')),
  }),
  limits: { fileSize: 12 * 1024 * 1024, files: 30 },
});

// Middleware upload con gestione errori: i limiti superati tornano un JSON 400
// (non un 500 HTML) e i temporanei già scritti vengono ripuliti.
function uploadPhotos(req, res, next) {
  upload.array('photos', 30)(req, res, (err) => {
    if (err) {
      rmTemp(req.files);
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Una foto supera il limite di 12MB.'
        : err.code === 'LIMIT_FILE_COUNT' ? 'Troppe foto (massimo 30).'
        : 'Upload non valido.';
      return res.status(400).json({ error: msg });
    }
    next();
  });
}

// Rate limit in-memory (fixed window), senza dipendenze esterne. Argina l'abuso
// di /api/orders: creazione massiva di ordini non pagati (riempie il disco) e
// upload ripetuti che saturano la memoria. Per più processi serve uno store
// condiviso (es. Redis).
function rateLimiter({ windowMs, max }) {
  let hits = new Map();
  const t = setInterval(() => { hits = new Map(); }, windowMs);
  if (t.unref) t.unref();
  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    if (n > max) return res.status(429).json({ error: 'Troppe richieste. Riprova tra qualche minuto.' });
    next();
  };
}
const ordersLimiter = rateLimiter({ windowMs: 10 * 60 * 1000, max: 20 });

// Validazione email "ragionevole" (formato base; la verifica vera è il fatto
// che il cliente riceva la mail di consegna).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUBJECT_CLASSES = ['man', 'woman', 'person'];

// ============================================================
// 1. Crea ordine (stato: awaiting_payment). NESSUNA foto qui: il cliente
//    PRIMA paga, POI carica le foto (POST /api/orders/:id/photos). Vantaggio
//    GDPR: nessun dato biometrico salvato per chi non completa il pagamento.
// ============================================================
app.post('/api/orders', ordersLimiter, (req, res) => {
  try {
    const pkg = (req.body.package || 'standard').toLowerCase();
    if (!pay.PRICES[pkg]) return res.status(400).json({ error: 'Pacchetto non valido.' });

    // Email e consenso NON sono richiesti qui: l'email la raccoglie Stripe in
    // checkout, consenso e tipo soggetto si raccolgono in fase di caricamento
    // (subito prima delle foto). Così il clic sull'offerta va dritto a Stripe.
    const id = newId();
    const token = crypto.randomBytes(24).toString('base64url'); // segreto per-ordine

    const db = load();
    db[id] = {
      id, token, email: '', package: pkg, subjectClass: 'person', styles: [],
      status: 'awaiting_payment',
      priceCents: pay.priceCents(pkg),
      createdAt: new Date().toISOString(),
      consent: false, consentAt: null,
      photoCount: 0,
      tuneId: null, eta: null,
      images: [], promptsTotal: 0, promptsDone: 0,
    };
    save(db);

    res.json({
      orderId: id,
      token,
      status: 'awaiting_payment',
      amount: (pay.priceCents(pkg) / 100).toFixed(2),
      methods: { stripe: pay.stripeEnabled() },
      testMode: TEST_MODE,
      devPay: ALLOW_DEV_PAY,
    });
  } catch (e) {
    console.error('Errore /api/orders:', e.message);
    res.status(500).json({ error: 'Errore nella creazione dell\'ordine.' });
  }
});

// ============================================================
// 1bis. Caricamento foto DOPO il pagamento. Richiede token e ordine 'paid'.
//       Valida, normalizza con sharp, salva e AVVIA la generazione.
//       Ripetibile finché l'ordine è 'paid' (se le foto non passano la
//       validazione il cliente può ricaricare senza ripagare).
// ============================================================
app.post('/api/orders/:id/photos', ordersLimiter, uploadPhotos, async (req, res) => {
  try {
    const o = load()[req.params.id];
    if (!o || !tokenOk(o, req.query.t)) { rmTemp(req.files); return res.status(403).json({ error: 'Accesso non autorizzato.' }); }
    if (o.status === 'awaiting_payment') { rmTemp(req.files); return res.status(402).json({ error: 'Completa prima il pagamento.' }); }
    if (o.status !== 'paid') { rmTemp(req.files); return res.status(409).json({ error: 'Foto già caricate o ordine già avviato.' }); }
    // Foto già caricate (anche se l'avvio è fallito e l'ordine è tornato 'paid'):
    // niente re-upload, ci pensa il watchdog a riprovare la generazione.
    if (o.photoCount > 0) { rmTemp(req.files); return res.status(409).json({ error: 'Foto già caricate, generazione in corso.' }); }

    // Consenso + tipo soggetto raccolti QUI (subito prima dei dati biometrici).
    const consent = req.body.consent === 'true' || req.body.consent === 'on' || req.body.consent === true;
    if (!consent) { rmTemp(req.files); return res.status(400).json({ error: 'Devi accettare il consenso e i termini per continuare.' }); }
    let subjectClass = (req.body.subjectClass || 'person').toLowerCase();
    if (!SUBJECT_CLASSES.includes(subjectClass)) subjectClass = 'person';

    // Gate sul NUMERO caricato (non è uno "scarto": è solo il minimo per partire).
    if (!req.files || req.files.length < PHOTOS_MIN_UPLOAD) {
      rmTemp(req.files);
      return res.status(400).json({ error: `Carica almeno ${PHOTOS_MIN_UPLOAD} foto, varie per sfondo, luce, abbigliamento ed espressione.` });
    }

    const id = o.id;
    const dir = path.join(UPLOADS, id);
    fs.mkdirSync(dir, { recursive: true });

    // NIENTE SCARTI: si sistemano TUTTE le foto ricevute (raddrizza, toglie i
    // metadati EXIF/GPS, ridimensiona) e si allena su queste. Nessun messaggio
    // al cliente. L'unico stop è una foto davvero illeggibile (file corrotto):
    // su quella non si può allenare.
    try {
      for (let i = 0; i < req.files.length; i++) {
        await normalizePhoto(req.files[i].path, path.join(dir, `${i}.jpg`));
      }
    } catch (imgErr) {
      rmTemp(req.files);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      console.error(`[${id}] foto non leggibile:`, imgErr.message);
      return res.status(400).json({ error: 'Una delle foto non è leggibile. Usa immagini valide (JPEG, PNG o HEIC).' });
    }
    rmTemp(req.files);

    // Claim ATOMICO: solo se ancora 'paid' segniamo le foto e passiamo a 'training'.
    // Blocca avvii doppi da un secondo upload concorrente (che ora vede !== 'paid').
    const db = load();
    if (!db[id] || db[id].status !== 'paid') return res.status(409).json({ error: 'Ordine già avviato.' });
    db[id].photoCount = req.files.length;
    db[id].subjectClass = subjectClass;
    db[id].consent = true;
    db[id].consentAt = new Date().toISOString();
    db[id].status = 'training';
    save(db);
    console.log(`[${id}] foto sistemate dopo pagamento: ${req.files.length} — avvio generazione`);

    tryStartGeneration(id).catch((e) => console.error('Avvio generazione fallito:', e.response?.data || e.message));
    res.json({ ok: true, orderId: id });
  } catch (e) {
    rmTemp(req.files);
    console.error('Errore /api/orders/:id/photos:', e.message);
    res.status(500).json({ error: 'Errore nel caricamento delle foto.' });
  }
});

// ============================================================
// 2a. Checkout STRIPE → restituisce l'URL a cui reindirizzare
// ============================================================
app.post('/api/orders/:id/checkout/stripe', ordersLimiter, async (req, res) => {
  try {
    const o = load()[req.params.id];
    // Token + risposta uniforme: senza, l'endpoint sarebbe un oracolo di
    // esistenza ordini e un amplificatore di chiamate verso l'API Stripe.
    if (!o || !tokenOk(o, req.query.t)) return res.status(403).json({ error: 'Accesso non autorizzato.' });
    // Solo ordini ancora da pagare: evita un secondo pagamento su ordine già pagato.
    if (o.status !== 'awaiting_payment') return res.status(409).json({ error: 'Ordine già pagato o avviato.' });
    if (!PUBLIC_URL) return res.status(500).json({ error: 'PUBLIC_BASE_URL non configurato.' });
    // RIUSO sessione: se ne esiste una ancora 'open', restituisci quella invece di
    // crearne una nuova → niente doppio addebito da due tab/click.
    if (o.stripeSessionId) {
      try {
        const existing = await pay.getStripeSession(o.stripeSessionId);
        if (existing) {
          // sessione ancora valida → riusa la stessa URL (no doppia sessione)
          if (existing.status === 'open' && existing.url) return res.json({ url: existing.url });
          // già pagata ma webhook non ancora arrivato → NON creare una nuova
          // sessione (eviti il doppio addebito); l'ordine è in elaborazione.
          if (existing.status === 'complete' || existing.payment_status === 'paid') {
            return res.status(409).json({ error: 'Pagamento già ricevuto, in elaborazione.' });
          }
        }
      } catch (e) { /* sessione non recuperabile: ne creo una nuova */ }
    }
    const session = await pay.createStripeCheckout(o, PUBLIC_URL);
    // Salva l'id sessione per il riuso (load→modifica→save sincrono).
    const db = load();
    if (db[o.id]) { db[o.id].stripeSessionId = session.id; save(db); }
    res.json({ url: session.url });
  } catch (e) {
    console.error('Errore Stripe checkout:', e.message);
    res.status(500).json({ error: 'Errore nell\'avvio del pagamento Stripe.' });
  }
});

// ============================================================
// 3. Stato ordine (polling lato cliente) + consegna foto finite
// ============================================================
app.get('/api/orders/:id', (req, res) => {
  const o = load()[req.params.id];
  // Risposta UNIFORME per "non esiste" e "token errato": altrimenti la
  // differenza 404/403 rivelerebbe quali orderId esistono (enumerazione).
  if (!o || !tokenOk(o, req.query.t)) return res.status(403).json({ error: 'Accesso non autorizzato.' });
  const n = o.cleaned ? 0 : (o.resultCount || 0);
  const t = encodeURIComponent(req.query.t);
  // URL ASSOLUTE (la pagina di consegna accetta solo http(s)) servite dalla
  // route protetta da token qui sotto.
  const images = Array.from({ length: n }, (_, i) => `${PUBLIC_URL}/api/orders/${o.id}/result/${i}?t=${t}`);
  res.json({
    id: o.id, status: o.status,
    progress: `${o.promptsDone || 0}/${o.promptsTotal || 0}`,
    eta: o.eta || null, images,
  });
});

// Serve una foto FINITA al cliente (protetta dal token dell'ordine).
app.get('/api/orders/:id/result/:idx', (req, res) => {
  const o = load()[req.params.id];
  if (!o || !tokenOk(o, req.query.t)) return res.status(403).end();
  const idx = parseInt(req.params.idx, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx > 199) return res.status(400).end();
  const file = path.join(RESULTS, o.id, `${idx}.jpg`);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.type('jpeg').sendFile(file);
});

// Solo fuori produzione: simula il pagamento (marca 'paid'); poi il cliente
// carica le foto come nel flusso reale.
app.post('/api/orders/:id/dev-pay', (req, res) => {
  if (!ALLOW_DEV_PAY) return res.status(403).json({ error: 'Avvio senza pagamento non abilitato.' });
  try {
    const o = load()[req.params.id];
    if (!o || !tokenOk(o, req.query.t)) return res.status(403).json({ error: 'Accesso non autorizzato.' });
    markPaid(req.params.id, 'dev');
    res.json({ ok: true });
  } catch (e) {
    console.error('dev-pay ERRORE:', e.message);
    res.status(500).json({ error: 'Errore simulazione pagamento.' });
  }
});

// Catalogo stili (per la pagina d'ordine)
app.get('/api/styles', (req, res) => {
  res.json(STYLE_CATALOG.map(({ id, label, desc }) => ({ id, label, desc })));
});

app.get('/health', (req, res) => res.json({ ok: true, testMode: TEST_MODE }));

// ============================================================
// Helpers: pagamento confermato → ordine 'paid' (in attesa di foto).
// La generazione parte SOLO quando il cliente carica le foto (/photos).
// ============================================================
function markPaid(orderId, method) {
  const db = load();
  const o = db[orderId];
  if (!o || o.status !== 'awaiting_payment') return; // idempotente
  o.status = 'paid';
  o.paymentMethod = method;
  o.paidAt = new Date().toISOString();
  save(db);
  console.log(`[${orderId}] pagato con ${method} — in attesa del caricamento foto`);
}

// Avvio con recovery: se il training fallisce, l'ordine torna 'paid' e il watchdog
// riprova (max 3 tentativi). Cliente pagante ≠ buco nero: dopo l'ultimo
// tentativo parte un'email di allarme all'admin.
const MAX_START_ATTEMPTS = 3;

// Avvia il training del LoRA. Unico motore: fal-ai/flux-lora-portrait-trainer.
// - TEST_MODE: simula (niente rete) e porta l'ordine a 'lora_ready'.
// - FAL_KEY assente: non possiamo allenare → ordine in 'review' + avviso admin.
async function startTraining(orderId) {
  if (TEST_MODE) return mockTraining(orderId);
  if (falapi.falEnabled()) return startFalTraining(orderId);
  // Nessun motore di training configurato: lo gestisci a mano (concierge).
  const db = load();
  const o = db[orderId];
  if (o && o.status !== 'review') { o.status = 'review'; save(db); }
  await alertAdmin(`Training non configurato: ${orderId}`,
    `Ordine ${orderId}: manca FAL_KEY, impossibile allenare il LoRA in automatico.\nProcedi a mano e poi completa l'ordine dall'admin.`);
}

// Simulazione di training per i test (nessuna chiamata di rete).
function mockTraining(orderId) {
  const db = load();
  const o = db[orderId];
  if (!o) return;
  o.backend = 'fal';
  o.trigger = o.trigger || falapi.FAL_TRIGGER;
  o.loraUrl = 'test://lora';
  o.status = 'lora_ready';
  o.loraReadyAt = new Date().toISOString();
  save(db);
  console.log(`[${orderId}] (test) LoRA simulato pronto`);
}

async function tryStartGeneration(orderId) {
  try {
    await startTraining(orderId);
  } catch (e) {
    const detail = JSON.stringify(e.response?.data) || e.message;
    const db = load();
    const o = db[orderId];
    if (!o) return;
    o.status = 'paid'; // torna in coda per il watchdog
    o.startAttempts = (o.startAttempts || 0) + 1;
    o.lastStartError = detail;
    save(db);
    console.error(`[${orderId}] avvio generazione fallito (tentativo ${o.startAttempts}/${MAX_START_ATTEMPTS}):`, detail);
    if (o.startAttempts >= MAX_START_ATTEMPTS) {
      await alertAdmin(`ORDINE PAGATO BLOCCATO: ${orderId}`,
        `Ordine ${orderId} (${o.email}, ${o.package}) pagato ma generazione fallita ${o.startAttempts} volte.\nUltimo errore: ${detail}\nIntervieni manualmente.`);
    }
  }
}

// ============================================================
// Training del LoRA su fal-ai/flux-lora-portrait-trainer.
// Manda le foto già "sistemate" a fal, attende il LoRA (qualche minuto) e ne
// salva l'URL sull'ordine. La GENERAZIONE delle foto è il passo successivo.
// ============================================================
async function startFalTraining(orderId) {
  const dir = path.join(UPLOADS, orderId);

  // Marca l'inizio: backend='fal' fa sì che il watchdog non rimetta in coda
  // l'ordine mentre fal sta ancora allenando (il training dura minuti).
  {
    const db = load();
    const o = db[orderId];
    if (!o) return;
    o.status = 'training';
    o.backend = 'fal';
    o.trigger = o.trigger || falapi.FAL_TRIGGER;
    o.trainStartedAt = new Date().toISOString();
    save(db);
  }

  const o0 = load()[orderId];
  console.log(`[${orderId}] training LoRA su fal (trigger '${o0.trigger}')…`);
  const { loraUrl, configUrl, trigger, steps } = await falapi.trainLora({
    dir,
    trigger: o0.trigger,
    onLog: (m) => console.log(`[${orderId}] fal: ${m}`),
  });

  const db2 = load();
  const o = db2[orderId];
  if (!o) return; // ordine cancellato nel frattempo (GDPR)
  o.loraUrl = loraUrl;
  o.configUrl = configUrl || null;
  o.trigger = trigger;
  o.loraSteps = steps;
  o.status = 'lora_ready';
  o.loraReadyAt = new Date().toISOString();
  save(db2);
  console.log(`[${orderId}] LoRA pronto: ${loraUrl}`);

  // La generazione la fai tu (concierge): avvisa l'admin che il LoRA è pronto.
  // Quando hai le foto finite, le carichi dall'admin → "Completa ordine".
  await alertAdmin(`LoRA pronto: ${orderId}`,
    `Ordine ${orderId} (${o.email || 'email da Stripe'}, ${o.package}).\n` +
    `LoRA allenato su fal.\nURL LoRA: ${loraUrl}\nTrigger: ${trigger}\nStep: ${steps}\n` +
    `Genera le foto, poi caricale dall'admin (Completa ordine) per consegnarle al cliente.`);
}

// ============================================================
// Cancellazione automatica dei dati (GDPR): foto caricate +
// foto in entrata e uscita, dopo la finestra di conservazione.
// ============================================================
const RETENTION_HOURS = parseInt(process.env.RETENTION_HOURS || '48', 10);
// TTL breve per gli ordini MAI pagati: sono dati biometrici di chi non ha
// completato l'acquisto, vanno rimossi in fretta (default 120 min).
const PENDING_TTL_MIN = parseInt(process.env.PENDING_TTL_MINUTES || '120', 10);

async function cleanup() {
  const snapshot = load(); // sola lettura per decidere chi scade
  const now = Date.now();
  for (const id of Object.keys(snapshot)) {
    const o = snapshot[id];
    if (o.cleaned) continue;

    // Ordini mai pagati abbandonati: scadono presto (non hanno foto su disco,
    // ma teniamo pulito il registro). I 'paid' senza foto seguono la retention
    // normale (il cliente ha pagato: non li buttiamo dopo pochi minuti).
    if (o.status === 'awaiting_payment') {
      const ageMin = (now - new Date(o.createdAt).getTime()) / 60000;
      if (ageMin >= PENDING_TTL_MIN) {
        const db = load();
        const cur = db[id];
        if (cur && !cur.cleaned) {
          cur.cleaned = true;
          cur.cleanedAt = new Date().toISOString();
          cur.status = 'expired';
          save(db);
          console.log(`[${id}] ordine non pagato scaduto`);
        }
      }
      continue;
    }

    const ref = o.completedAt || o.createdAt;
    const ageH = (now - new Date(ref).getTime()) / 3600000;
    // cancella se: completato da oltre RETENTION_HOURS, oppure ordine fermo da molto tempo
    const expired = (o.completedAt && ageH >= RETENTION_HOURS) || ageH >= RETENTION_HOURS + 96;
    if (!expired) continue;

    // Cancella le foto del cliente (input) e le foto finite (output) dal disco.
    try { fs.rmSync(path.join(UPLOADS, id), { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(path.join(RESULTS, id), { recursive: true, force: true }); } catch (e) {}

    // Mutazione atomica: load → modifica sincrona → save, senza await in mezzo.
    const db = load();
    const cur = db[id];
    if (!cur || cur.cleaned) continue;
    cur.cleaned = true;
    cur.cleanedAt = new Date().toISOString();
    cur.images = [];
    cur.resultCount = 0;
    cur.status = 'expired';
    save(db);
    console.log(`[${id}] dati cancellati (GDPR)`);
  }
}
// Ogni 15 min: abbastanza frequente da onorare il TTL breve degli ordini non pagati.
setInterval(() => cleanup().catch((e) => console.error('cleanup:', e.message)), 15 * 60 * 1000);

// ============================================================
// WATCHDOG: rete di sicurezza contro gli ordini bloccati.
// 0) email di consegna non inviata → ritenta.
// 0fal) training fal bloccato troppo a lungo → avvisa l'admin.
// 1) Ordini 'paid' con foto ma training non avviato → riprova.
// ============================================================
const WATCHDOG_MIN = parseInt(process.env.WATCHDOG_MINUTES || '10', 10);

async function watchdog() {
  if (TEST_MODE) return; // in test i tune sono mock
  const now = Date.now();
  const snapshot = load(); // sola lettura per decidere chi controllare
  for (const id of Object.keys(snapshot)) {
    const o = snapshot[id];
    if (o.cleaned) continue;

    // 0) email di consegna non ancora inviata su ordine completato: ritenta.
    if (o.status === 'completed' && !o.emailSent) {
      await sendCompletionEmail(id);
      continue;
    }

    // 0fal) ordine in training su fal: NON rimetterlo in coda (il training dura
    //       minuti e ripartire significherebbe ripagare fal). Se resta bloccato
    //       troppo a lungo (probabile crash a metà), avvisa l'admin una volta sola.
    if (o.backend === 'fal' && o.status === 'training') {
      const ageMin = (now - new Date(o.trainStartedAt || o.paidAt || o.createdAt).getTime()) / 60000;
      const FAL_STUCK_MIN = parseInt(process.env.FAL_STUCK_MINUTES || '40', 10);
      if (ageMin >= FAL_STUCK_MIN && !o.falStuckAlerted) {
        const db = load();
        if (db[id] && !db[id].cleaned) { db[id].falStuckAlerted = true; save(db); }
        await alertAdmin(`Training fal bloccato: ${id}`,
          `Ordine ${id}: training fal fermo da ${Math.round(ageMin)} min. Controlla la dashboard fal o riavvia a mano.`);
      }
      continue;
    }

    // 1) pagato CON foto caricate ma avvio del training fallito: riprova.
    //    Gli ordini 'paid' SENZA foto sono in attesa del caricamento: non si toccano.
    if (o.status === 'paid' && (o.photoCount || 0) > 0 && (o.startAttempts || 0) < MAX_START_ATTEMPTS) {
      const ageMin = (now - new Date(o.paidAt || o.createdAt).getTime()) / 60000;
      if (ageMin >= 3) {
        console.log(`[${id}] watchdog: riprovo avvio training`);
        await tryStartGeneration(id);
      }
      continue;
    }
  }
}
setInterval(() => watchdog().catch((e) => console.error('watchdog:', e.message)), WATCHDOG_MIN * 60 * 1000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`photodin backend su http://localhost:${PORT}`);
  console.log(`  Stripe: ${pay.stripeEnabled() ? 'on' : 'off'} · TestMode: ${TEST_MODE ? 'on' : 'off'} · Watchdog: ogni ${WATCHDOG_MIN} min · Training: ${falapi.falEnabled() ? 'fal' : 'non configurato'}`);
  if (!PUBLIC_URL) console.warn('⚠  PUBLIC_BASE_URL non impostato: callback e pagamenti non funzioneranno.');
  if (!ADMIN_EMAIL) console.warn('⚠  ADMIN_EMAIL non impostato: nessun allarme per ordini bloccati.');
  if (ALLOW_DEV_PAY && !TEST_MODE) console.warn('⚠  ALLOW_DEV_PAY attivo FUORI dal test mode: chiunque può generare gratis!');
  if (IS_PROD && process.env.ALLOW_DEV_PAY === '1') console.warn('ℹ  ALLOW_DEV_PAY ignorato: in produzione l\'avvio senza pagamento è sempre disattivo.');
});
