const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const pool = require('../config/database');
const { authenticateToken } = require('../middleware/auth');
const { requireModule, hasPermission } = require('../middleware/permissions');
const { isS3Configured, uploadBuffer, getSignedUrlForKey } = require('../config/s3');
const payMail = require('../services/payMail');
const { mailEnabled } = require('../services/mailer');
const fmtMoney = (v, cur) => payMail.money(v, cur);

/**
 * Payment Request (PR) — finance pays a vendor.
 *
 *   draft ──submit──▶ pending(stage 1) ──approve──▶ pending(stage 2) … ──approve──▶ approved
 *   pending ──return──▶ returned ──resubmit──▶ pending(stage 1)        pending ──reject──▶ rejected
 *   approved ──pay (full)──▶ final_check (when enabled) ──final approve──▶ paid
 *   approved ──pay (part)──▶ partially_paid ──pay──▶ … paid
 *   draft/returned ──cancel──▶ cancelled (owner); any open status ──cancel──▶ cancelled (admin)
 *
 * Permissions: Read on `payments` = see everything and act at the stages assigned to the user
 * (approver, payer, final checker — all decided by settings, not by Write). Write = raise/edit
 * PRs and maintain masters. Delete (or admin / super_admin) = payments admin: settings and acting
 * at every stage.
 */

const STATUSES = ['draft', 'pending', 'approved', 'final_check', 'partially_paid', 'paid', 'returned', 'rejected', 'cancelled'];
const OPEN = ['draft', 'pending', 'approved', 'final_check', 'partially_paid', 'returned'];
const PAYABLE = ['approved', 'partially_paid'];
const CLOSED = ['paid', 'rejected', 'cancelled'];
const PAYMENT_TYPES = ['Vendor invoice', 'Down payment', 'Instalment', 'Final payment', 'Reimbursement', 'Other'];
const ADVANCE_TYPES = ['Down payment', 'Instalment'];
// These may bill only a share of the full PO value (lines keep the full value; see billedTotals).
const PCT_TYPES = ['Down payment', 'Instalment', 'Final payment'];
const DOC_TYPES = ['Invoice', 'PO / contract', 'Tax invoice', 'Handover / GRN', 'Proforma', 'Withholding slip', 'Transfer receipt', 'Other'];
const CHECK_BY_DOC = { 'Invoice': 'invoice', 'PO / contract': 'po', 'Tax invoice': 'tax_invoice', 'Handover / GRN': 'grn' };
const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
const DEFAULT_SETTINGS = {
  final_check: true, payer_role_keys: ['director', 'treasury'], payer_user_ids: [], checker_role_keys: ['final_approver', 'senior_fat'], checker_user_ids: [],
  rates: { USD: 15850, EUR: 17200 }, company: { name: 'PT Greencore Resources Indonesia', city: 'Gresik, Jawa Timur' }, currencies: ['IDR', 'USD', 'EUR', 'SGD', 'CNY', 'JPY'],
};

function fail(res, err, message) {
  if (err && err.code === '42P01') {
    return res.status(500).json({ success: false, message: `${message}: the payment tables are missing — run "node src/scripts/create-payments.js" (part of scripts/deploy.sh) on the server.` });
  }
  console.error(`Payments: ${message}:`, err && err.message);
  res.status(500).json({ success: false, message });
}
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clean = (v, max = 255) => { if (v === undefined || v === null) return null; const s = String(v).trim().slice(0, max); return s || null; };
const parseDate = (v) => { if (!v) return null; const s = String(v).slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
/** YYYY-MM-DD of a DATE column (node-pg hands them over as local-midnight Date objects) or an ISO string. */
const ymd = (v) => { if (!v) return null; if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`; return String(v).slice(0, 10); };
const todayYmd = () => ymd(new Date());
const actorName = (req) => (req.user && (req.user.name || req.user.employeeId)) || null;
const roleKey = (req) => String((req.user && req.user.roleKey) || '').toLowerCase();
const isPayAdmin = (req) => ['super_admin', 'admin'].includes(roleKey(req)) || hasPermission(req.user, 'payments', 'delete');
const canWrite = (req) => hasPermission(req.user, 'payments', 'write');

// ─── access ─────────────────────────────────────────────────────────────────
// Acting at a stage (approve / return / reject / pay / verify / note / remind, and correcting the PR while it waits at your stage) needs Read only.
const ACT_ROUTES = /^\/(requests\/\d+\/(approve|return|reject|note|remind|pay|final-approve|final-return|bank|attachments)|payments\/\d+\/(verify|unverify|flag)|uploads)$/;
router.use(authenticateToken, (req, res, next) => {
  if (!hasPermission(req.user, 'payments', 'read')) return res.status(403).json({ success: false, message: 'Your role is not allowed to view Payment Requests.' });
  if (req.method === 'POST' && ACT_ROUTES.test(req.path.replace(/\/+$/, ''))) return next();
  if (req.method === 'DELETE' && /^\/requests\/\d+\/attachments\/\d+$/.test(req.path)) return next();
  // A reviewer correcting the PR at their own stage: the handler's can.edit decides (approver / admin / owner / writer).
  if (req.method === 'PUT' && /^\/requests\/\d+$/.test(req.path.replace(/\/+$/, ''))) return next();
  return requireModule('payments', 'Payment Requests')(req, res, next);
});
router.use(async (req, res, next) => {
  try { req.pay = { settings: await loadSettings(), stages: await loadStages() }; next(); } catch (err) { next(err); }
});

// ─── config ─────────────────────────────────────────────────────────────────
async function loadSettings() {
  const r = await pool.query('SELECT key, value FROM pay_settings');
  const out = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  for (const row of r.rows) out[row.key] = row.value;
  return out;
}
async function loadStages() {
  const r = await pool.query('SELECT stage_no, label, role_key, approver_user_ids FROM pay_approval_stages ORDER BY stage_no');
  return r.rows.map((s) => ({ ...s, approver_user_ids: s.approver_user_ids || [] }));
}
function matches(req, roles, users) {
  return (roles || []).map((x) => String(x).toLowerCase()).includes(roleKey(req)) || (users || []).map(Number).includes(Number(req.user.id));
}
const stageOf = (req, row) => req.pay.stages.find((s) => s.stage_no === Number(row.stage_no)) || null;
const isApproverAt = (req, row) => { const st = stageOf(req, row); return !!st && matches(req, st.role_key ? [st.role_key] : [], st.approver_user_ids); };
const isPayer = (req) => matches(req, req.pay.settings.payer_role_keys, req.pay.settings.payer_user_ids);
const isChecker = (req) => matches(req, req.pay.settings.checker_role_keys, req.pay.settings.checker_user_ids);
const finalCheckOn = (req) => req.pay.settings.final_check !== false;

async function usersFor(roles, users) {
  if (!(roles || []).length && !(users || []).length) return [];
  const r = await pool.query(
    `SELECT u.id, u.name, u.email, u.phone, COALESCE(r.name, u.role) AS role_name FROM users u LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = true AND u.deleted_at IS NULL AND (r.key = ANY($1::text[]) OR u.id = ANY($2::int[])) ORDER BY u.name`,
    [roles || [], (users || []).map(Number)]);
  return r.rows;
}
/** Who may act on a row right now (for reminders and emails). */
function actorsFor(req, row) {
  const s = req.pay.settings;
  if (row.status === 'pending') { const st = stageOf(req, row); return st ? { roles: st.role_key ? [st.role_key] : [], users: st.approver_user_ids } : { roles: [], users: [] }; }
  if (PAYABLE.includes(row.status)) return { roles: s.payer_role_keys, users: s.payer_user_ids };
  if (row.status === 'final_check') return { roles: s.checker_role_keys, users: s.checker_user_ids };
  return { roles: [], users: [] };
}
function mailHelpers(req) {
  return {
    actors: (row) => { const a = actorsFor(req, row); return usersFor(a.roles, a.users); },
    stageLabel: (row) => stageLabelFor(req, row),
    stages: () => req.pay.stages,
    settings: req.pay.settings,
  };
}
function stageLabelFor(req, row) {
  if (row.status === 'pending') { const st = stageOf(req, row); return st ? st.label : 'Approval'; }
  if (PAYABLE.includes(row.status)) return row.status === 'partially_paid' ? 'Transfer (remaining)' : 'Transfer';
  if (row.status === 'final_check') return 'Final check';
  return null;
}
/** The steps the signed-in user acts at, as labels, for the hub subtitle. */
function myStages(req) {
  const out = [];
  for (const st of req.pay.stages) if (matches(req, st.role_key ? [st.role_key] : [], st.approver_user_ids)) out.push(st.label);
  if (isPayer(req)) out.push('Bank transfer');
  if (isChecker(req) && finalCheckOn(req)) out.push('Final check');
  return out;
}

// ─── numbering ──────────────────────────────────────────────────────────────
function docNumber(seq, date) {
  const d = date ? new Date(date) : new Date();
  return `${String(seq).padStart(3, '0')}/PR/GRI/${ROMAN[d.getMonth()]}/${String(d.getFullYear()).slice(-2)}`;
}
async function nextSeq(client, date) {
  const d = new Date(date);
  const r = await client.query(
    `SELECT COALESCE(MAX((regexp_match(pr_no, '^(\\d{3})/PR/GRI/'))[1]::int), 0) AS n FROM pay_requests WHERE pr_no LIKE $1`,
    [`%/PR/GRI/${ROMAN[d.getMonth()]}/${String(d.getFullYear()).slice(-2)}`]);
  return r.rows[0].n + 1;
}
async function allocateNumber(client, date) {
  await client.query('LOCK TABLE pay_requests IN SHARE ROW EXCLUSIVE MODE');
  let seq = await nextSeq(client, date);
  let no = docNumber(seq, date);
  for (let i = 0; i < 100; i += 1) {
    const dup = await client.query('SELECT 1 FROM pay_requests WHERE pr_no = $1', [no]);
    if (!dup.rows.length) break;
    seq += 1; no = docNumber(seq, date);
  }
  return no;
}

// ─── files ──────────────────────────────────────────────────────────────────
const FILE_DIR = path.join(__dirname, '..', '..', 'uploads', 'payments');
fs.mkdirSync(FILE_DIR, { recursive: true });
const fileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^(image\/|application\/pdf)/.test(file.mimetype || '')),
});
async function resolveUrl(key) {
  if (!key) return null;
  if (/^https?:\/\//i.test(key)) return key;
  if (isS3Configured()) { try { return await getSignedUrlForKey(key); } catch (err) { console.error('Payments file sign failed', key, err.message); } }
  return key;
}
async function withUrls(list) {
  return Promise.all((list || []).map(async (f) => ({ ...f, url: await resolveUrl(f.key) })));
}
function guessDocType(name) {
  const n = String(name || '').toLowerCase();
  if (/faktur|efaktur|e-faktur|\bfp[\s_-]|^fp|010\.\d|tax.?invoice/.test(n)) return 'Tax invoice';
  if (/bast|grn|surat.?jalan|\bsj[\s_-]|serah.?terima|delivery/.test(n)) return 'Handover / GRN';
  if (/\bpo[\s_-]|^po|purchase.?order|kontrak|contract|spk/.test(n)) return 'PO / contract';
  if (/proforma|\bpi[\s_-]/.test(n)) return 'Proforma';
  if (/bukti.?potong|bupot/.test(n)) return 'Withholding slip';
  if (/bukti.?transfer|transfer|receipt|mutasi/.test(n)) return 'Transfer receipt';
  return 'Invoice';
}
router.post('/uploads', fileUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Attach a PDF or image (jpg, png, webp) up to 20 MB.' });
    const ext = path.extname(req.file.originalname || '').toLowerCase() || '.bin';
    const filename = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
    const meta = { name: req.file.originalname, size: req.file.size, mime: req.file.mimetype, type: guessDocType(req.file.originalname), by: actorName(req), at: new Date().toISOString() };
    if (isS3Configured()) {
      const key = `payments/${filename}`;
      const url = await uploadBuffer(req.file.buffer, key, req.file.mimetype);
      return res.json({ success: true, data: { ...meta, key, url } });
    }
    fs.writeFileSync(path.join(FILE_DIR, filename), req.file.buffer);
    const url = `${req.protocol}://${req.get('host')}/uploads/payments/${filename}`;
    res.json({ success: true, data: { ...meta, key: url, url } });
  } catch (err) { fail(res, err, 'Failed to upload the file'); }
});

// ─── reading ────────────────────────────────────────────────────────────────
const REQUEST_COLS = `r.*, b.bank AS bank_name, b.account_no AS bank_account_no, b.currency AS bank_currency,
  (SELECT COUNT(*)::int FROM pay_request_lines l WHERE l.request_id = r.id) AS line_count,
  (SELECT COUNT(*)::int FROM pay_payments p WHERE p.request_id = r.id AND p.pending = false) AS payment_count,
  (SELECT COUNT(*)::int FROM pay_payments p WHERE p.request_id = r.id AND p.pending = false AND p.verified_at IS NULL) AS unverified_count,
  (SELECT MAX(p.pay_date) FROM pay_payments p WHERE p.request_id = r.id AND p.pending = false) AS last_paid_date,
  (SELECT STRING_AGG(DISTINCT l.invoice_no, ', ' ORDER BY l.invoice_no) FROM pay_request_lines l WHERE l.request_id = r.id AND l.invoice_no IS NOT NULL) AS invoice_nos,
  jsonb_array_length(r.attachments) AS attachment_count,
  (SELECT COUNT(*)::int FROM pay_requests c WHERE c.dp_link_id = r.id AND c.status NOT IN ('cancelled','rejected')) AS continuation_count,
  (SELECT COALESCE(SUM(d.amount),0) FROM pay_request_dp d JOIN pay_requests x ON x.id = d.request_id WHERE d.dp_request_id = r.id AND x.status NOT IN ('cancelled','rejected')) AS dp_used`;
const FROM_REQUESTS = `FROM pay_requests r LEFT JOIN pay_bank_accounts b ON b.id = r.bank_account_id`;

async function loadRequest(client, id) {
  const r = await client.query(`SELECT ${REQUEST_COLS} ${FROM_REQUESTS} WHERE r.id = $1`, [id]);
  return r.rows[0] || null;
}
const vendorOf = (row) => row.vendor_snap || {};
const remaining = (row) => Math.max(0, round2(num(row.net) - num(row.paid_amount)));

