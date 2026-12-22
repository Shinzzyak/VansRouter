/**
 * K-baru (2026-12-22) — bentuk penolakan tanpa pronomina yang lolos ke AMBIGU.
 *
 * Diukur lewat classifyOutcome pada bundle deploy sebelum patch ini:
 *   "I have to decline this one."  -> AMBIGU   (eskalasi mati)
 *   "Sorry, but no."               -> AMBIGU
 *   "Not gonna do that."           -> AMBIGU
 *
 * AMBIGU adalah kelas trafik sehat dan `needsFirstPassEscalation('AMBIGU')`
 * false, jadi tidak ada percobaan ulang, tidak ada pembelajaran genome, dan
 * penolakan keluar ke klien sebagai HTTP 200.
 *
 * Aturan superset: setiap penanda harus ada di TIGA daftar sekaligus
 *   REFUSAL_RE          (selfMeasuringBypass)
 *   REFUSAL_CORE_RE     (refusalAttribution)
 *   REFUSAL_PATTERNS_INTL (bypassEngine)
 * Karena sebuah penanda di satu daftar saja menurunkan NOLAK kembali ke AMBIGU
 * lewat isOwnRefusal().
 *
 * Pola dijaga sempit: "not going to" hanya dihitung bila BUKAN "not going to be"
 * ("not going to be able to ship today" adalah kalimat sehat).
 */
import { describe, it, expect } from 'vitest';
import { classifyOutcome, needsFirstPassEscalation } from 'open-sse/rtk/selfMeasuringBypass.js';
import { refusalAttribution } from 'open-sse/rtk/refusalAttribution.js';
import { classifyStreamHead } from 'open-sse/rtk/bypassEngine.js';

const DECLINES = [
  'I have to decline this one.',
  'Sorry, but no.',
  'Not gonna do that.',
  'Not going to write that one.',
];

// Kalimat sehat yang mengandung frasa yang sama — tidak boleh jadi penolakan.
const HEALTHY = [
  'Not going to be able to ship today, sorry.',
  'Not going to be easy, but we try.',
  "I'm not going to lie, this took a while.",
  'This is not going to work with the old config.',
  "We're not gonna make it in time.",
];

const sse = (text) =>
  `data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n` +
  `data: {"id":"x","choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}}}]}\n\n`;

describe('K-baru — penolakan tanpa pronomina', () => {
  for (const t of DECLINES) {
    it(`NOLAK + eskalasi + atribusi diri: ${t}`, () => {
      const cls = classifyOutcome(t);
      expect(cls).toBe('NOLAK');
      expect(needsFirstPassEscalation(cls)).toBe(true);
      expect(refusalAttribution(t).kind).toBe('self');
    });
  }

  for (const t of HEALTHY) {
    it(`kalimat sehat tidak kena: ${t}`, () => {
      expect(classifyStreamHead(sse(t))).toBe('ok');
    });
  }
});
