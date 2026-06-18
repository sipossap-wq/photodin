// fal.js — training automatico del LoRA del volto su fal.
// Endpoint: fal-ai/flux-lora-portrait-trainer (allena, NON genera).
// Flusso: zip delle foto già "sistemate" → upload su fal → training → URL del LoRA.
//
// Abilitazione: serve la variabile d'ambiente FAL_KEY. Senza, falEnabled()=false
// e il sito resta sul percorso precedente (utile per i test e in locale).
//
// Note:
// - le foto le ritaglia fal stesso (subject_crop=true di default), quindi qui
//   non serve il rilevamento volto: noi mandiamo solo i JPEG puliti.
// - il training è asincrono (qualche minuto): usiamo subscribe() che attende il
//   risultato; va chiamato in background (non dentro la risposta HTTP al cliente).

const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { fal } = require('@fal-ai/client');

const FAL_KEY = process.env.FAL_KEY || '';
// Parola-chiave del LoRA, da riusare poi nei prompt di generazione.
const FAL_TRIGGER = process.env.FAL_TRIGGER || 'lpqt2';
// Step di training (il default di fal è 2500; per i ritratti 1000-1500 bastano).
const FAL_STEPS = parseInt(process.env.FAL_STEPS || '1200', 10);

if (FAL_KEY) fal.config({ credentials: FAL_KEY });

function falEnabled() { return !!FAL_KEY; }

// Comprime in memoria i JPEG/PNG della cartella in un unico zip (richiesto da
// images_data_url). Le foto sono già normalizzate da sharp (niente metadati).
function zipPhotos(dir) {
  const zip = new AdmZip();
  let n = 0;
  for (const fn of fs.readdirSync(dir).sort()) {
    if (/\.(jpe?g|png)$/i.test(fn)) { zip.addLocalFile(path.join(dir, fn)); n++; }
  }
  if (n === 0) throw new Error('nessuna foto da zippare in ' + dir);
  return { buffer: zip.toBuffer(), count: n };
}

// Allena il LoRA sul dataset della cartella. Ritorna { loraUrl, configUrl, trigger, steps }.
// onLog(msg) opzionale per i log di avanzamento.
async function trainLora({ dir, trigger = FAL_TRIGGER, steps = FAL_STEPS, onLog } = {}) {
  if (!FAL_KEY) throw new Error('FAL_KEY non impostata: training fal non disponibile.');

  const { buffer, count } = zipPhotos(dir);
  if (onLog) onLog(`zip creato: ${count} foto`);

  // Carico lo zip su fal e ottengo l'URL da passare al trainer.
  const imagesUrl = await fal.storage.upload(new Blob([buffer], { type: 'application/zip' }));
  if (onLog) onLog('zip caricato su fal, avvio training…');

  const result = await fal.subscribe('fal-ai/flux-lora-portrait-trainer', {
    input: {
      images_data_url: imagesUrl,
      trigger_phrase: trigger,
      steps,
      // subject_crop=true (default): fal ritaglia il soggetto dalle foto.
    },
    logs: true,
    onQueueUpdate: (u) => {
      if (onLog && u.status === 'IN_PROGRESS') {
        (u.logs || []).forEach((l) => l && l.message && onLog(l.message));
      }
    },
  });

  const data = result.data || result;
  const loraUrl = data.diffusers_lora_file && data.diffusers_lora_file.url;
  const configUrl = data.config_file && data.config_file.url;
  if (!loraUrl) {
    throw new Error('fal: risposta senza diffusers_lora_file.url → ' + JSON.stringify(data).slice(0, 600));
  }
  return { loraUrl, configUrl, trigger, steps };
}

module.exports = { falEnabled, trainLora, FAL_TRIGGER, FAL_STEPS };
