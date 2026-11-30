// Arabic OCR invoices server: Express + SQLite (node:sqlite) + tesseract.js.
// Money is stored in integer cents (EGP). Ownership rule: a `user` sees
// only their own invoices; `admin` sees all. Every edit writes a
// corrections audit row and re-runs validation immediately.
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { db, initSchema } = require('./db');
const { authMiddleware, requireRole, createSession, deleteSession, verifyPassword } = require('./auth');
const { recognizeImage, warmWorker } = require('./ocr');
const { recognizeInvoice } = require('./recognize');
const { validateInvoice, computeStatus } = require('./validate');
const { seedIfNeeded } = require('./seed');

const ROOT = path.join(__dirname, '..');
const UPLOADS_DIR = path.join(ROOT, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'public')));

const PORT = process.env.PORT || 3000;

// ---------- uploads ----------
const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|jpg)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('only jpg/png images are allowed'));
  },
});

// ---------- helpers ----------
function canAccess(user, invoice) {
  return user.role === 'admin' || invoice.user_id === user.id;
}

function invoiceScope(user) {
  return user.role === 'admin' ? '' : ' AND i.user_id = ?';
}
function scopeParams(user) {
  return user.role === 'admin' ? [] : [user.id];
}

function fullInvoice(id) {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
  if (!inv) return null;
  inv.items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id').all(id);
  inv.validations = db.prepare('SELECT * FROM validations WHERE invoice_id = ? ORDER BY id').all(id);
  inv.corrections = db.prepare(
    'SELECT c.*, u.username FROM corrections c JOIN users u ON u.id = c.user_id WHERE invoice_id = ? ORDER BY c.id DESC LIMIT 20'
  ).all(id);
  return inv;
}

// Replace validations + recompute status for an invoice (after any change).
function revalidate(invoiceId) {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!inv) return null;
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoiceId);
  const validations = validateInvoice({ ...inv, items });
  db.prepare('DELETE FROM validations WHERE invoice_id = ?').run(invoiceId);
  const ins = db.prepare('INSERT INTO validations (invoice_id, rule, passed, message) VALUES (?, ?, ?, ?)');
  for (const v of validations) ins.run(invoiceId, v.rule, v.passed, v.message);
  const status = computeStatus(validations, inv.confidence);
  db.prepare('UPDATE invoices SET status = ? WHERE id = ?').run(status, invoiceId);
  return { validations, status };
}

function logCorrection(invoiceId, userId, field, oldValue, newValue) {
  db.prepare('INSERT INTO corrections (invoice_id, user_id, field, old_value, new_value) VALUES (?, ?, ?, ?, ?)')
    .run(invoiceId, userId, field, oldValue === undefined ? null : String(oldValue), newValue === undefined ? null : String(newValue));
}

function toCents(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

// ---------- auth ----------
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'invalid credentials' });
  }
  const token = createSession(user.id);
  res.json({ token, user: { id: user.id, name: user.name, username: user.username, role: user.role } });
});

app.post('/api/auth/logout', authMiddleware, (req, res) => {
  const token = (req.headers.authorization || '').slice(7);
  deleteSession(token);
  res.json({ ok: true });
});

app.get('/api/auth/me', authMiddleware, (req, res) => res.json({ user: req.user }));
app.get('/api/health', (req, res) => res.json({ ok: true }));

