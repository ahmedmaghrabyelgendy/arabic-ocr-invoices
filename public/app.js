// Arabic OCR Invoices — main page: login, upload, list, detail + corrections.
let token = localStorage.getItem('ocr_token') || '';
let me = null;
let currentId = null;
let currentItems = [];

const $ = (id) => document.getElementById(id);

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function showLogin(show) {
  $('loginView').classList.toggle('hidden', !show);
  $('appView').classList.toggle('hidden', show);
}

function statusChip(status) {
  const map = { verified: 'مؤكدة', needs_review: 'تحتاج مراجعة', processing: 'قيد المعالجة' };
  return `<span class="chip ${status}">${map[status] || status}</span>`;
}

async function login() {
  const username = $('username').value.trim();
  const password = $('password').value;
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
    token = data.token;
    me = data.user;
    localStorage.setItem('ocr_token', token);
    $('loginError').classList.add('hidden');
    afterLogin();
  } catch (e) {
    $('loginError').textContent = e.message;
    $('loginError').classList.remove('hidden');
  }
}

async function afterLogin() {
  try {
    const data = await api('/api/auth/me');
    me = data.user;
  } catch { return showLogin(true); }
  $('userLine').textContent = `${me.name} (${me.username}) — ${me.role === 'admin' ? 'أدمن' : 'مستخدم'}  ·  تسجيل الخروج`;
  $('userLine').style.cursor = 'pointer';
  $('userLine').onclick = logout;
  showLogin(false);
  loadCategories();
  loadList();
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  token = '';
  localStorage.removeItem('ocr_token');
  showLogin(true);
}

async function loadCategories() {
  try {
    const data = await api('/api/dashboard');
    const sel = $('fCategory');
    sel.innerHTML = '<option value="">كل التصنيفات</option>';
    for (const c of data.byCategory) {
      if (!c.category) continue;
      const opt = document.createElement('option');
      opt.value = c.category;
      opt.textContent = `${c.category} (${c.n})`;
      sel.appendChild(opt);
    }
  } catch { /* dashboard may fail before login; ignore */ }
}

async function loadList() {
  const params = new URLSearchParams();
  if ($('fStatus').value) params.set('status', $('fStatus').value);
  if ($('fCategory').value) params.set('category', $('fCategory').value);
  if ($('fVendor').value.trim()) params.set('vendor', $('fVendor').value.trim());
  try {
    const data = await api('/api/invoices?' + params.toString());
    const tbody = document.querySelector('#invTable tbody');
    tbody.innerHTML = '';
    $('listMsg').textContent = `عدد الفواتير: ${data.total}`;
    for (const inv of data.invoices) {
      const tr = document.createElement('tr');
      tr.className = 'clickable';
      tr.innerHTML = `<td>${inv.id}</td><td>${inv.vendor || '—'}</td><td>${inv.invoice_date || '—'}</td>` +
        `<td>${inv.category || '—'}</td><td>${inv.total_cents !== null && inv.total_cents !== undefined ? (inv.total_cents / 100).toFixed(2) + ' ج.م' : '—'}</td>` +
        `<td>${inv.confidence}%</td><td>${statusChip(inv.status)}</td>`;
      tr.onclick = () => loadDetail(inv.id);
      tbody.appendChild(tr);
    }
  } catch (e) {
    $('listMsg').textContent = 'خطأ: ' + e.message;
  }
}

async function loadDetail(id) {
  currentId = id;
  try {
    const inv = await api('/api/invoices/' + id);
    $('detailCard').classList.remove('hidden');
    $('detailTitle').textContent = `فاتورة #${inv.id} — ${inv.vendor || 'بدون مورّد'}`;
    $('detailImg').src = '/api/invoices/' + id + '/image';
    $('detailRaw').textContent = inv.ocr_raw_text || '(لا يوجد نص)';
    $('dVendor').value = inv.vendor || '';
    $('dDate').value = inv.invoice_date || '';
    $('dTotal').value = inv.total_cents !== null && inv.total_cents !== undefined ? (inv.total_cents / 100).toFixed(2) : '';
    $('dCategory').value = inv.category || '';
    $('validations').innerHTML = inv.validations.map((v) =>
      `<div class="validation ${v.passed ? 'pass' : 'fail'}">${v.passed ? '✓' : '✗'} ${v.message}</div>`).join('');
    currentItems = inv.items;
    renderItems();
    $('corrections').innerHTML = inv.corrections.length
      ? inv.corrections.map((c) => `<div>${c.created_at} — ${c.username}: ${c.field}: ${c.old_value || '—'} ← ${c.new_value || '—'}</div>`).join('')
      : 'لا توجد تعديلات بعد.';
    $('detailCard').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    $('detailMsg').innerHTML = `<div class="error">${e.message}</div>`;
  }
}

function renderItems() {
  const tbody = document.querySelector('#itemsTable tbody');
  tbody.innerHTML = '';
  for (const it of currentItems) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input data-f="name" data-id="${it.id}" value="${it.name.replace(/"/g, '&quot;')}"></td>` +
      `<td><input data-f="qty" data-id="${it.id}" type="number" step="0.01" min="0.01" value="${it.qty}"></td>` +
      `<td><input data-f="unit" data-id="${it.id}" type="number" step="0.01" min="0" value="${(it.unit_price_cents / 100).toFixed(2)}"></td>` +
      `<td>${(it.line_total_cents / 100).toFixed(2)}</td>` +
      `<td><button class="btn danger" data-del="${it.id}">حذف</button></td>`;
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll('input[data-f]').forEach((inp) => {
    inp.onchange = () => saveItem(inp.dataset.id, inp.dataset.f, inp.value);
  });
  tbody.querySelectorAll('[data-del]').forEach((btn) => {
    btn.onclick = () => deleteItem(btn.dataset.del);
  });
}