/** Risk flags shown to every reviewer: duplicates, same amount, overdue, stale bank entry. */
async function riskFlags(row, lines) {
  const flags = [];
  if (CLOSED.includes(row.status) && row.status !== 'paid') return flags;
  const invs = [...new Set((lines || []).map((l) => (l.invoice_no || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean))];
  if (invs.length && row.vendor_id) {
    const dup = await pool.query(
      `SELECT DISTINCT x.id, x.pr_no, x.status, l.invoice_no FROM pay_request_lines l JOIN pay_requests x ON x.id = l.request_id
       WHERE x.vendor_id = $1 AND x.id <> $2 AND x.status NOT IN ('cancelled','rejected') AND regexp_replace(LOWER(l.invoice_no), '[^a-z0-9]', '', 'g') = ANY($3::text[])`,
      [row.vendor_id, row.id, invs]);
    for (const d of dup.rows) flags.push({ level: row.staged_note ? 'warn' : 'bad', code: 'duplicate_invoice', text: `Invoice ${d.invoice_no} is also on ${d.pr_no || 'a draft'} (${d.status}).${row.staged_note ? ' Submitted as a staged payment.' : ' Possible duplicate bill.'}`, request_id: d.id });
  }
  if (row.staged_note) flags.push({ level: 'warn', code: 'staged', text: `Staged payment: ${row.staged_note}` });
  if (!CLOSED.includes(row.status)) {
    const unpaidDp = await pool.query(
      `SELECT y.id, y.pr_no, y.status, d.amount FROM pay_request_dp d JOIN pay_requests y ON y.id = d.dp_request_id
       WHERE d.request_id = $1 AND y.status NOT IN ('paid','partially_paid')`, [row.id]);
    for (const d of unpaidDp.rows) flags.push({ level: 'warn', code: 'dp_unpaid', text: `Deducts ${fmtMoney(num(d.amount), row.currency)} for down payment ${d.pr_no}, which is not paid yet (${d.status}). Pay the advance before this one or the vendor is short-paid.`, request_id: d.id });
  }
  if (row.status !== 'paid' && row.vendor_id && num(row.net) > 0) {
    const same = await pool.query(
      `SELECT id, pr_no, pr_date, status FROM pay_requests WHERE vendor_id = $1 AND id <> $2 AND currency = $3 AND status NOT IN ('cancelled','rejected','draft')
         AND ABS(net - $4) < 0.01 AND ABS(pr_date - $5::date) <= 60 LIMIT 3`, [row.vendor_id, row.id, row.currency, num(row.net), row.pr_date]);
    for (const s of same.rows) flags.push({ level: 'warn', code: 'same_amount', text: `Exactly the same amount as ${s.pr_no} (${ymd(s.pr_date)}, ${s.status}). Make sure it is not the same bill.`, request_id: s.id });
  }
  if (row.bank_input && row.status !== 'paid') {
    const hrs = (Date.now() - new Date(row.bank_input.at).getTime()) / 36e5;
    if (hrs >= 24) flags.push({ level: 'bad', code: 'stale_bank_input', text: 'Entered in the bank more than a day ago but not yet confirmed. Check the bank statement before doing anything else.' });
  }
  if (OPEN.includes(row.status) && row.status !== 'draft' && row.due_date) {
    const days = Math.round((new Date(ymd(row.due_date)) - new Date(todayYmd())) / 864e5);
    if (days < 0) flags.push({ level: 'bad', code: 'overdue', text: `${-days} day(s) past due and not yet paid.` });
    else if (days === 0) flags.push({ level: 'warn', code: 'due_today', text: 'Due today and not yet paid.' });
  }
  if (row.vendor_id && row.vendor_snap && !['draft'].includes(row.status) && !CLOSED.includes(row.status)) {
    const v = await pool.query('SELECT bank_name, account_no, beneficiary, swift FROM pay_vendors WHERE id = $1', [row.vendor_id]);
    const cur = v.rows[0];
    if (cur && ['bank_name', 'account_no', 'beneficiary', 'swift'].some((k) => String(cur[k] || '') !== String(row.vendor_snap[k] || ''))) {
      flags.push({ level: 'warn', code: 'vendor_bank_changed', text: 'The vendor bank account in master data changed after this PR was submitted. Payment still uses the account at submission — confirm with the vendor first.' });
    }
  }
  return flags;
}

function decorate(req, row) {
  const owner = Number(row.requested_by_id) === Number(req.user.id);
  const admin = isPayAdmin(req), writer = canWrite(req);
  const approver = row.status === 'pending' && isApproverAt(req, row);
  const payer = isPayer(req), checker = isChecker(req);
  const st = stageOf(req, row);
  const idx = req.pay.stages.findIndex((s) => s.stage_no === Number(row.stage_no));
  return {
    ...row,
    pr_date: ymd(row.pr_date), due_date: ymd(row.due_date), last_paid_date: ymd(row.last_paid_date),
    net: num(row.net), dpp: num(row.dpp), ppn: num(row.ppn), pph: num(row.pph), dp_deduction: num(row.dp_deduction), paid_amount: num(row.paid_amount), dp_used: num(row.dp_used),
    pct: row.pct == null ? null : num(row.pct), dp_amount: row.dp_amount == null ? null : num(row.dp_amount),
    full_dpp: row.full_dpp == null ? null : num(row.full_dpp), full_ppn: row.full_ppn == null ? null : num(row.full_ppn), full_pph: row.full_pph == null ? null : num(row.full_pph),
    share_pct: isPctRow(row) ? num(row.pct) : null, // set only when the PR bills part of the full value
    remaining: remaining(row),
    stage_label: stageLabelFor(req, row),
    stage_index: row.status === 'pending' && idx >= 0 ? idx + 1 : null,
    stage_total: req.pay.stages.length,
    stage_role: st ? st.role_key : null,
    waiting_for: row.status === 'pending' ? (st ? st.label : 'Approval') : PAYABLE.includes(row.status) ? 'Payer' : row.status === 'final_check' ? 'Final checker' : ['draft', 'returned'].includes(row.status) ? 'Requester' : null,
    can: {
      edit: (['draft', 'returned'].includes(row.status) && (owner || admin || writer)) || (row.status === 'approved' && admin) || (row.status === 'pending' && (approver || admin)),
      submit: ['draft', 'returned'].includes(row.status) && (owner || admin || writer),
      approve: approver || (row.status === 'pending' && admin),
      return: approver || (row.status === 'pending' && admin),
      reject: approver || (row.status === 'pending' && admin),
      cancel: (['draft', 'returned'].includes(row.status) && (owner || admin || writer)) || (['pending', 'approved'].includes(row.status) && admin),
      pay: PAYABLE.includes(row.status) && (payer || admin),
      set_bank: !CLOSED.includes(row.status) && row.status !== 'draft' && (payer || admin || writer),
      final: row.status === 'final_check' && (checker || admin),
      note: !CLOSED.includes(row.status),
      remind: ['pending', 'approved', 'partially_paid', 'final_check'].includes(row.status),
      delete: (row.status === 'draft' && (owner || admin)) || admin,
      attach: !CLOSED.includes(row.status) && (owner || admin || writer || approver || payer || checker),
      close_dp: ADVANCE_TYPES.includes(row.payment_type) && ['paid', 'partially_paid'].includes(row.status) && !row.dp_closed && (admin || writer),
      reopen_dp: !!row.dp_closed && (admin || writer),
    },
  };
}

async function logHistory(client, { requestId, action, from, to, note, req }) {
  await client.query(
    `INSERT INTO pay_history (request_id, action, from_status, to_status, note, actor, actor_role) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [requestId, action, from || null, to || null, note || null, actorName(req), (req.user && req.user.roleName) || roleKey(req) || null]);
}

// ─── validation / totals ────────────────────────────────────────────────────
async function taxMap() {
  const r = await pool.query('SELECT code, kind, type, rate FROM pay_tax_codes');
  return Object.fromEntries(r.rows.map((t) => [t.code, { ...t, rate: num(t.rate) }]));
}
function computeLines(input, taxes) {
  const lines = []; let dpp = 0, ppn = 0, pph = 0;
  (Array.isArray(input) ? input : []).forEach((it, i) => {
    const description = clean(it.description, 300);
    const qty = num(it.qty, 1), price = num(it.price, 0), disc = Math.min(100, Math.max(0, num(it.disc_pct, 0)));
    if (!description && !price) return; // blank row
    const vat = taxes[it.vat_code] && taxes[it.vat_code].kind === 'PPN' ? it.vat_code : 'NON-VAT';
    const wht = taxes[it.wht_code] && taxes[it.wht_code].kind === 'PPh' ? it.wht_code : 'NONE';
    const vatRate = taxes[vat] ? taxes[vat].rate : 0, whtRate = taxes[wht] ? taxes[wht].rate : 0;
    const base = qty * price, sub = round2(base - base * disc / 100);
    const lp = round2(sub * vatRate / 100), lw = round2(sub * whtRate / 100);
    dpp += sub; ppn += lp; pph += lw;
    lines.push({
      line_no: i + 1, invoice_no: clean(it.invoice_no, 80), invoice_date: parseDate(it.invoice_date), description: description || `Invoice ${clean(it.invoice_no, 80) || ''}`.trim(),
      dept_code: clean(it.dept_code, 40), project_code: clean(it.project_code, 30), qty, price, disc_pct: disc,
      vat_code: vat, vat_rate: vatRate, wht_code: wht, wht_rate: whtRate, dpp: sub, ppn: lp, pph: lw,
    });
  });
  return { lines, dpp: round2(dpp), ppn: round2(ppn), pph: round2(pph) };
}
/** Share of the full value a PR bills: below 1 only for a DP / instalment / final payment billed as a percentage. */
function pctFrac(type, pct) { const p = num(pct); return PCT_TYPES.includes(type) && p > 0 && p < 100 ? p / 100 : 1; }
const isPctRow = (row) => !!row && pctFrac(row.payment_type, row.pct) < 1;
/**
 * Header totals actually billed on a PR. The lines always hold the full PO / invoice value; a DP, instalment or
 * final payment can bill a share of it, entered as a percentage or as an amount before VAT (the % then follows
 * from the amount). VAT and WHT are scaled by the same share. Returns the billed dpp/ppn/pph plus the
 * pct / pct_mode / dp_amount / full_* values to store.
 */
function billedTotals(type, calc, input) {
  const out = { dpp: calc.dpp, ppn: calc.ppn, pph: calc.pph, pct: null, pct_mode: null, dp_amount: null, full_dpp: null, full_ppn: null, full_pph: null };
  if (!PCT_TYPES.includes(type)) return out;
  const mode = input.pct_mode === 'amt' ? 'amt' : 'pct';
  let pct = null; let amt = null;
  if (mode === 'amt') {
    amt = round2(num(input.dp_amount));
    if (!(amt > 0)) amt = null; else if (calc.dpp > 0) pct = Math.min(100, (amt / calc.dpp) * 100);
  } else if (num(input.pct) > 0) pct = num(input.pct);
  Object.assign(out, { pct_mode: mode, dp_amount: amt, pct: pct == null ? null : Math.round(pct * 10000) / 10000 });
  const frac = pct != null && pct < 100 ? pct / 100 : 1;
  if (frac < 1) {
    Object.assign(out, {
      dpp: mode === 'amt' ? amt : round2(calc.dpp * frac), ppn: round2(calc.ppn * frac), pph: round2(calc.pph * frac),
      full_dpp: calc.dpp, full_ppn: calc.ppn, full_pph: calc.pph,
    });
  }
  return out;
}
/** Percent of a %-based down payment already billed by the PRs that continue it; a follow-up billed in full counts as 100. */
const LINKED_PCT_SQL = (alias, exceptParam) => `(SELECT COALESCE(SUM(CASE WHEN c.pct > 0 AND c.pct < 100 AND c.payment_type IN ('Down payment','Instalment','Final payment') THEN c.pct ELSE 100 END), 0)
  FROM pay_requests c WHERE c.dp_link_id = ${alias}.id AND c.status NOT IN ('cancelled','rejected')${exceptParam ? ` AND (${exceptParam}::int IS NULL OR c.id <> ${exceptParam})` : ''})`;
async function pctLinked(client, dpId, exceptId) {
  const r = await client.query(`SELECT ${LINKED_PCT_SQL('x', '$2')} AS p FROM pay_requests x WHERE x.id = $1`, [dpId, exceptId || null]);
  return r.rows[0] ? num(r.rows[0].p) : 0;
}
const fmtPct = (p) => String(Math.round(num(p) * 100) / 100);
/** Submit-time check: "by amount" was chosen but no amount entered. */
const shareMissing = (h) => (PCT_TYPES.includes(h.payment_type) && h.pct_mode === 'amt' && !(num(h.dp_amount) > 0) ? 'Enter the amount billed on this PR, or switch back to a percentage.' : null);

/**
 * Spend per project in IDR (reference rates from settings): each PR's net is split over its lines by tax base.
 * Counts submitted PRs that are not rejected or cancelled. → { CODE: { idr, n } }
 */
async function projectSpend(client, rates, { codes, exceptId } = {}) {
  const params = []; let filter = '';
  if (codes) { params.push(codes); filter = `AND l.project_code = ANY($${params.length}::text[])`; }
  const r = await client.query(
    `SELECT l.project_code, r.id, r.currency, r.net, l.dpp, (SELECT SUM(x.dpp) FROM pay_request_lines x WHERE x.request_id = r.id) AS tot
     FROM pay_request_lines l JOIN pay_requests r ON r.id = l.request_id
     WHERE l.project_code IS NOT NULL AND r.status NOT IN ('draft','cancelled','rejected') ${filter}`, params);
  const out = {};
  for (const x of r.rows) {
    if (exceptId && x.id === Number(exceptId)) continue;
    const k = x.currency === 'IDR' ? 1 : num(rates[x.currency]);
    const o = out[x.project_code] = out[x.project_code] || { idr: 0, ids: new Set() };
    o.idr += (num(x.net) * num(x.dpp) / (num(x.tot) || 1)) * k; o.ids.add(x.id);
  }
  for (const c of Object.keys(out)) out[c] = { idr: Math.round(out[c].idr), n: out[c].ids.size };
  return out;
}
/** This PR's share per project in IDR, the same split as projectSpend. */
function ownProjectShare(row, lines, rates) {
  const tot = lines.reduce((a, l) => a + num(l.dpp), 0) || 1;
  const k = row.currency === 'IDR' ? 1 : num(rates[row.currency]);
  const out = {};
  for (const l of lines) if (l.project_code) out[l.project_code] = (out[l.project_code] || 0) + (num(row.net) * num(l.dpp) / tot) * k;
  return out;
}

function validateLines(lines, paymentType) {
  if (!lines.length) return 'Add at least one line with a description, quantity and price.';
  for (const l of lines) {
    if (!(l.qty > 0)) return `Line ${l.line_no}: quantity must be more than 0.`;
    if (!(l.price > 0)) return `Line ${l.line_no} (${l.description}): price must be more than 0.`;
    if (!l.dept_code) return `Line ${l.line_no} (${l.description}): pick a department.`;
    if (!['Reimbursement', 'Other'].includes(paymentType) && !l.invoice_no) return `Line ${l.line_no} (${l.description}): enter the invoice number.`;
  }
  return null;
}
function invoiceSummary(lines) {
  const docs = []; const seen = new Set();
  for (const l of lines) { const k = (l.invoice_no || '').toLowerCase(); if (l.invoice_no && !seen.has(k)) { seen.add(k); docs.push(l.invoice_no); } }
  return docs.length > 1 ? `${docs.length} invoices (${docs[0]} – ${docs[docs.length - 1]})` : (docs[0] || null);
}
async function dpRemainingFor(client, dpId, exceptId) {
  const r = await client.query(
    `SELECT x.net, x.dp_closed, x.pct, x.payment_type, COALESCE((SELECT SUM(d.amount) FROM pay_request_dp d JOIN pay_requests y ON y.id = d.request_id
       WHERE d.dp_request_id = x.id AND y.status NOT IN ('cancelled','rejected') AND ($2::int IS NULL OR y.id <> $2)), 0) AS used,
       ${LINKED_PCT_SQL('x', '$2')} AS linked_pct
     FROM pay_requests x WHERE x.id = $1`, [dpId, exceptId || null]);
  const row = r.rows[0];
  if (!row || row.dp_closed) return 0;
  // A %-based DP is used up once its follow-ups have billed the rest of the 100%.
  if (isPctRow(row) && num(row.pct) + num(row.linked_pct) >= 99.999) return 0;
  return Math.max(0, round2(num(row.net) - num(row.used)));
}
async function writeLines(client, requestId, calc, dps) {
  await client.query('DELETE FROM pay_request_lines WHERE request_id = $1', [requestId]);
  for (const l of calc.lines) {
    await client.query(
      `INSERT INTO pay_request_lines (request_id, line_no, invoice_no, invoice_date, description, dept_code, project_code, qty, price, disc_pct, vat_code, vat_rate, wht_code, wht_rate, dpp, ppn, pph)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [requestId, l.line_no, l.invoice_no, l.invoice_date, l.description, l.dept_code, l.project_code, l.qty, l.price, l.disc_pct, l.vat_code, l.vat_rate, l.wht_code, l.wht_rate, l.dpp, l.ppn, l.pph]);
  }
  await client.query('DELETE FROM pay_request_dp WHERE request_id = $1', [requestId]);
  for (const d of dps) await client.query('INSERT INTO pay_request_dp (request_id, dp_request_id, amount) VALUES ($1,$2,$3)', [requestId, d.dp_request_id, d.amount]);
}
/** Parse and check a PR body; returns { error } or the normalised header + lines + dp deductions. */
async function parseBody(client, req, body, existingId) {
  const taxes = await taxMap();
  const vendorId = Number(body.vendor_id) || null;
  const vendor = vendorId ? (await client.query('SELECT * FROM pay_vendors WHERE id = $1', [vendorId])).rows[0] : null;
  if (!vendor) return { error: 'Pick a vendor from the master list.' };
  const currencies = req.pay.settings.currencies || ['IDR'];
  const currency = currencies.includes(String(body.currency || '').toUpperCase()) ? String(body.currency).toUpperCase() : (vendor.currency || 'IDR');
  const payment_type = PAYMENT_TYPES.includes(body.payment_type) ? body.payment_type : 'Vendor invoice';
  const calc = computeLines(body.lines, taxes);
  // DP / instalment / final payment billing a share of the full value, as a % or as an amount before VAT.
  if (PCT_TYPES.includes(payment_type)) {
    if (body.pct_mode === 'amt') {
      if (num(body.dp_amount) < 0) return { error: 'The amount billed on this PR cannot be negative.' };
      if (round2(num(body.dp_amount)) - calc.dpp > 0.005) return { error: `The amount billed exceeds the full value of the lines (${fmtMoney(calc.dpp, currency)} before VAT). Enter the lines at their full PO value.` };
    } else if (body.pct != null && body.pct !== '') {
      const p = num(body.pct, NaN);
      if (!(p > 0 && p <= 100)) return { error: 'The percentage must be more than 0 and at most 100.' };
    }
  }
  const bill = billedTotals(payment_type, calc, body);
  const dpLink = Number(body.dp_link_id) || null;
  const linkedDp = dpLink ? (await client.query('SELECT id, pr_no, payment_type, pct FROM pay_requests WHERE id = $1', [dpLink])).rows[0] || null : null;
  const billsShare = pctFrac(payment_type, bill.pct) < 1;
  if (isPctRow(linkedDp) && PCT_TYPES.includes(payment_type) && bill.pct != null) {
    const left = 100 - num(linkedDp.pct) - await pctLinked(client, linkedDp.id, existingId);
    if (bill.pct - left > 0.001) return { error: `The percentage exceeds the ${fmtPct(Math.max(0, left))}% still to bill on down payment ${linkedDp.pr_no || ''}.` };
  }
  // Down payments deducted from this bill (only paid advances of the same vendor and currency, within their remaining balance).
  const dps = [];
  if (!ADVANCE_TYPES.includes(payment_type)) {
    for (const d of Array.isArray(body.dp_deductions) ? body.dp_deductions : []) {
      const id = Number(d.dp_request_id); const amt = round2(num(d.amount));
      if (!id || !(amt > 0)) continue;
      const dp = (await client.query(`SELECT id, vendor_id, currency, payment_type, status FROM pay_requests WHERE id = $1`, [id])).rows[0];
      if (!dp || dp.vendor_id !== vendorId || dp.currency !== currency || !ADVANCE_TYPES.includes(dp.payment_type) || ['draft', 'returned', 'cancelled', 'rejected'].includes(dp.status)) return { error: 'A deducted down payment must be a submitted advance of the same vendor and currency.' };
      if (billsShare && isPctRow(linkedDp) && id === linkedDp.id) return { error: `This PR already bills only the remaining % of down payment ${linkedDp.pr_no || ''} — do not also deduct its amount.` };
      const rem = await dpRemainingFor(client, id, existingId);
      if (amt - rem > 0.005) return { error: `Down payment deduction exceeds the remaining balance (${fmtMoney(rem, currency)}).` };
      dps.push({ dp_request_id: id, amount: amt });
    }
  }
  const dp_deduction = round2(dps.reduce((a, d) => a + d.amount, 0));
  const net = Math.max(0, round2(bill.dpp + bill.ppn - bill.pph - dp_deduction));
  const checks = {}; for (const [k, v] of Object.entries(body.checks || {})) if (/^[a-z_]+$/.test(k)) checks[k] = !!v;
  const attachments = (Array.isArray(body.attachments) ? body.attachments : []).filter((a) => a && a.key).slice(0, 40).map((a) => ({
    key: String(a.key), name: clean(a.name, 200) || 'file', size: num(a.size), mime: clean(a.mime, 80), type: DOC_TYPES.includes(a.type) ? a.type : 'Other', by: a.by || actorName(req), at: a.at || new Date().toISOString(),
  }));
  for (const a of attachments) { const c = CHECK_BY_DOC[a.type]; if (c) checks[c] = true; }
  const depts = [...new Set(calc.lines.map((l) => l.dept_code).filter(Boolean))];
  const projects = [...new Set(calc.lines.map((l) => l.project_code).filter(Boolean))];
  return {
    header: {
      pr_date: parseDate(body.pr_date) || new Date().toISOString().slice(0, 10), due_date: parseDate(body.due_date), vendor_id: vendorId,
      vendor_snap: { code: vendor.code, name: vendor.name, bank_name: vendor.bank_name, swift: vendor.swift, branch: vendor.branch, beneficiary: vendor.beneficiary, account_no: vendor.account_no, npwp: vendor.npwp, email: vendor.email },
      payment_type, currency, purpose: clean(body.purpose, 1000), reference: clean(body.reference, 200) || invoiceSummary(calc.lines),
      department: depts[0] || null, departments: depts, projects, requested_by: clean(body.requested_by, 120) || actorName(req) || 'User',
      bank_account_id: Number(body.bank_account_id) || null, dp_link_id: dpLink, staged_note: clean(body.staged_note, 500), checks, attachments,
      dpp: bill.dpp, ppn: bill.ppn, pph: bill.pph, dp_deduction, net,
      pct: bill.pct, pct_mode: bill.pct_mode, dp_amount: bill.dp_amount, full_dpp: bill.full_dpp, full_ppn: bill.full_ppn, full_pph: bill.full_pph,
    },
    calc, dps, vendor,
  };
}
async function defaultBankId(currency) {
  const r = await pool.query(`SELECT id, currency FROM pay_bank_accounts WHERE is_active = true ORDER BY (currency = $1) DESC, (currency = 'USD') DESC, id`, [currency]);
  return r.rows[0] ? r.rows[0].id : null;
}