// ---------- invoices ----------
app.post('/api/invoices/upload', authMiddleware, (req, res) => {
  upload.single('image')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || 'upload failed' });
    if (!req.file) return res.status(400).json({ error: 'no image file (field name: image)' });
    const relPath = `uploads/${req.file.filename}`;
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const row = db.prepare(
      `INSERT INTO invoices (user_id, original_filename, image_path, status, created_at)
       VALUES (?, ?, ?, 'processing', ?)`
    ).run(req.user.id, req.file.originalname, relPath, now);
    const invoiceId = row.lastInsertRowid;
    try {
      const rec = await recognizeInvoice(req.file.path);
      const parsed = rec.parsed;
      const ocr = { confidence: rec.confidence, text: rec.rawText };
      const inv = {
        vendor: parsed.vendor, invoice_date: parsed.invoice_date,
        total_cents: parsed.total_cents, category: parsed.category,
        confidence: ocr.confidence, ocr_raw_text: ocr.text,
      };
      const validations = validateInvoice({ ...inv, items: parsed.items });
      const status = computeStatus(validations, ocr.confidence);
      db.prepare(
        `UPDATE invoices SET vendor = ?, invoice_date = ?, total_cents = ?, category = ?,
         confidence = ?, ocr_raw_text = ?, status = ? WHERE id = ?`
      ).run(inv.vendor, inv.invoice_date, inv.total_cents, inv.category,
        inv.confidence, inv.ocr_raw_text, status, invoiceId);
      const insItem = db.prepare(
        'INSERT INTO invoice_items (invoice_id, name, qty, unit_price_cents, line_total_cents) VALUES (?, ?, ?, ?, ?)'
      );
      for (const it of parsed.items) {
        insItem.run(invoiceId, it.name, it.qty, it.unit_price_cents, it.line_total_cents);
      }
      const insVal = db.prepare('INSERT INTO validations (invoice_id, rule, passed, message) VALUES (?, ?, ?, ?)');
      for (const v of validations) insVal.run(invoiceId, v.rule, v.passed, v.message);
      res.status(201).json(fullInvoice(invoiceId));
    } catch (e) {
      // OCR unavailable (e.g. traineddata download failed): no half-invoice.
      db.prepare('DELETE FROM invoices WHERE id = ?').run(invoiceId);
      fs.unlink(req.file.path, () => {});
      if (e && e.message && e.message.startsWith('OCR_UNAVAILABLE')) {
        return res.status(503).json({
          error: 'OCR is unavailable: the Arabic traineddata could not be downloaded. Check the internet connection and retry.',
        });
      }
      return res.status(500).json({ error: 'OCR failed: ' + (e && e.message ? e.message : e) });
    }
  });
});

app.get('/api/invoices', authMiddleware, (req, res) => {
  const { status, category, vendor, date_from, date_to, page = '1', limit = '20' } = req.query;
  const where = ['1=1'];
  const params = [];
  if (status) { where.push('i.status = ?'); params.push(status); }
  if (category) { where.push('i.category = ?'); params.push(category); }
  if (vendor) { where.push('i.vendor LIKE ?'); params.push(`%${vendor}%`); }
  if (date_from) { where.push('i.invoice_date >= ?'); params.push(date_from); }
  if (date_to) { where.push('i.invoice_date <= ?'); params.push(date_to); }
  if (req.user.role !== 'admin') { where.push('i.user_id = ?'); params.push(req.user.id); }
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const lim = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const total = db.prepare(`SELECT COUNT(*) AS c FROM invoices i WHERE ${where.join(' AND ')}`).get(...params).c;
  const rows = db.prepare(
    `SELECT i.*, (SELECT COUNT(*) FROM invoice_items WHERE invoice_id = i.id) AS items_count
     FROM invoices i WHERE ${where.join(' AND ')}
     ORDER BY i.created_at DESC LIMIT ? OFFSET ?`
  ).all(...params, lim, (pageNum - 1) * lim);
  res.json({ invoices: rows, total, page: pageNum, pages: Math.ceil(total / lim) });
});

