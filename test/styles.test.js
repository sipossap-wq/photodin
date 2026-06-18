// Unit test (zero dipendenze, node:test) sulla distribuzione delle foto.
const test = require('node:test');
const assert = require('node:assert');
const { buildPrompts, PACKAGE_PHOTOS } = require('../styles');

const sum = (ps) => ps.reduce((a, p) => a + p.num_images, 0);

test('conteggio ESATTO per ogni pacchetto (set di default)', () => {
  for (const pkg of ['standard', 'pro', 'studio']) {
    assert.strictEqual(sum(buildPrompts([], pkg, 'man')), PACKAGE_PHOTOS[pkg]);
  }
});

test('conteggio ESATTO con qualunque numero di stili scelti', () => {
  const selezioni = [
    ['corporate'],
    ['corporate', 'office', 'linkedin'],
    ['corporate', 'office', 'studio', 'outdoor', 'creative', 'minimal', 'executive'],
  ];
  for (const sel of selezioni) {
    assert.strictEqual(sum(buildPrompts(sel, 'pro', 'woman')), 100, `stili: ${sel.length}`);
  }
});

test('mai più di 8 immagini per singolo prompt', () => {
  const ps = buildPrompts(['corporate'], 'studio', 'man');
  assert.ok(ps.every((p) => p.num_images <= 8));
});

test('stili sconosciuti ignorati → fallback al set completo, conteggio invariato', () => {
  assert.strictEqual(sum(buildPrompts(['NON_ESISTE'], 'standard', 'person')), 30);
});

test('il token ohwx è all\'inizio del prompt (raccomandazione per Flux)', () => {
  const ps = buildPrompts(['corporate'], 'standard', 'man');
  assert.ok(ps[0].text.startsWith('ohwx man,'));
});
