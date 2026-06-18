// admin.js — elenca gli ordini (sola lettura). Le credenziali Basic Auth sono
// già fornite dal browser (prompt all'apertura di /admin) e vengono inviate in
// automatico anche su /api/admin/orders. Nessun segreto qui dentro.
'use strict';

const rowsEl = document.getElementById('rows');
const emptyEl = document.getElementById('empty');
const countEl = document.getElementById('count');
const filterEl = document.getElementById('filter');
const refreshEl = document.getElementById('refresh');

let allOrders = [];

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtDate(iso) {
  if (!iso) return '<span class="mut">—</span>';
  const d = new Date(iso);
  if (isNaN(d)) return '<span class="mut">—</span>';
  return d.toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function statusLabel(s) {
  const map = {
    awaiting_payment: 'Da pagare', paid: 'Pagato', training: 'Training',
    generating: 'Generazione', lora_ready: 'LoRA pronto', completed: 'Completato',
    review: 'Da rivedere', expired: 'Scaduto',
  };
  return map[s] || s || '—';
}

function render() {
  const f = filterEl.value;
  const list = f ? allOrders.filter((o) => o.status === f) : allOrders;
  countEl.textContent = `${list.length} ordini` + (f ? ` (su ${allOrders.length})` : '');
  emptyEl.hidden = list.length > 0;

  rowsEl.innerHTML = list.map((o) => {
    const lora = o.loraUrl
      ? `<a href="${esc(o.loraUrl)}" target="_blank" rel="noopener">scarica</a>` + (o.trigger ? ` <code>${esc(o.trigger)}</code>` : '')
      : '<span class="mut">—</span>';
    const link = o.link
      ? `<a href="${esc(o.link)}" target="_blank" rel="noopener">apri</a>` + (o.emailSent ? '' : ' <span class="mut">(no email)</span>')
      : '<span class="mut">—</span>';
    const email = o.email ? esc(o.email) : '<span class="mut">—</span>';
    return `<tr data-id="${esc(o.id)}">
      <td>${fmtDate(o.createdAt)}</td>
      <td><code>${esc(o.id)}</code></td>
      <td>${esc(o.package)}</td>
      <td><span class="pill s-${esc(o.status)}">${esc(statusLabel(o.status))}</span></td>
      <td>${email}</td>
      <td>${o.photoCount || 0}</td>
      <td>${esc(o.progress)}</td>
      <td>${esc(o.backend || '—')}</td>
      <td>${lora}</td>
      <td>${link}</td>
    </tr>`;
  }).join('');

  // riga cliccabile → scheda dettaglio (ma non quando clicchi un link <a>)
  Array.from(rowsEl.querySelectorAll('tr')).forEach((tr) => {
    tr.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      openDetail(tr.getAttribute('data-id'));
    });
  });
}

async function load() {
  countEl.textContent = 'carico…';
  try {
    const r = await fetch('/api/admin/orders', { headers: { 'Accept': 'application/json' } });
    if (!r.ok) { countEl.textContent = 'errore ' + r.status; return; }
    const data = await r.json();
    allOrders = data.orders || [];
    render();
  } catch (e) {
    countEl.textContent = 'errore di rete';
  }
}

// ---- scheda dettaglio ordine ----
const overlay = document.getElementById('overlay');
const mTitle = document.getElementById('m-title');
const mBody = document.getElementById('m-body');
const mClose = document.getElementById('m-close');

