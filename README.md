# photodin — Backend

Servizio di headshot AI. Flusso **pay-first**: il cliente paga, carica le foto,
il sito allena un **LoRA del volto su [fal](https://fal.ai)**; la generazione
delle foto è **concierge** (le carichi tu dall'admin) e il sito le consegna.

## Flusso

1. Il cliente sceglie un pacchetto → paga con **Stripe** (l'email la raccoglie Stripe).
2. Webhook Stripe (verifica importo/valuta) → ordine `paid`.
3. Redirect alla pagina di caricamento → il cliente carica **15 foto**.
4. Il sito **sistema** le foto (`sharp`: raddrizza, toglie i metadati, ridimensiona) — niente scarti.
5. Le foto vanno su **fal** → training del LoRA → stato `lora_ready` (+ avviso admin).
6. **Tu generi** le foto dal LoRA (ComfyUI/RunPod) e le carichi dall'admin (*Completa ordine*).
7. Il sito segna `completed`, manda l'**email** (Brevo) e mostra le foto nella pagina protetta dal token.
8. Dopo `RETENTION_HOURS` foto in entrata/uscita vengono **cancellate** (GDPR).

## Pagine e API principali

- `/` ordine + pagamento · `/carica.html` upload · `/grazie.html` consegna (protetta da token)
- `/admin` pannello ordini (Basic Auth: `ADMIN_USER` / `ADMIN_PASSWORD`)
- `POST /api/orders`, `POST /api/orders/:id/checkout/stripe`, `POST /api/orders/:id/photos`
- `POST /api/webhooks/stripe`
- `GET /api/admin/orders`, `GET /api/admin/orders/:id`, `POST /api/admin/orders/:id/complete`

## Configurazione

Vedi **`.env.example`** per l'elenco completo delle variabili e **`COLLEGARE-TUTTO.md`**
per il setup passo-passo su Render. In breve:

- Obbligatorie: `CALLBACK_SECRET`, `PUBLIC_BASE_URL`, `ADMIN_PASSWORD`
- Prova gratis: `TEST_MODE=1` (training simulato) + chiavi Stripe di **test**
- Training vero: `FAL_KEY` (togli `TEST_MODE`)
- Email: `BREVO_API_KEY`, `EMAIL_FROM`
- Dati permanenti: disco Render + `DATA_DIR=/var/data`

## Sviluppo

```
npm install
CALLBACK_SECRET=dev TEST_MODE=1 ADMIN_PASSWORD=dev npm start
npm test
```
