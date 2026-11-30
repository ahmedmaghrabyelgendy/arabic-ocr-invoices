// Validation rules: run automatically after every parse and after every
// correction; each result is stored in the validations table and shown in
// the UI. An invoice is `verified` only when ALL rules pass AND the OCR
// confidence is >= 70; otherwise it is `needs_review`.
const TOTAL_TOLERANCE_CENTS = 100; // 1 EGP rounding tolerance
const MIN_CONFIDENCE = 70;

function validateInvoice(inv) {
  const out = [];
  const items = inv.items || [];
  const total = inv.total_cents;

  // 1. total == sum of line totals (within tolerance)
  if (total === null || total === undefined) {
    out.push({ rule: 'total_matches_items', passed: 0, message: 'لم يتم العثور على الإجمالي في الفاتورة' });
  } else {
    const sum = items.reduce((a, it) => a + (it.line_total_cents || 0), 0);
    const diff = Math.abs(total - sum);
    out.push({
      rule: 'total_matches_items',
      passed: diff <= TOTAL_TOLERANCE_CENTS ? 1 : 0,
      message: diff <= TOTAL_TOLERANCE_CENTS
        ? 'الإجمالي مطابق لمجموع البنود'
        : `الإجمالي (${(total / 100).toFixed(2)}) لا يساوي مجموع البنود (${(sum / 100).toFixed(2)})`,
    });
  }

  // 2. every item has qty > 0 and unit price >= 0
  const bad = items.find((it) => !(it.qty > 0) || it.unit_price_cents === null || it.unit_price_cents === undefined || it.unit_price_cents < 0);
  out.push({
    rule: 'items_have_qty_price',
    passed: bad ? 0 : 1,
    message: bad ? `البند «${bad.name}» بكمية أو سعر غير صالح` : 'كل البنود بكمية وسعر صالحين',
  });

  // 3. date parses and is not in the future
  if (!inv.invoice_date) {
    out.push({ rule: 'date_valid', passed: 0, message: 'لم يتم العثور على تاريخ في الفاتورة' });
  } else {
    const d = new Date(inv.invoice_date + 'T00:00:00Z');
    const badDate = Number.isNaN(d.getTime());
    const future = !badDate && d.getTime() > Date.now() + 24 * 3600 * 1000;
    out.push({
      rule: 'date_valid',
      passed: badDate || future ? 0 : 1,
      message: badDate ? 'التاريخ غير صالح' : future ? 'التاريخ في المستقبل' : 'التاريخ صالح',
    });
  }

  // 4. vendor is present
  out.push({
    rule: 'vendor_present',
    passed: inv.vendor && inv.vendor.trim().length >= 2 ? 1 : 0,
    message: inv.vendor && inv.vendor.trim().length >= 2 ? 'اسم المورّد موجود' : 'اسم المورّد مفقود',
  });

  return out;
}

function computeStatus(validations, confidence) {
  const allPass = validations.length > 0 && validations.every((v) => v.passed === 1);
  return allPass && (confidence || 0) >= MIN_CONFIDENCE ? 'verified' : 'needs_review';
}

module.exports = { validateInvoice, computeStatus, TOTAL_TOLERANCE_CENTS, MIN_CONFIDENCE };