function closeDetail() { overlay.classList.remove('open'); mBody.innerHTML = '…'; }
mClose.addEventListener('click', closeDetail);
overlay.addEventListener('click', (e) => { if (e.target === overlay) closeDetail(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });

function field(k, v) {
  return `<div><span class="k">${esc(k)}</span>${v == null || v === '' ? '<span class="mut">—</span>' : v}</div>`;
}

async function openDetail(id) {
  if (!id) return;
  mTitle.textContent = 'Ordine ' + id;
  mBody.innerHTML = 'carico…';
  overlay.classList.add('open');
  try {
    const r = await fetch('/api/admin/orders/' + encodeURIComponent(id));
    if (!r.ok) { mBody.innerHTML = 'Errore ' + r.status; return; }
    const o = await r.json();

    const meta = '<div class="meta">'
      + field('Email', o.email ? esc(o.email) : null)
      + field('Stato', esc(statusLabel(o.status)))
      + field('Pacchetto', esc(o.package))
      + field('Soggetto', o.subjectClass ? esc(o.subjectClass) : null)
      + field('Motore', o.backend ? esc(o.backend) : null)
      + field('Trigger', o.trigger ? '<code>' + esc(o.trigger) + '</code>' : null)
      + field('Creato', fmtDate(o.createdAt))
      + field('Pagato', fmtDate(o.paidAt))
      + field('Consenso', fmtDate(o.consentAt))
      + field('Completato', fmtDate(o.completedAt))
      + field('Avanzamento', esc(o.progress))
      + field('Email inviata', o.emailSent ? 'sì' : 'no')
      + field('LoRA', o.loraUrl ? '<a href="' + esc(o.loraUrl) + '" target="_blank" rel="noopener">scarica</a>' : null)
      + field('Consegna', o.link ? '<a href="' + esc(o.link) + '" target="_blank" rel="noopener">apri pagina cliente</a>' : null)
      + '</div>';

    const inputs = o.cleaned
      ? '<p class="mut">Foto cancellate (GDPR).</p>'
      : (o.photos && o.photos.length
        ? '<div class="grid">' + o.photos.map((u) => '<img loading="lazy" src="' + esc(u) + '" alt="foto cliente">').join('') + '</div>'
        : '<p class="mut">Nessuna foto caricata.</p>');

    const outputs = o.images && o.images.length
      ? '<div class="grid">' + o.images.map((u) => '<img loading="lazy" src="' + esc(u) + '" alt="foto generata">').join('') + '</div>'
      : '<p class="mut">Ancora nessuna foto generata.</p>';

    const complete = o.cleaned ? '' :
      '<div class="sec-title">Completa ordine — carica le foto finite</div>'
      + '<div class="complete"><input type="file" id="m-files" multiple accept="image/*">'
      + ' <button id="m-complete-btn">Carica e consegna</button>'
      + ' <span id="m-complete-msg" class="mut"></span>'
      + '<p class="mut" style="margin:8px 0 0">Sostituisce eventuali foto già consegnate, segna l\'ordine come completato e invia l\'email al cliente.</p></div>';

    mBody.innerHTML = meta
      + '<div class="sec-title">Foto caricate dal cliente (' + (o.photoCount || 0) + ')</div>' + inputs
      + '<div class="sec-title">Foto consegnate (' + (o.images ? o.images.length : 0) + ')</div>' + outputs
      + complete;

    const btn = document.getElementById('m-complete-btn');
    if (btn) btn.addEventListener('click', () => completeOrder(o.id));
  } catch (e) {
    mBody.innerHTML = 'Errore di rete.';
  }
}

async function completeOrder(id) {
  const inp = document.getElementById('m-files');
  const msg = document.getElementById('m-complete-msg');
  if (!inp || !inp.files || !inp.files.length) { if (msg) msg.textContent = 'Seleziona almeno una foto.'; return; }
  const fd = new FormData();
  for (const f of inp.files) fd.append('photos', f);
  msg.textContent = 'carico ' + inp.files.length + ' foto…';
  try {
    const r = await fetch('/api/admin/orders/' + encodeURIComponent(id) + '/complete', { method: 'POST', body: fd });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { msg.textContent = 'Errore: ' + (data.error || r.status); return; }
    msg.textContent = '✓ Consegnate ' + data.results + ' foto, email inviata.';
    load();
    openDetail(id);
  } catch (e) {
    msg.textContent = 'Errore di rete.';
  }
}

filterEl.addEventListener('change', render);
refreshEl.addEventListener('click', load);
load();