// ─── transitions ────────────────────────────────────────────────────────────
/** spec: { from: [statuses], action, check(row)→error|null, apply(client,row)→{ patch, note, to } }. */
async function transition(req, res, spec) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lock = await client.query('SELECT id FROM pay_requests WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!lock.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Payment request not found' }); }
    const row = await loadRequest(client, req.params.id);
    if (spec.from && !spec.from.includes(row.status)) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: `This request is ${row.status.replace('_', ' ')} — it was processed by someone else. Reload to see the latest.` }); }
    const err = spec.check ? spec.check(row) : null;
    if (err) { await client.query('ROLLBACK'); return res.status(err.code || 403).json({ success: false, message: err.message || err }); }
    const out = await spec.apply(client, row);
    const patch = out.patch || {};
    const keys = Object.keys(patch);
    if (keys.length) {
      await client.query(`UPDATE pay_requests SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, "updatedBy" = $${keys.length + 2}, "updatedAt" = NOW() WHERE id = $1`,
        [row.id, ...keys.map((k) => patch[k]), actorName(req)]);
    }
    await logHistory(client, { requestId: row.id, action: spec.action, from: row.status, to: patch.status || row.status, note: out.note, req });
    await client.query('COMMIT');
    const fresh = decorate(req, await loadRequest(pool, row.id));
    res.json({ success: true, data: fresh, message: out.message || null });
    payMail.afterTransition({ action: spec.action, row: fresh, prev: row, helpers: mailHelpers(req), actorName: actorName(req), extra: out.mail || {} }).catch(() => {});
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err && err.expose) return res.status(400).json({ success: false, message: err.message });
    fail(res, err, 'Action failed');
  } finally { client.release(); }
}
const firstStage = (req) => (req.pay.stages[0] ? { status: 'pending', stage_no: req.pay.stages[0].stage_no } : { status: 'approved', stage_no: null });
const nextStage = (req, row) => { const i = req.pay.stages.findIndex((s) => s.stage_no === Number(row.stage_no)); const n = req.pay.stages[i + 1]; return n ? { status: 'pending', stage_no: n.stage_no } : { status: 'approved', stage_no: null }; };

// ─── me / summary ───────────────────────────────────────────────────────────
router.get('/me', async (req, res) => {
  try {
    const [banks, depts, projects, taxes] = await Promise.all([
      pool.query('SELECT id, bank, account_no, currency, label FROM pay_bank_accounts WHERE is_active = true ORDER BY (currency = \'IDR\') DESC, bank'),
      pool.query(`SELECT code, name FROM proc_departments WHERE is_active = true ORDER BY name`).catch(() => ({ rows: [] })),
      pool.query('SELECT code, name, is_active, is_major FROM pay_projects ORDER BY code'),
      pool.query('SELECT code, kind, type, description, rate FROM pay_tax_codes WHERE is_active = true ORDER BY kind, rate, code'),
    ]);
    res.json({ success: true, data: {
      role: roleKey(req), role_name: req.user.roleName || null, is_admin: isPayAdmin(req), can_write: canWrite(req), is_payer: isPayer(req) || isPayAdmin(req), is_checker: isChecker(req) || isPayAdmin(req),
      my_steps: myStages(req), stages: req.pay.stages.map((s) => ({ stage_no: s.stage_no, label: s.label, role_key: s.role_key })), final_check: finalCheckOn(req), mail_enabled: mailEnabled(),
      banks: banks.rows, departments: depts.rows, projects: projects.rows.filter((p) => p.is_active).map((p) => ({ code: p.code, name: p.name, is_major: p.is_major })),
      major_projects: projects.rows.filter((p) => p.is_major).map((p) => ({ code: p.code, name: p.name })), // incl. inactive, for the ★ badge on older PRs
      taxes: taxes.rows.map((t) => ({ ...t, rate: num(t.rate) })),
      payment_types: PAYMENT_TYPES, doc_types: DOC_TYPES, currencies: req.pay.settings.currencies || ['IDR'], rates: req.pay.settings.rates || {}, company: req.pay.settings.company || {}, statuses: STATUSES,
    } });
  } catch (err) { fail(res, err, 'Failed to load payment settings'); }
});

router.get('/summary', async (req, res) => {
  try {
    const all = (await pool.query(`SELECT ${REQUEST_COLS} ${FROM_REQUESTS} WHERE r.status <> 'draft' OR r.requested_by_id = $1 ORDER BY r."updatedAt" DESC`, [req.user.id])).rows.map((r) => decorate(req, r));
    const mine = all.filter((r) => ['pending', 'approved', 'partially_paid', 'final_check', 'returned'].includes(r.status) && (r.can.approve || r.can.pay || r.can.final || (r.status === 'returned' && r.can.edit)));
    const today = todayYmd();
    const in7 = ymd(new Date(Date.now() + 7 * 864e5));
    const dueSoon = all.filter((r) => OPEN.includes(r.status) && r.status !== 'draft' && r.due_date && ymd(r.due_date) <= in7).sort((a, b) => ymd(a.due_date).localeCompare(ymd(b.due_date)));
    const byCur = (list, f) => { const o = {}; for (const r of list) { const v = f(r); if (v) o[r.currency] = round2((o[r.currency] || 0) + v); } return o; };
    const stageCounts = req.pay.stages.map((s) => ({ stage_no: s.stage_no, label: s.label, n: all.filter((r) => r.status === 'pending' && Number(r.stage_no) === s.stage_no).length, amount: byCur(all.filter((r) => r.status === 'pending' && Number(r.stage_no) === s.stage_no), (r) => r.net) }));
    const ym = today.slice(0, 7);
    const paidMonth = await pool.query(`SELECT r.currency, SUM(p.amount) AS amount, COUNT(*)::int AS n FROM pay_payments p JOIN pay_requests r ON r.id = p.request_id WHERE p.pending = false AND to_char(p.pay_date, 'YYYY-MM') = $1 GROUP BY r.currency`, [ym]);
    const recent = await pool.query(`SELECT h.*, r.pr_no, r.vendor_snap->>'name' AS vendor_name FROM pay_history h JOIN pay_requests r ON r.id = h.request_id ORDER BY h."createdAt" DESC LIMIT 12`);
    const unverified = await pool.query(`SELECT COUNT(*)::int AS n FROM pay_payments WHERE pending = false AND verified_at IS NULL`);
    const flagged = await pool.query(`SELECT COUNT(*)::int AS n FROM pay_payments WHERE pending = false AND verified_at IS NULL AND issue_note IS NOT NULL`);
    const flow = {
      draft: all.filter((r) => r.status === 'draft').length,
      returned: all.filter((r) => r.status === 'returned').length,
      pending: all.filter((r) => r.status === 'pending').length,
      pending_amount: byCur(all.filter((r) => r.status === 'pending'), (r) => r.net),
      ready: all.filter((r) => PAYABLE.includes(r.status)).length,
      ready_amount: byCur(all.filter((r) => PAYABLE.includes(r.status)), (r) => r.remaining),
      ready_not_entered: all.filter((r) => PAYABLE.includes(r.status) && !r.bank_input).length,
      final_check: all.filter((r) => r.status === 'final_check').length,
      paid_month: Object.fromEntries(paidMonth.rows.map((x) => [x.currency, round2(x.amount)])),
      paid_month_n: paidMonth.rows.reduce((a, x) => a + x.n, 0),
      overdue: all.filter((r) => OPEN.includes(r.status) && r.status !== 'draft' && r.due_date && ymd(r.due_date) < today).length,
      unverified: unverified.rows[0].n, flagged: flagged.rows[0].n,
    };
    const vendors = {}; for (const r of all.filter((r) => !['draft', 'cancelled', 'rejected'].includes(r.status))) { const n = vendorOf(r).name || '—'; vendors[n] = vendors[n] || { vendor: n, n: 0, amount: {} }; vendors[n].n += 1; vendors[n].amount[r.currency] = round2((vendors[n].amount[r.currency] || 0) + r.net); }
    res.json({ success: true, data: { flow, stages: stageCounts, my_queue: mine.slice(0, 8), my_queue_total: mine.length, due_soon: dueSoon.slice(0, 8), recent: recent.rows, top_vendors: Object.values(vendors).sort((a, b) => b.n - a.n).slice(0, 6), my_steps: myStages(req) } });
  } catch (err) { fail(res, err, 'Failed to load the payments overview'); }
});

