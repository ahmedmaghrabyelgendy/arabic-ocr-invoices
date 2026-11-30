// OCR engine: tesseract.js (pure JS/WASM, no API key, no second runtime).
// Language is ara+eng: Arabic for the text, English for Latin digits and
// brand names that appear on real invoices.
//
// ONE warm worker is reused for every request — spawning a worker per
// request would re-download/reload the engine each time. The worker is
// warmed lazily on first use (and in the background at server start), so
// the first OCR run downloads the Arabic traineddata (~15MB, internet
// needed once). If that download fails, recognize() throws OCR_UNAVAILABLE
// and callers must degrade gracefully (server keeps serving the UI).
const fs = require('fs');
const path = require('path');
const { createWorker } = require('tesseract.js');

const TESSDATA_DIR = path.join(__dirname, '..', 'data', 'tessdata');

let workerPromise = null;
let workerFailed = null;

function ensureWorker() {
  if (workerFailed) return Promise.reject(workerFailed);
  if (!workerPromise) {
    fs.mkdirSync(TESSDATA_DIR, { recursive: true });
    workerPromise = (async () => {
      // cachePath keeps the downloaded traineddata inside data/ (gitignored)
      // instead of the working directory.
      const worker = await createWorker('ara+eng', 1, {
        cachePath: TESSDATA_DIR,
        // tesseract.js v5 logs progress via a logger; keep it quiet.
        logger: () => {},
      });
      return worker;
    })().catch((err) => {
      workerFailed = new Error('OCR_UNAVAILABLE: ' + (err && err.message ? err.message : err));
      workerPromise = null;
      throw workerFailed;
    });
  }
  return workerPromise;
}

// Warm the worker in the background (fire and forget). The server does
// not wait for this — uploads await it only if it is still in progress.
function warmWorker() {
  ensureWorker().catch(() => { /* failure is reported at recognize() time */ });
}

// Recognize one image file. Returns { text, confidence } where confidence
// is tesseract's mean word confidence (0-100).
async function recognizeImage(imagePath) {
  const worker = await ensureWorker();
  const { data } = await worker.recognize(imagePath);
  return { text: data.text || '', confidence: Math.round(data.confidence || 0) };
}

async function terminateWorker() {
  if (workerPromise) {
    try {
      const worker = await workerPromise;
      await worker.terminate();
    } catch { /* already failed */ }
    workerPromise = null;
  }
}

module.exports = { recognizeImage, warmWorker, terminateWorker };
