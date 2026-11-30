// Arabic OCR Invoices — manage page: dashboard + validation queue.
let token = localStorage.getItem('ocr_token') || '';
let me = null;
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
  $('userLine').textContent = `${me.name} (${me.username}) — ${me.role === 'admin' ? 'أدمن' : 'مستخدم'}`;
  $('userLine').style.cursor = 'pointer';
  $('userLine').onclick = logout;
  showLogin(false);
  loadDashboard();
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  token = '';
  localStorage.removeItem('ocr_token');
  showLogin(true);
}

async function loadDashboard() {
  try {
    const d = await api('/api/dashboard');
    const byStatus = Object.fromEntries(d.byStatus.map((s) => [s.status, s.n]));
    const verified = byStatus.verified || 0;
    const needs = byStatus.needs_review || 0;
    const processing = byStatus.processing || 0;
    $('stats').innerHTML =
      `<div class="stat"><b>${d.totals.invoices}</b><span>إجمالي الفواتير</span></div>` +
      `<div class="stat"><b>${verified}</b><span>فواتير مؤكدة</span></div>` +
      `<div class="stat amber"><b>${needs}</b><span>تحتاج مراجعة</span></div>` +
      `<div class="stat"><b>${(d.totals.total_cents / 100).toFixed(0)}</b><span>إجمالي المبالغ (جنيه)</span></div>` +
      `<div class="stat"><b>${processing}</b><span>قيد المعالجة</span></div>`;
    const catBody = document.querySelector('#catTable tbody');
    catBody.innerHTML = '';
    for (const c of d.byCategory) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${c.category || '—'}</td><td>${c.n}</td><td>${(c.total_cents / 100).toFixed(2)}</td>`;
      catBody.appendChild(tr);
    }
    const recentBody = document.querySelector('#recentTable tbody');
    recentBody.innerHTML = '';
    for (const inv of d.recent) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${inv.id}</td><td>${inv.vendor || '—'}</td><td>${inv.invoice_date || '—'}</td>` +
        `<td>${inv.category || '—'}</td><td>${inv.total_cents !== null && inv.total_cents !== undefined ? (inv.total_cents / 100).toFixed(2) : '—'}</td>` +
        `<td>${statusChip(inv.status)}</td>`;
      recentBody.appendChild(tr);
    }
    const queue = await api('/api/invoices?status=needs_review&limit=20');
    $('queueMsg').textContent = `عدد الفواتير في القائمة: ${queue.total}`;
    const qBody = document.querySelector('#queueTable tbody');
    qBody.innerHTML = '';
    for (const inv of queue.invoices) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${inv.id}</td><td>${inv.vendor || '—'}</td><td>${inv.invoice_date || '—'}</td>` +
        `<td>${inv.total_cents !== null && inv.total_cents !== undefined ? (inv.total_cents / 100).toFixed(2) : '—'}</td>` +
        `<td>${inv.confidence}%</td><td><a href="/">فتح ومراجعة</a></td>`;
      qBody.appendChild(tr);
    }
  } catch (e) {
    $('stats').innerHTML = `<div class="error">خطأ: ${e.message}</div>`;
  }
}

$('loginBtn').onclick = login;
$('logoutLink').onclick = (e) => { e.preventDefault(); logout(); };

if (token) afterLogin(); else showLogin(true);
