// DEV-ONLY script: renders the 5 seeded sample invoices as PNG images.
// Route: pdfkit (shaped Arabic, same approach as our clinic/school PDFs)
//   -> PDF -> pdftoppm (poppler-utils, 300 DPI) -> PNG -> base64 text.
// The .b64 files in assets/samples/ are what ships in the repo (the GitHub
// push API accepts text only, so binary PNGs travel as base64, exactly
// like the Noto Naskh fonts). The runtime server decodes them into
// uploads/ on first start; no pdfkit or pdftoppm is needed on the user's
// machine. Run: npm run render-samples
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const PDFDocument = require('pdfkit');
const { convertArabic } = require('arabic-reshaper');
const { SAMPLES } = require('../src/samples');

const ROOT = path.join(__dirname, '..');
const FONT_DIR = path.join(ROOT, 'assets', 'fonts');
const OUT_DIR = path.join(ROOT, 'assets', 'samples');
const TMP = '/tmp/ocr-samples';
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

// Decode the base64 fonts to /tmp (never committed as binaries).
function ensureFont(name) {
  const ttf = path.join(TMP, name + '.ttf');
  if (!fs.existsSync(ttf)) {
    const b64 = fs.readFileSync(path.join(FONT_DIR, name + '.ttf.b64'), 'utf8');
    fs.writeFileSync(ttf, Buffer.from(b64.replace(/\s/g, ''), 'base64'));
  }
  return ttf;
}

// --- Arabic shaping (copied from our proven elearning arabicPdf.js) ---
const SUBSTITUTIONS = {
  '\u002D': '\u2010', '\u2014': '\u0640', '\u2013': '\u0640',
  '(': '\uFD3E', ')': '\uFD3F', '/': '\u066B',
};
function sanitize(s) {
  let out = '';
  for (const ch of s) out += SUBSTITUTIONS[ch] || ch;
  return out;
}
function shapeWord(word) {
  return convertArabic(sanitize(String(word)));
}
function visualTokens(text) {
  return String(text).split(/\s+/).filter(Boolean).map(shapeWord).reverse();
}
function tokenWidth(doc, token) {
  return doc.widthOfString(token);
}
// Draw one logical line, right-aligned in x..x+width.
function drawLine(doc, text, x, y, width, fontSize) {
  const tokens = visualTokens(text);
  if (!tokens.length) return y + fontSize * 1.5;
  const spaceW = doc.widthOfString(' ');
  const widths = tokens.map((t) => tokenWidth(doc, t));
  const total = widths.reduce((a, b) => a + b, 0) + spaceW * (tokens.length - 1);
  let curX = x + width - total;
  for (let i = 0; i < tokens.length; i++) {
    doc.text(tokens[i], curX, y, { lineBreak: false });
    curX += widths[i] + spaceW;
  }
  return y + fontSize * 1.5;
}

function money(cents) {
  return (cents / 100).toFixed(2);
}

// One invoice -> PDF. Layout (OCR-friendly: big black text on white,
// generous spacing, clear table columns, no decoration):
//   vendor (bold, centered) | «فاتورة» | invoice no + date | table
//   (البيان | الكمية | سعر الوحدة | الإجمالي) | total line | thanks.
function renderInvoice(sample, pdfPath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [540, 780], margin: 0 });
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);
    const regular = ensureFont('NotoNaskhArabic-Regular');
    const bold = ensureFont('NotoNaskhArabic-Bold');
    doc.registerFont('Arabic', regular);
    doc.registerFont('Arabic-Bold', bold);

    const W = 540, M = 40, CW = W - 2 * M; // content width 460
    let y = 50;

    doc.font('Arabic-Bold').fontSize(24);
    y = drawLine(doc, sample.vendor, M, y, CW, 24);
    doc.font('Arabic').fontSize(16);
    y = drawLine(doc, 'فاتورة', M, y + 6, CW, 16);
    y += 8;
    doc.font('Arabic').fontSize(13);
    y = drawLine(doc, `رقم الفاتورة: ${sample.invoiceNo.replace('INV-', '')}`, M, y, CW, 13);
    const [yy, mm, dd] = sample.date.split('-');
    y = drawLine(doc, `التاريخ: ${dd}-${mm}-${yy}`, M, y, CW, 13);
    y += 14;

    // Table header
    doc.font('Arabic-Bold').fontSize(13);
    const cols = [
      { x: M, w: 70 },          // total (leftmost)
      { x: M + 70, w: 80 },     // unit price
      { x: M + 150, w: 50 },    // qty
      { x: M + 200, w: 260 },   // name (rightmost)
    ];
    drawLine(doc, 'الإجمالي', cols[0].x, y, cols[0].w, 13);
    drawLine(doc, 'سعر الوحدة', cols[1].x, y, cols[1].w, 13);
    drawLine(doc, 'الكمية', cols[2].x, y, cols[2].w, 13);
    drawLine(doc, 'البيان', cols[3].x, y, cols[3].w, 13);
    y += 22;
    doc.moveTo(M, y).lineTo(W - M, y).stroke();
    y += 12;

    // Item rows
    doc.font('Arabic').fontSize(13);
    for (const it of sample.items) {
      const lineTotal = it.qty * it.unitCents;
      drawLine(doc, money(lineTotal), cols[0].x, y, cols[0].w, 13);
      drawLine(doc, money(it.unitCents), cols[1].x, y, cols[1].w, 13);
      drawLine(doc, String(it.qty), cols[2].x, y, cols[2].w, 13);
      drawLine(doc, it.name, cols[3].x, y, cols[3].w, 13);
      y += 26;
    }
    y += 6;
    doc.moveTo(M, y).lineTo(W - M, y).stroke();
    y += 14;

    // Total line (bold)
    doc.font('Arabic-Bold').fontSize(15);
    y = drawLine(doc, `الإجمالي: ${money(sample.statedTotalCents)} جنيه`, M, y, CW, 15);
    y += 22;
    doc.font('Arabic').fontSize(12);
    drawLine(doc, 'شكراً لتعاملكم معنا', M, y, CW, 12);

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
}

async function main() {
  for (const sample of SAMPLES) {
    const pdf = path.join(TMP, sample.id + '.pdf');
    const pngBase = path.join(TMP, sample.id);
    await renderInvoice(sample, pdf);
    execFileSync('pdftoppm', ['-r', '300', '-png', '-singlefile', pdf, pngBase], { stdio: 'inherit' });
    const png = pngBase + '.png';
    const b64 = fs.readFileSync(png).toString('base64');
    fs.writeFileSync(path.join(OUT_DIR, sample.id + '.png.b64'), b64);
    const size = fs.statSync(png).size;
    console.log(`${sample.id}: ${png} ${size} bytes -> ${sample.id}.png.b64 (${b64.length} chars)`);
  }
  console.log('Done. Sample images are in assets/samples/ as base64 text.');
}

main().catch((err) => { console.error(err); process.exit(1); });
