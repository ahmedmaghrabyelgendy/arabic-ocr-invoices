// Two-scale invoice recognition.
//
// Tesseract reads different font sizes best at different scales: on our
// seeded invoices the 1x (300 DPI) pass reads the big vendor line well but
// misreads small body text («سلطة» -> «dal», «450.00» -> «0»), while a 2x
// upscale reads the body perfectly but drops the oversized vendor line
// (glyphs ~200px tall exceed what the LSTM handles). Neither scale alone
// is reliable, so every image is recognized TWICE — original and 2x
// (jimp bicubic, pure JS, no native deps) — and the two parses are merged:
//   - vendor / date: first non-null wins (1x first).
//   - items: union by normalized name; on duplicates the 2x values win
//     (2x reads body numbers better).
//   - total: the candidate consistent with the merged items sum wins;
//     otherwise the 2x total, else the 1x total (a deliberate mismatch
//     between stated total and items sum is preserved this way).
//   - confidence: the higher of the two passes.
// If the 2x pass fails for any reason, the 1x result is used alone.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Jimp = require('jimp');
const { recognizeImage } = require('./ocr');
const { parseInvoiceText, normalizeForMatch, classifyInvoice } = require('./parse');

const TOTAL_TOLERANCE_CENTS = 100;

async function upscale2x(imagePath) {
  const img = await Jimp.read(imagePath);
  img.resize(img.bitmap.width * 2, img.bitmap.height * 2, Jimp.RESIZE_BICUBIC);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ocr2x-')), 'upscaled.png');
  await img.writeAsync(tmp);
  return tmp;
}

function mergeParses(a, b) {
  const vendor = a.vendor || b.vendor || null;
  const invoice_date = a.invoice_date || b.invoice_date || null;

  // Items: union by normalized name. On duplicates, prefer the version
  // whose line total is internally consistent (qty x unit == line total);
  // the 2x pass reads body numbers better overall, but it can also misread
  // a digit the 1x pass got right (e.g. 30.00 -> 20.00), so consistency —
  // not the pass — decides. Ties go to the 2x version.
  const consistent = (it) =>
    Math.abs(it.line_total_cents - Math.round(it.qty * it.unit_price_cents)) <= 1;
  const byName = new Map();
  for (const it of a.items || []) byName.set(normalizeForMatch(it.name), it);
  for (const it of b.items || []) {
    const key = normalizeForMatch(it.name);
    const prev = byName.get(key);
    if (!prev || consistent(it) || !consistent(prev)) byName.set(key, it);
  }
  const items = [...byName.values()];

  const sum = items.reduce((s, it) => s + (it.line_total_cents || 0), 0);
  let total_cents = null;
  for (const cand of [b.total_cents, a.total_cents]) {
    if (cand !== null && cand !== undefined && Math.abs(cand - sum) <= TOTAL_TOLERANCE_CENTS) {
      total_cents = cand;
      break;
    }
  }
  if (total_cents === null) {
    total_cents = b.total_cents !== null && b.total_cents !== undefined
      ? b.total_cents : (a.total_cents !== null && a.total_cents !== undefined ? a.total_cents : null);
  }

  const category = classifyInvoice(vendor, items);
  return { vendor, invoice_date, total_cents, items, category };
}

// Recognize one invoice image. Returns { parsed, confidence, rawText }.
async function recognizeInvoice(imagePath) {
  const passA = await recognizeImage(imagePath); // throws OCR_UNAVAILABLE
  let passB = null;
  let upscaledPath = null;
  try {
    upscaledPath = await upscale2x(imagePath);
    passB = await recognizeImage(upscaledPath);
  } catch {
    passB = null; // 2x is a bonus pass; 1x alone still works
  } finally {
    if (upscaledPath) fs.unlink(upscaledPath, () => {});
  }

  if (!passB) {
    const parsed = parseInvoiceText(passA.text);
    return { parsed, confidence: passA.confidence, rawText: passA.text };
  }
  const parsedA = parseInvoiceText(passA.text);
  const parsedB = parseInvoiceText(passB.text);
  const parsed = mergeParses(parsedA, parsedB);
  const rawText = passA.text + '\n\n--- قراءة مكبّرة (2x) ---\n\n' + passB.text;
  return { parsed, confidence: Math.max(passA.confidence, passB.confidence), rawText };
}

module.exports = { recognizeInvoice, mergeParses };
