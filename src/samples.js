// The 5 seeded sample invoices. Shared by scripts/render-samples.js (which
// draws them as images) and src/seed.js + test/verify.js (which assert the
// OCR pipeline recovers these values). Amounts are in integer cents.
// The 5th invoice has a DELIBERATE total mismatch (stated 150.00, items
// sum 130.00) so it lands in needs_review and demonstrates validation.
const SAMPLES = [
  {
    id: 'supermarket',
    vendor: 'سوبر ماركت النور',
    invoiceNo: 'INV-2026-001',
    date: '2026-11-28',
    category: 'مواد غذائية',
    statedTotalCents: 46000,
    items: [
      { name: 'أرز بسمتي', qty: 1, unitCents: 12000 },
      { name: 'سكر', qty: 2, unitCents: 3000 },
      { name: 'زيت دوار الشمس', qty: 2, unitCents: 8500 },
      { name: 'مكرونة', qty: 3, unitCents: 1500 },
      { name: 'شاي', qty: 1, unitCents: 6500 },
    ],
  },
  {
    id: 'pharmacy',
    vendor: 'صيدلية الشفاء',
    invoiceNo: 'INV-2026-002',
    date: '2026-11-25',
    category: 'صيدلية',
    statedTotalCents: 15000,
    items: [
      { name: 'بنادول', qty: 2, unitCents: 2000 },
      { name: 'فيتامين سي', qty: 1, unitCents: 7500 },
      { name: 'معقم يدين', qty: 1, unitCents: 3500 },
    ],
  },
  {
    id: 'restaurant',
    vendor: 'مطعم الشرق',
    invoiceNo: 'INV-2026-003',
    date: '2026-11-27',
    category: 'مطعم',
    statedTotalCents: 45000,
    items: [
      { name: 'كبسة لحم', qty: 2, unitCents: 18000 },
      { name: 'سلطة', qty: 1, unitCents: 3000 },
      { name: 'عصير برتقال', qty: 2, unitCents: 2500 },
      { name: 'مياه معدنية', qty: 1, unitCents: 1000 },
    ],
  },
  {
    id: 'electricity',
    vendor: 'شركة الكهرباء',
    invoiceNo: 'INV-2026-004',
    date: '2026-11-20',
    category: 'كهرباء',
    statedTotalCents: 33500,
    items: [
      { name: 'استهلاك كهرباء', qty: 1, unitCents: 32000 },
      { name: 'رسوم خدمة', qty: 1, unitCents: 1500 },
    ],
  },
  {
    id: 'stationery',
    vendor: 'مكتبة المعرفة',
    invoiceNo: 'INV-2026-005',
    date: '2026-11-22',
    category: 'قرطاسية',
    statedTotalCents: 15000, // DELIBERATE mismatch: items sum to 130.00
    items: [
      { name: 'كراسة', qty: 5, unitCents: 1000 },
      { name: 'قلم جاف', qty: 10, unitCents: 500 },
      { name: 'مسطرة', qty: 2, unitCents: 1500 },
    ],
  },
];

function itemsSumCents(sample) {
  return sample.items.reduce((a, it) => a + it.qty * it.unitCents, 0);
}

module.exports = { SAMPLES, itemsSumCents };