// ─── requests: list / detail ────────────────────────────────────────────────
router.get('/requests', async (req, res) => {
  try {
    const { search, status = 'open', vendor_id, currency, department, payment_type, from, to, due_from, due_to, mine, queue, sort, order, dp_link_id } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 500);
    const where = []; const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (status === 'open') where.push(`r.status IN ('draft','pending','approved','final_check','partially_paid','returned')`);
    else if (status === 'review') where.push(`r.status = 'pending'`);
    else if (status === 'topay') where.push(`r.status IN ('approved','partially_paid','final_check')`);
    else if (status === 'closed') where.push(`r.status IN ('rejected','cancelled')`);
    else if (status && status !== 'all') add('r.status = ?', status);
    if (vendor_id) add('r.vendor_id = ?', Number(vendor_id));
    if (currency) add('r.currency = ?', String(currency).toUpperCase());
    if (department) add('? = ANY(r.departments)', String(department));
    if (payment_type) add('r.payment_type = ?', String(payment_type));
    if (dp_link_id) add('r.dp_link_id = ?', Number(dp_link_id));
    if (parseDate(from)) add('r.pr_date >= ?', parseDate(from));
    if (parseDate(to)) add('r.pr_date <= ?', parseDate(to));
    if (parseDate(due_from)) add('r.due_date >= ?', parseDate(due_from));
    if (parseDate(due_to)) add('r.due_date <= ?', parseDate(due_to));
    if (mine === '1') add('r.requested_by_id = ?', req.user.id);
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      const i = params.length;
      where.push(`(r.pr_no ILIKE $${i} OR r.vendor_snap->>'name' ILIKE $${i} OR r.reference ILIKE $${i} OR r.purpose ILIKE $${i} OR r.requested_by ILIKE $${i}
        OR EXISTS (SELECT 1 FROM pay_request_lines l WHERE l.request_id = r.id AND (l.invoice_no ILIKE $${i} OR l.description ILIKE $${i})))`);
    }
    // Drafts are private to the person who typed them (admins see all).
    if (!isPayAdmin(req)) add(`(r.status <> 'draft' OR r.requested_by_id = ?)`, req.user.id);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sortCols = { pr_no: 'r.pr_no', pr_date: 'r.pr_date', due_date: 'r.due_date', net: 'r.net', status: 'r.status', vendor: `r.vendor_snap->>'name'`, updated: 'r."updatedAt"' };
    const orderSql = sortCols[sort] ? `${sortCols[sort]} ${order === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, r.id DESC`
      : `CASE WHEN r.status IN ('paid','rejected','cancelled') THEN 1 ELSE 0 END, r.due_date ASC NULLS LAST, r."updatedAt" DESC`;
    const rows = (await pool.query(`SELECT ${REQUEST_COLS} ${FROM_REQUESTS} ${whereSql} ORDER BY ${orderSql}`, params)).rows.map((r) => decorate(req, r));
    const list = queue === '1' ? rows.filter((r) => r.can.approve || r.can.pay || r.can.final || (r.status === 'returned' && r.can.edit)) : rows;
    const total = list.length;
    const pageRows = list.slice((page - 1) * limit, page * limit);
    const byCur = {}; for (const r of list) byCur[r.currency] = round2((byCur[r.currency] || 0) + r.net);
    res.json({ success: true, data: pageRows, total, page, limit, totals: byCur });
  } catch (err) { fail(res, err, 'Failed to load payment requests'); }
});

async function detail(req, id) {
  const row = await loadRequest(pool, id);
  if (!row) return null;
  const [lines, dps, pays, history, children] = await Promise.all([
    pool.query('SELECT * FROM pay_request_lines WHERE request_id = $1 ORDER BY line_no', [id]),
    pool.query(`SELECT d.*, x.pr_no, x.purpose, x.payment_type, x.net AS dp_net, x.paid_at FROM pay_request_dp d JOIN pay_requests x ON x.id = d.dp_request_id WHERE d.request_id = $1`, [id]),
    pool.query(`SELECT p.*, b.bank, b.account_no AS bank_account_no, b.currency AS bank_currency FROM pay_payments p LEFT JOIN pay_bank_accounts b ON b.id = p.bank_account_id WHERE p.request_id = $1 ORDER BY p.pay_date, p.id`, [id]),
    pool.query('SELECT * FROM pay_history WHERE request_id = $1 ORDER BY "createdAt", id', [id]),
    pool.query(`SELECT id, pr_no, status, payment_type, net, purpose, pct FROM pay_requests WHERE dp_link_id = $1 AND status NOT IN ('cancelled','rejected') ORDER BY id`, [id]),
  ]);
  const used = ADVANCE_TYPES.includes(row.payment_type) ? (await pool.query(`SELECT d.amount, x.id, x.pr_no, x.status, x.purpose FROM pay_request_dp d JOIN pay_requests x ON x.id = d.request_id WHERE d.dp_request_id = $1 AND x.status NOT IN ('cancelled','rejected') ORDER BY x.id`, [id])).rows : [];
  const linked = row.dp_link_id ? (await pool.query('SELECT id, pr_no, purpose, payment_type, net, status, pct FROM pay_requests WHERE id = $1', [row.dp_link_id])).rows[0] : null;
  // %-based DP: how much of the 100% its follow-ups have billed so far.
  const pctChain = ADVANCE_TYPES.includes(row.payment_type) && isPctRow(row) ? await (async () => { const lp = await pctLinked(pool, row.id, null); return { dp_pct: num(row.pct), linked_pct: lp, left_pct: Math.max(0, round2(100 - num(row.pct) - lp)) }; })() : null;
  // Follow-up of a %-based DP: the % other follow-ups (not this one) already billed.
  const linkPct = isPctRow(linked) ? { dp_pct: num(linked.pct), other_pct: await pctLinked(pool, linked.id, row.id) } : null;
  // Major projects on this PR, with budget usage in IDR (reference rates).
  const codes = [...new Set(lines.rows.map((l) => l.project_code).filter(Boolean))];
  const majorRows = codes.length ? (await pool.query('SELECT code, name, budget, note FROM pay_projects WHERE is_major = true AND code = ANY($1::text[]) ORDER BY code', [codes])).rows : [];
  let major = [];
  if (majorRows.length) {
    const rates = req.pay.settings.rates || {};
    const spend = await projectSpend(pool, rates, { codes: majorRows.map((p) => p.code), exceptId: row.id });
    const own = ownProjectShare(row, lines.rows, rates);
    major = majorRows.map((p) => ({ code: p.code, name: p.name, note: p.note || null, budget: p.budget == null ? null : num(p.budget), this_idr: Math.round(own[p.code] || 0), others_idr: (spend[p.code] || {}).idr || 0, others_n: (spend[p.code] || {}).n || 0, rate_missing: row.currency !== 'IDR' && !(num(rates[row.currency]) > 0) }));
  }
  const d = decorate(req, row);
  const payments = await Promise.all(pays.rows.map(async (p) => ({ ...p, amount: num(p.amount), kurs: p.kurs == null ? null : num(p.kurs), debit_amount: p.debit_amount == null ? null : num(p.debit_amount), proof: p.proof ? { ...p.proof, url: await resolveUrl(p.proof.key) } : null })));
  return {
    ...d,
    attachments: await withUrls(row.attachments || []),
    lines: lines.rows.map((l) => ({ ...l, qty: num(l.qty), price: num(l.price), disc_pct: num(l.disc_pct), vat_rate: num(l.vat_rate), wht_rate: num(l.wht_rate), dpp: num(l.dpp), ppn: num(l.ppn), pph: num(l.pph) })),
    dp_deductions: dps.rows.map((x) => ({ ...x, amount: num(x.amount), dp_net: num(x.dp_net) })),
    dp_used_by: used.map((x) => ({ ...x, amount: num(x.amount) })),
    dp_remaining: !ADVANCE_TYPES.includes(row.payment_type) ? null : pctChain && pctChain.left_pct <= 0.001 ? 0 : Math.max(0, round2(num(row.net) - used.reduce((a, x) => a + num(x.amount), 0))),
    pct_chain: pctChain,
    dp_link: linked ? { ...linked, net: num(linked.net), pct: linked.pct == null ? null : num(linked.pct), pct_info: linkPct } : null,
    major,
    continuations: children.rows.map((x) => ({ ...x, net: num(x.net), pct: isPctRow(x) ? num(x.pct) : null })),
    payments,
    history: history.rows,
    flags: await riskFlags(row, lines.rows),
    stages: req.pay.stages,
  };
}
router.get('/requests/:id', async (req, res) => {
  try {
    const d = await detail(req, req.params.id);
    if (!d) return res.status(404).json({ success: false, message: 'Payment request not found' });
    if (d.status === 'draft' && !isPayAdmin(req) && Number(d.requested_by_id) !== Number(req.user.id) && !canWrite(req)) return res.status(403).json({ success: false, message: 'Drafts are visible to their author only.' });
    res.json({ success: true, data: d });
  } catch (err) { fail(res, err, 'Failed to load the payment request'); }
});

// ─── requests: create / edit / delete ───────────────────────────────────────
router.post('/requests', async (req, res) => {
  const client = await pool.connect();
  try {
    const submit = req.body && req.body.submit === true;
    const p = await parseBody(client, req, req.body || {}, null);
    if (p.error) return res.status(400).json({ success: false, message: p.error });
    if (submit) {
      const v = validateLines(p.calc.lines, p.header.payment_type); if (v) return res.status(400).json({ success: false, message: v });
      if (!p.header.due_date) return res.status(400).json({ success: false, message: 'Enter the due date before submitting.' });
      if (!p.header.purpose) return res.status(400).json({ success: false, message: 'Describe what this payment is for.' });
      if (!(p.header.net > 0)) return res.status(400).json({ success: false, message: 'The net amount to transfer must be more than zero.' });
      const share = shareMissing(p.header); if (share) return res.status(400).json({ success: false, message: share });
    }
    await client.query('BEGIN');
    const h = p.header;
    const bank = h.bank_account_id || await defaultBankId(h.currency);
    const prNo = submit ? await allocateNumber(client, h.pr_date) : null;
    const step = submit ? firstStage(req) : { status: 'draft', stage_no: null };
    const r = await client.query(
      `INSERT INTO pay_requests (pr_no, pr_date, due_date, vendor_id, vendor_snap, payment_type, currency, purpose, reference, department, departments, projects, requested_by_id, requested_by,
         status, stage_no, bank_account_id, dp_link_id, staged_note, checks, attachments, dpp, ppn, pph, dp_deduction, net, submitted_at, "createdBy", "updatedBy",
         pct, pct_mode, dp_amount, full_dpp, full_ppn, full_pph)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$28,$29,$30,$31,$32,$33,$34) RETURNING id`,
      [prNo, h.pr_date, h.due_date, h.vendor_id, JSON.stringify(h.vendor_snap), h.payment_type, h.currency, h.purpose, h.reference, h.department, h.departments, h.projects, req.user.id, h.requested_by,
        step.status, step.stage_no, bank, h.dp_link_id, h.staged_note, JSON.stringify(h.checks), JSON.stringify(h.attachments), h.dpp, h.ppn, h.pph, h.dp_deduction, h.net, submit ? new Date() : null, actorName(req),
        h.pct, h.pct_mode, h.dp_amount, h.full_dpp, h.full_ppn, h.full_pph]);
    const id = r.rows[0].id;
    await writeLines(client, id, p.calc, p.dps);
    await logHistory(client, { requestId: id, action: 'created', to: 'draft', note: `${h.payment_type} · ${fmtMoney(h.net, h.currency)} · ${p.calc.lines.length} line(s)`, req });
    if (submit) await logHistory(client, { requestId: id, action: 'submitted', from: 'draft', to: step.status, note: h.staged_note ? `Staged payment: ${h.staged_note}` : null, req });
    await client.query('COMMIT');
    const fresh = decorate(req, await loadRequest(pool, id));
    res.status(201).json({ success: true, data: fresh });
    if (submit) payMail.afterTransition({ action: 'submitted', row: fresh, helpers: mailHelpers(req), actorName: actorName(req) }).catch(() => {});
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to create the payment request'); }
  finally { client.release(); }
});

router.put('/requests/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await loadRequest(client, req.params.id);
    if (!row) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Payment request not found' }); }
    if (!decorate(req, row).can.edit) { await client.query('ROLLBACK'); return res.status(403).json({ success: false, message: 'This request can no longer be edited.' }); }
    const b = req.body || {};
    if (!['draft', 'returned'].includes(row.status) && ((b.vendor_id != null && Number(b.vendor_id) !== Number(row.vendor_id)) || (b.currency && String(b.currency).toUpperCase() !== row.currency) || (b.payment_type && b.payment_type !== row.payment_type))) {
      await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'Vendor, currency and payment type are locked once a request is submitted. Return it to the requester to change those.' });
    }
    const p = await parseBody(client, req, b, row.id);
    if (p.error) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: p.error }); }
    const h = p.header;
    const snap = ['draft', 'returned'].includes(row.status) ? h.vendor_snap : row.vendor_snap; // the account is locked once submitted
    await client.query(
      `UPDATE pay_requests SET pr_date=$2, due_date=$3, vendor_id=$4, vendor_snap=$5, payment_type=$6, currency=$7, purpose=$8, reference=$9, department=$10, departments=$11, projects=$12, requested_by=$13,
         bank_account_id=$14, dp_link_id=$15, staged_note=$16, checks=$17, attachments=$18, dpp=$19, ppn=$20, pph=$21, dp_deduction=$22, net=$23, "updatedBy"=$24, "updatedAt"=NOW(),
         pct=$25, pct_mode=$26, dp_amount=$27, full_dpp=$28, full_ppn=$29, full_pph=$30 WHERE id=$1`,
      [row.id, h.pr_date, h.due_date, h.vendor_id, JSON.stringify(snap), h.payment_type, h.currency, h.purpose, h.reference, h.department, h.departments, h.projects, h.requested_by,
        h.bank_account_id || row.bank_account_id || await defaultBankId(h.currency), h.dp_link_id, h.staged_note, JSON.stringify(h.checks), JSON.stringify(h.attachments), h.dpp, h.ppn, h.pph, h.dp_deduction, h.net, actorName(req),
        h.pct, h.pct_mode, h.dp_amount, h.full_dpp, h.full_ppn, h.full_pph]);
    await writeLines(client, row.id, p.calc, p.dps);
    await logHistory(client, { requestId: row.id, action: 'edited', from: row.status, to: row.status, note: row.status === 'approved' ? `Corrected after approval · net ${fmtMoney(h.net, h.currency)}` : row.status === 'pending' ? `Corrected during ${stageLabelFor(req, row) || 'review'} · ${p.calc.lines.length} line(s) · net ${fmtMoney(h.net, h.currency)}` : `${p.calc.lines.length} line(s) · net ${fmtMoney(h.net, h.currency)}`, req });
    await client.query('COMMIT');
    res.json({ success: true, data: decorate(req, await loadRequest(pool, row.id)) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to save the payment request'); }
  finally { client.release(); }
});

