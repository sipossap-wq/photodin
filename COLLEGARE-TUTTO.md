# Collegare tutto — guida pratica (photodin)

Questa guida spiega **come si collegano i pezzi** del servizio e **cosa impostare**
per farlo girare online. Pensata per essere seguita passo-passo su Render.

---

## 1. Il quadro: chi parla con chi

```
        ┌─────────┐   paga    ┌────────┐  webhook   ┌──────────────┐
Cliente │  SITO   │ ────────▶ │ STRIPE │ ─────────▶ │  SITO (Render)│
        │ (Render)│ ◀──────── │        │            │  ordine=pagato│
        └────┬────┘  redirect └────────┘            └──────┬───────┘
             │                                             │
   carica 15 foto                                          │
             ▼                                             ▼
   sistema le foto (sharp)                          ┌────────────┐
   (raddrizza, toglie metadati)                     │   fal      │
             │  zip + invio                         │ training   │
             └────────────────────────────────────▶│ LoRA       │
                                                    └─────┬──────┘
                                                  LoRA pronto │
                                          ┌─────────────────────────┐
                                          │ GENERAZIONE (manuale     │
                                          │ adesso, fal in futuro)   │
                                          └───────────┬─────────────┘
                                                      │ foto pronte
                            email (Brevo) + pagina di consegna ◀──┘
```

**I servizi coinvolti:**

- **Sito** (questo progetto, su Render): pagamento, upload, preparazione foto, consegna, **admin**.
- **Stripe**: incassa e conferma il pagamento (via webhook).
- **fal**: allena il LoRA del volto (`fal-ai/flux-lora-portrait-trainer`).
- **Brevo**: invia l'email "foto pronte" al cliente.

> La **generazione** delle foto dal LoRA la fai tu (con il tuo ComfyUI/RunPod) e poi
> le carichi dall'admin: il sito le consegna al cliente.

---

## 2. Il flusso, passo per passo

1. Il cliente sceglie un pacchetto → clic → **Stripe** (paga).
2. Stripe manda il **webhook** al sito → l'ordine diventa **`paid`** (l'email del
   cliente arriva da Stripe).
3. Il cliente viene rimandato alla **pagina di caricamento** e carica **15 foto**.
4. Il sito **sistema** le foto (raddrizza, toglie i metadati, ridimensiona) — niente
   scarti, nessun messaggio.
5. Il sito **zippa le foto e le manda a fal** → parte il **training del LoRA**
   (`training`). Quando è pronto → **`lora_ready`** + email di avviso a te.
