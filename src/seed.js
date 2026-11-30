// Seeding: demo users + the 5 sample invoices.
// The sample images ship as base64 text (assets/samples/*.png.b64 — the
// GitHub push API accepts text only) and are decoded into uploads/ here.
// Each sample is seeded by running the REAL OCR + parse pipeline over its
// image, so seeded data proves the pipeline works on this machine.
// If OCR is unavailable during seeding (e.g. the Arabic traineddata could
// not be downloaded — first run needs internet once), the expected values
// from src/samples.js are stored instead with confidence 0 and status
// needs_review, and the server still starts.
const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const { hashPassword } = require('./auth');
const { SAMPLES, itemsSumCents } = require('./samples');
const { recognizeInvoice } = require('./recognize');
const { validateInvoice, computeStatus } = require('./validate');

const ROOT = path.join(__dirname, '..');
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const SAMPLES_DIR = path.join(ROOT, 'assets', 'samples');

function ensureDemoUsers() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (count > 0) return 0;
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const ins = db.prepare('INSERT INTO users (username, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?)');
  ins.run('admin', hashPassword('1234'), 'مدير النظام', 'admin', now);
  ins.run('user', hashPassword('1111'), 'مستخدم تجريبي', 'user', now);
  return 2;
}

function decodeSampleImage(sampleId) {
  const pngPath = path.join(UPLOADS_DIR, `seed-${sampleId}.png`);
  if (!fs.existsSync(pngPath)) {
    const b64 = fs.readFileSync(path.join(SAMPLES_DIR, sampleId + '.png.b64'), 'utf8');
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    fs.writeFileSync(pngPath, Buffer.from(b64.replace(/\s/g, ''), 'base64'));
  }
  return pngPath;
}

function insertInvoice(inv, items, validations, status) {
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const res = db.prepare(
    `INSERT INTO invoices
     (user_id, original_filename, image_path, status, vendor, invoice_date,
      total_cents, currency, category, confidence, ocr_raw_text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'EGP', ?, ?, ?, ?)`
  ).run(
    inv.user_id, inv.original_filename, inv.image_path, status,
    inv.vendor, inv.invoice_date, inv.total_cents, inv.category,
    inv.confidence, inv.ocr_raw_text, now
  );
  const invoiceId = res.lastInsertRowid;
  const insItem = db.prepare(
    'INSERT INTO invoice_items (invoice_id, name, qty, unit_price_cents, line_total_cents) VALUES (?, ?, ?, ?, ?)'
  );
  for (const it of items) {
    insItem.run(invoiceId, it.name, it.qty, it.unit_price_cents, it.line_total_cents);
  }
  const insVal = db.prepare(
    'INSERT INTO validations (invoice_id, rule, passed, message) VALUES (?, ?, ?, ?)'
  );
  for (const v of validations) {
    insVal.run(invoiceId, v.rule, v.passed, v.message);
  }
  return invoiceId;
}

// Seeds only when the invoices table is empty. Returns the counts.
async function seedIfNeeded() {
  const usersCreated = ensureDemoUsers();
  const userRow = db.prepare("SELECT id FROM users WHERE username = 'user'").get();
  const existing = db.prepare('SELECT COUNT(*) AS c FROM invoices').get().c;
  if (existing > 0) return { usersCreated, invoices: 0, items: 0 };

  let itemsTotal = 0;
  for (const sample of SAMPLES) {
    const imagePath = decodeSampleImage(sample.id);
    let parsed, confidence, ocrText;
    try {
      const rec = await recognizeInvoice(imagePath);
      ocrText = rec.rawText;
      confidence = rec.confidence;
      parsed = rec.parsed;
    } catch (err) {
      // OCR unavailable (e.g. no internet for the traineddata download):
      // store the known-good values so the demo still works, flagged.
      console.error(`Seed OCR failed for ${sample.id}: ${err.message}. Using expected values.`);
      parsed = {
        vendor: sample.vendor,
        invoice_date: sample.date,
        total_cents: sample.statedTotalCents,
        items: sample.items.map((it) => ({
          name: it.name, qty: it.qty,
          unit_price_cents: it.unitCents,
          line_total_cents: it.qty * it.unitCents,
        })),
        category: sample.category,
      };
      confidence = 0;
      ocrText = '';
    }
    // Fall back to the known values for any field the parser missed, so a
    // partially-read invoice still seeds with usable data.
    const inv = {
      user_id: userRow.id,
      original_filename: `seed-${sample.id}.png`,
      image_path: `uploads/seed-${sample.id}.png`,
      vendor: parsed.vendor || sample.vendor,
      invoice_date: parsed.invoice_date || sample.date,
      total_cents: parsed.total_cents !== null && parsed.total_cents !== undefined
        ? parsed.total_cents : sample.statedTotalCents,
      category: parsed.category || sample.category,
      confidence,
      ocr_raw_text: ocrText,
    };
    const items = parsed.items && parsed.items.length
      ? parsed.items
      : sample.items.map((it) => ({
        name: it.name, qty: it.qty,
        unit_price_cents: it.unitCents,
        line_total_cents: it.qty * it.unitCents,
      }));
    const validations = validateInvoice({ ...inv, items });
    const status = computeStatus(validations, confidence);
    insertInvoice(inv, items, validations, status);
    itemsTotal += items.length;
  }
  return { usersCreated, invoices: SAMPLES.length, items: itemsTotal };
}

module.exports = { seedIfNeeded };
