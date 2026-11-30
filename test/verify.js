// Verify suite for the Arabic OCR invoices project.
// Part 1: in-process unit tests for src/parse.js + src/validate.js.
// Part 2: spawns the real server on a fresh test DB and exercises the
// full HTTP surface (auth, upload + OCR, corrections, exports, dashboard).
// Run: npm run verify
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');

const ROOT = path.join(__dirname, '..');
const TEST_PORT = 3199;
const TEST_DB = path.join(ROOT, 'data', 'test-verify.db');
const BASE = `http://localhost:${TEST_PORT}`;

const {
  toWesternDigits, normalizeForMatch, fixOcrConfusions, extractMoneyValues,
  extractDate, parseItemLine, parseInvoiceText, classifyInvoice,
} = require('../src/parse');
const { validateInvoice, computeStatus } = require('../src/validate');
const { SAMPLES, itemsSumCents } = require('../src/samples');

let passed = 0, failed = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(name); console.log(`  ✗ ${name} ${extra}`); }
}

async function fetchJson(p, opts = {}) {
  const res = await fetch(BASE + p, opts);
  const data = await res.json().catch(() => ({}));
  return { res, data };
}
async function login(username, password) {
  const { res, data } = await fetchJson('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (res.status !== 200) throw new Error('login failed for ' + username);
  return data.token;
}
function auth(token) {
  return { Authorization: 'Bearer ' + token };
}

// ---------------- Part 1: parser unit tests ----------------
function unitTests() {
  console.log('== parser unit tests ==');
  check('Arabic-Indic digits convert', toWesternDigits('٠١٢٣٤٥٦٧٨٩') === '0123456789');
  check('Eastern Arabic-Indic digits convert', toWesternDigits('۰۱۲۳۴۵۶۷۸۹') === '0123456789');
  check('date DD/MM/YYYY', extractDate('التاريخ: 28/11/2026') === '2026-11-28');
  check('date YYYY-MM-DD', extractDate('2026-11-28') === '2026-11-28');
  check('date Arabic digits + month name', extractDate('١٥ نوفمبر ٢٠٢٦') === '2026-11-15');
  check('date month name with western digits', extractDate('15 نوفمبر 2026') === '2026-11-15');
  check('money extraction strips currency words', JSON.stringify(extractMoneyValues('الإجمالي: 460.00 جنيه')) === JSON.stringify([46000]));
  check('money extraction with thousands separator', JSON.stringify(extractMoneyValues('1,200.50')) === JSON.stringify([120050]));

  const it1 = parseItemLine('أرز بسمتي 1 120.00 120.00');
  check('item line full form', it1 && it1.qty === 1 && it1.unit_price_cents === 12000 && it1.line_total_cents === 12000 && it1.name.includes('أرز'));
  const it2 = parseItemLine('سكر 30.00 60.00');
  check('item line without qty defaults to 1', it2 && it2.qty === 1 && it2.unit_price_cents === 3000 && it2.line_total_cents === 6000);
  const it3 = parseItemLine('أرز بسمتي 5كجم 1 120.00 120.00');
  check('item line with weight uses last three numbers', it3 && it3.qty === 1 && it3.unit_price_cents === 12000 && it3.line_total_cents === 12000);
  const it4 = parseItemLine('بنادول 500مجم 2 20.00 40.00');
  check('item line with dosage uses last three numbers', it4 && it4.qty === 2 && it4.unit_price_cents === 2000 && it4.line_total_cents === 4000);
  check('header line is not an item', parseItemLine('البيان الكمية سعر الوحدة الإجمالي') === null);
  check('line without numbers is not an item', parseItemLine('شكراً لتعاملكم معنا') === null);

  const full = parseInvoiceText(
    'سوبر ماركت النور\nفاتورة\nرقم الفاتورة: 2026-001\nالتاريخ: 28-11-2026\n' +
    'البيان الكمية سعر الوحدة الإجمالي\nأرز بسمتي 1 120.00 120.00\nسكر 2 30.00 60.00\n' +
    'الإجمالي: 180.00 جنيه\nشكراً لتعاملكم معنا'
  );
  check('full parse: vendor', full.vendor && full.vendor.includes('سوبر ماركت'));
  check('full parse: date', full.invoice_date === '2026-11-28');
  check('full parse: total', full.total_cents === 18000);
  check('full parse: 2 items', full.items.length === 2);
  check('full parse: category', full.category === 'مواد غذائية');

  check('classify pharmacy', classifyInvoice('صيدلية الشفاء', [{ name: 'بنادول' }]) === 'صيدلية');
  check('classify electricity', classifyInvoice('شركة الكهرباء', [{ name: 'استهلاك كهرباء' }]) === 'كهرباء');
  check('classify unknown is أخرى', classifyInvoice('محل غامض', [{ name: 'شيء غريب' }]) === 'أخرى');
  check('OCR confusion: Arabic decimal separator', fixOcrConfusions('120٫50') === '120.50');
  check('OCR confusion: O inside a number becomes 0', fixOcrConfusions('12O.00') === '120.00');
  check('normalizeForMatch unifies alef/ة/ى', normalizeForMatch('الإقتصاد') === normalizeForMatch('الاقتصاد'));

  // Two-pass merge (src/recognize.js): 1x reads the vendor, 2x reads the
  // body; the merge must keep both, and the total consistent with the sum.
  const { mergeParses } = require('../src/recognize');
  const merged = mergeParses(
    { vendor: 'مطعم الشرق', invoice_date: '2026-11-27', total_cents: 0,
      items: [
        { name: 'كبسة لحم', qty: 2, unit_price_cents: 18000, line_total_cents: 36000 },
        { name: 'عصير برتقال', qty: 2, unit_price_cents: 2500, line_total_cents: 5000 },
        { name: 'مياه معدنية', qty: 1, unit_price_cents: 1000, line_total_cents: 1000 },
      ] },
    { vendor: null, invoice_date: '2026-11-27', total_cents: 45000,
      items: [
        { name: 'كبسة لحم', qty: 2, unit_price_cents: 18000, line_total_cents: 36000 },
        { name: 'سلطة', qty: 1, unit_price_cents: 3000, line_total_cents: 3000 },
        { name: 'عصير برتقال', qty: 2, unit_price_cents: 2500, line_total_cents: 5000 },
        { name: 'مياه معدنية', qty: 1, unit_price_cents: 1000, line_total_cents: 1000 },
      ] }
  );
  check('merge: vendor comes from the 1x pass', merged.vendor === 'مطعم الشرق');
  check('merge: items are the union (4 items incl. سلطة)', merged.items.length === 4 && merged.items.some((i) => i.name === 'سلطة'));
  check('merge: total is the value consistent with the sum', merged.total_cents === 45000);
  const mergedMismatch = mergeParses(
    { vendor: 'مكتبة المعرفة', invoice_date: '2026-11-22', total_cents: 15000,
      items: [{ name: 'كراسة', qty: 5, unit_price_cents: 1000, line_total_cents: 5000 }] },
    { vendor: 'مكتبة المعرفة', invoice_date: '2026-11-22', total_cents: 15000,
      items: [{ name: 'كراسة', qty: 5, unit_price_cents: 1000, line_total_cents: 5000 }] }
  );
  check('merge: a deliberate total mismatch is preserved', mergedMismatch.total_cents === 15000);
  const mergedConsistent = mergeParses(
    { vendor: 'مكتبة المعرفة', invoice_date: '2026-11-22', total_cents: 15000,
      items: [{ name: 'مسطرة', qty: 2, unit_price_cents: 1500, line_total_cents: 3000 }] },
    { vendor: 'مكتبة المعرفة', invoice_date: '2026-11-22', total_cents: 15000,
      items: [{ name: 'مسطرة', qty: 2, unit_price_cents: 1500, line_total_cents: 2000 }] }
  );
  check('merge: on duplicates the internally consistent line wins (1x 3000 over 2x 2000)',
    mergedConsistent.items[0].line_total_cents === 3000);

  const okInv = {
    vendor: 'سوبر ماركت النور', invoice_date: '2026-11-28', total_cents: 18000,
    items: [
      { name: 'أرز', qty: 1, unit_price_cents: 12000, line_total_cents: 12000 },
      { name: 'سكر', qty: 2, unit_price_cents: 3000, line_total_cents: 6000 },
    ],
  };
  const okVals = validateInvoice(okInv);
  check('validation: all rules pass on good invoice', okVals.every((v) => v.passed === 1) && okVals.length === 4);
  check('status verified when rules pass + confidence high', computeStatus(okVals, 92) === 'verified');
  check('status needs_review when confidence low', computeStatus(okVals, 50) === 'needs_review');
  const badTotal = validateInvoice({ ...okInv, total_cents: 19000 });
  check('validation: total mismatch fails', badTotal.find((v) => v.rule === 'total_matches_items').passed === 0);
  const badDate = validateInvoice({ ...okInv, invoice_date: '2999-01-01' });
  check('validation: future date fails', badDate.find((v) => v.rule === 'date_valid').passed === 0);
  const noVendor = validateInvoice({ ...okInv, vendor: '' });
  check('validation: missing vendor fails', noVendor.find((v) => v.rule === 'vendor_present').passed === 0);
}

// ---------------- Part 2: live server tests ----------------
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForHealth(server, timeoutMs = 240000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(BASE + '/api/health');
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await sleep(1000);
  }
  return false;
}