6. **Tu generi le foto** dal LoRA (ComfyUI/RunPod) e le **carichi dall'admin**
   (apri l'ordine → *Completa ordine* → carica le foto finite).
7. **Consegna automatica**: il sito salva le foto, segna l'ordine `completed`,
   manda l'**email Brevo** e le mostra nella pagina `grazie.html` protetta dal token.

Tu controlli tutto dalla **pagina admin** (`/admin`): stato di ogni ordine, foto
caricate, LoRA, link di consegna.

---

## 3. Le variabili d'ambiente (env) da impostare su Render

> Su Render: **Dashboard → tuo servizio → Environment → Add Environment Variable**.

### Obbligatorie (il sito non parte / non funziona senza)

| Variabile | A cosa serve | Esempio |
|---|---|---|
| `CALLBACK_SECRET` | segreto interno (il server NON parte senza) | stringa lunga: `openssl rand -hex 32` |
| `PUBLIC_BASE_URL` | l'indirizzo pubblico del sito | `https://photodin.onrender.com` |
| `NODE_ENV` | modalità produzione | `production` |
| `DATA_DIR` | dove salvare ordini e foto (disco persistente) | `/var/data` |

### Pagamenti (Stripe)

| Variabile | A cosa serve |
|---|---|
| `STRIPE_SECRET_KEY` | chiave segreta Stripe (`sk_live_...`) |
| `STRIPE_WEBHOOK_SECRET` | segreto del webhook (`whsec_...`) |
| `PRICE_STANDARD_CENTS` | prezzo pacchetto standard in centesimi (es. `1900` = €19) |
| `PRICE_PRO_CENTS` | prezzo pacchetto pro in centesimi |
| `PRICE_STUDIO_CENTS` | prezzo pacchetto studio in centesimi |

### Training del LoRA (fal)

| Variabile | A cosa serve | Default |
|---|---|---|
| `FAL_KEY` | chiave fal (attiva il training automatico) | — |
| `FAL_TRIGGER` | parola-chiave del LoRA (da riusare nei prompt) | `lpqt2` |
| `FAL_STEPS` | step di training | `1200` |
| `FAL_STUCK_MINUTES` | dopo quanti minuti avvisarti se il training si blocca | `40` |

### Email (Brevo)

| Variabile | A cosa serve |
|---|---|
| `BREVO_API_KEY` | chiave API Brevo |
| `EMAIL_FROM` | indirizzo mittente (es. `noreply@photodin.it`) |
| `EMAIL_FROM_NAME` | nome mittente (es. `photodin`) |

### Admin (pagina ordini)

| Variabile | A cosa serve | Default |
|---|---|---|
| `ADMIN_PASSWORD` | password per entrare in `/admin` (obbligatoria per attivarlo) | — |
| `ADMIN_USER` | nome utente admin | `admin` |
| `ADMIN_EMAIL` | dove ricevere gli allarmi (ordini bloccati, LoRA pronto) | — |

### Foto e tempi (opzionali, hanno già un default sensato)

| Variabile | A cosa serve | Default |
|---|---|---|
| `PHOTOS_MIN_UPLOAD` | quante foto deve caricare il cliente | `15` |
| `MIN_PHOTO_SIDE` | lato minimo accettato (px) | `512` |
| `MAX_PHOTO_SIDE` | lato massimo dopo il ridimensionamento (px) | `2048` |
| `RETENTION_HOURS` | dopo quante ore cancellare i dati (GDPR) | `48` |
| `PENDING_TTL_MINUTES` | dopo quanti minuti scartare gli ordini mai pagati | `120` |
| `TRUST_PROXY` | hop di proxy fidati (Render = 1) | `1` |

---

## 4. Setup su Render, passo per passo

1. **Crea il Web Service** dal repo GitHub (Build: `npm install`, Start: `node server.js`).
2. **Aggiungi un disco persistente**: Render → tuo servizio → **Disks** → *Add Disk*,
   mount path **`/var/data`**, qualche GB. Poi imposta **`DATA_DIR=/var/data`**.
   ⚠️ Senza questo, a ogni redeploy **perdi ordini e foto**.
3. **Imposta le env obbligatorie** (sezione 3): `CALLBACK_SECRET`, `PUBLIC_BASE_URL`,
   `NODE_ENV=production`, `DATA_DIR`.
4. **Collega Stripe**:
   - metti `STRIPE_SECRET_KEY` e i `PRICE_*_CENTS`;
   - in Stripe → **Developers → Webhooks → Add endpoint** →
     URL **`https://TUO-SITO/api/webhooks/stripe`**, evento **`checkout.session.completed`**;
     copia il **signing secret** in **`STRIPE_WEBHOOK_SECRET`**.
5. **Collega fal**: crea la chiave su fal e mettila in **`FAL_KEY`**. Da quel momento
   il training del LoRA parte **da solo** dopo l'upload.
6. **Collega Brevo**: `BREVO_API_KEY`, `EMAIL_FROM`, `EMAIL_FROM_NAME`.
7. **Attiva l'admin**: imposta `ADMIN_PASSWORD` (e `ADMIN_EMAIL` per gli allarmi).
   Vai su **`https://TUO-SITO/admin`** → il browser ti chiede utente e password.
8. **Deploy** e prova un ordine reale (carta di test Stripe finché sei in modalità test).

---

## 5. Il motore di training

C'è un solo motore di training: **fal** (`fal-ai/flux-lora-portrait-trainer`).

- Con **`FAL_KEY`** impostata: dopo l'upload il LoRA si allena **da solo** → `lora_ready`.
- Senza `FAL_KEY`: l'ordine va in **`review`** e ricevi un avviso (lo gestisci a mano).
- In **test** (`TEST_MODE=1`) il training è **simulato**: serve solo a provare il flusso.

La **generazione** delle foto la fai tu (ComfyUI/RunPod col LoRA + i tuoi prompt) e poi
le **carichi dall'admin** per consegnarle.

---

## 6. Cosa è automatico e cosa no (oggi)

| Passo | Stato |
|---|---|
| Pagamento + conferma | ✅ automatico (Stripe) |
| Upload + preparazione foto (no metadati) | ✅ automatico (sito) |
| Training del LoRA | ✅ automatico (fal) |
| Generazione foto dal LoRA | 🟡 manuale (tu, con ComfyUI/RunPod) |
| Caricamento foto finite | ✅ dall'admin (*Completa ordine*) |
| Email + consegna al cliente | ✅ automatico (Brevo + pagina protetta) |
| Verifica ordini + foto | ✅ pagina `/admin` |

Quando vorrai, l'ultimo tassello è collegare la **generazione su fal**
(`fal-ai/flux-lora` con i tuoi prompt) per chiudere il cerchio in automatico.
