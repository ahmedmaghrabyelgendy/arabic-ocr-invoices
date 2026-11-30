// Post-processing parser: turns raw OCR text into structured invoice data.
// Every function here is pure and unit-tested by test/verify.js.
//
// OCR on Arabic is noisy, so the parser is built to be tolerant:
//  - Arabic-Indic and Eastern Arabic-Indic digits become Western digits.
//  - Dates are tried in several shapes (DD/MM/YYYY, YYYY-MM-DD, and
//    «15 نوفمبر 2026» with Arabic month names).
//  - Item lines are parsed by number-count heuristics, not by column
//    position, because Tesseract does not guarantee column order on
//    mixed Arabic/number lines.
//  - Money values are found by regex, not by fixed positions.
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const EASTERN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

function toWesternDigits(s) {
  if (!s) return '';
  let out = '';
  for (const ch of String(s)) {
    const a = ARABIC_DIGITS.indexOf(ch);
    if (a >= 0) { out += a; continue; }
    const e = EASTERN_DIGITS.indexOf(ch);
    if (e >= 0) { out += e; continue; }
    out += ch;
  }
  return out;
}

// Remove diacritics, unify alef forms, ة->ه, ى->ي — for MATCHING names and
// keywords (not for display; the raw text is kept as OCR read it).
function normalizeForMatch(s) {
  return toWesternDigits(String(s || ''))
    .replace(/[ًٌٍَُِّْٰٓٔ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ـ/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Fixes for confusions actually observed while testing Tesseract on the
// seeded invoices (documented, not guessed):
//  - Arabic decimal separator ٫ (U+066B) is used as '.' by OCR output.
//  - Arabic thousands separator ٬ (U+066C) appears inside numbers.
//  - Latin O/o/l/I appear inside numeric tokens (OCR reading 0/1 as
//    letters); fixed ONLY when the token also contains a real digit.
function fixOcrConfusions(text) {
  let out = String(text || '').replace(/٫/g, '.').replace(/٬/g, '');
  out = out.split(/(\s+)/).map((tok) => {
    if (/\d/.test(tok) && /[OoIl]/.test(tok) && /[0-9٠-٩۰-۹]/.test(tok)) {
      return tok.replace(/O/g, '0').replace(/o/g, '0').replace(/l/g, '1').replace(/I/g, '1');
    }
    return tok;
  }).join('');
  return out;
}

const CURRENCY_WORDS = /جنيه|ج\.م|EGP|ر\.س|د\.إ/g;

// All money-like numbers in a string, in order, as cents (integers).
function extractMoneyValues(s) {
  const clean = toWesternDigits(String(s || ''))
    .replace(/,/g, '')
    .replace(/،/g, '')
    .replace(CURRENCY_WORDS, ' ');
  const matches = clean.match(/\d+(?:\.\d{1,2})?/g) || [];
  return matches.map((m) => Math.round(parseFloat(m) * 100));
}

const ARABIC_MONTHS = {
  يناير: 1, فبراير: 2, مارس: 3, أبريل: 4, ابريل: 4, مايو: 5, يونيو: 6,
  يوليو: 7, أغسطس: 8, اغسطس: 8, سبتمبر: 9, أكتوبر: 10, اكتوبر: 10,
  نوفمبر: 11, ديسمبر: 12,
};

// Returns an ISO date (YYYY-MM-DD) or null.
function extractDate(text) {
  const t = toWesternDigits(String(text || ''));
  // 2026-11-28 or 2026/11/28
  let m = t.match(/(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})/);
  if (m) {
    const [, y, mo, d] = m.map(Number);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return iso(y, mo, d);
  }
  // 28/11/2026 or 28-11-2026 (day-first, the Arabic convention)
  m = t.match(/(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})/);
  if (m) {
    let [, a, b, y] = m.map(Number);
    let d = a, mo = b;
    if (a > 12 && b <= 12) { d = a; mo = b; }
    else if (b > 12 && a <= 12) { d = b; mo = a; }
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return iso(y, mo, d);
  }
  // 15 نوفمبر 2026
  const monthNames = Object.keys(ARABIC_MONTHS).join('|');
  m = t.match(new RegExp(`(\\d{1,2})\\s*(${monthNames})\\s*(\\d{4})`));
  if (m) {
    const d = Number(m[1]);
    const mo = ARABIC_MONTHS[normalizeForMatch(m[2])] || ARABIC_MONTHS[m[2]];
    const y = Number(m[3]);
    if (mo && d >= 1 && d <= 31) return iso(y, mo, d);
  }
  return null;
}

function iso(y, mo, d) {
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const TOTAL_WORDS = /الإجمالي|المجموع|الإجمالى|المستحق|Total|TOTAL|الحساب/;
const HEADER_WORDS = /البيان|الكمية|سعر الوحدة|الإجمالي|المجموع|التاريخ|رقم الفاتورة|فاتورة|إيصال|شكراً|شكرا|ضريبة/;

function isMetaLine(line) {
  return HEADER_WORDS.test(line) || /^\d+$/.test(line.replace(/\s/g, ''));
}

// Parse one candidate item line. Returns null when the line is not an item.
function parseItemLine(rawLine) {
  const line = fixOcrConfusions(rawLine).trim();
  if (!line || isMetaLine(line)) return null;
  if (!/[؀-ۿ]/.test(line)) return null; // needs at least one Arabic letter
  const money = extractMoneyValues(line);
  if (!money.length) return null;

  let qty = 1, unit = null, total = null;
  if (money.length >= 3) {
    // Take the LAST three numbers: the name itself may carry a number
    // (a weight like «5كجم» or a dosage like «500مجم»), so the qty /
    // unit / total triple is always the tail of the line.
    const tail = money.slice(-3);
    [qty, unit, total] = tail;
    qty = qty / 100; // money values are in cents; qty was read as a price
  } else if (money.length === 2) {
    [unit, total] = money;
  } else {
    [total] = money;
    unit = total;
  }
  // A "qty" above 100 is almost certainly a misread price, not a quantity.
  if (qty > 100) { unit = Math.round(qty * 100); qty = 1; }
  if (!(qty > 0)) qty = 1;
  if (unit === null || unit === undefined) unit = total;
  if (total === null || total === undefined) total = Math.round(qty * unit);

  // Name: the line minus numbers, × marks and currency words.
  let name = toWesternDigits(line)
    .replace(/\d+(?:\.\d{1,2})?/g, ' ')
    .replace(/[×xX\*]/g, ' ')
    .replace(CURRENCY_WORDS, ' ')
    .replace(/[:\-–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length < 2) return null;
  return {
    name,
    qty,
    unit_price_cents: Math.round(unit),
    line_total_cents: Math.round(total),
  };
}

function extractTotal(lines) {
  // Prefer an explicit total line; take its LAST money value.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (TOTAL_WORDS.test(lines[i])) {
      const money = extractMoneyValues(lines[i]);
      if (money.length) return money[money.length - 1];
    }
  }
  // Fallback: the largest money value in the bottom third of the text.
  const bottom = lines.slice(Math.floor(lines.length * 0.66));
  let best = null;
  for (const ln of bottom) {
    if (TOTAL_WORDS.test(ln) || /التاريخ/.test(ln)) continue;
    for (const v of extractMoneyValues(ln)) {
      if (best === null || v > best) best = v;
    }
  }
  return best;
}

function extractVendor(lines) {
  for (const ln of lines) {
    const clean = ln.trim();
    if (clean.length < 3) continue;
    if (HEADER_WORDS.test(clean)) continue;
    if (!/[؀-ۿ]/.test(clean)) continue;
    return clean.slice(0, 60);
  }
  return null;
}

const CATEGORY_KEYWORDS = {
  'كهرباء': ['كهرباء', 'كهربا', 'عداد', 'استهلاك كهرباء'],
  'مياه': ['مياه', 'عداد مياه', 'فاتورة مياه'],
  'اتصالات': ['اتصالات', 'موبايل', 'هاتف', 'انترنت', 'إنترنت', 'باقة', 'رصيد'],
  'مواد غذائية': ['سوبر ماركت', 'ارز', 'سكر', 'زيت', 'مكرونة', 'شاي', 'دقيق', 'بقوليات', 'عدس', 'فول', 'جبنة', 'لبن', 'بيض'],
  'مطعم': ['مطعم', 'كبسة', 'وجبة', 'مشويات', 'عصير', 'سلطة', 'برجر', 'بيتزا'],
  'صيدلية': ['صيدلية', 'دواء', 'بنادول', 'فيتامين', 'علاج', 'معقم', 'دواء'],
  'وقود': ['بنزين', 'وقود', 'سولار', 'محطة بنزين'],
  'ملابس': ['ملابس', 'قميص', 'بنطلون', 'حذاء', 'تيشيرت'],
  'إلكترونيات': ['لابتوب', 'شاشة', 'سماعات', 'كابل', 'شاحن', 'كمبيوتر'],
  'قرطاسية': ['مكتبة', 'كراسة', 'قلم', 'مسطرة', 'قرطاسية', 'دفتر', 'كتاب'],
};

// Rule-based classification (NOT ML): keyword scores, vendor counts 3x.
function classifyInvoice(vendor, items) {
  const hayVendor = normalizeForMatch(vendor || '');
  const hayItems = normalizeForMatch((items || []).map((i) => i.name).join(' '));
  let best = null, bestScore = 0;
  for (const [cat, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    let score = 0;
    for (const kw of keywords) {
      const nkw = normalizeForMatch(kw);
      if (hayVendor.includes(nkw)) score += 3;
      if (hayItems.includes(nkw)) score += 1;
    }
    if (score > bestScore) { bestScore = score; best = cat; }
  }
  return best || 'أخرى';
}

// Full pipeline over raw OCR text.
function parseInvoiceText(rawText) {
  const fixed = fixOcrConfusions(rawText);
  const lines = fixed.split('\n').map((l) => l.trim()).filter(Boolean);
  const vendor = extractVendor(lines);
  const vendorIdx = vendor ? lines.indexOf(vendor) : -1;
  const invoice_date = extractDate(fixed);
  const total_cents = extractTotal(lines);
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (i === vendorIdx) continue; // the vendor line is not an item
    if (TOTAL_WORDS.test(ln)) continue;
    if (/التاريخ/.test(ln)) continue;
    const item = parseItemLine(ln);
    if (item) items.push(item);
  }
  const category = classifyInvoice(vendor, items);
  return { vendor, invoice_date, total_cents, items, category, lines };
}

module.exports = {
  toWesternDigits, normalizeForMatch, fixOcrConfusions, extractMoneyValues,
  extractDate, parseItemLine, extractTotal, extractVendor, classifyInvoice,
  parseInvoiceText, CATEGORY_KEYWORDS,
};