async function serverTests() {
  console.log('== live server tests ==');
  // Fresh test DB (the server seeds it with the real OCR pipeline).
  for (const suf of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TEST_DB + suf); } catch { /* ignore */ }
  }
  const server = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(TEST_PORT), DB_PATH: TEST_DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });
  try {
    const up = await waitForHealth(server);
    check('server starts and /api/health is 200', up);
    if (!up) { console.log(serverLog); return; }
    check('seed line printed', /Seeded 5 invoices, 17 items, 2 users/.test(serverLog), serverLog.slice(0, 300));

    for (const [p, label] of [['/', 'home'], ['/styles.css', 'css'], ['/app.js', 'app js'], ['/manage', 'manage page'], ['/manage.js', 'manage js']]) {
      const res = await fetch(BASE + p);
      check(`static ${label} returns 200`, res.status === 200, 'got ' + res.status);
    }

    // Auth
    const adminToken = await login('admin', '1234');
    const userToken = await login('user', '1111');
    check('admin login works', !!adminToken);
    check('user login works', !!userToken);
    const bad = await fetchJson('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'user', password: 'wrong' }),
    });
    check('wrong password is 401', bad.res.status === 401);
    const noAuth = await fetchJson('/api/invoices');
    check('invoices without token is 401', noAuth.res.status === 401);

    // Seeded invoices
    const { data: list } = await fetchJson('/api/invoices', { headers: auth(adminToken) });
    check('seeded invoice count is 5', list.total === 5, 'got ' + list.total);
    const byId = {};
    for (const inv of list.invoices) byId[inv.id] = inv;

    const market = list.invoices.find((i) => i.vendor && i.vendor.includes('سوبر ماركت'));
    check('seeded supermarket invoice exists', !!market);
    if (market) {
      check('supermarket total is exactly 460.00', market.total_cents === 46000, 'got ' + market.total_cents);
      check('supermarket date is 2026-11-28', market.invoice_date === '2026-11-28');
      check('supermarket is verified', market.status === 'verified', 'got ' + market.status);
      check('supermarket category is مواد غذائية', market.category === 'مواد غذائية');
      const { data: full } = await fetchJson('/api/invoices/' + market.id, { headers: auth(adminToken) });
      const expectedNames = ['أرز بسمتي', 'سكر', 'زيت دوار الشمس', 'مكرونة', 'شاي'];
      const found = expectedNames.filter((n) =>
        full.items.some((it) => normalizeForMatch(it.name).includes(normalizeForMatch(n))));
      check('supermarket: at least 4 of 5 item names recognized', found.length >= 4, `found ${found.length}/5: ${found.join(', ')}`);
      check('supermarket: all line totals correct', full.items.every((it) =>
        Math.abs(it.line_total_cents - Math.round(it.qty * it.unit_price_cents)) <= 1));
      check('supermarket: validations all pass', full.validations.every((v) => v.passed === 1));
      check('supermarket: OCR confidence >= 70', full.confidence >= 70, 'got ' + full.confidence);
    }

    const mismatch = list.invoices.find((i) => i.vendor && i.vendor.includes('مكتبة'));
    check('mismatch (stationery) invoice exists', !!mismatch);
    if (mismatch) {
      check('mismatch invoice is needs_review', mismatch.status === 'needs_review', 'got ' + mismatch.status);
      const { data: full } = await fetchJson('/api/invoices/' + mismatch.id, { headers: auth(adminToken) });
      const failing = full.validations.find((v) => v.rule === 'total_matches_items');
      check('mismatch invoice fails total_matches_items', failing && failing.passed === 0);
      check('mismatch invoice total is the stated 150.00', mismatch.total_cents === 15000, 'got ' + mismatch.total_cents);
    }

    const verifiedCount = list.invoices.filter((i) => i.status === 'verified').length;
    check('4 of 5 seeded invoices are verified', verifiedCount === 4, 'got ' + verifiedCount);
    const pharm = list.invoices.find((i) => i.vendor && i.vendor.includes('صيدلية'));
    check('pharmacy classifies as صيدلية', pharm && pharm.category === 'صيدلية');
    const elec = list.invoices.find((i) => i.vendor && i.vendor.includes('الكهرباء'));
    check('electricity bill classifies as كهرباء', elec && elec.category === 'كهرباء');

    // Ownership: create a second user + invoice directly in the test DB.
    const tdb = new DatabaseSync(TEST_DB);
    const { hashPassword } = require('../src/auth');
    tdb.prepare("INSERT INTO users (username, password_hash, name, role) VALUES ('other', ?, 'Other User', 'user')")
      .run(hashPassword('2222'));
    const otherId = tdb.prepare("SELECT id FROM users WHERE username = 'other'").get().id;
    const otherInv = tdb.prepare(
      "INSERT INTO invoices (user_id, original_filename, image_path, status, vendor, total_cents) VALUES (?, 'x.png', 'uploads/x.png', 'verified', 'فاتورة الغير', 1000)"
    ).run(otherId);
    const otherInvId = otherInv.lastInsertRowid;
    tdb.close();
    const asUser = await fetchJson('/api/invoices/' + otherInvId, { headers: auth(userToken) });
    check("user cannot read another user's invoice (404)", asUser.res.status === 404, 'got ' + asUser.res.status);
    const asAdmin = await fetchJson('/api/invoices/' + otherInvId, { headers: auth(adminToken) });
    check('admin can read any invoice', asAdmin.res.status === 200);

    // Upload a seeded sample image through the real endpoint.
    const pngB64 = fs.readFileSync(path.join(ROOT, 'assets', 'samples', 'pharmacy.png.b64'), 'utf8');
    const fd = new FormData();
    fd.append('image', new Blob([Buffer.from(pngB64.replace(/\s/g, ''), 'base64')], { type: 'image/png' }), 'pharmacy.png');
    const upRes = await fetch(BASE + '/api/invoices/upload', { method: 'POST', headers: auth(userToken), body: fd });
    const uploaded = await upRes.json().catch(() => ({}));
    check('upload returns 201', upRes.status === 201, 'got ' + upRes.status + ' ' + JSON.stringify(uploaded).slice(0, 200));
    if (upRes.status === 201) {
      check('uploaded pharmacy vendor recognized', uploaded.vendor && uploaded.vendor.includes('صيدلية'), uploaded.vendor);
      check('uploaded pharmacy total is 150.00', uploaded.total_cents === 15000, 'got ' + uploaded.total_cents);
      check('uploaded pharmacy is verified', uploaded.status === 'verified', 'got ' + uploaded.status);
      check('uploaded pharmacy has 3 items', uploaded.items && uploaded.items.length === 3, 'got ' + (uploaded.items || []).length);
    }
    const badFd = new FormData();
    badFd.append('image', new Blob([Buffer.from('not an image')], { type: 'text/plain' }), 'x.txt');
    const badUp = await fetch(BASE + '/api/invoices/upload', { method: 'POST', headers: auth(userToken), body: badFd });
    check('uploading a non-image is 400', badUp.status === 400, 'got ' + badUp.status);

    // Correction loop on the mismatch invoice: fix the total -> verified.
    const fix = await fetchJson('/api/invoices/' + mismatch.id, {
      method: 'PUT', headers: { ...auth(adminToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ total: 130.00 }),
    });
    check('correcting the total flips status to verified', fix.data.status === 'verified', 'got ' + fix.data.status);
    check('correction audit row written', fix.data.corrections && fix.data.corrections.some((c) => c.field === 'total_cents'));
    // Break it again -> verify endpoint must refuse.
    await fetchJson('/api/invoices/' + mismatch.id, {
      method: 'PUT', headers: { ...auth(adminToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ total: 999.00 }),
    });
    const refuse = await fetchJson('/api/invoices/' + mismatch.id + '/verify', { method: 'POST', headers: auth(adminToken) });
    check('verify endpoint refuses when rules fail (400)', refuse.res.status === 400, 'got ' + refuse.res.status);
    await fetchJson('/api/invoices/' + mismatch.id, {
      method: 'PUT', headers: { ...auth(adminToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ total: 130.00 }),
    });
    const accept = await fetchJson('/api/invoices/' + mismatch.id + '/verify', { method: 'POST', headers: auth(adminToken) });
    check('verify endpoint accepts when rules pass', accept.res.status === 200 && accept.data.status === 'verified');

    // Item add / edit / delete.
    const addItem = await fetchJson('/api/invoices/' + mismatch.id + '/items', {
      method: 'POST', headers: { ...auth(adminToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ممحاة', qty: 2, unit_price: 5 }),
    });
    check('add item works', addItem.res.status === 201 && addItem.data.items.some((i) => i.name === 'ممحاة'));
    const addedId = addItem.data.items.find((i) => i.name === 'ممحاة').id;
    const editItem = await fetchJson(`/api/invoices/${mismatch.id}/items/${addedId}`, {
      method: 'PUT', headers: { ...auth(adminToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ qty: 3 }),
    });
    check('edit item qty works', editItem.res.status === 200 && editItem.data.items.find((i) => i.id === addedId).qty === 3);
    const delItem = await fetchJson(`/api/invoices/${mismatch.id}/items/${addedId}`, {
      method: 'DELETE', headers: auth(adminToken),
    });
    check('delete item works', delItem.res.status === 200 && !delItem.data.items.some((i) => i.id === addedId));

    // Reprocess.
    const re = await fetchJson('/api/invoices/' + mismatch.id + '/reprocess', { method: 'POST', headers: auth(adminToken) });
    check('reprocess returns 200', re.res.status === 200, 'got ' + re.res.status);

    // Exports.
    const csvRes = await fetch(BASE + '/api/invoices/' + market.id + '/export.csv', { headers: auth(adminToken) });
    const csvText = await csvRes.text();
    check('CSV export is 200 with headers + rows',
      csvRes.status === 200 && csvText.includes('vendor') && csvText.includes('أرز') && csvText.includes('460.00'),
      'status ' + csvRes.status + ' len ' + csvText.length);
    const xlsxRes = await fetch(BASE + '/api/invoices/export.xlsx', { headers: auth(adminToken) });
    check('XLSX export is 200', xlsxRes.status === 200, 'got ' + xlsxRes.status);
    if (xlsxRes.status === 200) {
      const buf = Buffer.from(await xlsxRes.arrayBuffer());
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      const invSheet = wb.getWorksheet('Invoices');
      const itemsSheet = wb.getWorksheet('Items');
      check('XLSX has Invoices + Items sheets', !!invSheet && !!itemsSheet);
      const firstRow = invSheet.getRow(2).values;
      check('XLSX Invoices sheet has data rows', invSheet.rowCount >= 2, 'rows ' + invSheet.rowCount);
      check('XLSX Items sheet has data rows', itemsSheet.rowCount >= 2, 'rows ' + itemsSheet.rowCount);
    }

    // Image serving + dashboard.
    const imgRes = await fetch(BASE + '/api/invoices/' + market.id + '/image', { headers: auth(adminToken) });
    check('image serving returns PNG', imgRes.status === 200 && (imgRes.headers.get('content-type') || '').includes('image/png'),
      'got ' + imgRes.status + ' ' + imgRes.headers.get('content-type'));
    const { data: dash } = await fetchJson('/api/dashboard', { headers: auth(adminToken) });
    check('dashboard counts invoices', dash.totals.invoices >= 6, 'got ' + dash.totals.invoices);
    check('dashboard has byStatus + byCategory', Array.isArray(dash.byStatus) && Array.isArray(dash.byCategory));

    // Logout invalidates.
    const lo = await fetchJson('/api/auth/logout', { method: 'POST', headers: auth(userToken) });
    check('logout succeeds', lo.res.status === 200);
    const afterLo = await fetchJson('/api/invoices', { headers: auth(userToken) });
    check('token invalid after logout (401)', afterLo.res.status === 401);
  } finally {
    server.kill('SIGTERM');
    await sleep(500);
  }
}

(async () => {
  unitTests();
  await serverTests();
  console.log(`\n${passed} passed, ${failed} failed out of ${passed + failed} checks.`);
  if (failed) { console.log('Failures:', failures.join(' | ')); process.exit(1); }
})().catch((err) => { console.error(err); process.exit(1); });