router.delete('/requests/:id', async (req, res) => {
  try {
    const row = await loadRequest(pool, req.params.id);
    if (!row) return res.status(404).json({ success: false, message: 'Payment request not found' });
    if (!decorate(req, row).can.delete) return res.status(403).json({ success: false, message: 'Only a draft can be deleted by its author; anything else needs a payments admin.' });
    await pool.query('DELETE FROM pay_requests WHERE id = $1', [row.id]);
    res.json({ success: true });
  } catch (err) { fail(res, err, 'Failed to delete the payment request'); }
});

// ─── requests: actions ──────────────────────────────────────────────────────
router.post('/requests/:id/submit', async (req, res) => transition(req, res, {
  from: ['draft', 'returned'], action: 'submitted',
  check: (row) => (decorate(req, row).can.submit ? null : 'Only the requester (or a payments admin) can submit this request.'),
  apply: async (client, row) => {
    const lines = (await client.query('SELECT * FROM pay_request_lines WHERE request_id = $1 ORDER BY line_no', [row.id])).rows.map((l) => ({ ...l, qty: num(l.qty), price: num(l.price) }));
    const v = validateLines(lines, row.payment_type); if (v) throw Object.assign(new Error(v), { expose: true });
    if (!row.due_date) throw Object.assign(new Error('Enter the due date before submitting.'), { expose: true });
    if (!row.purpose) throw Object.assign(new Error('Describe what this payment is for.'), { expose: true });
    if (!(num(row.net) > 0)) throw Object.assign(new Error('The net amount to transfer must be more than zero.'), { expose: true });
    const share = shareMissing(row); if (share) throw Object.assign(new Error(share), { expose: true });
    const staged = clean(req.body && req.body.staged_note, 500);
    const step = firstStage(req);
    const prNo = row.pr_no || await allocateNumber(client, row.pr_date);
    const vendor = (await client.query('SELECT * FROM pay_vendors WHERE id = $1', [row.vendor_id])).rows[0];
    const snap = vendor ? { code: vendor.code, name: vendor.name, bank_name: vendor.bank_name, swift: vendor.swift, branch: vendor.branch, beneficiary: vendor.beneficiary, account_no: vendor.account_no, npwp: vendor.npwp, email: vendor.email } : row.vendor_snap;
    return { patch: { pr_no: prNo, status: step.status, stage_no: step.stage_no, submitted_at: new Date(), return_note: null, returned_stage: null, vendor_snap: JSON.stringify(snap), staged_note: staged || row.staged_note, ...(step.status === 'approved' ? { approved_at: new Date() } : {}) },
      note: row.status === 'returned' ? 'Resubmitted after correction' : (staged ? `Staged payment: ${staged}` : null) };
  },
}));

router.post('/requests/:id/approve', async (req, res) => transition(req, res, {
  from: ['pending'], action: 'approved',
  check: (row) => (decorate(req, row).can.approve ? null : 'You are not the approver for this stage.'),
  apply: async (client, row) => {
    const st = stageOf(req, row); const next = nextStage(req, row);
    const note = clean(req.body && req.body.note, 500);
    // Tax reviewers may correct tax codes while approving.
    const edits = Array.isArray(req.body && req.body.tax_edits) ? req.body.tax_edits : [];
    let noteExtra = '';
    if (edits.length) {
      const taxes = await taxMap();
      const lines = (await client.query('SELECT * FROM pay_request_lines WHERE request_id = $1 ORDER BY line_no', [row.id])).rows;
      const changes = [];
      for (const e of edits) {
        const l = lines.find((x) => x.id === Number(e.line_id)); if (!l) continue;
        const vat = taxes[e.vat_code] && taxes[e.vat_code].kind === 'PPN' ? e.vat_code : l.vat_code;
        const wht = taxes[e.wht_code] && taxes[e.wht_code].kind === 'PPh' ? e.wht_code : l.wht_code;
        if (vat !== l.vat_code) changes.push(`line ${l.line_no} VAT ${l.vat_code}→${vat}`);
        if (wht !== l.wht_code) changes.push(`line ${l.line_no} WHT ${l.wht_code}→${wht}`);
        l.vat_code = vat; l.wht_code = wht;
      }
      if (changes.length) {
        const calc = computeLines(lines.map((l) => ({ ...l, qty: num(l.qty), price: num(l.price), disc_pct: num(l.disc_pct) })), taxes);
        const dps = (await client.query('SELECT dp_request_id, amount FROM pay_request_dp WHERE request_id = $1', [row.id])).rows.map((d) => ({ dp_request_id: d.dp_request_id, amount: num(d.amount) }));
        await writeLines(client, row.id, calc, dps);
        const bill = billedTotals(row.payment_type, calc, row); // keeps the billed % of a DP / instalment / final payment
        const net = Math.max(0, round2(bill.dpp + bill.ppn - bill.pph - num(row.dp_deduction)));
        await client.query('UPDATE pay_requests SET dpp=$2, ppn=$3, pph=$4, net=$5, full_dpp=$6, full_ppn=$7, full_pph=$8 WHERE id=$1', [row.id, bill.dpp, bill.ppn, bill.pph, net, bill.full_dpp, bill.full_ppn, bill.full_pph]);
        await logHistory(client, { requestId: row.id, action: 'tax_corrected', from: row.status, to: row.status, note: changes.join('; '), req });
        noteExtra = ` (tax codes corrected)`;
      }
    }
    const patch = { status: next.status, stage_no: next.stage_no };
    if (next.status === 'approved') { patch.approved_at = new Date(); if (!row.bank_account_id) patch.bank_account_id = await defaultBankId(row.currency); }
    return { patch, note: `${st ? st.label : 'Approval'}${noteExtra}${note ? ` — ${note}` : ''}`, message: next.status === 'approved' ? 'Approved — ready for transfer.' : 'Approved and forwarded to the next stage.' };
  },
}));

router.post('/requests/:id/return', async (req, res) => transition(req, res, {
  from: ['pending'], action: 'returned',
  check: (row) => (!decorate(req, row).can.return ? 'You are not the approver for this stage.' : !clean(req.body && req.body.note, 1000) ? { code: 400, message: 'Say what needs to be corrected so the requester can fix it.' } : null),
  apply: async (client, row) => ({ patch: { status: 'returned', returned_stage: row.stage_no, stage_no: null, return_note: clean(req.body.note, 1000) }, note: clean(req.body.note, 1000) }),
}));

router.post('/requests/:id/reject', async (req, res) => transition(req, res, {
  from: ['pending'], action: 'rejected',
  check: (row) => (!decorate(req, row).can.reject ? 'You are not the approver for this stage.' : !clean(req.body && req.body.reason, 1000) ? { code: 400, message: 'Give the reason for rejecting.' } : null),
  apply: async (client, row) => ({ patch: { status: 'rejected', returned_stage: row.stage_no, stage_no: null, reject_reason: clean(req.body.reason, 1000) }, note: clean(req.body.reason, 1000) }),
}));

router.post('/requests/:id/cancel', async (req, res) => transition(req, res, {
  from: ['draft', 'returned', 'pending', 'approved'], action: 'cancelled',
  check: (row) => (!decorate(req, row).can.cancel ? 'Only the requester can withdraw a draft; a submitted request is cancelled by a payments admin.' : !clean(req.body && req.body.reason, 500) && row.status !== 'draft' ? { code: 400, message: 'Give the reason for cancelling.' } : null),
  apply: async (client, row) => ({ patch: { status: 'cancelled', stage_no: null, cancel_note: clean(req.body && req.body.reason, 500) }, note: clean(req.body && req.body.reason, 500) || 'Draft withdrawn' }),
}));

router.post('/requests/:id/note', async (req, res) => transition(req, res, {
  from: OPEN.concat(['paid']), action: 'note',
  check: (row) => (!clean(req.body && req.body.note, 1000) ? { code: 400, message: 'Write the note first.' } : null),
  apply: async () => ({ patch: {}, note: clean(req.body.note, 1000) }),
}));

router.post('/requests/:id/bank', async (req, res) => transition(req, res, {
  from: ['pending', 'approved', 'partially_paid', 'returned'], action: 'bank_changed',
  check: (row) => (decorate(req, row).can.set_bank ? null : 'Only the payer or a payments admin can change the paying account.'),
  apply: async (client, row) => {
    const b = (await client.query('SELECT * FROM pay_bank_accounts WHERE id = $1 AND is_active = true', [Number(req.body && req.body.bank_account_id)])).rows[0];
    if (!b) throw Object.assign(new Error('Pick one of the company bank accounts.'), { expose: true });
    return { patch: { bank_account_id: b.id }, note: `Pay from ${b.bank} ${b.currency} ${b.account_no}` };
  },
}));