// NOTE: this single-segment route must stay ABOVE the /:id routes —
// otherwise Express matches 'export.xlsx' as an invoice id.
app.get('/api/invoices/export.xlsx', authMiddleware, async (req, res) => {
  const { status, category } = req.query;
  const where = ['1=1'];
  const params = [];
  if (status) { where.push('i.status = ?'); params.push(status); }
  if (category) { where.push('i.category = ?'); params.push(category); }
  if (req.user.role !== 'admin') { where.push('i.user_id = ?'); params.push(req.user.id); }
  const invoices = db.prepare(
    `SELECT i.* FROM invoices i WHERE ${where.join(' AND ')} ORDER BY i.created_at DESC`
  ).all(...params);
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Invoices');
  sheet.columns = [
    { header: 'ID', key: 'id', width: 6 },
    { header: 'Vendor', key: 'vendor', width: 28 },
    { header: 'Date', key: 'invoice_date', width: 14 },
    { header: 'Category', key: 'category', width: 16 },
    { header: 'Total (EGP)', key: 'total', width: 14 },
    { header: 'Status', key: 'status', width: 14 },
  ];
  for (const inv of invoices) {
    sheet.addRow({
      id: inv.id, vendor: inv.vendor, invoice_date: inv.invoice_date,
      category: inv.category, total: ((inv.total_cents || 0) / 100).toFixed(2), status: inv.status,
    });
  }
  const itemsSheet = wb.addWorksheet('Items');
  itemsSheet.columns = [
    { header: 'Invoice ID', key: 'invoice_id', width: 12 },
    { header: 'Item', key: 'name', width: 30 },
    { header: 'Qty', key: 'qty', width: 8 },
    { header: 'Unit Price (EGP)', key: 'unit', width: 16 },
    { header: 'Line Total (EGP)', key: 'line', width: 16 },
  ];
  const ids = invoices.map((i) => i.id);
  if (ids.length) {
    const items = db.prepare(
      `SELECT * FROM invoice_items WHERE invoice_id IN (${ids.map(() => '?').join(',')}) ORDER BY invoice_id, id`
    ).all(...ids);
    for (const it of items) {
      itemsSheet.addRow({
        invoice_id: it.invoice_id, name: it.name, qty: it.qty,
        unit: (it.unit_price_cents / 100).toFixed(2), line: (it.line_total_cents / 100).toFixed(2),
      });
    }
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="invoices.xlsx"');
  await wb.xlsx.write(res);
  res.end();
});

app.get('/api/invoices/:id', authMiddleware, (req, res) => {
  const inv = fullInvoice(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  res.json(inv);
});

app.get('/api/invoices/:id/image', authMiddleware, (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const abs = path.resolve(ROOT, inv.image_path);
  if (!abs.startsWith(path.resolve(UPLOADS_DIR))) return res.status(400).json({ error: 'bad path' });
  if (!fs.existsSync(abs)) return res.status(404).json({ error: 'image file missing' });
  res.sendFile(abs);
});

// Edit invoice header fields; every change is audited and re-validated.
app.put('/api/invoices/:id', authMiddleware, (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const { vendor, invoice_date, category } = req.body || {};
  let totalCents = req.body.total_cents;
  if (totalCents === undefined && req.body.total !== undefined) totalCents = toCents(req.body.total);
  const changes = [];
  if (vendor !== undefined && vendor !== inv.vendor) changes.push(['vendor', inv.vendor, vendor]);
  if (invoice_date !== undefined && invoice_date !== inv.invoice_date) changes.push(['invoice_date', inv.invoice_date, invoice_date]);
  if (category !== undefined && category !== inv.category) changes.push(['category', inv.category, category]);
  if (totalCents !== undefined && totalCents !== null && totalCents !== inv.total_cents) changes.push(['total_cents', inv.total_cents, totalCents]);
  db.prepare(
    `UPDATE invoices SET vendor = ?, invoice_date = ?, category = ?, total_cents = ? WHERE id = ?`
  ).run(
    vendor !== undefined ? vendor : inv.vendor,
    invoice_date !== undefined ? invoice_date : inv.invoice_date,
    category !== undefined ? category : inv.category,
    totalCents !== undefined && totalCents !== null ? totalCents : inv.total_cents,
    inv.id
  );
  for (const [field, oldV, newV] of changes) logCorrection(inv.id, req.user.id, field, oldV, newV);
  revalidate(inv.id);
  res.json(fullInvoice(inv.id));
});

app.put('/api/invoices/:id/items/:itemId', authMiddleware, (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?').get(req.params.itemId, inv.id);
  if (!item) return res.status(404).json({ error: 'item not found' });
  const { name, qty } = req.body || {};
  let unitCents = req.body.unit_price_cents;
  if (unitCents === undefined && req.body.unit_price !== undefined) unitCents = toCents(req.body.unit_price);
  let lineCents = req.body.line_total_cents;
  if (lineCents === undefined && req.body.line_total !== undefined) lineCents = toCents(req.body.line_total);
  const newName = name !== undefined ? name : item.name;
  const newQty = qty !== undefined ? Number(qty) : item.qty;
  const newUnit = unitCents !== undefined && unitCents !== null ? unitCents : item.unit_price_cents;
  const newLine = lineCents !== undefined && lineCents !== null ? lineCents : Math.round(newQty * newUnit);
  if (!(newQty > 0) || newUnit < 0) return res.status(400).json({ error: 'qty must be > 0 and unit price >= 0' });
  db.prepare('UPDATE invoice_items SET name = ?, qty = ?, unit_price_cents = ?, line_total_cents = ? WHERE id = ?')
    .run(newName, newQty, newUnit, newLine, item.id);
  logCorrection(inv.id, req.user.id, `item:${item.id}`, JSON.stringify(item), JSON.stringify({ name: newName, qty: newQty, unit_price_cents: newUnit, line_total_cents: newLine }));
  revalidate(inv.id);
  res.json(fullInvoice(inv.id));
});

app.post('/api/invoices/:id/items', authMiddleware, (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const { name, qty = 1 } = req.body || {};
  let unitCents = req.body.unit_price_cents;
  if (unitCents === undefined && req.body.unit_price !== undefined) unitCents = toCents(req.body.unit_price);
  if (!name || !(Number(qty) > 0) || unitCents === null || unitCents === undefined || unitCents < 0) {
    return res.status(400).json({ error: 'name, qty > 0 and unit price >= 0 are required' });
  }
  const line = Math.round(Number(qty) * unitCents);
  const r = db.prepare('INSERT INTO invoice_items (invoice_id, name, qty, unit_price_cents, line_total_cents) VALUES (?, ?, ?, ?, ?)')
    .run(inv.id, name, Number(qty), unitCents, line);
  logCorrection(inv.id, req.user.id, `item:${r.lastInsertRowid}:added`, null, name);
  revalidate(inv.id);
  res.status(201).json(fullInvoice(inv.id));
});

app.delete('/api/invoices/:id/items/:itemId', authMiddleware, (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?').get(req.params.itemId, inv.id);
  if (!item) return res.status(404).json({ error: 'item not found' });
  db.prepare('DELETE FROM invoice_items WHERE id = ?').run(item.id);
  logCorrection(inv.id, req.user.id, `item:${item.id}:deleted`, item.name, null);
  revalidate(inv.id);
  res.json(fullInvoice(inv.id));
});

app.post('/api/invoices/:id/verify', authMiddleware, (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const { validations, status } = revalidate(inv.id);
  if (status !== 'verified') {
    return res.status(400).json({
      error: 'validation failed',
      failing: validations.filter((v) => v.passed !== 1),
    });
  }
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  db.prepare('UPDATE invoices SET reviewed_by = ?, reviewed_at = ? WHERE id = ?').run(req.user.id, now, inv.id);
  res.json(fullInvoice(inv.id));
});

app.post('/api/invoices/:id/reprocess', authMiddleware, (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const abs = path.resolve(ROOT, inv.image_path);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: 'image file missing' });
  recognizeInvoice(abs).then((rec) => {
    const parsed = rec.parsed;
    const ocr = { confidence: rec.confidence, text: rec.rawText };
    db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(inv.id);
    const insItem = db.prepare('INSERT INTO invoice_items (invoice_id, name, qty, unit_price_cents, line_total_cents) VALUES (?, ?, ?, ?, ?)');
    for (const it of parsed.items) insItem.run(inv.id, it.name, it.qty, it.unit_price_cents, it.line_total_cents);
    db.prepare(
      `UPDATE invoices SET vendor = ?, invoice_date = ?, total_cents = ?, category = ?,
       confidence = ?, ocr_raw_text = ? WHERE id = ?`
    ).run(parsed.vendor, parsed.invoice_date, parsed.total_cents, parsed.category,
      ocr.confidence, ocr.text, inv.id);
    revalidate(inv.id);
    res.json(fullInvoice(inv.id));
  }).catch((e) => {
    if (e && e.message && e.message.startsWith('OCR_UNAVAILABLE')) {
      return res.status(503).json({ error: 'OCR is unavailable: the Arabic traineddata could not be downloaded. Check the internet connection and retry.' });
    }
    return res.status(500).json({ error: 'OCR failed: ' + (e && e.message ? e.message : e) });
  });
});