async function saveItem(itemId, field, value) {
  const body = {};
  if (field === 'name') body.name = value;
  if (field === 'qty') body.qty = Number(value);
  if (field === 'unit') body.unit_price = Number(value);
  try {
    const inv = await api(`/api/invoices/${currentId}/items/${itemId}`, { method: 'PUT', body: JSON.stringify(body) });
    currentItems = inv.items;
    renderItems();
    refreshValidations(inv);
  } catch (e) { alert('خطأ: ' + e.message); loadDetail(currentId); }
}

async function deleteItem(itemId) {
  if (!confirm('حذف هذا البند؟')) return;
  try {
    const inv = await api(`/api/invoices/${currentId}/items/${itemId}`, { method: 'DELETE' });
    currentItems = inv.items;
    renderItems();
    refreshValidations(inv);
  } catch (e) { alert('خطأ: ' + e.message); }
}

function refreshValidations(inv) {
  $('validations').innerHTML = inv.validations.map((v) =>
    `<div class="validation ${v.passed ? 'pass' : 'fail'}">${v.passed ? '✓' : '✗'} ${v.message}</div>`).join('');
  loadList();
}

async function uploadFile(file) {
  if (!file) return;
  $('uploadMsg').innerHTML = '<div class="muted">جارٍ رفع الصورة وقراءتها… قد تستغرق أول مرة دقيقة لتحميل بيانات اللغة.</div>';
  const fd = new FormData();
  fd.append('image', file);
  try {
    const res = await fetch('/api/invoices/upload', {
      method: 'POST',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    $('uploadMsg').innerHTML = `<div class="ok">تمت قراءة الفاتورة #${data.id} — ${data.vendor || ''} — ${data.status === 'verified' ? 'مؤكدة ✓' : 'تحتاج مراجعة'}</div>`;
    loadList();
    loadDetail(data.id);
  } catch (e) {
    $('uploadMsg').innerHTML = `<div class="error">${e.message}</div>`;
  }
}

$('loginBtn').onclick = login;
$('logoutLink').onclick = (e) => { e.preventDefault(); logout(); };
$('filterBtn').onclick = loadList;
$('dropzone').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => uploadFile(e.target.files[0]);
$('dropzone').ondragover = (e) => { e.preventDefault(); $('dropzone').classList.add('drag'); };
$('dropzone').ondragleave = () => $('dropzone').classList.remove('drag');
$('dropzone').ondrop = (e) => {
  e.preventDefault();
  $('dropzone').classList.remove('drag');
  uploadFile(e.dataTransfer.files[0]);
};
$('saveBtn').onclick = async () => {
  try {
    const inv = await api(`/api/invoices/${currentId}`, {
      method: 'PUT',
      body: JSON.stringify({
        vendor: $('dVendor').value.trim(),
        invoice_date: $('dDate').value || null,
        total: $('dTotal').value === '' ? null : Number($('dTotal').value),
        category: $('dCategory').value.trim(),
      }),
    });
    $('detailMsg').innerHTML = '<div class="ok">تم الحفظ وإعادة التحقق.</div>';
    refreshValidations(inv);
    loadDetail(currentId);
  } catch (e) { $('detailMsg').innerHTML = `<div class="error">${e.message}</div>`; }
};
$('verifyBtn').onclick = async () => {
  try {
    const inv = await api(`/api/invoices/${currentId}/verify`, { method: 'POST' });
    $('detailMsg').innerHTML = '<div class="ok">تم تأكيد الفاتورة ✓</div>';
    refreshValidations(inv);
    loadDetail(currentId);
  } catch (e) {
    const data = e.message;
    $('detailMsg').innerHTML = `<div class="error">${data} — راجع قواعد التحقق بالأسفل.</div>`;
    loadDetail(currentId);
  }
};
$('reprocessBtn').onclick = async () => {
  $('detailMsg').innerHTML = '<div class="muted">جارٍ إعادة قراءة الصورة…</div>';
  try {
    const inv = await api(`/api/invoices/${currentId}/reprocess`, { method: 'POST' });
    $('detailMsg').innerHTML = '<div class="ok">تمت إعادة القراءة.</div>';
    loadDetail(currentId);
    loadList();
  } catch (e) { $('detailMsg').innerHTML = `<div class="error">${e.message}</div>`; }
};
$('addItemBtn').onclick = async () => {
  const name = $('newItemName').value.trim();
  const qty = Number($('newItemQty').value);
  const price = Number($('newItemPrice').value);
  if (!name || !(qty > 0) || !(price >= 0)) { alert('اكتب اسم البند والكمية والسعر.'); return; }
  try {
    const inv = await api(`/api/invoices/${currentId}/items`, {
      method: 'POST', body: JSON.stringify({ name, qty, unit_price: price }),
    });
    $('newItemName').value = '';
    $('newItemPrice').value = '';
    currentItems = inv.items;
    renderItems();
    refreshValidations(inv);
  } catch (e) { alert('خطأ: ' + e.message); }
};
// The export endpoints use Bearer auth, so they are downloaded with fetch
// (opening them in a new tab would lose the token).
$('csvBtn').onclick = async () => downloadExport(`/api/invoices/${currentId}/export.csv`, `invoice-${currentId}.csv`);
$('xlsxBtn').onclick = async () => downloadExport('/api/invoices/export.xlsx', 'invoices.xlsx');

async function downloadExport(path, filename) {
  try {
    const res = await fetch(path, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) { alert('خطأ في التصدير: ' + e.message); }
}

if (token) afterLogin(); else showLogin(true);
