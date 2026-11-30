# Arabic OCR Invoices «نظام OCR عربي للفواتير والإيصالات»

Upload a photo of an Arabic invoice or receipt → the system reads it with
OCR, extracts the vendor, date, line items and total, validates the numbers
(total = sum of items), classifies the invoice, and exports the structured
data as CSV or Excel. Anything the OCR gets wrong can be corrected in the
UI, and every correction is audited and re-validated immediately.

## Stack

| Layer | Choice | Why (vs the alternative) |
|---|---|---|
| Backend | Node.js + Express | Same proven stack as our other projects; no build step, runs with `npm start` on Windows |
| Database | SQLite (`node:sqlite`) | Zero-setup file DB; `better-sqlite3` cannot install here (node-gyp fails) |
| OCR | **tesseract.js** (`ara+eng`) + **jimp** | Pure JS/WASM, runs inside Node, free, no API key. Cloud OCR (Google Vision / Azure) needs a paid key; Python + pytesseract needs a second runtime on Windows. jimp (pure JS) upscales images 2x for the second OCR pass — see below |
| Uploads | multer | Disk storage, image-only, 10MB cap; base64-in-JSON would bloat memory |
| Excel export | exceljs | Pure JS `.xlsx` writer, no native deps; CSV is hand-built (RFC 4180 + BOM) |
| Frontend | Vanilla JS, Arabic RTL | No framework, same as the other projects |

## First run — read this

The first OCR run downloads the Arabic traineddata (~15MB, `ara` + `eng`)
from the jsDelivr CDN — **internet is needed once**. The download happens
in the background at server start; the UI serves immediately, and an upload
waits for the worker if it is not ready yet. If the download fails, upload
and reprocess return a clear **503** explaining the problem, and the server
keeps serving everything else. The traineddata is cached in `data/tessdata/`
(gitignored) and never downloaded again.

## How to run

```bash
npm install
npm start   # → http://localhost:3000  (dashboard: /manage)
npm run verify   # 40+ automated checks
```

Seeded on first start: **5 invoices, 17 items, 2 users**.

```
Seeded 5 invoices, 17 items, 2 users. Arabic OCR invoices running on http://localhost:3000 — manage: /manage
```

Demo logins (demo only): admin `admin / 1234` · user `user / 1111`.

## How the OCR pipeline works

1. **Upload** → multer saves the image to `uploads/` (gitignored).
2. **Recognize — two scales** (`src/recognize.js`): Tesseract reads
   different font sizes best at different scales, so every image is
   recognized twice — once at its original size and once upscaled 2x
   (jimp bicubic, pure JS). On our seeded invoices the 1x pass reads the
   big vendor line well but misreads small body text (`سلطة` → `dal`,
   `450.00` → `0`), while the 2x pass reads the body perfectly but drops
   the oversized vendor line. The two parses are merged: vendor/date from
   the 1x pass, items as the union of both (2x wins duplicates), and the
   total is the candidate consistent with the items sum — a deliberate
   mismatch between stated total and items sum is preserved, not hidden.
   One warm tesseract.js worker (`ara+eng`) is reused for both passes.
3. **Parse** (`src/parse.js`, pure functions) →
   - Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩) and Eastern Arabic-Indic digits
     (۰۱۲۳۴۵۶۷۸۹) become Western digits; `٫` becomes `.`.
   - Dates: `DD/MM/YYYY`, `YYYY-MM-DD`, and `15 نوفمبر 2026` with Arabic
     month names.
   - Line items: parsed by number-count heuristics (the last three numbers
     on a line are qty / unit price / line total — the name itself may carry
     a number such as a weight `5كجم` or a dosage `500مجم`).
   - Total: the `الإجمالي` / `المجموع` line, falling back to the largest
     money value in the bottom third of the text.
   - Known OCR confusions are fixed and documented in `src/parse.js`
     (Arabic decimal separator, `O`/`o`/`l`/`I` read as `0`/`1` inside
     numeric tokens).
4. **Validate** (`src/validate.js`) — four rules, stored per invoice:
   - `total_matches_items`: |total − Σ items| ≤ 1 EGP.
   - `items_have_qty_price`: every item has qty > 0 and price ≥ 0.
   - `date_valid`: the date parses and is not in the future.
   - `vendor_present`: a vendor name was found.
   Status is `verified` only when **all rules pass AND confidence ≥ 70**;
   otherwise `needs_review` with the failing messages shown.