// ---------- exports ----------
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

app.get('/api/invoices/:id/export.csv', authMiddleware, (req, res) => {
  const inv = fullInvoice(req.params.id);
  if (!inv || !canAccess(req.user, inv)) return res.status(404).json({ error: 'invoice not found' });
  const lines = [];
  lines.push(['invoice_id', 'vendor', 'invoice_date', 'category', 'total_egp', 'status'].map(csvCell).join(','));
  lines.push([inv.id, inv.vendor, inv.invoice_date, inv.category, ((inv.total_cents || 0) / 100).toFixed(2), inv.status].map(csvCell).join(','));
  lines.push([]);
  lines.push(['item', 'qty', 'unit_price_egp', 'line_total_egp'].map(csvCell).join(','));
  for (const it of inv.items) {
    lines.push([it.name, it.qty, (it.unit_price_cents / 100).toFixed(2), (it.line_total_cents / 100).toFixed(2)].map(csvCell).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="invoice-${inv.id}.csv"`);
  res.send('\uFEFF' + lines.join('\n'));
});


// ---------- dashboard ----------
app.get('/api/dashboard', authMiddleware, (req, res) => {
  const scope = invoiceScope(req.user);
  const params = scopeParams(req.user);
  const byStatus = db.prepare(
    `SELECT status, COUNT(*) AS n FROM invoices i WHERE 1=1 ${scope} GROUP BY status`
  ).all(...params);
  const byCategory = db.prepare(
    `SELECT category, COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS total_cents
     FROM invoices i WHERE 1=1 ${scope} GROUP BY category ORDER BY n DESC`
  ).all(...params);
  const totals = db.prepare(
    `SELECT COUNT(*) AS invoices, COALESCE(SUM(total_cents), 0) AS total_cents,
            COALESCE(SUM(CASE WHEN status = 'verified' THEN total_cents ELSE 0 END), 0) AS verified_cents
     FROM invoices i WHERE 1=1 ${scope}`
  ).get(...params);
  const recent = db.prepare(
    `SELECT i.* FROM invoices i WHERE 1=1 ${scope} ORDER BY i.created_at DESC LIMIT 5`
  ).all(...params);
  res.json({ byStatus, byCategory, totals, recent });
});

// ---------- pages ----------
app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));
app.get('/manage', (req, res) => res.sendFile(path.join(ROOT, 'public', 'manage.html')));

// Multer / generic error handler (keeps upload errors as clean JSON).
app.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: err.message || 'request failed' });
  next();
});

async function main() {
  initSchema();
  const seed = await seedIfNeeded();
  app.listen(PORT, () => {
    console.log(
      `Seeded ${seed.invoices} invoices, ${seed.items} items, 2 users. ` +
      `Arabic OCR invoices running on http://localhost:${PORT} — manage: /manage`
    );
    // Warm the OCR worker in the background: the first run downloads the
    // Arabic traineddata (~15MB, internet needed once). The server serves
    // the UI immediately; uploads wait for the worker if it is not ready.
    warmWorker();
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