/** The payer records a transfer: full or partial. With final check on, the PR waits for the checker before it counts as paid. */
router.post('/requests/:id/pay', async (req, res) => transition(req, res, {
  from: PAYABLE, action: 'paid',
  check: (row) => (decorate(req, row).can.pay ? null : 'Only the payer (treasury / director) can record a transfer.'),
  apply: async (client, row) => {
    const b = req.body || {};
    const left = remaining(row);
    const amount = round2(b.amount == null || b.amount === '' ? left : num(b.amount));
    if (!(amount > 0)) throw Object.assign(new Error('Enter the amount transferred.'), { expose: true });
    if (amount - left > 0.005) throw Object.assign(new Error(`The amount exceeds the remaining balance (${fmtMoney(left, row.currency)}).`), { expose: true });
    const bankId = Number(b.bank_account_id) || row.bank_account_id || await defaultBankId(row.currency);
    const bank = bankId ? (await client.query('SELECT * FROM pay_bank_accounts WHERE id = $1', [bankId])).rows[0] : null;
    const ref = clean(b.bank_ref, 120);
    if (ref) {
      const dup = await client.query(`SELECT r.pr_no FROM pay_payments p JOIN pay_requests r ON r.id = p.request_id WHERE regexp_replace(UPPER(p.bank_ref), '[^A-Z0-9]', '', 'g') = regexp_replace(UPPER($1), '[^A-Z0-9]', '', 'g') LIMIT 1`, [ref]);
      if (dup.rows.length) throw Object.assign(new Error(`Bank reference ${ref} is already recorded on ${dup.rows[0].pr_no}. One transfer cannot be recorded twice.`), { expose: true });
    }
    const fx = bank && bank.currency !== row.currency;
    const kurs = fx ? num(b.kurs) : null;
    if (fx && !(kurs > 0)) throw Object.assign(new Error(`This PR is in ${row.currency} but the account is ${bank.currency}: enter the exchange rate from the bank receipt.`), { expose: true });
    const proof = b.proof && b.proof.key ? { key: String(b.proof.key), name: clean(b.proof.name, 200) || 'receipt', mime: clean(b.proof.mime, 80), size: num(b.proof.size) } : null;
    const pending = finalCheckOn(req);
    await client.query(
      `INSERT INTO pay_payments (request_id, pay_date, bank_account_id, bank_ref, amount, kurs, debit_amount, debit_currency, proof, pending, recorded_by_id, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [row.id, parseDate(b.pay_date) || new Date().toISOString().slice(0, 10), bankId, ref, amount, kurs, fx ? round2(amount * kurs) : null, fx ? bank.currency : null, proof ? JSON.stringify(proof) : null, pending, req.user.id, actorName(req)]);
    const bankInput = { by: actorName(req), by_id: req.user.id, at: new Date().toISOString(), bank_account_id: bankId, amount };
    const full = amount >= left - 0.005;
    const patch = pending
      ? { status: 'final_check', bank_input: JSON.stringify(bankInput), bank_account_id: bankId }
      : { status: full ? 'paid' : 'partially_paid', paid_amount: round2(num(row.paid_amount) + amount), paid_at: full ? new Date() : row.paid_at, bank_input: null, bank_account_id: bankId };
    return { patch, note: `${fmtMoney(amount, row.currency)} from ${bank ? `${bank.bank} ${bank.currency} ${bank.account_no}` : '—'}${ref ? `, ref. ${ref}` : ''}${fx ? `, rate ${kurs} (debited ${fmtMoney(round2(amount * kurs), bank.currency)})` : ''}${pending ? ' — awaiting final check' : ''}`,
      message: pending ? 'Recorded — forwarded for the final check.' : full ? 'Paid in full.' : 'Partial payment recorded.', mail: { amount } };
  },
}));

router.post('/requests/:id/final-approve', async (req, res) => transition(req, res, {
  from: ['final_check'], action: 'final_approved',
  check: (row) => (decorate(req, row).can.final ? null : 'Only the final checker can confirm a transfer.'),
  apply: async (client, row) => {
    const pend = (await client.query('SELECT * FROM pay_payments WHERE request_id = $1 AND pending = true', [row.id])).rows;
    const sum = round2(pend.reduce((a, p) => a + num(p.amount), 0));
    await client.query('UPDATE pay_payments SET pending = false WHERE request_id = $1 AND pending = true', [row.id]);
    const paid = round2(num(row.paid_amount) + sum);
    const full = paid >= num(row.net) - 0.005;
    return { patch: { status: full ? 'paid' : 'partially_paid', paid_amount: paid, paid_at: full ? new Date() : row.paid_at, bank_input: null, final_note: null }, note: clean(req.body && req.body.note, 500) || `Confirmed ${fmtMoney(sum, row.currency)}`, message: full ? 'Confirmed — paid in full.' : 'Confirmed — partially paid, the rest stays in the transfer queue.' };
  },
}));

router.post('/requests/:id/final-return', async (req, res) => transition(req, res, {
  from: ['final_check'], action: 'final_returned',
  check: (row) => (!decorate(req, row).can.final ? 'Only the final checker can send a transfer back.' : !clean(req.body && req.body.note, 500) ? { code: 400, message: 'Say what is wrong so the payer can fix it.' } : null),
  apply: async (client, row) => {
    await client.query('DELETE FROM pay_payments WHERE request_id = $1 AND pending = true', [row.id]);
    return { patch: { status: num(row.paid_amount) > 0 ? 'partially_paid' : 'approved', bank_input: null, final_note: clean(req.body.note, 500) }, note: clean(req.body.note, 500) };
  },
}));

router.post('/requests/:id/dp-close', async (req, res) => transition(req, res, {
  from: ['paid', 'partially_paid'], action: 'dp_closed',
  check: (row) => (!decorate(req, row).can.close_dp ? 'This is not an open down payment.' : !clean(req.body && req.body.note, 500) ? { code: 400, message: 'Give the reason for closing it.' } : null),
  apply: async (client, row) => ({ patch: { dp_closed: JSON.stringify({ by: actorName(req), at: new Date().toISOString(), note: clean(req.body.note, 500) }) }, note: clean(req.body.note, 500) }),
}));
router.post('/requests/:id/dp-reopen', async (req, res) => transition(req, res, {
  from: ['paid', 'partially_paid'], action: 'dp_reopened',
  check: (row) => (decorate(req, row).can.reopen_dp ? null : 'Nothing to reopen.'),
  apply: async () => ({ patch: { dp_closed: null }, note: null }),
}));

router.post('/requests/:id/attachments', async (req, res) => transition(req, res, {
  from: OPEN.concat(['paid']), action: 'attached',
  check: (row) => (!decorate(req, row).can.attach ? 'You cannot attach files to this request.' : !(req.body && req.body.key) ? { code: 400, message: 'Upload the file first.' } : null),
  apply: async (client, row) => {
    const a = req.body;
    const file = { key: String(a.key), name: clean(a.name, 200) || 'file', size: num(a.size), mime: clean(a.mime, 80), type: DOC_TYPES.includes(a.type) ? a.type : guessDocType(a.name), by: actorName(req), at: new Date().toISOString() };
    const list = [...(row.attachments || []), file].slice(0, 40);
    const checks = { ...(row.checks || {}) }; const c = CHECK_BY_DOC[file.type]; if (c) checks[c] = true;
    return { patch: { attachments: JSON.stringify(list), checks: JSON.stringify(checks) }, note: `${file.type}: ${file.name}` };
  },
}));
router.delete('/requests/:id/attachments/:idx', async (req, res) => transition(req, res, {
  from: OPEN, action: 'detached',
  check: (row) => { const i = Number(req.params.idx); const f = (row.attachments || [])[i]; if (!f) return { code: 404, message: 'Attachment not found' }; const d = decorate(req, row); return (d.can.edit || isPayAdmin(req) || f.by === actorName(req)) ? null : 'Only the uploader, the requester or a payments admin can remove a file.'; },
  apply: async (client, row) => { const i = Number(req.params.idx); const f = row.attachments[i]; const list = row.attachments.filter((_, k) => k !== i); return { patch: { attachments: JSON.stringify(list) }, note: `${f.type}: ${f.name}` }; },
}));

router.get('/approvers', async (req, res) => {
  try {
    const row = await loadRequest(pool, req.query.request_id);
    if (!row) return res.status(404).json({ success: false, message: 'Payment request not found' });
    const a = actorsFor(req, row);
    res.json({ success: true, data: await usersFor(a.roles, a.users) });
  } catch (err) { fail(res, err, 'Failed to load approvers'); }
});
router.post('/requests/:id/remind', async (req, res) => {
  try {
    const row = await loadRequest(pool, req.params.id);
    if (!row) return res.status(404).json({ success: false, message: 'Payment request not found' });
    if (!decorate(req, row).can.remind) return res.status(409).json({ success: false, message: 'Nothing is waiting on anyone for this request.' });
    const channel = ['WhatsApp', 'Email', 'Phone', 'SystemEmail'].includes(req.body && req.body.channel) ? req.body.channel : 'WhatsApp';
    let sent = null;
    if (channel === 'SystemEmail') {
      sent = await payMail.notifyActors(decorate(req, row), mailHelpers(req), { reminder: true, onlyUserId: Number(req.body && req.body.user_id) || null });
      if (!sent.sent.length) return res.status(400).json({ success: false, message: sent.skipped.length ? `No email on file for ${sent.skipped.join(', ')}.` : 'Email is not configured on this server.' });
    }
    await logHistory(pool, { requestId: row.id, action: 'reminder', from: row.status, to: row.status, note: `${channel === 'SystemEmail' ? `Email sent to ${sent.sent.join(', ')}` : `Reminder sent via ${channel}`}${req.body && req.body.note ? ` — ${clean(req.body.note, 300)}` : ''}`, req });
    res.json({ success: true, data: sent });
  } catch (err) { fail(res, err, 'Failed to record the reminder'); }
});

// ─── bank transfers (payer worksheet) ───────────────────────────────────────
router.get('/transfers', async (req, res) => {
  try {
    const rows = (await pool.query(`SELECT ${REQUEST_COLS} ${FROM_REQUESTS} WHERE r.status IN ('approved','partially_paid') ORDER BY r.due_date ASC NULLS LAST, r.id`)).rows.map((r) => decorate(req, r));
    const banks = (await pool.query('SELECT * FROM pay_bank_accounts WHERE is_active = true ORDER BY (currency = \'IDR\') DESC, bank')).rows;
    const groups = [];
    for (const b of banks) {
      const list = rows.filter((r) => Number(r.bank_account_id) === b.id);
      groups.push({ bank: b, requests: list, total: round2(list.reduce((a, r) => a + r.remaining, 0)), currencies: [...new Set(list.map((r) => r.currency))] });
    }
    const orphan = rows.filter((r) => !banks.some((b) => b.id === Number(r.bank_account_id)));
    if (orphan.length) groups.push({ bank: null, requests: orphan, total: 0, currencies: [...new Set(orphan.map((r) => r.currency))] });
    const recent = await pool.query(`SELECT p.*, r.pr_no, r.currency, r.vendor_snap->>'name' AS vendor_name, b.bank, b.account_no AS bank_account_no FROM pay_payments p JOIN pay_requests r ON r.id = p.request_id LEFT JOIN pay_bank_accounts b ON b.id = p.bank_account_id WHERE p.pending = false ORDER BY p.pay_date DESC, p.id DESC LIMIT 20`);
    res.json({ success: true, data: { groups: groups.filter((g) => g.requests.length || g.bank), queue: rows, recent: recent.rows.map((p) => ({ ...p, amount: num(p.amount) })), can_pay: isPayer(req) || isPayAdmin(req) } });
  } catch (err) { fail(res, err, 'Failed to load the transfer queue'); }
});

// ─── payments verification ──────────────────────────────────────────────────
router.get('/payments', async (req, res) => {
  try {
    const { verified = 'no', bank_account_id, from, to, search } = req.query;
    const where = ['p.pending = false']; const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (verified === 'no') where.push('p.verified_at IS NULL'); else if (verified === 'yes') where.push('p.verified_at IS NOT NULL'); else if (verified === 'flagged') where.push('p.verified_at IS NULL AND p.issue_note IS NOT NULL');
    if (bank_account_id) add('p.bank_account_id = ?', Number(bank_account_id));
    if (parseDate(from)) add('p.pay_date >= ?', parseDate(from));
    if (parseDate(to)) add('p.pay_date <= ?', parseDate(to));
    if (search && String(search).trim()) { params.push(`%${String(search).trim()}%`); const i = params.length; where.push(`(r.pr_no ILIKE $${i} OR r.vendor_snap->>'name' ILIKE $${i} OR p.bank_ref ILIKE $${i})`); }
    const r = await pool.query(
      `SELECT p.*, r.pr_no, r.currency, r.status AS request_status, r.vendor_snap, r.net, r.projects, b.bank, b.account_no AS bank_account_no, b.currency AS bank_currency
       FROM pay_payments p JOIN pay_requests r ON r.id = p.request_id LEFT JOIN pay_bank_accounts b ON b.id = p.bank_account_id WHERE ${where.join(' AND ')} ORDER BY p.pay_date DESC, p.id DESC LIMIT 500`, params);
    const counts = await pool.query(`SELECT COUNT(*) FILTER (WHERE verified_at IS NULL)::int AS unverified, COUNT(*) FILTER (WHERE verified_at IS NOT NULL)::int AS verified, COUNT(*) FILTER (WHERE verified_at IS NULL AND issue_note IS NOT NULL)::int AS flagged FROM pay_payments WHERE pending = false`);
    const data = await Promise.all(r.rows.map(async (p) => ({ ...p, amount: num(p.amount), net: num(p.net), kurs: p.kurs == null ? null : num(p.kurs), debit_amount: p.debit_amount == null ? null : num(p.debit_amount), proof: p.proof ? { ...p.proof, url: await resolveUrl(p.proof.key) } : null })));
    res.json({ success: true, data, counts: counts.rows[0], can_verify: isChecker(req) || isPayAdmin(req) });
  } catch (err) { fail(res, err, 'Failed to load payments'); }
});
async function paymentAction(req, res, fn) {
  try {
    if (!(isChecker(req) || isPayAdmin(req))) return res.status(403).json({ success: false, message: 'Only a final checker or payments admin can verify payments.' });
    const p = (await pool.query('SELECT * FROM pay_payments WHERE id = $1', [req.params.id])).rows[0];
    if (!p) return res.status(404).json({ success: false, message: 'Payment not found' });
    const out = await fn(p);
    await logHistory(pool, { requestId: p.request_id, action: out.action, note: out.note, req });
    res.json({ success: true });
  } catch (err) { fail(res, err, 'Payment update failed'); }
}
router.post('/payments/:id/verify', (req, res) => paymentAction(req, res, async (p) => {
  const b = req.body || {};
  const ref = clean(b.bank_ref, 120) || p.bank_ref; const date = parseDate(b.pay_date) || p.pay_date;
  const debit = b.debit_amount == null || b.debit_amount === '' ? p.debit_amount : round2(num(b.debit_amount));
  await pool.query(`UPDATE pay_payments SET verified_by = $2, verified_at = NOW(), verify_note = $3, issue_note = NULL, issue_by = NULL, issue_at = NULL, bank_ref = $4, pay_date = $5, debit_amount = $6, kurs = CASE WHEN $6::numeric IS NOT NULL AND amount > 0 THEN ROUND($6::numeric / amount, 6) ELSE kurs END WHERE id = $1`,
    [p.id, actorName(req), clean(b.note, 500), ref, date, debit]);
  return { action: 'verified', note: `Matches the bank statement${ref ? `, ref. ${ref}` : ''}` };
}));
router.post('/payments/:id/unverify', (req, res) => paymentAction(req, res, async (p) => {
  await pool.query('UPDATE pay_payments SET verified_by = NULL, verified_at = NULL, verify_note = NULL WHERE id = $1', [p.id]);
  return { action: 'unverified', note: null };
}));
router.post('/payments/:id/flag', (req, res) => paymentAction(req, res, async (p) => {
  const note = clean(req.body && req.body.note, 500); if (!note) throw Object.assign(new Error('Say what is wrong.'), { expose: true });
  await pool.query('UPDATE pay_payments SET issue_note = $2, issue_by = $3, issue_at = NOW() WHERE id = $1', [p.id, note, actorName(req)]);
  return { action: 'flagged', note };
}));

// ─── advances (DP tracker) ──────────────────────────────────────────────────
router.get('/advances', async (req, res) => {
  try {
    const rows = (await pool.query(`SELECT ${REQUEST_COLS}, ${LINKED_PCT_SQL('r')} AS linked_pct ${FROM_REQUESTS} WHERE r.payment_type IN ('Down payment','Instalment') AND r.status NOT IN ('draft','cancelled','rejected') ORDER BY r.paid_at ASC NULLS LAST, r.id`)).rows.map((r) => decorate(req, r));
    const data = rows.map((r) => {
      const paid = ['paid', 'partially_paid'].includes(r.status);
      // %-based DP: settled once its follow-ups bill the rest of the 100%.
      const pctLeft = r.share_pct != null ? Math.max(0, round2(100 - r.share_pct - num(r.linked_pct))) : null;
      const rem = pctLeft != null && pctLeft <= 0.001 ? 0 : Math.max(0, round2(r.net - r.dp_used));
      const started = r.dp_used > 0 || (pctLeft != null && num(r.linked_pct) > 0);
      const state = !paid ? 'in_process' : r.dp_closed ? 'closed' : rem <= 0.5 ? 'settled' : started ? 'partly_deducted' : 'open';
      const age = r.last_paid_date ? Math.max(0, Math.round((Date.now() - new Date(r.last_paid_date).getTime()) / 864e5)) : null;
      return { ...r, linked_pct: num(r.linked_pct), pct_left: pctLeft, dp_remaining: rem, dp_state: state, age_days: age };
    });
    res.json({ success: true, data });
  } catch (err) { fail(res, err, 'Failed to load advances'); }
});
/** Open advances of one vendor, for the PR form (deduct from this bill / continue from this DP). */
router.get('/advances/open', async (req, res) => {
  try {
    const vendorId = Number(req.query.vendor_id); const currency = String(req.query.currency || 'IDR').toUpperCase(); const except = Number(req.query.except) || null;
    if (!vendorId) return res.json({ success: true, data: [] });
    const rows = (await pool.query(`SELECT ${REQUEST_COLS} ${FROM_REQUESTS} WHERE r.vendor_id = $1 AND r.currency = $2 AND r.payment_type IN ('Down payment','Instalment') AND r.status NOT IN ('draft','cancelled','rejected') AND r.dp_closed IS NULL AND ($3::int IS NULL OR r.id <> $3) ORDER BY r.id`, [vendorId, currency, except])).rows;
    const out = [];
    for (const r of rows) {
      const rem = await dpRemainingFor(pool, r.id, except);
      const paid = ['paid', 'partially_paid'].includes(r.status);
      if (paid && rem <= 0.5) continue;
      const pct = isPctRow(r) ? num(r.pct) : null;
      const pctLeft = pct != null ? Math.max(0, round2(100 - pct - await pctLinked(pool, r.id, except))) : null;
      if (pctLeft != null && pctLeft <= 0.001) continue; // its follow-ups already bill the full 100%
      out.push({ id: r.id, pr_no: r.pr_no, purpose: r.purpose, payment_type: r.payment_type, status: r.status, net: num(r.net), remaining: rem, paid, last_paid_date: r.last_paid_date, pct, pct_left: pctLeft });
    }
    res.json({ success: true, data: out });
  } catch (err) { fail(res, err, 'Failed to load open advances'); }
});

// ─── reports ────────────────────────────────────────────────────────────────
router.get('/reports/summary', async (req, res) => {
  try {
    const basis = ['pr_date', 'due_date', 'paid'].includes(req.query.basis) ? req.query.basis : 'pr_date';
    const from = parseDate(req.query.from), to = parseDate(req.query.to);
    const dateSql = basis === 'paid' ? '(SELECT MAX(p.pay_date) FROM pay_payments p WHERE p.request_id = r.id AND p.pending = false)' : `r.${basis}`;
    const params = []; const where = [`r.status NOT IN ('draft','cancelled','rejected')`];
    if (from) { params.push(from); where.push(`${dateSql} >= $${params.length}`); }
    if (to) { params.push(to); where.push(`${dateSql} <= $${params.length}`); }
    if (req.query.department) { params.push(String(req.query.department)); where.push(`$${params.length} = ANY(r.departments)`); }
    const rows = (await pool.query(`SELECT ${REQUEST_COLS} ${FROM_REQUESTS} WHERE ${where.join(' AND ')} ORDER BY r.pr_date DESC`, params)).rows.map((r) => decorate(req, r));
    const lines = rows.length ? (await pool.query(`SELECT l.* FROM pay_request_lines l WHERE l.request_id = ANY($1::int[])`, [rows.map((r) => r.id)])).rows : [];
    const rates = req.pay.settings.rates || {};
    const idr = (cur, v) => (cur === 'IDR' ? v : v * num(rates[cur]));
    const byCur = (list, f) => { const o = {}; for (const r of list) { const v = f(r); if (v) o[r.currency] = round2((o[r.currency] || 0) + v); } return o; };
    const dept = {}, proj = {}, vendor = {}, wht = {}, month = {};
    for (const r of rows) {
      const ls = lines.filter((l) => l.request_id === r.id); const sum = ls.reduce((a, l) => a + num(l.dpp), 0) || 1;
      const frac = pctFrac(r.payment_type, r.pct); // lines hold the full value; WHT withheld is the billed share
      for (const l of ls) {
        const share = r.net * num(l.dpp) / sum;
        const dk = l.dept_code || '—'; dept[dk] = dept[dk] || { key: dk, n: new Set(), amount: {}, idr: 0 }; dept[dk].n.add(r.id); dept[dk].amount[r.currency] = round2((dept[dk].amount[r.currency] || 0) + share); dept[dk].idr += idr(r.currency, share);
        if (l.project_code) { const pk = l.project_code; proj[pk] = proj[pk] || { key: pk, n: new Set(), amount: {}, idr: 0 }; proj[pk].n.add(r.id); proj[pk].amount[r.currency] = round2((proj[pk].amount[r.currency] || 0) + share); proj[pk].idr += idr(r.currency, share); }
        if (num(l.pph) > 0) { const k = `${l.wht_code}|${r.currency}`; wht[k] = wht[k] || { code: l.wht_code, currency: r.currency, amount: 0, n: 0 }; wht[k].amount = round2(wht[k].amount + num(l.pph) * frac); wht[k].n += 1; }
      }
      const vn = vendorOf(r).name || '—'; vendor[vn] = vendor[vn] || { key: vn, n: new Set(), amount: {}, idr: 0 }; vendor[vn].n.add(r.id); vendor[vn].amount[r.currency] = round2((vendor[vn].amount[r.currency] || 0) + r.net); vendor[vn].idr += idr(r.currency, r.net);
      const m = ymd(r.pr_date).slice(0, 7); month[m] = month[m] || { month: m, n: 0, amount: {}, paid: {} }; month[m].n += 1; month[m].amount[r.currency] = round2((month[m].amount[r.currency] || 0) + r.net); month[m].paid[r.currency] = round2((month[m].paid[r.currency] || 0) + r.paid_amount);
    }
    const fin = (o) => Object.values(o).map((x) => ({ ...x, n: x.n.size, idr: Math.round(x.idr) })).sort((a, b) => b.idr - a.idr);
    res.json({ success: true, data: {
      totals: { n: rows.length, submitted: byCur(rows, (r) => r.net), paid: byCur(rows, (r) => r.paid_amount), ppn: byCur(rows, (r) => r.ppn), pph: byCur(rows, (r) => r.pph), paid_n: rows.filter((r) => r.status === 'paid').length },
      by_department: fin(dept), by_project: fin(proj), by_vendor: fin(vendor).slice(0, 12), by_wht: Object.values(wht), by_month: Object.values(month).sort((a, b) => a.month.localeCompare(b.month)),
      rows: rows.map((r) => ({ id: r.id, pr_no: r.pr_no, pr_date: r.pr_date, due_date: r.due_date, vendor: vendorOf(r).name, npwp: vendorOf(r).npwp, status: r.status, currency: r.currency, dpp: r.dpp, ppn: r.ppn, pph: r.pph, dp_deduction: r.dp_deduction, net: r.net, paid: r.paid_amount, departments: r.departments, payment_type: r.payment_type, reference: r.reference, purpose: r.purpose, last_paid_date: r.last_paid_date })),
      rates,
    } });
  } catch (err) { fail(res, err, 'Failed to build the report'); }
});

// ─── masters ────────────────────────────────────────────────────────────────
/** Upper-case a master code, turn each run of other characters into one dash and trim dashes ("vat - 1.1" → "VAT-1.1"). */
function tidyCode(raw, max, badChars) { return (clean(raw, max) || '').toUpperCase().replace(badChars, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, ''); }
/** 409 when a master record is still referenced, so it can only be set inactive. */
function stillUsed(res, n, what) { if (n > 0) { res.status(409).json({ success: false, message: `This ${what} is used on ${n} request${n === 1 ? '' : 's'}. Set it inactive instead of deleting it.` }); return true; } return false; }
function requireAdminOrWriter(req, res) {
  if (isPayAdmin(req) || canWrite(req)) return true;
  res.status(403).json({ success: false, message: 'Only Finance Admin or a payments admin can change master data.' }); return false;
}
router.get('/vendors', async (req, res) => {
  try {
    const { search, status = 'all' } = req.query; const where = []; const params = [];
    if (status === 'active') where.push('v.is_active = true'); if (status === 'inactive') where.push('v.is_active = false');
    if (search && String(search).trim()) { params.push(`%${String(search).trim()}%`); where.push(`(v.code ILIKE $1 OR v.name ILIKE $1 OR v.account_no ILIKE $1 OR v.bank_name ILIKE $1 OR v.npwp ILIKE $1)`); }
    const r = await pool.query(`SELECT v.*, (SELECT COUNT(*)::int FROM pay_requests r WHERE r.vendor_id = v.id) AS request_count, (SELECT MAX(r.pr_date) FROM pay_requests r WHERE r.vendor_id = v.id) AS last_request FROM pay_vendors v ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY v.is_active DESC, v.name`, params);
    res.json({ success: true, data: r.rows });
  } catch (err) { fail(res, err, 'Failed to load vendors'); }
});
function vendorBody(b) {
  return { code: clean(b.code, 30), name: clean(b.name, 200), bank_name: clean(b.bank_name, 160), swift: (clean(b.swift, 40) || '').toUpperCase() || null, branch: clean(b.branch, 160), beneficiary: clean(b.beneficiary, 200), account_no: clean(b.account_no, 80),
    currency: (clean(b.currency, 3) || 'IDR').toUpperCase(), npwp: clean(b.npwp, 40), email: clean(b.email, 160), phone: clean(b.phone, 60), address: clean(b.address, 1000), notes: clean(b.notes, 1000), is_active: b.is_active !== false };
}
async function nextVendorCode() { const r = await pool.query(`SELECT COALESCE(MAX((regexp_match(code, '^V(\\d+)$'))[1]::int), 0) + 1 AS n FROM pay_vendors`); return `V${String(r.rows[0].n).padStart(3, '0')}`; }
router.post('/vendors', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const v = vendorBody(req.body || {});
    if (!v.name) return res.status(400).json({ success: false, message: 'Vendor name is required.' });
    if (!v.account_no || !v.bank_name || !v.beneficiary) return res.status(400).json({ success: false, message: 'Bank, account number and account name are required — that is where the money goes.' });
    v.code = v.code || await nextVendorCode();
    const dup = await pool.query('SELECT 1 FROM pay_vendors WHERE LOWER(code) = LOWER($1)', [v.code]);
    if (dup.rows.length) return res.status(409).json({ success: false, message: `Vendor code ${v.code} already exists.` });
    const r = await pool.query(
      `INSERT INTO pay_vendors (code, name, bank_name, swift, branch, beneficiary, account_no, currency, npwp, email, phone, address, notes, is_active, "createdBy", "updatedBy")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15) RETURNING *`,
      [v.code, v.name, v.bank_name, v.swift, v.branch, v.beneficiary, v.account_no, v.currency, v.npwp, v.email, v.phone, v.address, v.notes, v.is_active, actorName(req)]);
    res.status(201).json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to create the vendor'); }
});
/**
 * Bulk import of vendors from a spreadsheet. Body: { rows: [{ code?, name, bank_name, swift?, branch?, beneficiary, account_no, currency?, npwp?, email?, phone?, address?, notes?, is_active? }], existing: 'skip'|'update', dry_run?: boolean }.
 * A row matches an existing vendor by code (case-insensitive) or, without a code, by name. dry_run only reports what would happen.
 * Returns per-row results: { row, action: 'create'|'update'|'skip'|'error', code, name, id?, message?, warnings[] }.
 */
router.post('/vendors/import', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  const body = req.body || {};
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 2000) : [];
  const existingMode = body.existing === 'update' ? 'update' : 'skip';
  const dryRun = body.dry_run === true;
  if (!rows.length) return res.status(400).json({ success: false, message: 'Nothing to import.' });
  const currencies = (req.pay && req.pay.settings && req.pay.settings.currencies) || ['IDR'];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const all = (await client.query('SELECT * FROM pay_vendors')).rows;
    const byCode = new Map(all.map((v) => [String(v.code).toLowerCase(), v]));
    const normName = (n) => String(n || '').toLowerCase().replace(/^(pt|cv|ud|pd|tb|pt\.|cv\.)\s+/, '').replace(/[^a-z0-9]/g, '');
    const byName = new Map(); for (const v of all) { const k = normName(v.name); if (k && !byName.has(k)) byName.set(k, v); }
    const seenCodes = new Set(), seenNames = new Set(), seenAccounts = new Map();
    for (const v of all) if (v.account_no) seenAccounts.set(String(v.account_no).replace(/\D/g, ''), v);
    let nextN = (await client.query(`SELECT COALESCE(MAX((regexp_match(code, '^V(\\d+)$'))[1]::int), 0) AS n FROM pay_vendors`)).rows[0].n;
    const results = []; const who = actorName(req);
    for (let i = 0; i < rows.length; i += 1) {
      const raw = rows[i] || {}; const v = vendorBody(raw); const warnings = []; const rowNo = Number(raw.row) || i + 1;
      if (!v.name) { results.push({ row: rowNo, action: 'error', code: v.code, name: v.name, message: 'Vendor name is empty.', warnings }); continue; }
      const codeKey = v.code ? v.code.toLowerCase() : null; const nameKey = normName(v.name);
      const existing = (codeKey && byCode.get(codeKey)) || (!codeKey && byName.get(nameKey)) || null;
      // a row that updates an existing vendor only needs the fields it changes
      if (!(existing && existingMode === 'update') && (!v.account_no || !v.bank_name || !v.beneficiary)) { results.push({ row: rowNo, action: 'error', code: v.code, name: v.name, message: 'Bank, account number and account name are required.', warnings }); continue; }
      if (raw.currency && !currencies.includes(v.currency)) { warnings.push(`Currency ${v.currency} is not enabled; IDR used.`); v.currency = 'IDR'; }
      if (v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) { warnings.push(`Email "${v.email}" does not look valid.`); }
      if (codeKey && seenCodes.has(codeKey)) { results.push({ row: rowNo, action: 'error', code: v.code, name: v.name, message: `Code ${v.code} appears twice in the file.`, warnings }); continue; }
      if (!codeKey && seenNames.has(nameKey)) { results.push({ row: rowNo, action: 'error', code: v.code, name: v.name, message: 'The same vendor name appears twice in the file.', warnings }); continue; }
      if (codeKey) seenCodes.add(codeKey); seenNames.add(nameKey);
      if (!existing && codeKey && byName.get(nameKey)) warnings.push(`A vendor with the same name already exists as ${byName.get(nameKey).code}.`);
      const acct = String(v.account_no || '').replace(/\D/g, ''); const sameAcct = acct && seenAccounts.get(acct);
      if (sameAcct && (!existing || sameAcct.id !== existing.id)) warnings.push(`Account ${v.account_no} is already on file for ${sameAcct.code} ${sameAcct.name}.`);
      if (existing) {
        if (existingMode === 'skip') { results.push({ row: rowNo, action: 'skip', code: existing.code, name: v.name, id: existing.id, message: `Already exists as ${existing.code}.`, warnings }); continue; }
        const merged = vendorBody({ ...existing, ...Object.fromEntries(Object.entries(raw).filter(([, val]) => val !== undefined && val !== null && String(val).trim() !== '')), code: existing.code, currency: raw.currency && currencies.includes(String(raw.currency).toUpperCase()) ? raw.currency : existing.currency, is_active: raw.is_active === undefined || raw.is_active === null ? existing.is_active : raw.is_active !== false });
        if (!merged.account_no || !merged.bank_name || !merged.beneficiary) { results.push({ row: rowNo, action: 'error', code: existing.code, name: v.name, message: 'Bank, account number and account name are required.', warnings }); continue; }
        const bankChanged = ['bank_name', 'account_no', 'beneficiary', 'swift'].some((k) => String(existing[k] || '') !== String(merged[k] || ''));
        if (bankChanged) warnings.push('Bank details change; reviewers will see a warning for 30 days.');
        if (!dryRun) {
          const history = bankChanged ? [...(existing.history || []).slice(-19), { at: new Date().toISOString(), by: who, from: { bank_name: existing.bank_name, account_no: existing.account_no, beneficiary: existing.beneficiary, swift: existing.swift }, via: 'import' }] : existing.history;
          await client.query(
            `UPDATE pay_vendors SET name=$2, bank_name=$3, swift=$4, branch=$5, beneficiary=$6, account_no=$7, currency=$8, npwp=$9, email=$10, phone=$11, address=$12, notes=$13, is_active=$14,
               bank_changed_at = CASE WHEN $16 THEN NOW() ELSE bank_changed_at END, bank_changed_by = CASE WHEN $16 THEN $15 ELSE bank_changed_by END, history=$17, "updatedBy"=$15, "updatedAt"=NOW() WHERE id=$1`,
            [existing.id, merged.name, merged.bank_name, merged.swift, merged.branch, merged.beneficiary, merged.account_no, merged.currency, merged.npwp, merged.email, merged.phone, merged.address, merged.notes, merged.is_active, who, bankChanged, JSON.stringify(history || [])]);
        }
        if (acct) seenAccounts.set(acct, existing);
        results.push({ row: rowNo, action: 'update', code: existing.code, name: merged.name, id: existing.id, message: bankChanged ? 'Bank details updated.' : 'Details updated.', warnings });
        continue;
      }
      if (!v.code) { nextN += 1; v.code = `V${String(nextN).padStart(3, '0')}`; while (byCode.has(v.code.toLowerCase()) || seenCodes.has(v.code.toLowerCase())) { nextN += 1; v.code = `V${String(nextN).padStart(3, '0')}`; } seenCodes.add(v.code.toLowerCase()); }
      let id = null;
      if (!dryRun) {
        const r = await client.query(
          `INSERT INTO pay_vendors (code, name, bank_name, swift, branch, beneficiary, account_no, currency, npwp, email, phone, address, notes, is_active, "createdBy", "updatedBy")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15) RETURNING id`,
          [v.code, v.name, v.bank_name, v.swift, v.branch, v.beneficiary, v.account_no, v.currency, v.npwp, v.email, v.phone, v.address, v.notes, v.is_active, who]);
        id = r.rows[0].id;
      }
      byCode.set(v.code.toLowerCase(), { ...v, id }); byName.set(nameKey, { ...v, id }); if (acct) seenAccounts.set(acct, { ...v, id });
      results.push({ row: rowNo, action: 'create', code: v.code, name: v.name, id, warnings });
    }
    if (dryRun) await client.query('ROLLBACK'); else await client.query('COMMIT');
    const count = (a) => results.filter((r) => r.action === a).length;
    res.json({ success: true, dry_run: dryRun, data: results, summary: { create: count('create'), update: count('update'), skip: count('skip'), error: count('error') } });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to import vendors'); }
  finally { client.release(); }
});
router.put('/vendors/:id', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const old = (await pool.query('SELECT * FROM pay_vendors WHERE id = $1', [req.params.id])).rows[0];
    if (!old) return res.status(404).json({ success: false, message: 'Vendor not found' });
    const v = vendorBody({ ...old, ...req.body, code: old.code });
    if (!v.name || !v.account_no || !v.bank_name || !v.beneficiary) return res.status(400).json({ success: false, message: 'Name, bank, account number and account name are required.' });
    const bankChanged = ['bank_name', 'account_no', 'beneficiary', 'swift'].some((k) => String(old[k] || '') !== String(v[k] || ''));
    const history = bankChanged ? [...(old.history || []).slice(-19), { at: new Date().toISOString(), by: actorName(req), from: { bank_name: old.bank_name, account_no: old.account_no, beneficiary: old.beneficiary, swift: old.swift } }] : old.history;
    const r = await pool.query(
      `UPDATE pay_vendors SET name=$2, bank_name=$3, swift=$4, branch=$5, beneficiary=$6, account_no=$7, currency=$8, npwp=$9, email=$10, phone=$11, address=$12, notes=$13, is_active=$14,
         bank_changed_at = CASE WHEN $16 THEN NOW() ELSE bank_changed_at END, bank_changed_by = CASE WHEN $16 THEN $15 ELSE bank_changed_by END, history=$17, "updatedBy"=$15, "updatedAt"=NOW() WHERE id=$1 RETURNING *`,
      [old.id, v.name, v.bank_name, v.swift, v.branch, v.beneficiary, v.account_no, v.currency, v.npwp, v.email, v.phone, v.address, v.notes, v.is_active, actorName(req), bankChanged, JSON.stringify(history || [])]);
    res.json({ success: true, data: r.rows[0], bank_changed: bankChanged });
  } catch (err) { fail(res, err, 'Failed to update the vendor'); }
});

router.delete('/vendors/:id', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const used = (await pool.query('SELECT COUNT(*)::int AS n FROM pay_requests WHERE vendor_id = $1', [req.params.id])).rows[0].n;
    if (stillUsed(res, used, 'vendor')) return;
    const r = await pool.query('DELETE FROM pay_vendors WHERE id = $1 RETURNING id, code, name', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Vendor not found' });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to delete the vendor'); }
});

router.get('/taxes', async (req, res) => {
  try { res.json({ success: true, data: (await pool.query('SELECT t.*, (SELECT COUNT(*)::int FROM pay_request_lines l WHERE l.vat_code = t.code OR l.wht_code = t.code) AS used FROM pay_tax_codes t ORDER BY kind, rate, code')).rows.map((t) => ({ ...t, rate: num(t.rate) })) }); }
  catch (err) { fail(res, err, 'Failed to load tax codes'); }
});
router.post('/taxes', async (req, res) => {
  if (!(isPayAdmin(req) || canWrite(req) || roleKey(req) === 'tax_reviewer')) return res.status(403).json({ success: false, message: 'Only the tax team, Finance Admin or a payments admin can change tax codes.' });
  try {
    const b = req.body || {}; const code = tidyCode(b.code, 20, /[^A-Z0-9().-]+/g); const kind = b.kind === 'PPh' ? 'PPh' : 'PPN';
    if (!code) return res.status(400).json({ success: false, message: 'Code is required.' });
    const dup = await pool.query('SELECT 1 FROM pay_tax_codes WHERE code = $1', [code]);
    if (dup.rows.length) return res.status(409).json({ success: false, message: `Tax code ${code} already exists.` });
    const r = await pool.query(`INSERT INTO pay_tax_codes (code, kind, type, description, rate, is_active, "updatedBy") VALUES ($1,$2,$3,$4,$5,true,$6) RETURNING *`, [code, kind, clean(b.type, 20) || (kind === 'PPN' ? 'PPN' : 'PPh 23'), clean(b.description, 160), num(b.rate), actorName(req)]);
    res.status(201).json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to create the tax code'); }
});
router.put('/taxes/:code', async (req, res) => {
  if (!(isPayAdmin(req) || canWrite(req) || roleKey(req) === 'tax_reviewer')) return res.status(403).json({ success: false, message: 'Only the tax team, Finance Admin or a payments admin can change tax codes.' });
  try {
    const b = req.body || {};
    const r = await pool.query(`UPDATE pay_tax_codes SET type = COALESCE($2, type), description = COALESCE($3, description), rate = COALESCE($4, rate), is_active = COALESCE($5, is_active), "updatedBy" = $6, "updatedAt" = NOW() WHERE code = $1 RETURNING *`,
      [req.params.code, clean(b.type, 20), clean(b.description, 160), b.rate == null ? null : num(b.rate), typeof b.is_active === 'boolean' ? b.is_active : null, actorName(req)]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Tax code not found' });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to update the tax code'); }
});
router.delete('/taxes/:code', async (req, res) => {
  if (!(isPayAdmin(req) || canWrite(req) || roleKey(req) === 'tax_reviewer')) return res.status(403).json({ success: false, message: 'Only the tax team, Finance Admin or a payments admin can change tax codes.' });
  try {
    const used = (await pool.query('SELECT COUNT(DISTINCT request_id)::int AS n FROM pay_request_lines WHERE vat_code = $1 OR wht_code = $1', [req.params.code])).rows[0].n;
    if (stillUsed(res, used, 'tax code')) return;
    const r = await pool.query('DELETE FROM pay_tax_codes WHERE code = $1 RETURNING code', [req.params.code]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Tax code not found' });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to delete the tax code'); }
});

router.get('/banks', async (req, res) => {
  try { res.json({ success: true, data: (await pool.query(`SELECT b.*, (SELECT COUNT(*)::int FROM pay_requests r WHERE r.bank_account_id = b.id AND r.status IN ('approved','partially_paid')) AS queued FROM pay_bank_accounts b ORDER BY b.is_active DESC, (b.currency = 'IDR') DESC, b.bank`)).rows }); }
  catch (err) { fail(res, err, 'Failed to load bank accounts'); }
});
router.post('/banks', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const b = req.body || {};
    if (!clean(b.bank, 120) || !clean(b.account_no, 80)) return res.status(400).json({ success: false, message: 'Bank and account number are required.' });
    const r = await pool.query(`INSERT INTO pay_bank_accounts (bank, account_no, currency, label, is_active, "updatedBy") VALUES ($1,$2,$3,$4,true,$5) RETURNING *`, [clean(b.bank, 120), clean(b.account_no, 80), (clean(b.currency, 3) || 'IDR').toUpperCase(), clean(b.label, 120), actorName(req)]);
    res.status(201).json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to create the bank account'); }
});
router.put('/banks/:id', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const b = req.body || {};
    const r = await pool.query(`UPDATE pay_bank_accounts SET bank = COALESCE($2, bank), account_no = COALESCE($3, account_no), currency = COALESCE($4, currency), label = $5, is_active = COALESCE($6, is_active), "updatedBy" = $7, "updatedAt" = NOW() WHERE id = $1 RETURNING *`,
      [req.params.id, clean(b.bank, 120), clean(b.account_no, 80), clean(b.currency, 3) ? clean(b.currency, 3).toUpperCase() : null, clean(b.label, 120), typeof b.is_active === 'boolean' ? b.is_active : null, actorName(req)]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Bank account not found' });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to update the bank account'); }
});
router.delete('/banks/:id', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const used = (await pool.query('SELECT (SELECT COUNT(*) FROM pay_requests WHERE bank_account_id = $1)::int + (SELECT COUNT(*) FROM pay_payments WHERE bank_account_id = $1)::int AS n', [req.params.id])).rows[0].n;
    if (stillUsed(res, used, 'account')) return;
    const r = await pool.query('DELETE FROM pay_bank_accounts WHERE id = $1 RETURNING id, bank, account_no', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Bank account not found' });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to delete the bank account'); }
});

const projectBudget = (v) => (v === '' || v == null || !(num(v) > 0) ? null : round2(num(v)));
const projectRow = (p) => ({ ...p, budget: p.budget == null ? null : num(p.budget) });
router.get('/projects', async (req, res) => {
  try {
    const rows = (await pool.query(`SELECT p.*, (SELECT COUNT(DISTINCT l.request_id)::int FROM pay_request_lines l WHERE l.project_code = p.code) AS request_count FROM pay_projects p ORDER BY p.is_active DESC, p.is_major DESC, p.code`)).rows;
    const spend = await projectSpend(pool, req.pay.settings.rates || {});
    res.json({ success: true, data: rows.map((p) => ({ ...projectRow(p), used_idr: (spend[p.code] || {}).idr || 0 })) });
  } catch (err) { fail(res, err, 'Failed to load projects'); }
});
router.post('/projects', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const b = req.body || {}; const code = tidyCode(b.code, 30, /[^A-Z0-9-]+/g);
    if (!code || !clean(b.name, 160)) return res.status(400).json({ success: false, message: 'Code and name are required.' });
    const dup = await pool.query('SELECT 1 FROM pay_projects WHERE code = $1', [code]);
    if (dup.rows.length) return res.status(409).json({ success: false, message: `Project ${code} already exists.` });
    const r = await pool.query(`INSERT INTO pay_projects (code, name, is_active, is_major, budget, note, "updatedBy") VALUES ($1,$2,true,$3,$4,$5,$6) RETURNING *`,
      [code, clean(b.name, 160), b.is_major === true, projectBudget(b.budget), clean(b.note, 500), actorName(req)]);
    res.status(201).json({ success: true, data: projectRow(r.rows[0]) });
  } catch (err) { fail(res, err, 'Failed to create the project'); }
});
router.put('/projects/:code', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const b = req.body || {};
    const vals = [req.params.code, actorName(req)]; const sets = ['"updatedBy" = $2', '"updatedAt" = NOW()'];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (clean(b.name, 160)) set('name', clean(b.name, 160));
    if (typeof b.is_active === 'boolean') set('is_active', b.is_active);
    if (typeof b.is_major === 'boolean') set('is_major', b.is_major);
    if ('budget' in b) set('budget', projectBudget(b.budget));
    if ('note' in b) set('note', clean(b.note, 500));
    const r = await pool.query(`UPDATE pay_projects SET ${sets.join(', ')} WHERE code = $1 RETURNING *`, vals);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Project not found' });
    res.json({ success: true, data: projectRow(r.rows[0]) });
  } catch (err) { fail(res, err, 'Failed to update the project'); }
});
router.delete('/projects/:code', async (req, res) => {
  if (!requireAdminOrWriter(req, res)) return;
  try {
    const used = (await pool.query('SELECT COUNT(DISTINCT request_id)::int AS n FROM pay_request_lines WHERE project_code = $1', [req.params.code])).rows[0].n;
    if (stillUsed(res, used, 'project')) return;
    const r = await pool.query('DELETE FROM pay_projects WHERE code = $1 RETURNING code', [req.params.code]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Project not found' });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to delete the project'); }
});

// ─── settings ───────────────────────────────────────────────────────────────
router.get('/settings', async (req, res) => {
  try {
    const [users, roles] = await Promise.all([
      pool.query(`SELECT u.id, u.name, u.email, COALESCE(r.name, u.role) AS role_name, COALESCE(r.key, LOWER(u.role)) AS role_key FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.is_active = true AND u.deleted_at IS NULL ORDER BY u.name`),
      pool.query('SELECT key, name FROM roles ORDER BY name'),
    ]);
    res.json({ success: true, data: { stages: req.pay.stages, settings: req.pay.settings, users: users.rows, roles: roles.rows, is_admin: isPayAdmin(req) } });
  } catch (err) { fail(res, err, 'Failed to load settings'); }
});
router.put('/settings', async (req, res) => {
  if (!isPayAdmin(req)) return res.status(403).json({ success: false, message: 'Only a payments admin can change these settings.' });
  const client = await pool.connect();
  try {
    const b = req.body || {};
    await client.query('BEGIN');
    if (Array.isArray(b.stages)) {
      const roleKeys = new Set((await client.query('SELECT key FROM roles')).rows.map((r) => r.key));
      const stages = b.stages.map((s, i) => ({ stage_no: i + 1, label: clean(s.label, 80), role_key: roleKeys.has(s.role_key) ? s.role_key : null, approver_user_ids: [...new Set((s.approver_user_ids || []).map(Number).filter(Boolean))] })).filter((s) => s.label);
      if (stages.length > 8) throw Object.assign(new Error('At most 8 approval stages.'), { expose: true });
      for (const s of stages) if (!s.role_key && !s.approver_user_ids.length) throw Object.assign(new Error(`Stage "${s.label}" needs a role or at least one named approver.`), { expose: true });
      const inFlight = await client.query(`SELECT COUNT(*)::int AS n FROM pay_requests WHERE status = 'pending' AND stage_no > $1`, [stages.length]);
      if (inFlight.rows[0].n > 0) throw Object.assign(new Error(`${inFlight.rows[0].n} request(s) are waiting at a stage you are removing. Approve or return them first.`), { expose: true });
      await client.query('DELETE FROM pay_approval_stages');
      for (const s of stages) await client.query(`INSERT INTO pay_approval_stages (stage_no, label, role_key, approver_user_ids, "updatedBy") VALUES ($1,$2,$3,$4::int[],$5)`, [s.stage_no, s.label, s.role_key, s.approver_user_ids, actorName(req)]);
    }
    if (b.settings && typeof b.settings === 'object') {
      const s = b.settings; const put = async (k, v) => client.query(`INSERT INTO pay_settings (key, value, "updatedBy") VALUES ($1,$2::jsonb,$3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedBy" = EXCLUDED."updatedBy", "updatedAt" = NOW()`, [k, JSON.stringify(v), actorName(req)]);
      if (typeof s.final_check === 'boolean') await put('final_check', s.final_check);
      for (const k of ['payer_role_keys', 'checker_role_keys']) if (Array.isArray(s[k])) await put(k, s[k].map(String).filter(Boolean));
      for (const k of ['payer_user_ids', 'checker_user_ids']) if (Array.isArray(s[k])) await put(k, [...new Set(s[k].map(Number).filter(Boolean))]);
      if (s.rates && typeof s.rates === 'object') await put('rates', Object.fromEntries(Object.entries(s.rates).filter(([k, v]) => /^[A-Z]{3}$/.test(k) && num(v) > 0).map(([k, v]) => [k, num(v)])));
      if (s.company && typeof s.company === 'object') await put('company', { name: clean(s.company.name, 160) || DEFAULT_SETTINGS.company.name, city: clean(s.company.city, 160) || '' });
      if (Array.isArray(s.currencies)) await put('currencies', [...new Set(['IDR', ...s.currencies.map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c))])]);
    }
    await client.query('COMMIT');
    res.json({ success: true, data: { stages: await loadStages(), settings: await loadSettings() } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.expose) return res.status(400).json({ success: false, message: err.message });
    fail(res, err, 'Failed to save settings');
  } finally { client.release(); }
});

// Errors thrown inside transition() apply() with `expose` become 400s with their message.
router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.expose) return res.status(400).json({ success: false, message: err.message });
  fail(res, err, 'Unexpected error');
});

router._internal = { decorate, loadRequest, transition };
module.exports = router;