5. **Correct** → the detail page edits vendor/date/total/items; every edit
   writes a `corrections` audit row and re-runs validation at once.
   `POST /verify` accepts only when all rules pass.
6. **Classify** → rule-based keyword scoring by vendor + item names
   (كهرباء، مياه، اتصالات، مواد غذائية، مطعم، صيدلية، وقود، ملابس،
   إلكترونيات، قرطاسية) — **not ML**; else `أخرى`.
7. **Export** → per-invoice CSV, or full-list `.xlsx` (Invoices + Items
   sheets) via exceljs.

Ownership: a `user` sees only their own invoices; `admin` sees all.

## Database

- `users` — username UNIQUE, scrypt hash, role `user`/`admin`.
- `invoices` — user, original filename, image path, status
  (`processing`/`needs_review`/`verified`), vendor, date, total (integer
  cents), category, confidence, raw OCR text, reviewed by/at.
- `invoice_items` — name, qty, unit price, line total (cents).
- `validations` — one row per rule per invoice, with a message.
- `corrections` — audit log: who changed which field, old → new.
- `sessions` — server-side sessions (Bearer token, 12h).

## API

| Endpoint | Notes |
|---|---|
| `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` | scrypt + sessions |
| `POST /api/invoices/upload` | multipart field `image`; returns invoice + items + validations + status |
| `GET /api/invoices` | filters: status, category, vendor, date range; pagination |
| `GET /api/invoices/:id` | invoice + items + validations + corrections |
| `GET /api/invoices/:id/image` | serves the stored PNG/JPG |
| `PUT /api/invoices/:id` | edit vendor/date/total/category (audited, re-validated) |
| `PUT /api/invoices/:id/items/:itemId`, `POST /api/invoices/:id/items`, `DELETE /api/invoices/:id/items/:itemId` | item CRUD (audited, re-validated) |
| `POST /api/invoices/:id/verify` | only when all rules pass, else 400 with failing rules |
| `POST /api/invoices/:id/reprocess` | re-runs OCR from the stored image |
| `GET /api/invoices/:id/export.csv`, `GET /api/invoices/export.xlsx` | CSV / Excel exports |
| `GET /api/dashboard` | counts by status/category, totals, recent invoices |
| `GET /api/health` | `{"ok":true}` |

## Seeded samples

Five Arabic invoices rendered as images with **known** content (pdfkit
with word-by-word Arabic shaping, same approach as our clinic/school PDFs,
converted to PNG with `pdftoppm` at 300 DPI — see
`scripts/render-samples.js`; the images ship as base64 text in
`assets/samples/` because the GitHub push API accepts text only):

1. **سوبر ماركت النور** — 5 items, total 460.00 (verified).
2. **صيدلية الشفاء** — 3 items, total 150.00 (verified).
3. **مطعم الشرق** — 4 items, total 450.00 (verified).
4. **شركة الكهرباء** — 2 items, total 335.00 (verified).
5. **مكتبة المعرفة** — 3 items summing to 130.00 but a **stated total of
   150.00 (deliberate mismatch)** → lands in `needs_review` and proves
   validation; correcting the total to 130.00 flips it to `verified`.

Seeding runs the real OCR + parse pipeline over the images, so seeded data
proves the pipeline works. If OCR is unavailable during seeding, the known
values are stored instead with confidence 0.

## Honest limits

- **Tesseract Arabic accuracy** is good on clean printed invoices (the
  seeded samples read at ~92% confidence) and weak on handwriting, skewed
  photos and low light — that is exactly why `needs_review` + manual
  correction exist instead of blind trust.
- **Classification is rule-based keyword scoring, not ML.**
- **Search tolerance does not apply here** — the fuzzy part is the OCR
  post-processing (digit conversion, confusion fixes), not a search index.
- First run needs internet once for the traineddata; after that the whole
  system works offline.

## Portfolio presentation

- **Features:** Arabic OCR (`ara+eng`) with a warm worker, tolerant
  Arabic post-processing (digits, dates, item lines), four validation
  rules with a human correction loop, rule-based classification, CSV +
  Excel exports, per-user ownership with an admin view.
- **Interview talking points:** why tesseract.js over cloud OCR and over
  Python; why the parser uses number-count heuristics instead of column
  positions (Tesseract does not guarantee column order on mixed
  Arabic/number lines); the seeded-image strategy that makes OCR
  verifiable end-to-end (render → OCR → assert); the 1-EGP tolerance
  rule and the confidence ≥ 70 gate.
