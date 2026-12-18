'use strict';
/**
 * Packing Material — documents, approval, stock, batches, opname and reports.
 * Engine: services/pmStock.js · tables: scripts/create-packing-docs.js · mail: services/pmMail.js.
 *
 * Who does what (client sign-off 11 Dec 2026):
 *   - Production Admin (Packing Material write): enters every document except Stock IN, the
 *     opening balance, stock opname, item master and minimum-stock change requests.
 *   - Approver(s) (Settings → approvers; SCM — Eldo, optionally Bu Lina): approve / reject every
 *     document and minimum-stock change, cancel posted documents, close periods. Nobody approves
 *     their own document. With no approver configured, Packing Material delete access approves.
 *   - Warehouse: LPB in Procurement creates Stock IN automatically (no approval).
 */
const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { authenticateToken } = require('../middleware/auth');
const { hasPermission } = require('../middleware/permissions');
const S = require('../services/pmStock');
const M = require('../services/pmMail');
const { maybeAutoDraftPb } = require('../services/autoDraftPb');

const { num, round2, httpErr } = S;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const parseDay = (v) => { const s = String(v || '').slice(0, 10); return DAY_RE.test(s) && !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime()) ? s : null; };
const todayStr = () => S.isoDay(new Date());
const addDays = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const actorName = (req) => (req.user && (req.user.name || req.user.employeeId)) || 'Unknown';
const str = (v, max = 200) => { const s = String(v == null ? '' : v).trim(); return s ? s.slice(0, max) : null; };

function fail(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ success: false, message: err.message, problems: err.problems });
  console.error(`[packing] ${fallback}:`, err && err.message);
  return res.status(500).json({ success: false, message: fallback });
}

// ─── access ──────────────────────────────────────────────────────────────────
function roleKey(req) { return String((req.user && req.user.roleKey) || '').toLowerCase(); }
function isAdmin(req) { return ['super_admin', 'admin'].includes(roleKey(req)); }
async function approverIds(db) {
  const v = await S.getSetting(db, 'approver_user_ids', []);
  return Array.isArray(v) ? v.map(Number).filter(Boolean) : [];
}
/** Users who approve: the configured list, or (none configured) everyone with Packing Material delete. */
async function approverUsers(db) {
  const ids = await approverIds(db);
  if (ids.length) {
    const r = await db.query('SELECT id, name, email, language FROM users WHERE id = ANY($1) AND is_active = true AND deleted_at IS NULL ORDER BY name', [ids]);
    return r.rows;
  }
  const r = await db.query(
    `SELECT u.id, u.name, u.email, u.language FROM users u JOIN roles r ON r.id = u.role_id JOIN role_permissions rp ON rp.role_id = r.id
     WHERE rp.module_key = 'parts' AND rp.can_delete = true AND u.is_active = true AND u.deleted_at IS NULL AND r.key <> 'super_admin' ORDER BY u.name`);
  return r.rows;
}
router.use(authenticateToken, async (req, res, next) => {
  try {
    const ids = await approverIds(pool);
    const approver = roleKey(req) === 'super_admin' || ids.includes(Number(req.user.id)) || (!ids.length && hasPermission(req.user, 'parts', 'delete'));
    req.pm = { read: hasPermission(req.user, 'parts', 'read') || approver, write: hasPermission(req.user, 'parts', 'write'), approver, admin: isAdmin(req) };
    if (!req.pm.read) return res.status(403).json({ success: false, message: 'Your role is not allowed to view Packing Material.' });
    return next();
  } catch (err) { return fail(res, err, 'Access check failed'); }
});
const needWrite = (req, res, next) => (req.pm.write ? next() : res.status(403).json({ success: false, message: 'Only the Production Admin (Packing Material write access) can do this.' }));
const needApprover = (req, res, next) => (req.pm.approver ? next() : res.status(403).json({ success: false, message: 'Only the Packing Material approver (SCM) can do this.' }));

router.param('id', (req, res, next, id) => (/^\d+$/.test(String(id)) ? next() : res.status(404).json({ success: false, message: 'Not found' })));

// ─── shared selects ──────────────────────────────────────────────────────────
const DOC_COLS = `d.id, d.doc_no, d.doc_type, d.doc_date::text AS doc_date, d.status, d.machine, d.ref_no, d.partner, d.sale_kind, d.invoice_no,
  d.shipment_ref, d.container, d.damage_kind, d.cause, d.use_purpose, d.adj_reason, d.evidence, d.ref_doc, d.note, d.receipt_id, d.count_id,
  d.created_by, d.created_by_id, d.created_at, d.updated_at, d.submitted_at, d.posted_at, d.decided_by, d.decided_by_id, d.decided_at,
  d.decided_via, d.decision_note, d.cancelled_by, d.cancelled_at, d.cancel_reason, d.print_count`;
const LINE_COLS = `l.id, l.doc_id, l.line_no, l.item_id, l.loc, l.purpose, l.dir, l.qty, l.machine, l.batch_date::text AS batch_date, l.alloc_mode, l.manual_alloc, l.receipt_item_id, l.note,
  i.code, i.description, i.uom, i.category, i.is_waste_container`;

function shapeLine(l) { return { ...l, qty: num(l.qty) }; }

async function loadDoc(db, id) {
  const d = await db.query(`SELECT ${DOC_COLS} FROM pm_docs d WHERE d.id = $1`, [id]);
  if (!d.rows.length) return null;
  const lines = await db.query(`SELECT ${LINE_COLS} FROM pm_doc_lines l JOIN pm_item i ON i.id = l.item_id WHERE l.doc_id = $1 ORDER BY l.line_no, l.id`, [id]);
  const bags = await db.query('SELECT bag_no FROM pm_doc_bags WHERE doc_id = $1 ORDER BY id', [id]);
  return { ...d.rows[0], lines: lines.rows.map(shapeLine), bags: bags.rows.map((b) => b.bag_no), bag_count: bags.rows.length };
}

async function docDetail(db, req, id) {
  const doc = await loadDoc(db, id);
  if (!doc) return null;
  // Batches this document used / opened, per line.
  const uses = await db.query(
    `SELECT u.line_id, u.qty, b.id AS batch_id, b.batch_date::text AS batch_date, b.machine, b.purpose, d.doc_no AS batch_doc
     FROM pm_batch_use u JOIN pm_batches b ON b.id = u.batch_id JOIN pm_docs d ON d.id = b.doc_id WHERE u.doc_id = $1 ORDER BY b.batch_date, b.id`, [id]);
  const opened = await db.query(
    `SELECT b.line_id, b.id AS batch_id, b.batch_date::text AS batch_date, b.machine, b.purpose, b.qty_in,
            b.qty_in - COALESCE((SELECT SUM(x.qty) FROM pm_batch_use x WHERE x.batch_id = b.id), 0) AS remaining
     FROM pm_batches b WHERE b.doc_id = $1 ORDER BY b.id`, [id]);
  for (const l of doc.lines) {
    l.used_batches = uses.rows.filter((u) => u.line_id === l.id).map((u) => ({ ...u, qty: num(u.qty), age_days: daysBetween(u.batch_date, doc.doc_date) }));
    l.opened_batches = opened.rows.filter((b) => b.line_id === l.id).map((b) => ({ ...b, qty_in: num(b.qty_in), remaining: num(b.remaining) }));
  }
  const events = await db.query('SELECT id, at, actor, action, detail, via FROM pm_audit WHERE doc_id = $1 OR (doc_id IS NULL AND ref = $2) ORDER BY id', [id, doc.doc_no]);
  doc.events = events.rows;
  // Current balances of every place this document touches (for the form and the approver).
  const places = new Map();
  for (const l of doc.lines) for (const e of S.lineEffects(doc, l)) places.set(`${l.item_id}|${e.loc}|${e.purpose}`, { item_id: l.item_id, loc: e.loc, purpose: e.purpose });
  doc.balances = [];
  for (const p of places.values()) doc.balances.push({ ...p, qty: await S.balance(db, p.item_id, p.loc, p.purpose) });
  if (doc.status === 'pending') doc.problems = (await S.stockProblems(db, doc, doc.lines)).map((p) => p.message);
  doc.can = permissionsFor(req, doc);
  if (doc.receipt_id) {
    const g = await db.query('SELECT grn_no, voided FROM proc_receipts WHERE id = $1', [doc.receipt_id]);
    doc.receipt = g.rows[0] || null;
  }
  return doc;
}

function daysBetween(a, b) {
  if (!a || !b) return null;
  return Math.round((new Date(`${String(b).slice(0, 10)}T00:00:00Z`) - new Date(`${String(a).slice(0, 10)}T00:00:00Z`)) / 864e5);
}

function permissionsFor(req, doc) {
  const mine = Number(doc.created_by_id) === Number(req.user.id);
  const owner = mine || req.pm.admin;
  const sod = !mine || roleKey(req) === 'super_admin';
  const manual = S.TYPES[doc.doc_type] && (S.TYPES[doc.doc_type].entry || doc.doc_type === 'OPENING');
  return {
    edit: !!manual && req.pm.write && owner && ['draft', 'rejected'].includes(doc.status),
    submit: !!manual && req.pm.write && owner && ['draft', 'rejected'].includes(doc.status),
    withdraw: req.pm.write && owner && doc.status === 'pending',
    delete: req.pm.write && owner && ['draft', 'rejected'].includes(doc.status),
    approve: req.pm.approver && sod && doc.status === 'pending',
    reject: req.pm.approver && sod && doc.status === 'pending',
    cancel: req.pm.approver && doc.status === 'posted' && doc.doc_type !== 'RECEIVE',
    self_blocked: req.pm.approver && !sod && doc.status === 'pending',
  };
}

// ─── validation ──────────────────────────────────────────────────────────────
/** Normalises the request body into { header, lines, bags }. Item rows are looked up. */
async function readBody(db, b, type) {
  const header = {
    doc_type: type,
    doc_date: parseDay(b.doc_date),
    machine: str(b.machine, 40),
    ref_no: str(b.ref_no, 80),
    partner: str(b.partner, 160),
    sale_kind: S.SALE_KINDS.includes(b.sale_kind) ? b.sale_kind : null,
    invoice_no: str(b.invoice_no, 80),
    shipment_ref: str(b.shipment_ref, 80),
    container: str(b.container, 240),
    damage_kind: S.DAMAGE_KINDS.includes(b.damage_kind) ? b.damage_kind : null,
    cause: str(b.cause, 160),
    use_purpose: str(b.use_purpose, 160),
    adj_reason: S.ADJ_REASONS[b.adj_reason] ? b.adj_reason : null,
    evidence: str(b.evidence, 80),
    ref_doc: b.ref_doc ? String(b.ref_doc).trim().toUpperCase().slice(0, 30) : null,
    note: str(b.note, 2000),
  };
  const rawLines = Array.isArray(b.lines) ? b.lines : [];
  const ids = [...new Set(rawLines.map((l) => Number(l.item_id)).filter(Boolean))];
  const items = ids.length ? (await db.query('SELECT id, code, description, uom, category, is_active, is_waste_container, default_purpose FROM pm_item WHERE id = ANY($1)', [ids])).rows : [];
  const byId = new Map(items.map((i) => [i.id, i]));
  const lines = rawLines.filter((l) => l && (l.item_id || num(l.qty))).map((l, i) => {
    const it = byId.get(Number(l.item_id));
    return {
      line_no: i + 1,
      item_id: it ? it.id : null,
      code: it ? it.code : null, description: it ? it.description : null, uom: it ? it.uom : null, category: it ? it.category : null,
      is_active: it ? it.is_active : false, is_waste_container: it ? it.is_waste_container : false,
      loc: l.loc === 'P' ? 'P' : 'G',
      purpose: l.purpose === 'U' ? 'U' : 'S',
      dir: l.dir === 'IN' || l.dir === 'OUT' ? l.dir : null,
      qty: round2(num(l.qty)),
      machine: S.MACHINES.includes(l.machine) ? l.machine : null,
      batch_date: parseDay(l.batch_date),
      alloc_mode: S.ALLOC_MODES.includes(l.alloc_mode) ? l.alloc_mode : 'FIFO',
      manual_alloc: Array.isArray(l.manual_alloc) ? l.manual_alloc.map((a) => ({ batch_id: Number(a.batch_id), qty: round2(num(a.qty)) })).filter((a) => a.batch_id && a.qty > 0) : null,
      note: str(l.note, 300),
    };
  });
  // Fixed places per type.
  for (const l of lines) {
    if (type === 'TO_PROD') l.loc = 'G';
    if (type === 'RETURN_WH') l.loc = 'P';
    if (type !== 'ADJ') l.dir = null;
    if (!(type === 'OPENING' || type === 'ADJ')) l.batch_date = null;
  }
  const bags = type === 'SOLD' && Array.isArray(b.bags) ? b.bags.map((x) => String(x || '').trim().toUpperCase().slice(0, 120)).filter(Boolean) : [];
  return { header, lines, bags };
}

/**
 * Returns { errors: [..], fieldErrors: {field: msg}, lineErrors: {line_no: [..]} } for a
 * document about to be submitted. `stock` also checks the outflows against current balances.
 */
async function validate(db, { header, lines, bags }, { docId = null, stock = true } = {}) {
  const errors = [];
  const fieldErrors = {};
  const lineErrors = {};
  const lineErr = (n, m) => { (lineErrors[n] = lineErrors[n] || []).push(m); };
  const t = header.doc_type;
  const cutoff = await S.cutoffDate(db);
  const today = todayStr();
  if (!header.doc_date) fieldErrors.doc_date = 'Date is required.';
  else if (header.doc_date > today) fieldErrors.doc_date = 'The date cannot be in the future.';
  else if (t === 'OPENING' && header.doc_date !== cutoff) fieldErrors.doc_date = `The opening balance is dated the cut-off day (${cutoff}).`;
  else if (t !== 'OPENING' && header.doc_date <= cutoff) fieldErrors.doc_date = `Documents start after the cut-off (${cutoff}). Earlier stock is in the opening balance.`;
  else if (await S.isPeriodClosed(db, header.doc_date)) fieldErrors.doc_date = `Period ${header.doc_date.slice(0, 7)} is closed.`;
  const need = (k, msg) => { if (!header[k]) fieldErrors[k] = msg || 'Required.'; };
  if (t === 'TO_PROD') { if (!S.MACHINES.includes(header.machine)) fieldErrors.machine = 'Pick the production line.'; }
  if (t === 'SOLD') { need('invoice_no', 'Invoice number is required.'); need('partner', 'Customer is required.'); }
  if (t === 'RETURN_WH') { if (!S.MACHINES.includes(header.machine)) fieldErrors.machine = 'Pick the production line.'; need('note', 'Say why it is returned.'); }
  if (t === 'RECLASS') need('note', 'Say why the purpose changes.');
  if (t === 'PROD_USE') { if (!S.MACHINES.includes(header.machine)) fieldErrors.machine = 'Pick the production line.'; need('use_purpose', 'Pick what it was used for.'); }
  if (t === 'DAMAGE') { need('damage_kind', 'Pick the kind.'); need('cause', 'Pick the cause.'); need('note', 'Describe what happened.'); }
  if (t === 'ADJ') {
    need('adj_reason', 'Pick the reason.');
    const r = S.ADJ_REASONS[header.adj_reason];
    if (r && r.needs === 'evidence') need('evidence', 'Enter the count / minutes (BA) number.');
    if (r && r.needs === 'refDoc') {
      const x = header.ref_doc ? await db.query('SELECT 1 FROM pm_docs WHERE doc_no = $1', [header.ref_doc]) : { rows: [] };
      if (!x.rows.length) fieldErrors.ref_doc = 'Enter the number of the document that was wrong.';
    }
    if (!header.note || header.note.length < 20) fieldErrors.note = 'Explain the adjustment (at least 20 characters).';
  }
  if (!lines.length) errors.push('Add at least one line.');
  for (const l of lines) {
    if (!l.item_id) { lineErr(l.line_no, 'Pick an item.'); continue; }
    if (!l.is_active) lineErr(l.line_no, `${l.code} is inactive.`);
    if (!(l.qty > 0)) lineErr(l.line_no, 'Quantity must be more than 0.');
    if (t === 'ADJ' && !l.dir) lineErr(l.line_no, 'Pick IN or OUT.');
    if (t === 'OPENING' && l.loc === 'P' && !l.batch_date) lineErr(l.line_no, 'Production stock needs the date the batch entered production.');
    if (l.batch_date && l.batch_date > (t === 'OPENING' ? cutoff : (header.doc_date || today))) lineErr(l.line_no, 'The batch date cannot be after the document date.');
    if (l.is_waste_container && t !== 'OPENING' && t !== 'ADJ' && t !== 'PROD_USE' && t !== 'DAMAGE' && t !== 'RECLASS') lineErr(l.line_no, `${l.code} is the waste-container item; use it only on scrap, consumption, adjustment or the opening.`);
  }
  if (t === 'DAMAGE' && header.damage_kind === 'WASTE_CONTAINER' && !(await S.wasteItem(db))) errors.push('No waste-container item is set up in the item master.');
  if (t === 'SOLD') {
    const jbFromProd = lines.some((l) => l.loc === 'P' && String(l.category || '').toLowerCase() === 'jumbo bag');
    if (jbFromProd && !bags.length) fieldErrors.bags = 'Jumbo bags leave with their bag numbers. Pick the shipment or paste the bag numbers.';
    const seen = new Set(); const dupSelf = new Set();
    for (const bg of bags) { if (seen.has(bg)) dupSelf.add(bg); seen.add(bg); }
    if (dupSelf.size) errors.push(`Bag number(s) entered twice: ${[...dupSelf].slice(0, 8).join(', ')}.`);
    if (bags.length) {
      const taken = await db.query(
        `SELECT b.bag_no, d.doc_no, d.invoice_no, d.doc_date::text AS doc_date FROM pm_doc_bags b JOIN pm_docs d ON d.id = b.doc_id
         WHERE b.active AND b.bag_no = ANY($1) AND ($2::int IS NULL OR b.doc_id <> $2) ORDER BY b.bag_no LIMIT 20`, [bags, docId]);
      for (const x of taken.rows) errors.push(`Bag ${x.bag_no} is already on invoice ${x.invoice_no || '—'} (${x.doc_no}, ${x.doc_date}).`);
    }
  }
  if (stock && t !== 'OPENING' && lines.length && !Object.keys(lineErrors).length) {
    const probs = await S.stockProblems(db, header, lines);
    for (const p of probs) errors.push(p.message);
  }
  return { errors, fieldErrors, lineErrors, ok: !errors.length && !Object.keys(fieldErrors).length && !Object.keys(lineErrors).length };
}
function firstProblem(v) {
  return v.errors[0] || Object.values(v.fieldErrors)[0] || (Object.entries(v.lineErrors)[0] ? `Line ${Object.entries(v.lineErrors)[0][0]}: ${Object.entries(v.lineErrors)[0][1][0]}` : 'Check the document.');
}

async function writeLinesAndBags(db, docId, { lines, bags }, active) {
  await db.query('DELETE FROM pm_doc_lines WHERE doc_id = $1', [docId]);
  for (const l of lines) {
    if (!l.item_id) continue;
    await db.query(
      `INSERT INTO pm_doc_lines (doc_id, line_no, item_id, loc, purpose, dir, qty, machine, batch_date, alloc_mode, manual_alloc, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [docId, l.line_no, l.item_id, l.loc, l.purpose, l.dir, l.qty, l.machine, l.batch_date, l.alloc_mode, l.manual_alloc ? JSON.stringify(l.manual_alloc) : null, l.note]);
  }
  await db.query('DELETE FROM pm_doc_bags WHERE doc_id = $1', [docId]);
  for (const bg of [...new Set(bags || [])]) await db.query('INSERT INTO pm_doc_bags (doc_id, bag_no, active) VALUES ($1,$2,$3)', [docId, bg, active]);
}
const HEADER_FIELDS = ['doc_date', 'machine', 'ref_no', 'partner', 'sale_kind', 'invoice_no', 'shipment_ref', 'container', 'damage_kind', 'cause', 'use_purpose', 'adj_reason', 'evidence', 'ref_doc', 'note'];

// ─── mail helpers (never throw) ──────────────────────────────────────────────
async function mailApprovers(docId, excludeUserId) {
  if (!M.mailEnabled()) return;
  try {
    const cfg = await S.getSetting(pool, 'mail', { on_submit: true });
    if (cfg && cfg.on_submit === false) return;
    const doc = await loadDoc(pool, docId);
    const sent = [];
    for (const u of await approverUsers(pool)) {
      if (!u.email || Number(u.id) === Number(excludeUserId)) continue;
      const r = await M.sendDocApproval({ doc, user: u });
      if (r.ok) sent.push(u.email);
    }
    if (sent.length) await S.audit(pool, { actor: 'System', action: 'EMAIL', ref: doc.doc_no, docId: doc.id, detail: `Approval request sent to ${sent.join(', ')}` });
  } catch (err) { console.error('[packing] approval mail failed:', err.message); }
}
async function mailResult(docId, decision, actor, reason) {
  if (!M.mailEnabled()) return;
  try {
    const cfg = await S.getSetting(pool, 'mail', { on_result: true });
    if (cfg && cfg.on_result === false) return;
    const doc = await loadDoc(pool, docId);
    if (!doc.created_by_id) return;
    const u = (await pool.query('SELECT id, name, email, language FROM users WHERE id = $1 AND is_active = true', [doc.created_by_id])).rows[0];
    if (!u || !u.email) return;
    const r = await M.sendResult({ row: doc, user: u, decision, actor, reason });
    if (r.ok) await S.audit(pool, { actor: 'System', action: 'EMAIL', ref: doc.doc_no, docId: doc.id, detail: `Result (${decision === 'approve' ? 'approved' : 'rejected'}) sent to ${u.email}` });
  } catch (err) { console.error('[packing] result mail failed:', err.message); }
}

/** After a posting: warehouse stock at or below the minimum → draft PB (never blocks). */
async function lowStockDrafts(client, req, doc) {
  const out = [];
  try {
    const ids = [...new Set(doc.lines.filter((l) => S.lineEffects(doc, l).some((e) => e.loc === 'G' && e.delta < 0)).map((l) => l.item_id))];
    for (const id of ids) {
      const it = (await client.query(`SELECT p.id, p.code, p.description, p.uom, p.reorder_level, ${S.warehouseStockSql('p')} AS wh FROM pm_item p WHERE p.id = $1`, [id])).rows[0];
      if (!it || !(num(it.reorder_level) > 0)) continue;
      await client.query('SAVEPOINT pm_auto_pb');
      try {
        const pb = await maybeAutoDraftPb(client, req, { source: 'part', source_id: it.id, code: it.code, description: it.description, unit: it.uom, stock: num(it.wh), min: num(it.reorder_level), category: 'Packaging' }, doc.doc_no);
        await client.query('RELEASE SAVEPOINT pm_auto_pb');
        if (pb) out.push(pb.pr_no);
      } catch (e) { await client.query('ROLLBACK TO SAVEPOINT pm_auto_pb'); console.error('[packing] auto PB skipped:', e.message); }
    }
  } catch (err) { console.error('[packing] low stock check failed:', err.message); }
  return out;
}

// ─── me / meta ───────────────────────────────────────────────────────────────
router.get('/me', async (req, res) => {
  try {
    const approvers = await approverUsers(pool);
    const opening = await pool.query(`SELECT id, doc_no, status FROM pm_docs WHERE doc_type = 'OPENING' AND status NOT IN ('cancelled') ORDER BY id DESC LIMIT 1`);
    res.json({ success: true, data: {
      user_id: req.user.id, name: req.user.name,
      can_write: req.pm.write, is_approver: req.pm.approver, is_admin: req.pm.admin,
      approvers: approvers.map((u) => ({ id: u.id, name: u.name, email: u.email })), approvers_configured: (await approverIds(pool)).length > 0,
      cutoff_date: await S.cutoffDate(pool), mail_enabled: M.mailEnabled(),
      opening: opening.rows[0] || null,
    } });
  } catch (err) { fail(res, err, 'Failed to load your access'); }
});

router.get('/meta', async (req, res) => {
  try {
    const items = await pool.query(`SELECT p.id, p.code, p.description, p.category, p.uom, p.size_spec, p.variant, p.reorder_level AS min_stock, p.default_purpose, p.is_waste_container, p.is_active
                                    FROM pm_item p ORDER BY p.category NULLS LAST, p.code`);
    const cats = await pool.query('SELECT id, name, sort_order, is_active FROM pm_category ORDER BY sort_order, name');
    res.json({ success: true, data: {
      items: items.rows.map((i) => ({ ...i, min_stock: num(i.min_stock) })),
      categories: cats.rows, machines: S.MACHINES, types: S.TYPES, damage_kinds: S.DAMAGE_KINDS, adj_reasons: Object.keys(S.ADJ_REASONS),
      adj_needs: Object.fromEntries(Object.entries(S.ADJ_REASONS).map(([k, v]) => [k, v.needs])), sale_kinds: S.SALE_KINDS, series: S.SERIES,
      cutoff_date: await S.cutoffDate(pool),
    } });
  } catch (err) { fail(res, err, 'Failed to load the item list'); }
});

// ─── overview ────────────────────────────────────────────────────────────────
router.get('/summary', async (req, res) => {
  try {
    const counts = await pool.query(`SELECT status, COUNT(*)::int AS n FROM pm_docs GROUP BY status`);
    const by = Object.fromEntries(counts.rows.map((r) => [r.status, r.n]));
    const mine = await pool.query(`SELECT COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts, COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected FROM pm_docs WHERE created_by_id = $1`, [req.user.id]);
    const minPending = await pool.query(`SELECT COUNT(*)::int AS n FROM pm_min_requests WHERE status = 'pending'`);
    const stock = await stockRows(pool);
    const low = stock.filter((s) => s.low);
    const month = todayStr().slice(0, 7);
    const flow = await pool.query(
      `SELECT series, SUM(delta) AS qty, COUNT(DISTINCT doc_id)::int AS docs FROM pm_moves WHERE to_char(move_date, 'YYYY-MM') = $1 GROUP BY series`, [month]);
    const aging = await pool.query(
      `WITH b AS (
         SELECT b.id, b.batch_date, b.qty_in - COALESCE((SELECT SUM(u.qty) FROM pm_batch_use u WHERE u.batch_id = b.id), 0) AS rem
         FROM pm_batches b)
       SELECT CASE WHEN CURRENT_DATE - batch_date <= 7 THEN '0-7' WHEN CURRENT_DATE - batch_date <= 30 THEN '8-30' WHEN CURRENT_DATE - batch_date <= 60 THEN '31-60' ELSE '60+' END AS bucket,
              SUM(rem) AS qty, COUNT(*)::int AS batches
       FROM b WHERE rem > 0 GROUP BY 1`);
    const recent = await pool.query(`SELECT ${DOC_COLS}, (SELECT COUNT(*) FROM pm_doc_lines x WHERE x.doc_id = d.id)::int AS line_count, (SELECT SUM(qty) FROM pm_doc_lines x WHERE x.doc_id = d.id) AS total_qty
                                     FROM pm_docs d ORDER BY COALESCE(d.submitted_at, d.created_at) DESC LIMIT 12`);
    const waiting = await pool.query(`SELECT ${DOC_COLS}, (SELECT COUNT(*) FROM pm_doc_lines x WHERE x.doc_id = d.id)::int AS line_count, (SELECT SUM(qty) FROM pm_doc_lines x WHERE x.doc_id = d.id) AS total_qty
                                      FROM pm_docs d WHERE d.status = 'pending' ORDER BY d.submitted_at LIMIT 20`);
    const totals = stock.reduce((a, s) => { a.GS += s.GS; a.GU += s.GU; a.PS += s.PS; a.PU += s.PU; return a; }, { GS: 0, GU: 0, PS: 0, PU: 0 });
    res.json({ success: true, data: {
      pending: by.pending || 0, posted: by.posted || 0, drafts_mine: mine.rows[0].drafts, rejected_mine: mine.rows[0].rejected,
      min_pending: minPending.rows[0].n, low_stock: low.slice(0, 12), low_count: low.length,
      month, flow: flow.rows.map((r) => ({ series: r.series, qty: num(r.qty), docs: r.docs })),
      aging: aging.rows.map((r) => ({ bucket: r.bucket, qty: num(r.qty), batches: r.batches })),
      recent: recent.rows.map((d) => ({ ...d, total_qty: num(d.total_qty) })),
      waiting: waiting.rows.map((d) => ({ ...d, total_qty: num(d.total_qty) })),
      totals,
    } });
  } catch (err) { fail(res, err, 'Failed to load the overview'); }
});

// ─── documents ───────────────────────────────────────────────────────────────
router.get('/docs', async (req, res) => {
  try {
    const where = []; const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('$?', `$${params.length}`)); };
    if (req.query.type && S.TYPES[req.query.type]) add('d.doc_type = $?', req.query.type);
    const st = String(req.query.status || '');
    if (st === 'open') where.push(`d.status IN ('draft','pending','rejected')`);
    else if (['draft', 'pending', 'posted', 'rejected', 'cancelled'].includes(st)) add('d.status = $?', st);
    if (parseDay(req.query.from)) add('d.doc_date >= $?', parseDay(req.query.from));
    if (parseDay(req.query.to)) add('d.doc_date <= $?', parseDay(req.query.to));
    if (req.query.mine === '1') add('d.created_by_id = $?', req.user.id);
    if (req.query.item_id) add('EXISTS (SELECT 1 FROM pm_doc_lines x WHERE x.doc_id = d.id AND x.item_id = $?)', Number(req.query.item_id));
    const q = String(req.query.search || '').trim();
    if (q) {
      params.push(`%${q}%`);
      const p = `$${params.length}`;
      where.push(`(d.doc_no ILIKE ${p} OR d.ref_no ILIKE ${p} OR d.partner ILIKE ${p} OR d.invoice_no ILIKE ${p} OR d.shipment_ref ILIKE ${p} OR d.note ILIKE ${p} OR d.created_by ILIKE ${p}
        OR EXISTS (SELECT 1 FROM pm_doc_lines x JOIN pm_item i ON i.id = x.item_id WHERE x.doc_id = d.id AND (i.code ILIKE ${p} OR i.description ILIKE ${p}))
        OR EXISTS (SELECT 1 FROM pm_doc_bags g WHERE g.doc_id = d.id AND g.bag_no ILIKE ${p}))`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 500);
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM pm_docs d ${whereSql}`, params);
    params.push(limit, (page - 1) * limit);
    const r = await pool.query(
      `SELECT ${DOC_COLS},
         (SELECT COUNT(*) FROM pm_doc_lines x WHERE x.doc_id = d.id)::int AS line_count,
         (SELECT SUM(x.qty) FROM pm_doc_lines x WHERE x.doc_id = d.id) AS total_qty,
         (SELECT string_agg(DISTINCT i.code, ', ') FROM pm_doc_lines x JOIN pm_item i ON i.id = x.item_id WHERE x.doc_id = d.id) AS item_codes,
         (SELECT COUNT(*) FROM pm_doc_bags g WHERE g.doc_id = d.id)::int AS bag_count
       FROM pm_docs d ${whereSql}
       ORDER BY d.doc_date DESC, d.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    res.json({ success: true, data: r.rows.map((d) => ({ ...d, total_qty: num(d.total_qty) })), total: total.rows[0].n, page, limit });
  } catch (err) { fail(res, err, 'Failed to load documents'); }
});

router.get('/docs/:id', async (req, res) => {
  try {
    const d = await docDetail(pool, req, req.params.id);
    if (!d) return res.status(404).json({ success: false, message: 'Document not found' });
    res.json({ success: true, data: d });
  } catch (err) { fail(res, err, 'Failed to load the document'); }
});

// Dry run: errors + balances for the form, nothing saved.
router.post('/docs/check', needWrite, async (req, res) => {
  try {
    const type = req.body && req.body.doc_type;
    if (!S.TYPES[type]) return res.status(400).json({ success: false, message: 'Unknown document type' });
    const parsed = await readBody(pool, req.body, type);
    const v = await validate(pool, parsed, { docId: req.body.id ? Number(req.body.id) : null });
    const balances = [];
    const seen = new Set();
    for (const l of parsed.lines) {
      if (!l.item_id) continue;
      for (const e of S.lineEffects(parsed.header, l)) {
        const k = `${l.item_id}|${e.loc}|${e.purpose}`;
        if (seen.has(k)) continue; seen.add(k);
        balances.push({ item_id: l.item_id, loc: e.loc, purpose: e.purpose, qty: await S.balance(pool, l.item_id, e.loc, e.purpose) });
      }
    }
    res.json({ success: true, data: { ...v, balances } });
  } catch (err) { fail(res, err, 'Check failed'); }
});

router.post('/docs', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    const type = req.body && req.body.doc_type;
    if (!S.TYPES[type] || !S.TYPES[type].entry) return res.status(400).json({ success: false, message: type === 'RECEIVE' ? 'Stock IN comes from the LPB only.' : 'Pick a document type.' });
    const parsed = await readBody(client, req.body, type);
    if (!parsed.header.doc_date) return res.status(400).json({ success: false, message: 'Date is required.' });
    const submit = req.body.submit === true;
    if (submit) {
      const v = await validate(client, parsed);
      if (!v.ok) return res.status(400).json({ success: false, message: firstProblem(v), validation: v });
    }
    await client.query('BEGIN');
    await client.query('LOCK TABLE pm_docs IN SHARE ROW EXCLUSIVE MODE');
    const docNo = await S.nextNo(client, 'pm_docs', 'doc_no', S.TYPES[type].prefix, parsed.header.doc_date);
    const h = parsed.header;
    const ins = await client.query(
      `INSERT INTO pm_docs (doc_no, doc_type, doc_date, status, machine, ref_no, partner, sale_kind, invoice_no, shipment_ref, container, damage_kind, cause, use_purpose, adj_reason, evidence, ref_doc, note, count_id, created_by, created_by_id, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
      [docNo, type, h.doc_date, submit ? 'pending' : 'draft', h.machine, h.ref_no, h.partner, h.sale_kind, h.invoice_no, h.shipment_ref, h.container, h.damage_kind, h.cause, h.use_purpose, h.adj_reason, h.evidence, h.ref_doc, h.note,
        req.body.count_id ? Number(req.body.count_id) : null, actorName(req), req.user.id, submit ? new Date() : null]);
    const id = ins.rows[0].id;
    await writeLinesAndBags(client, id, parsed, true);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'CREATE', ref: docNo, docId: id, detail: `${S.TYPES[type].label} · ${parsed.lines.length} line(s)${parsed.bags.length ? ` · ${parsed.bags.length} bag(s)` : ''}` });
    if (submit) await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'SUBMIT', ref: docNo, docId: id, detail: 'Submitted for approval' });
    await client.query('COMMIT');
    if (submit) mailApprovers(id, req.user.id);
    res.status(201).json({ success: true, data: await docDetail(pool, req, id) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'A bag number on this delivery is already on another invoice.' });
    fail(res, err, 'Failed to save the document');
  } finally { client.release(); }
});

async function lockDoc(client, id) {
  const r = await client.query('SELECT * FROM pm_docs WHERE id = $1 FOR UPDATE', [id]);
  return r.rows[0] || null;
}

router.put('/docs/:id', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await lockDoc(client, req.params.id);
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Document not found' }); }
    const can = permissionsFor(req, cur);
    if (!can.edit) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: cur.status === 'pending' ? 'Withdraw the document first to edit it.' : 'This document can no longer be edited.' }); }
    const parsed = await readBody(client, req.body, cur.doc_type);
    if (!parsed.header.doc_date) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'Date is required.' }); }
    const submit = req.body.submit === true;
    if (submit) {
      const v = await validate(client, parsed, { docId: cur.id });
      if (!v.ok) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: firstProblem(v), validation: v }); }
    }
    const h = parsed.header;
    await client.query(
      `UPDATE pm_docs SET ${HEADER_FIELDS.map((f, i) => `${f} = $${i + 2}`).join(', ')}, status = $${HEADER_FIELDS.length + 2}, submitted_at = $${HEADER_FIELDS.length + 3}, updated_at = NOW() WHERE id = $1`,
      [cur.id, ...HEADER_FIELDS.map((f) => h[f]), submit ? 'pending' : (cur.status === 'rejected' ? 'rejected' : 'draft'), submit ? new Date() : cur.submitted_at]);
    await writeLinesAndBags(client, cur.id, parsed, true);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'UPDATE', ref: cur.doc_no, docId: cur.id, detail: `${parsed.lines.length} line(s)${parsed.bags.length ? ` · ${parsed.bags.length} bag(s)` : ''}` });
    if (submit) await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'SUBMIT', ref: cur.doc_no, docId: cur.id, detail: cur.status === 'rejected' ? 'Resubmitted after rejection' : 'Submitted for approval' });
    if (submit && cur.count_id) await client.query(`UPDATE pm_counts SET status = 'submitted' WHERE id = $1 AND status = 'rejected'`, [cur.count_id]);
    await client.query('COMMIT');
    if (submit) mailApprovers(cur.id, req.user.id);
    res.json({ success: true, data: await docDetail(pool, req, cur.id) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'A bag number on this delivery is already on another invoice.' });
    fail(res, err, 'Failed to save the document');
  } finally { client.release(); }
});

router.post('/docs/:id/submit', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await lockDoc(client, req.params.id);
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Document not found' }); }
    if (!permissionsFor(req, cur).submit) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This document cannot be submitted.' }); }
    const full = await loadDoc(client, cur.id);
    const body = { ...full, lines: full.lines.map((l) => ({ ...l })), bags: full.bags };
    const parsed = await readBody(client, body, cur.doc_type);
    const v = await validate(client, parsed, { docId: cur.id });
    if (!v.ok) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: firstProblem(v), validation: v }); }
    await client.query(`UPDATE pm_docs SET status = 'pending', submitted_at = NOW(), updated_at = NOW() WHERE id = $1`, [cur.id]);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'SUBMIT', ref: cur.doc_no, docId: cur.id, detail: cur.status === 'rejected' ? 'Resubmitted after rejection' : 'Submitted for approval' });
    if (cur.count_id) await client.query(`UPDATE pm_counts SET status = 'submitted' WHERE id = $1 AND status = 'rejected'`, [cur.count_id]);
    await client.query('COMMIT');
    mailApprovers(cur.id, req.user.id);
    res.json({ success: true, data: await docDetail(pool, req, cur.id) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to submit'); } finally { client.release(); }
});

router.post('/docs/:id/withdraw', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await lockDoc(client, req.params.id);
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Document not found' }); }
    if (!permissionsFor(req, cur).withdraw) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Only a document waiting for approval can be withdrawn.' }); }
    await client.query(`UPDATE pm_docs SET status = 'draft', updated_at = NOW() WHERE id = $1`, [cur.id]);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'WITHDRAW', ref: cur.doc_no, docId: cur.id, detail: 'Withdrawn back to draft' });
    await client.query('COMMIT');
    res.json({ success: true, data: await docDetail(pool, req, cur.id) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to withdraw'); } finally { client.release(); }
});

router.delete('/docs/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    if (!req.pm.write) return res.status(403).json({ success: false, message: 'Only the Production Admin can delete a draft.' });
    await client.query('BEGIN');
    const cur = await lockDoc(client, req.params.id);
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Document not found' }); }
    if (!permissionsFor(req, cur).delete) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Only a draft or rejected document can be deleted.' }); }
    await client.query('DELETE FROM pm_docs WHERE id = $1', [cur.id]);
    if (cur.count_id) await client.query(`UPDATE pm_counts SET status = 'draft', adj_doc_id = NULL WHERE id = $1 AND adj_doc_id = $2`, [cur.count_id, cur.id]);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'DELETE', ref: cur.doc_no, detail: `${S.TYPES[cur.doc_type].label} draft deleted` });
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to delete'); } finally { client.release(); }
});

/** Approve / reject. Shared by the dashboard and the email link (via = 'email'). */
async function decideDoc(req, id, decision, text, via = 'app') {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await lockDoc(client, id);
    if (!cur) throw httpErr(404, 'Document not found');
    const can = permissionsFor(req, cur);
    if (can.self_blocked) throw httpErr(403, 'You entered this document, so someone else must approve it.');
    if (!can.approve) throw httpErr(409, cur.status === 'pending' ? 'You are not an approver for Packing Material.' : `${cur.doc_no} is no longer waiting for approval.`);
    if (await S.isPeriodClosed(client, S.isoDay(cur.doc_date))) throw httpErr(409, `Period ${S.isoDay(cur.doc_date).slice(0, 7)} is closed. Reopen it first.`);
    let autoPb = [];
    if (decision === 'approve') {
      const doc = await S.postDoc(client, cur.id);
      await client.query(`UPDATE pm_docs SET decided_by = $2, decided_by_id = $3, decided_at = NOW(), decided_via = $4, decision_note = $5 WHERE id = $1`, [cur.id, actorName(req), req.user.id, via, text || null]);
      await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'APPROVE', ref: cur.doc_no, docId: cur.id, via, detail: `Approved${text ? ` — ${text}` : ''}` });
      await S.audit(client, { actor: 'System', action: 'POST', ref: cur.doc_no, docId: cur.id, detail: 'Stock updated after approval' });
      if (cur.doc_type === 'OPENING') await S.setSetting(client, 'opening_posted', true, actorName(req));
      if (cur.count_id) await client.query(`UPDATE pm_counts SET status = 'posted' WHERE id = $1`, [cur.count_id]);
      autoPb = await lowStockDrafts(client, req, doc);
      if (autoPb.length) await S.audit(client, { actor: 'System', action: 'AUTO_PB', ref: cur.doc_no, docId: cur.id, detail: `Warehouse stock at or below minimum — draft PB ${autoPb.join(', ')}` });
    } else {
      if (!text) throw httpErr(400, 'Give the reason for rejecting.');
      await client.query(`UPDATE pm_docs SET status = 'rejected', decided_by = $2, decided_by_id = $3, decided_at = NOW(), decided_via = $4, decision_note = $5, updated_at = NOW() WHERE id = $1`, [cur.id, actorName(req), req.user.id, via, text]);
      await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'REJECT', ref: cur.doc_no, docId: cur.id, via, detail: text });
      if (cur.count_id) await client.query(`UPDATE pm_counts SET status = 'rejected' WHERE id = $1`, [cur.count_id]);
    }
    await client.query('COMMIT');
    mailResult(cur.id, decision, actorName(req), text);
    return { doc: await docDetail(pool, req, cur.id), autoPb };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }
}

router.post('/docs/:id/approve', needApprover, async (req, res) => {
  try { const r = await decideDoc(req, req.params.id, 'approve', str(req.body && req.body.note, 300)); res.json({ success: true, data: r.doc, auto_pb: r.autoPb }); } catch (err) { fail(res, err, 'Failed to approve'); }
});
router.post('/docs/:id/reject', needApprover, async (req, res) => {
  try { const r = await decideDoc(req, req.params.id, 'reject', str(req.body && req.body.reason, 500)); res.json({ success: true, data: r.doc }); } catch (err) { fail(res, err, 'Failed to reject'); }
});

router.post('/docs/:id/cancel', needApprover, async (req, res) => {
  const client = await pool.connect();
  try {
    const reason = str(req.body && req.body.reason, 500);
    if (!reason) return res.status(400).json({ success: false, message: 'Give the reason for cancelling.' });
    await client.query('BEGIN');
    const cur = await lockDoc(client, req.params.id);
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Document not found' }); }
    if (!permissionsFor(req, cur).cancel) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: cur.doc_type === 'RECEIVE' ? 'Stock IN is cancelled by voiding the LPB in Procurement.' : 'Only a posted document can be cancelled.' }); }
    if (await S.isPeriodClosed(client, S.isoDay(cur.doc_date))) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: `Period ${S.isoDay(cur.doc_date).slice(0, 7)} is closed.` }); }
    await S.unpostDoc(client, cur);
    await client.query(`UPDATE pm_docs SET status = 'cancelled', cancelled_by = $2, cancelled_at = NOW(), cancel_reason = $3, updated_at = NOW() WHERE id = $1`, [cur.id, actorName(req), reason]);
    await client.query('UPDATE pm_doc_bags SET active = FALSE WHERE doc_id = $1', [cur.id]);
    if (cur.doc_type === 'OPENING') await S.setSetting(client, 'opening_posted', false, actorName(req));
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'CANCEL', ref: cur.doc_no, docId: cur.id, detail: reason });
    await client.query('COMMIT');
    res.json({ success: true, data: await docDetail(pool, req, cur.id) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to cancel'); } finally { client.release(); }
});

router.post('/docs/:id/print', async (req, res) => {
  try {
    const r = await pool.query('UPDATE pm_docs SET print_count = print_count + 1 WHERE id = $1 RETURNING doc_no, print_count', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Document not found' });
    await S.audit(pool, { actor: actorName(req), actorId: req.user.id, action: 'PRINT', ref: r.rows[0].doc_no, docId: Number(req.params.id), detail: `Printed (copy ${r.rows[0].print_count})` });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to record the print'); }
});

// ─── shipments (Finished Goods) for deliveries ───────────────────────────────
// One shipment = one REF / invoice on one day: the same invoice number is reused for loads that
// leave on different days, and each needs its own packaging delivery. Key e.g. "2026285 / 2026-11-30".
const SHIP_KEY = `CASE WHEN NULLIF(s.ref_no, '') IS NULL THEN '#' || s.id ELSE s.ref_no || ' / ' || to_char(s.shipment_date, 'YYYY-MM-DD') END`;
router.get('/shipments', async (req, res) => {
  try {
    const q = String(req.query.search || '').trim();
    const params = [];
    let cond = `MIN(s.shipment_date) >= CURRENT_DATE - INTERVAL '120 days'`;
    if (q) { params.push(`%${q}%`); cond = `(MAX(s.ref_no) ILIKE $1 OR MAX(s.customer) ILIKE $1 OR MAX(s.destination) ILIKE $1 OR string_agg(COALESCE(s.dn_no,''), ' ') ILIKE $1 OR string_agg(COALESCE(s.vehicle_no,''), ' ') ILIKE $1)`; }
    const r = await pool.query(
      `SELECT ${SHIP_KEY} AS key, MAX(s.ref_no) AS ref_no, MIN(s.shipment_date)::text AS shipment_date, MAX(s.customer) AS customer, MAX(s.destination) AS destination,
              string_agg(DISTINCT mt.name, ', ') AS materials, string_agg(DISTINCT NULLIF(s.dn_no, ''), ', ') AS dn_nos,
              string_agg(DISTINCT NULLIF(s.vehicle_no, ''), ', ') AS containers, COUNT(*)::int AS loads, SUM(s.weight_kg) AS weight_kg,
              SUM((SELECT COUNT(*) FROM finished_goods_shipment_bags b WHERE b.shipment_id = s.id))::int AS bags
       FROM finished_goods_shipments s JOIN material_types mt ON mt.id = s.material_type_id
       GROUP BY 1 HAVING ${cond} ORDER BY MIN(s.shipment_date) DESC, 1 DESC LIMIT 80`, params);
    const keys = r.rows.map((x) => x.key);
    const used = keys.length ? await pool.query(`SELECT shipment_ref, string_agg(doc_no || ' (' || status || ')', ', ') AS docs FROM pm_docs WHERE doc_type = 'SOLD' AND shipment_ref = ANY($1) AND status NOT IN ('rejected','cancelled') GROUP BY 1`, [keys]) : { rows: [] };
    const usedMap = new Map(used.rows.map((u) => [u.shipment_ref, u.docs]));
    res.json({ success: true, data: r.rows.map((x) => ({ ...x, weight_kg: num(x.weight_kg), packing_docs: usedMap.get(x.key) || null })) });
  } catch (err) { fail(res, err, 'Failed to load shipments'); }
});

router.get('/shipments/bags', async (req, res) => {
  try {
    const key = String(req.query.key || '').trim();
    if (!key) return res.status(400).json({ success: false, message: 'key is required' });
    const r = await pool.query(
      `SELECT b.bag_qr AS bag_no, s.vehicle_no, s.dn_no FROM finished_goods_shipment_bags b JOIN finished_goods_shipments s ON s.id = b.shipment_id
       WHERE ${SHIP_KEY} = $1 ORDER BY s.id, b.id`, [key]);
    const head = await pool.query(
      `SELECT MAX(s.ref_no) AS ref_no, MAX(s.customer) AS customer, MAX(s.destination) AS destination, string_agg(DISTINCT NULLIF(s.vehicle_no, ''), ', ') AS containers, MIN(s.shipment_date)::text AS shipment_date
       FROM finished_goods_shipments s WHERE ${SHIP_KEY} = $1`, [key]);
    res.json({ success: true, data: { ...head.rows[0], key, bags: r.rows.map((x) => x.bag_no), loads: r.rows } });
  } catch (err) { fail(res, err, 'Failed to load the shipment bags'); }
});

// ─── stock & batches ─────────────────────────────────────────────────────────
async function stockRows(db, { category = null, asOf = null } = {}) {
  const params = [];
  let dateCond = '';
  if (asOf) { params.push(asOf); dateCond = `AND m.move_date <= $${params.length}`; }
  let catCond = '';
  if (category) { params.push(category); catCond = `AND p.category = $${params.length}`; }
  const r = await db.query(
    `SELECT p.id AS item_id, p.code, p.description, p.category, p.uom, p.reorder_level AS min_stock, p.default_purpose, p.is_waste_container, p.is_active,
            COALESCE(SUM(m.delta) FILTER (WHERE m.loc = 'G' AND m.purpose = 'S'), 0) AS "GS",
            COALESCE(SUM(m.delta) FILTER (WHERE m.loc = 'G' AND m.purpose = 'U'), 0) AS "GU",
            COALESCE(SUM(m.delta) FILTER (WHERE m.loc = 'P' AND m.purpose = 'S'), 0) AS "PS",
            COALESCE(SUM(m.delta) FILTER (WHERE m.loc = 'P' AND m.purpose = 'U'), 0) AS "PU"
     FROM pm_item p LEFT JOIN pm_moves m ON m.item_id = p.id ${dateCond}
     WHERE (p.is_active OR EXISTS (SELECT 1 FROM pm_moves x WHERE x.item_id = p.id)) ${catCond}
     GROUP BY p.id ORDER BY p.category NULLS LAST, p.code`, params);
  return r.rows.map((x) => {
    const o = { ...x, min_stock: num(x.min_stock), GS: num(x.GS), GU: num(x.GU), PS: num(x.PS), PU: num(x.PU) };
    o.G = round2(o.GS + o.GU); o.P = round2(o.PS + o.PU); o.total = round2(o.G + o.P);
    o.low = o.min_stock > 0 && o.G <= o.min_stock;
    return o;
  });
}

router.get('/stock', async (req, res) => {
  try {
    const rows = await stockRows(pool, { category: str(req.query.category, 40), asOf: parseDay(req.query.as_of) });
    const batches = await pool.query(
      `WITH b AS (SELECT b.item_id, b.batch_date, b.qty_in - COALESCE((SELECT SUM(u.qty) FROM pm_batch_use u WHERE u.batch_id = b.id), 0) AS rem FROM pm_batches b)
       SELECT item_id, COUNT(*)::int AS open_batches, MIN(batch_date)::text AS oldest, SUM(rem) FILTER (WHERE CURRENT_DATE - batch_date > 30) AS over30
       FROM b WHERE rem > 0 GROUP BY item_id`);
    const bm = new Map(batches.rows.map((b) => [b.item_id, b]));
    res.json({ success: true, data: rows.map((r) => {
      const b = bm.get(r.item_id);
      return { ...r, open_batches: b ? b.open_batches : 0, oldest_batch: b ? b.oldest : null, oldest_age: b ? daysBetween(b.oldest, todayStr()) : null, over30: b ? num(b.over30) : 0 };
    }) });
  } catch (err) { fail(res, err, 'Failed to load stock'); }
});

router.get('/batches', async (req, res) => {
  try {
    const params = [];
    const where = ['rem > 0.0001'];
    if (req.query.item_id) { params.push(Number(req.query.item_id)); where.push(`item_id = $${params.length}`); }
    if (['S', 'U'].includes(req.query.purpose)) { params.push(req.query.purpose); where.push(`purpose = $${params.length}`); }
    if (S.MACHINES.includes(req.query.machine)) { params.push(req.query.machine); where.push(`machine = $${params.length}`); }
    if (req.query.category) { params.push(req.query.category); where.push(`category = $${params.length}`); }
    const r = await pool.query(
      `WITH b AS (
         SELECT b.id, b.item_id, b.purpose, b.batch_date, b.machine, b.qty_in, b.doc_id, d.doc_no, d.doc_type, i.code, i.description, i.uom, i.category,
                b.qty_in - COALESCE((SELECT SUM(u.qty) FROM pm_batch_use u WHERE u.batch_id = b.id), 0) AS rem
         FROM pm_batches b JOIN pm_docs d ON d.id = b.doc_id JOIN pm_item i ON i.id = b.item_id)
       SELECT id, item_id, purpose, batch_date::text AS batch_date, machine, qty_in, rem AS remaining, doc_id, doc_no, doc_type, code, description, uom, category, (CURRENT_DATE - batch_date)::int AS age_days
       FROM b WHERE ${where.join(' AND ')} ORDER BY batch_date, id`, params);
    res.json({ success: true, data: r.rows.map((x) => ({ ...x, qty_in: num(x.qty_in), remaining: num(x.remaining) })) });
  } catch (err) { fail(res, err, 'Failed to load batches'); }
});

router.get('/ledger', async (req, res) => {
  try {
    const where = []; const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('$?', `$${params.length}`)); };
    const from = parseDay(req.query.from); const to = parseDay(req.query.to);
    if (from) add('m.move_date >= $?', from);
    if (to) add('m.move_date <= $?', to);
    if (req.query.item_id) add('m.item_id = $?', Number(req.query.item_id));
    if (['G', 'P'].includes(req.query.loc)) add('m.loc = $?', req.query.loc);
    if (['S', 'U'].includes(req.query.purpose)) add('m.purpose = $?', req.query.purpose);
    if (S.SERIES.includes(req.query.series)) add('m.series = $?', req.query.series);
    if (S.TYPES[req.query.type]) add('d.doc_type = $?', req.query.type);
    if (req.query.category) add('i.category = $?', req.query.category);
    const q = String(req.query.search || '').trim();
    if (q) { params.push(`%${q}%`); const p = `$${params.length}`; where.push(`(d.doc_no ILIKE ${p} OR d.ref_no ILIKE ${p} OR d.partner ILIKE ${p} OR d.invoice_no ILIKE ${p} OR i.code ILIKE ${p} OR i.description ILIKE ${p})`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 5000);
    const base = `FROM pm_moves m JOIN pm_docs d ON d.id = m.doc_id JOIN pm_item i ON i.id = m.item_id ${whereSql}`;
    const total = await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(m.delta) FILTER (WHERE m.delta > 0), 0) AS qty_in, COALESCE(-SUM(m.delta) FILTER (WHERE m.delta < 0), 0) AS qty_out ${base}`, params);
    // Running balance only makes sense for one item (optionally one place).
    let opening = null;
    if (req.query.item_id) {
      const op = []; const ow = ['m.item_id = $1']; op.push(Number(req.query.item_id));
      if (['G', 'P'].includes(req.query.loc)) { op.push(req.query.loc); ow.push(`m.loc = $${op.length}`); }
      if (['S', 'U'].includes(req.query.purpose)) { op.push(req.query.purpose); ow.push(`m.purpose = $${op.length}`); }
      if (from) { op.push(from); ow.push(`m.move_date < $${op.length}`); }
      opening = from ? num((await pool.query(`SELECT COALESCE(SUM(m.delta), 0) AS q FROM pm_moves m WHERE ${ow.join(' AND ')}`, op)).rows[0].q) : 0;
    }
    params.push(limit, (page - 1) * limit);
    const r = await pool.query(
      `SELECT m.id, m.move_date::text AS move_date, m.item_id, m.loc, m.purpose, m.delta, m.series, d.id AS doc_id, d.doc_no, d.doc_type, d.ref_no, d.partner, d.invoice_no,
              d.machine, d.note, d.adj_reason, d.damage_kind, d.decided_by, i.code, i.description, i.uom, i.category,
              SUM(m.delta) OVER (ORDER BY m.move_date, m.id ROWS UNBOUNDED PRECEDING) AS running
       ${base} ORDER BY m.move_date, m.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    // Window sums run before LIMIT/OFFSET, so `running` already counts every earlier row of the filtered set.
    const rows = r.rows.map((x) => ({ ...x, delta: num(x.delta), running: opening !== null ? round2(opening + num(x.running)) : null }));
    res.json({ success: true, data: rows, total: total.rows[0].n, qty_in: num(total.rows[0].qty_in), qty_out: num(total.rows[0].qty_out), opening, page, limit });
  } catch (err) { fail(res, err, 'Failed to load the stock ledger'); }
});

// ─── reports ─────────────────────────────────────────────────────────────────
function monthBounds(m) {
  const from = `${m}-01`;
  const d = new Date(`${from}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0);
  return [from, d.toISOString().slice(0, 10)];
}
router.get('/reports/monthly', async (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? req.query.month : todayStr().slice(0, 7);
    const [from, to] = monthBounds(month);
    const params = [from, to];
    const conds = [];
    if (['G', 'P'].includes(req.query.loc)) { params.push(req.query.loc); conds.push(`m.loc = $${params.length}`); }
    if (['S', 'U'].includes(req.query.purpose)) { params.push(req.query.purpose); conds.push(`m.purpose = $${params.length}`); }
    const mc = conds.length ? `AND ${conds.join(' AND ')}` : '';
    let cat = '';
    if (req.query.category) { params.push(req.query.category); cat = `AND p.category = $${params.length}`; }
    const r = await pool.query(
      `SELECT p.id AS item_id, p.code, p.description, p.category, p.uom,
              COALESCE(SUM(m.delta) FILTER (WHERE m.move_date < $1), 0) AS opening,
              ${S.SERIES.map((s) => `COALESCE(SUM(m.delta) FILTER (WHERE m.move_date BETWEEN $1 AND $2 AND m.series = '${s}'), 0) AS "${s}"`).join(',\n              ')},
              COALESCE(SUM(m.delta) FILTER (WHERE m.move_date <= $2), 0) AS closing
       FROM pm_item p LEFT JOIN pm_moves m ON m.item_id = p.id ${mc}
       WHERE (p.is_active OR EXISTS (SELECT 1 FROM pm_moves x WHERE x.item_id = p.id)) ${cat}
       GROUP BY p.id ORDER BY p.category NULLS LAST, p.code`, params);
    res.json({ success: true, data: { month, from, to, rows: r.rows.map((x) => { const o = { ...x }; for (const k of ['opening', 'closing', ...S.SERIES]) o[k] = num(x[k]); return o; }) } });
  } catch (err) { fail(res, err, 'Failed to build the monthly report'); }
});

router.get('/reports/daily', async (req, res) => {
  try {
    const to = parseDay(req.query.to) || todayStr();
    let from = parseDay(req.query.from) || `${to.slice(0, 7)}-01`;
    if (daysBetween(from, to) > 61) from = addDays(to, -61);
    if (from > to) return res.status(400).json({ success: false, message: 'From must be before To.' });
    const days = []; for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
    const params = [from, to];
    const conds = [];
    if (['G', 'P'].includes(req.query.loc)) { params.push(req.query.loc); conds.push(`m.loc = $${params.length}`); }
    if (['S', 'U'].includes(req.query.purpose)) { params.push(req.query.purpose); conds.push(`m.purpose = $${params.length}`); }
    const groups = { IN: ['OPENING', 'RECEIPT', 'TRF_IN', 'RTN_IN', 'WASTE_IN', 'RECLASS_IN', 'ADJ_IN'], SALES: ['SALES'], CONSUME: ['CONSUME'], SCRAP: ['SCRAP'], TRANSFER: ['TRF_OUT', 'TRF_IN', 'RTN_OUT', 'RTN_IN'], ADJ: ['ADJ_IN', 'ADJ_OUT'] };
    const series = groups[req.query.group] || null;
    if (series) { params.push(series); conds.push(`m.series = ANY($${params.length})`); }
    const mc = conds.length ? `AND ${conds.join(' AND ')}` : '';
    let cat = '';
    if (req.query.category) { params.push(req.query.category); cat = `AND p.category = $${params.length}`; }
    if (req.query.item_id) { params.push(Number(req.query.item_id)); cat += ` AND p.id = $${params.length}`; }
    const items = await pool.query(
      `SELECT p.id AS item_id, p.code, p.description, p.category, p.uom, COALESCE(SUM(m.delta) FILTER (WHERE m.move_date < $1 AND $1 <= $2), 0) AS opening
       FROM pm_item p LEFT JOIN pm_moves m ON m.item_id = p.id ${mc}
       WHERE (p.is_active OR EXISTS (SELECT 1 FROM pm_moves x WHERE x.item_id = p.id)) ${cat}
       GROUP BY p.id ORDER BY p.category NULLS LAST, p.code`, params);
    const mv = await pool.query(
      `SELECT m.item_id, m.move_date::text AS d, SUM(m.delta) FILTER (WHERE m.delta > 0) AS qin, -SUM(m.delta) FILTER (WHERE m.delta < 0) AS qout
       FROM pm_moves m JOIN pm_item p ON p.id = m.item_id WHERE m.move_date BETWEEN $1 AND $2 ${mc} ${cat} GROUP BY 1, 2`, params);
    const idx = new Map(days.map((d, i) => [d, i]));
    const rows = items.rows.map((x) => ({ ...x, opening: num(x.opening), in: days.map(() => 0), out: days.map(() => 0) }));
    const byItem = new Map(rows.map((r) => [r.item_id, r]));
    for (const m of mv.rows) {
      const r = byItem.get(m.item_id); const i = idx.get(m.d);
      if (!r || i === undefined) continue;
      r.in[i] = num(m.qin); r.out[i] = num(m.qout);
    }
    for (const r of rows) {
      let bal = r.opening;
      r.balance = days.map((_, i) => { bal = round2(bal + r.in[i] - r.out[i]); return bal; });
      r.closing = bal; r.total_in = round2(r.in.reduce((a, b) => a + b, 0)); r.total_out = round2(r.out.reduce((a, b) => a + b, 0));
    }
    res.json({ success: true, data: { from, to, days, rows } });
  } catch (err) { fail(res, err, 'Failed to build the daily report'); }
});

router.get('/reports/sales-usage', async (req, res) => {
  try {
    const to = parseDay(req.query.to) || todayStr();
    const from = parseDay(req.query.from) || `${to.slice(0, 7)}-01`;
    const params = [from, to];
    let cond = '';
    const q = String(req.query.search || '').trim();
    if (q) { params.push(`%${q}%`); cond = `AND (d.doc_no ILIKE $3 OR d.invoice_no ILIKE $3 OR d.partner ILIKE $3 OR d.shipment_ref ILIKE $3 OR d.container ILIKE $3 OR EXISTS (SELECT 1 FROM pm_doc_bags g WHERE g.doc_id = d.id AND g.bag_no ILIKE $3))`; }
    const docs = await pool.query(
      `SELECT ${DOC_COLS}, (SELECT COUNT(*) FROM pm_doc_bags g WHERE g.doc_id = d.id)::int AS bag_count
       FROM pm_docs d WHERE d.doc_type = 'SOLD' AND d.status = 'posted' AND d.doc_date BETWEEN $1 AND $2 ${cond} ORDER BY d.doc_date DESC, d.id DESC`, params);
    const ids = docs.rows.map((d) => d.id);
    const lines = ids.length ? await pool.query(`SELECT ${LINE_COLS} FROM pm_doc_lines l JOIN pm_item i ON i.id = l.item_id WHERE l.doc_id = ANY($1) ORDER BY l.doc_id, l.line_no`, [ids]) : { rows: [] };
    const ages = ids.length ? await pool.query(
      `SELECT u.doc_id, MIN(b.batch_date)::text AS oldest, MAX(b.batch_date)::text AS newest FROM pm_batch_use u JOIN pm_batches b ON b.id = u.batch_id WHERE u.doc_id = ANY($1) GROUP BY 1`, [ids]) : { rows: [] };
    const am = new Map(ages.rows.map((a) => [a.doc_id, a]));
    const out = docs.rows.map((d) => {
      const ls = lines.rows.filter((l) => l.doc_id === d.id).map(shapeLine);
      const sumCat = (c) => round2(ls.filter((l) => String(l.category || '').toLowerCase() === c).reduce((a, l) => a + l.qty, 0));
      const a = am.get(d.id);
      return { ...d, lines: ls, jumbo_bags: sumCat('jumbo bag'), pallets: sumCat('pallet'), others: round2(ls.filter((l) => !['jumbo bag', 'pallet'].includes(String(l.category || '').toLowerCase())).reduce((x, l) => x + l.qty, 0)),
        oldest_batch_age: a ? daysBetween(a.oldest, d.doc_date) : null, newest_batch_age: a ? daysBetween(a.newest, d.doc_date) : null };
    });
    res.json({ success: true, data: { from, to, rows: out } });
  } catch (err) { fail(res, err, 'Failed to build the usage per sales report'); }
});

// ─── opening balance ─────────────────────────────────────────────────────────
router.get('/opening', async (req, res) => {
  try {
    const cur = await pool.query(`SELECT id FROM pm_docs WHERE doc_type = 'OPENING' AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`);
    res.json({ success: true, data: { cutoff_date: await S.cutoffDate(pool), doc: cur.rows.length ? await docDetail(pool, req, cur.rows[0].id) : null } });
  } catch (err) { fail(res, err, 'Failed to load the opening balance'); }
});

// Save (and optionally submit) the one opening document. Body: { lines, note, submit? }
router.put('/opening', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE pm_docs IN SHARE ROW EXCLUSIVE MODE');
    const cutoff = await S.cutoffDate(client);
    const existing = (await client.query(`SELECT * FROM pm_docs WHERE doc_type = 'OPENING' AND status <> 'cancelled' ORDER BY id DESC LIMIT 1 FOR UPDATE`)).rows[0];
    if (existing && !['draft', 'rejected'].includes(existing.status)) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: existing.status === 'pending' ? 'The opening balance is waiting for approval. Withdraw it to change it.' : 'The opening balance is posted. Correct it with an adjustment (reason: opening balance adjustment).' }); }
    const parsed = await readBody(client, { ...req.body, doc_date: cutoff }, 'OPENING');
    const submit = req.body.submit === true;
    if (submit) {
      const v = await validate(client, parsed, { docId: existing ? existing.id : null, stock: false });
      if (!v.ok) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: firstProblem(v), validation: v }); }
    }
    let id;
    if (existing) {
      id = existing.id;
      await client.query(`UPDATE pm_docs SET doc_date = $2, note = $3, status = $4, submitted_at = $5, updated_at = NOW() WHERE id = $1`, [id, cutoff, parsed.header.note, submit ? 'pending' : existing.status, submit ? new Date() : existing.submitted_at]);
    } else {
      const docNo = await S.nextNo(client, 'pm_docs', 'doc_no', S.TYPES.OPENING.prefix, cutoff);
      id = (await client.query(
        `INSERT INTO pm_docs (doc_no, doc_type, doc_date, status, note, created_by, created_by_id, submitted_at) VALUES ($1,'OPENING',$2,$3,$4,$5,$6,$7) RETURNING id`,
        [docNo, cutoff, submit ? 'pending' : 'draft', parsed.header.note, actorName(req), req.user.id, submit ? new Date() : null])).rows[0].id;
    }
    await writeLinesAndBags(client, id, parsed, true);
    const doc = (await client.query('SELECT doc_no FROM pm_docs WHERE id = $1', [id])).rows[0];
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: existing ? 'UPDATE' : 'CREATE', ref: doc.doc_no, docId: id, detail: `Opening balance per ${cutoff} · ${parsed.lines.length} line(s)` });
    if (submit) await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'SUBMIT', ref: doc.doc_no, docId: id, detail: 'Opening balance submitted for approval' });
    await client.query('COMMIT');
    if (submit) mailApprovers(id, req.user.id);
    res.json({ success: true, data: await docDetail(pool, req, id) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to save the opening balance'); } finally { client.release(); }
});

/** LPB lines received after the cut-off that were posted to the old Stock IN table → Stock IN documents. */
router.post('/backfill-lpb', needApprover, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cutoff = await S.cutoffDate(client);
    const r = await client.query(
      `SELECT x.id, x.source_id, x.qty_ok, x.pool, x.stock_ref, x.hold_stock_ref, g.id AS receipt_id, g.grn_no, g.receipt_date, g.supplier_name, g.delivery_note, rq.po_no
       FROM proc_receipt_items x JOIN proc_receipts g ON g.id = x.receipt_id LEFT JOIN proc_requests rq ON rq.id = g.request_id
       WHERE x.source = 'part' AND x.source_id IS NOT NULL AND x.qty_ok > 0 AND g.voided = false AND g.posted_to_stock = true AND g.receipt_date > $1
         AND NOT EXISTS (SELECT 1 FROM pm_doc_lines l JOIN pm_docs d ON d.id = l.doc_id WHERE l.receipt_item_id = x.id AND d.status = 'posted')
       ORDER BY g.receipt_date, g.id, x.id`, [cutoff]);
    let n = 0; const refs = new Set();
    for (const x of r.rows) {
      const ref = await S.receiveFromLpb(client, { itemId: x.source_id, qty: x.qty_ok, pool: x.pool, receipt: { id: x.receipt_id, grn_no: x.grn_no, receipt_date: x.receipt_date, supplier_name: x.supplier_name, delivery_note: x.delivery_note }, receiptItemId: x.id, poNo: x.po_no, actor: actorName(req), actorId: req.user.id });
      if (ref) { n += 1; refs.add(ref.slice(3)); await client.query(`UPDATE proc_receipt_items SET stock_ref = $2 WHERE id = $1 AND (stock_ref IS NULL OR stock_ref NOT LIKE 'PM:%')`, [x.id, ref]); }
    }
    await client.query('COMMIT');
    res.json({ success: true, data: { lines: n, docs: [...refs] } });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to import LPB receipts'); } finally { client.release(); }
});

// ─── stock opname ────────────────────────────────────────────────────────────
const COUNT_COLS = `c.id, c.count_no, c.count_date::text AS count_date, c.loc, c.category, c.status, c.counted_by, c.note, c.adj_doc_id, c.snapshot_at, c.created_by, c.created_by_id, c.created_at, c.submitted_at`;
async function loadCount(db, id) {
  const c = await db.query(`SELECT ${COUNT_COLS}, d.doc_no AS adj_doc_no, d.status AS adj_status FROM pm_counts c LEFT JOIN pm_docs d ON d.id = c.adj_doc_id WHERE c.id = $1`, [id]);
  if (!c.rows.length) return null;
  const l = await db.query(`SELECT l.*, i.code, i.description, i.uom, i.category FROM pm_count_lines l JOIN pm_item i ON i.id = l.item_id WHERE l.count_id = $1 ORDER BY i.category, i.code, l.loc, l.purpose`, [id]);
  return { ...c.rows[0], lines: l.rows.map((x) => ({ ...x, system_qty: num(x.system_qty), counted_qty: x.counted_qty == null ? null : num(x.counted_qty) })) };
}
router.get('/counts', async (req, res) => {
  try {
    const r = await pool.query(`SELECT ${COUNT_COLS}, d.doc_no AS adj_doc_no, d.status AS adj_status,
        (SELECT COUNT(*) FROM pm_count_lines x WHERE x.count_id = c.id)::int AS line_count,
        (SELECT COUNT(*) FROM pm_count_lines x WHERE x.count_id = c.id AND x.counted_qty IS NOT NULL AND x.counted_qty <> x.system_qty)::int AS variance_lines
      FROM pm_counts c LEFT JOIN pm_docs d ON d.id = c.adj_doc_id ORDER BY c.count_date DESC, c.id DESC LIMIT 200`);
    res.json({ success: true, data: r.rows });
  } catch (err) { fail(res, err, 'Failed to load stock counts'); }
});
router.get('/counts/:id', async (req, res) => {
  try { const c = await loadCount(pool, req.params.id); if (!c) return res.status(404).json({ success: false, message: 'Count not found' }); res.json({ success: true, data: c }); } catch (err) { fail(res, err, 'Failed to load the count'); }
});
// New count sheet: snapshot of system stock for the chosen place(s) and category. { count_date, loc: G|P|GP, category, counted_by }
router.post('/counts', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    const day = parseDay(req.body.count_date) || todayStr();
    const loc = ['G', 'P', 'GP'].includes(req.body.loc) ? req.body.loc : 'GP';
    const category = str(req.body.category, 40) || 'ALL';
    await client.query('BEGIN');
    await client.query('LOCK TABLE pm_counts IN SHARE ROW EXCLUSIVE MODE');
    const no = await S.nextNo(client, 'pm_counts', 'count_no', 'CNT', day);
    const c = (await client.query(`INSERT INTO pm_counts (count_no, count_date, loc, category, counted_by, note, created_by, created_by_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [no, day, loc, category, str(req.body.counted_by, 120) || actorName(req), str(req.body.note, 500), actorName(req), req.user.id])).rows[0];
    const rows = await stockRows(client, { category: category === 'ALL' ? null : category });
    for (const r of rows) {
      if (!r.is_active && !r.total) continue;
      for (const l of loc === 'GP' ? ['G', 'P'] : [loc]) {
        for (const p of ['S', 'U']) {
          const q = r[`${l}${p}`];
          // Show every For-sale place, and Circulation places that hold stock or the item normally circulates.
          if (p === 'U' && !q && r.default_purpose !== 'U') continue;
          await client.query('INSERT INTO pm_count_lines (count_id, item_id, loc, purpose, system_qty) VALUES ($1,$2,$3,$4,$5)', [c.id, r.item_id, l, p, q]);
        }
      }
    }
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'COUNT', entity: 'Stock count', ref: no, detail: `New count sheet · ${loc === 'GP' ? 'Warehouse + Production' : loc === 'G' ? 'Warehouse' : 'Production'} · ${category}` });
    await client.query('COMMIT');
    res.status(201).json({ success: true, data: await loadCount(pool, c.id) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to start the count'); } finally { client.release(); }
});
// Save counted quantities: { lines: [{ id, counted_qty, note }], counted_by, note, refresh_system? }
router.put('/counts/:id', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = (await client.query('SELECT * FROM pm_counts WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!c) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Count not found' }); }
    if (!['draft', 'rejected'].includes(c.status)) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This count was already submitted.' }); }
    for (const l of Array.isArray(req.body.lines) ? req.body.lines : []) {
      const v = l.counted_qty === '' || l.counted_qty == null ? null : round2(num(l.counted_qty));
      if (v != null && v < 0) continue;
      await client.query('UPDATE pm_count_lines SET counted_qty = $3, note = $4 WHERE id = $1 AND count_id = $2', [Number(l.id), c.id, v, str(l.note, 300)]);
    }
    if (req.body.refresh_system) {
      const lines = (await client.query('SELECT id, item_id, loc, purpose FROM pm_count_lines WHERE count_id = $1', [c.id])).rows;
      for (const l of lines) await client.query('UPDATE pm_count_lines SET system_qty = $2 WHERE id = $1', [l.id, await S.balance(client, l.item_id, l.loc, l.purpose)]);
      await client.query('UPDATE pm_counts SET snapshot_at = NOW() WHERE id = $1', [c.id]);
    }
    await client.query('UPDATE pm_counts SET counted_by = COALESCE($2, counted_by), note = $3, count_date = COALESCE($4, count_date) WHERE id = $1', [c.id, str(req.body.counted_by, 120), str(req.body.note, 500), parseDay(req.body.count_date)]);
    await client.query('COMMIT');
    res.json({ success: true, data: await loadCount(pool, c.id) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to save the count'); } finally { client.release(); }
});
// Submit: the variances become one adjustment document (reason OPNAME) waiting for approval.
router.post('/counts/:id/submit', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = (await client.query('SELECT * FROM pm_counts WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!c) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Count not found' }); }
    if (!['draft', 'rejected'].includes(c.status)) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This count was already submitted.' }); }
    // A count sent back by SCM: its rejected adjustment is replaced, never left beside the new one.
    if (c.adj_doc_id) {
      const old = (await client.query('SELECT id, doc_no, status FROM pm_docs WHERE id = $1 FOR UPDATE', [c.adj_doc_id])).rows[0];
      if (old && old.status === 'pending') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: `${old.doc_no} from this count is waiting for approval already.` }); }
      if (old && old.status === 'posted') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: `${old.doc_no} from this count is posted already.` }); }
      if (old && ['draft', 'rejected'].includes(old.status)) {
        await client.query('UPDATE pm_counts SET adj_doc_id = NULL WHERE id = $1', [c.id]);
        await client.query('DELETE FROM pm_docs WHERE id = $1', [old.id]);
        await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'DELETE', ref: old.doc_no, detail: `Replaced by a new submission of count ${c.count_no}` });
      }
    }
    const lines = (await client.query(`SELECT l.*, i.code FROM pm_count_lines l JOIN pm_item i ON i.id = l.item_id WHERE l.count_id = $1 ORDER BY l.id`, [c.id])).rows;
    const missing = lines.filter((l) => l.counted_qty == null).length;
    if (missing) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: `${missing} line(s) have no counted quantity yet. Enter 0 where nothing was found.` }); }
    const diffs = lines.filter((l) => Math.abs(num(l.counted_qty) - num(l.system_qty)) > 0.0001);
    // The system figure may have moved since the sheet was printed: compare with the stock now.
    const moved = [];
    for (const l of diffs) { const now = await S.balance(client, l.item_id, l.loc, l.purpose); if (Math.abs(now - num(l.system_qty)) > 0.0001) moved.push(l.code); }
    if (moved.length) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: `Stock of ${[...new Set(moved)].join(', ')} changed after the sheet was made. Refresh the system figures, check the count, then submit.` }); }
    const countDate = S.isoDay(c.count_date);
    let adjId = null; let adjNo = null;
    if (diffs.length) {
      const day = countDate > await S.cutoffDate(client) ? countDate : todayStr();
      await client.query('LOCK TABLE pm_docs IN SHARE ROW EXCLUSIVE MODE');
      adjNo = await S.nextNo(client, 'pm_docs', 'doc_no', 'ADJ', day);
      const note = `Stock count ${c.count_no} (${countDate}) by ${c.counted_by || actorName(req)}: ${diffs.length} variance line(s).${c.note ? ` ${c.note}` : ''}`;
      adjId = (await client.query(
        `INSERT INTO pm_docs (doc_no, doc_type, doc_date, status, adj_reason, evidence, note, count_id, created_by, created_by_id, submitted_at) VALUES ($1,'ADJ',$2,'pending','OPNAME',$3,$4,$5,$6,$7,NOW()) RETURNING id`,
        [adjNo, day, c.count_no, note, c.id, actorName(req), req.user.id])).rows[0].id;
      let n = 0;
      for (const l of diffs) {
        const d = round2(num(l.counted_qty) - num(l.system_qty));
        n += 1;
        await client.query(`INSERT INTO pm_doc_lines (doc_id, line_no, item_id, loc, purpose, dir, qty, batch_date, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [adjId, n, l.item_id, l.loc, l.purpose, d > 0 ? 'IN' : 'OUT', Math.abs(d), d > 0 && l.loc === 'P' ? day : null, l.note]);
      }
      await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'SUBMIT', ref: adjNo, docId: adjId, detail: `Adjustment from stock count ${c.count_no}` });
    }
    await client.query(`UPDATE pm_counts SET status = $2, adj_doc_id = $3, submitted_at = NOW() WHERE id = $1`, [c.id, diffs.length ? 'submitted' : 'posted', adjId]);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'COUNT', entity: 'Stock count', ref: c.count_no, detail: diffs.length ? `Submitted · ${diffs.length} variance(s) → ${adjNo}` : 'Submitted · no variance' });
    await client.query('COMMIT');
    if (adjId) mailApprovers(adjId, req.user.id);
    res.json({ success: true, data: await loadCount(pool, c.id) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to submit the count'); } finally { client.release(); }
});
router.delete('/counts/:id', async (req, res) => {
  try {
    if (!req.pm.write) return res.status(403).json({ success: false, message: 'Only the Production Admin can delete a count.' });
    const r = await pool.query(`DELETE FROM pm_counts WHERE id = $1 AND status IN ('draft','rejected') RETURNING count_no`, [req.params.id]);
    if (!r.rows.length) return res.status(409).json({ success: false, message: 'Only a count that was not submitted can be deleted.' });
    await S.audit(pool, { actor: actorName(req), actorId: req.user.id, action: 'DELETE', entity: 'Stock count', ref: r.rows[0].count_no, detail: 'Count sheet deleted' });
    res.json({ success: true });
  } catch (err) { fail(res, err, 'Failed to delete the count'); }
});

// ─── minimum stock change requests ───────────────────────────────────────────
const MIN_COLS = `r.id, r.req_no, r.item_id, r.from_min, r.to_min, r.reason, r.status, r.requested_by, r.requested_by_id, r.requested_at, r.decided_by, r.decided_at, r.decided_via, r.decision_note, i.code, i.description, i.uom, i.category`;
const shapeMin = (x) => ({ ...x, from_min: num(x.from_min), to_min: num(x.to_min) });
router.get('/min-requests', async (req, res) => {
  try {
    const st = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;
    const r = await pool.query(`SELECT ${MIN_COLS} FROM pm_min_requests r JOIN pm_item i ON i.id = r.item_id ${st ? 'WHERE r.status = $1' : ''} ORDER BY r.requested_at DESC LIMIT 200`, st ? [st] : []);
    res.json({ success: true, data: r.rows.map(shapeMin) });
  } catch (err) { fail(res, err, 'Failed to load minimum stock requests'); }
});
router.post('/min-requests', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    const itemId = Number(req.body.item_id);
    const to = round2(num(req.body.to_min));
    const reason = str(req.body.reason, 500);
    if (!itemId || !(to >= 0) || req.body.to_min === '' || req.body.to_min == null) return res.status(400).json({ success: false, message: 'Pick the item and the new minimum.' });
    if (!reason) return res.status(400).json({ success: false, message: 'Say why the minimum should change.' });
    await client.query('BEGIN');
    const it = (await client.query('SELECT id, code, description, reorder_level FROM pm_item WHERE id = $1', [itemId])).rows[0];
    if (!it) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Item not found' }); }
    if (Math.abs(num(it.reorder_level) - to) < 0.0001) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'That is already the minimum.' }); }
    const open = await client.query(`SELECT req_no FROM pm_min_requests WHERE item_id = $1 AND status = 'pending'`, [itemId]);
    if (open.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: `${open.rows[0].req_no} for this item is still waiting for approval.` }); }
    const row = await insertMinRequest(client, req, it, to, reason);
    await client.query('COMMIT');
    const full = (await pool.query(`SELECT ${MIN_COLS} FROM pm_min_requests r JOIN pm_item i ON i.id = r.item_id WHERE r.id = $1`, [row.id])).rows[0];
    mailMinRequest(row.id, req.user.id);
    res.status(201).json({ success: true, data: shapeMin(full) });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); fail(res, err, 'Failed to request the change'); } finally { client.release(); }
});
/** A minimum-stock change waiting for SCM (inside the caller's transaction). `it` = { id, code, reorder_level }. */
async function insertMinRequest(client, req, it, to, reason) {
  await client.query('LOCK TABLE pm_min_requests IN SHARE ROW EXCLUSIVE MODE');
  const no = await S.nextNo(client, 'pm_min_requests', 'req_no', 'MIN', todayStr());
  const row = (await client.query(`INSERT INTO pm_min_requests (req_no, item_id, from_min, to_min, reason, requested_by, requested_by_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [no, it.id, num(it.reorder_level), to, reason, actorName(req), req.user.id])).rows[0];
  await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'SUBMIT', entity: 'Minimum stock', ref: no, detail: `${it.code}: ${num(it.reorder_level)} → ${to} — ${reason}` });
  return { id: row.id, no };
}
/** Approval mail for a minimum-stock request, after commit (never throws). */
function mailMinRequest(id, excludeUserId) {
  if (!M.mailEnabled()) return;
  (async () => {
    try {
      const full = shapeMin((await pool.query(`SELECT ${MIN_COLS} FROM pm_min_requests r JOIN pm_item i ON i.id = r.item_id WHERE r.id = $1`, [id])).rows[0]);
      const sent = [];
      for (const u of await approverUsers(pool)) { if (u.email && Number(u.id) !== Number(excludeUserId)) { const r2 = await M.sendMinApproval({ reqRow: full, user: u }); if (r2.ok) sent.push(u.email); } }
      if (sent.length) await S.audit(pool, { actor: 'System', action: 'EMAIL', entity: 'Minimum stock', ref: full.req_no, detail: `Approval request sent to ${sent.join(', ')}` });
    } catch (e) { console.error('[packing] min mail failed:', e.message); }
  })();
}
async function decideMin(req, id, decision, text, via = 'app') {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = (await client.query(`SELECT * FROM pm_min_requests WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!r) throw httpErr(404, 'Request not found');
    if (r.status !== 'pending') throw httpErr(409, `${r.req_no} was already ${r.status}.`);
    if (Number(r.requested_by_id) === Number(req.user.id) && roleKey(req) !== 'super_admin') throw httpErr(403, 'You asked for this change, so someone else must approve it.');
    if (decision === 'reject' && !text) throw httpErr(400, 'Give the reason for rejecting.');
    const it = (await client.query('SELECT code FROM pm_item WHERE id = $1', [r.item_id])).rows[0];
    await client.query(`UPDATE pm_min_requests SET status = $2, decided_by = $3, decided_by_id = $4, decided_at = NOW(), decided_via = $5, decision_note = $6 WHERE id = $1`,
      [r.id, decision === 'approve' ? 'approved' : 'rejected', actorName(req), req.user.id, via, text || null]);
    if (decision === 'approve') await client.query('UPDATE pm_item SET reorder_level = $2, updated_by = $3, updated_at = NOW() WHERE id = $1', [r.item_id, r.to_min, actorName(req)]);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: decision === 'approve' ? 'APPROVE' : 'REJECT', entity: 'Minimum stock', ref: r.req_no, via,
      detail: `${it ? it.code : r.item_id}: ${num(r.from_min)} → ${num(r.to_min)}${text ? ` — ${text}` : ''}` });
    await client.query('COMMIT');
    const full = shapeMin((await pool.query(`SELECT ${MIN_COLS} FROM pm_min_requests r JOIN pm_item i ON i.id = r.item_id WHERE r.id = $1`, [r.id])).rows[0]);
    if (M.mailEnabled() && r.requested_by_id) {
      (async () => {
        try {
          const u = (await pool.query('SELECT id, name, email, language FROM users WHERE id = $1 AND is_active = true', [r.requested_by_id])).rows[0];
          if (u && u.email) await M.sendResult({ kind: 'min', row: full, user: u, decision, actor: actorName(req), reason: text });
        } catch (e) { console.error('[packing] min result mail failed:', e.message); }
      })();
    }
    return full;
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; } finally { client.release(); }
}
router.post('/min-requests/:id/approve', needApprover, async (req, res) => {
  try { res.json({ success: true, data: await decideMin(req, req.params.id, 'approve', str(req.body && req.body.note, 300)) }); } catch (err) { fail(res, err, 'Failed to approve'); }
});
router.post('/min-requests/:id/reject', needApprover, async (req, res) => {
  try { res.json({ success: true, data: await decideMin(req, req.params.id, 'reject', str(req.body && req.body.reason, 500)) }); } catch (err) { fail(res, err, 'Failed to reject'); }
});

// ─── items & categories ──────────────────────────────────────────────────────
router.get('/items', async (req, res) => {
  try {
    const stock = await stockRows(pool);
    const all = await pool.query(`SELECT p.id, p.code, p.description, p.category, p.uom, p.size_spec, p.variant, p.supplier, p.unit_price, p.reorder_level AS min_stock, p.default_purpose, p.is_waste_container, p.is_active, p.updated_by, p.updated_at
                                  FROM pm_item p ORDER BY p.category NULLS LAST, p.code`);
    const sm = new Map(stock.map((s) => [s.item_id, s]));
    const pend = await pool.query(`SELECT item_id, req_no, to_min FROM pm_min_requests WHERE status = 'pending'`);
    const pm = new Map(pend.rows.map((p) => [p.item_id, { req_no: p.req_no, to_min: num(p.to_min) }]));
    res.json({ success: true, data: all.rows.map((i) => { const s = sm.get(i.id) || {}; return { ...i, min_stock: num(i.min_stock), unit_price: num(i.unit_price), G: s.G || 0, P: s.P || 0, GS: s.GS || 0, GU: s.GU || 0, PS: s.PS || 0, PU: s.PU || 0, low: !!s.low, pending_min: pm.get(i.id) || null }; }) });
  } catch (err) { fail(res, err, 'Failed to load items'); }
});
const ITEM_FIELDS = { code: 40, description: 500, category: 40, uom: 10, size_spec: 200, variant: 40, supplier: 120 };
function itemBody(b) {
  const o = {};
  for (const [k, max] of Object.entries(ITEM_FIELDS)) if (b[k] !== undefined) o[k] = str(b[k], max);
  if (o.code) o.code = o.code.toUpperCase();
  if (b.unit_price !== undefined) o.unit_price = round2(num(b.unit_price));
  if (b.default_purpose !== undefined) o.default_purpose = b.default_purpose === 'U' ? 'U' : 'S';
  if (b.is_active !== undefined) o.is_active = b.is_active !== false;
  return o;
}
// A new item starts with minimum 0; a minimum given here becomes a request for SCM like any other change.
router.post('/items', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    const o = itemBody(req.body || {});
    if (!o.code || !o.description || !o.category || !o.uom) return res.status(400).json({ success: false, message: 'Code, description, category and unit are required.' });
    const min = round2(num(req.body.min_stock));
    const keys = Object.keys(o);
    await client.query('BEGIN');
    const r = await client.query(`INSERT INTO pm_item (${keys.join(', ')}, reorder_level, created_by, updated_by) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}, 0, $${keys.length + 1}, $${keys.length + 1}) RETURNING id, code`,
      [...keys.map((k) => o[k]), actorName(req)]);
    await client.query('INSERT INTO pm_category (name, created_by) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING', [o.category, actorName(req)]);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'MASTER', entity: 'Item', ref: r.rows[0].code, detail: `New item ${o.description}` });
    let minReq = null;
    if (min > 0) minReq = await insertMinRequest(client, req, { id: r.rows[0].id, code: r.rows[0].code, reorder_level: 0 }, min, 'Minimum for a new item');
    await client.query('COMMIT');
    if (minReq) mailMinRequest(minReq.id, req.user.id);
    res.status(201).json({ success: true, data: { ...r.rows[0], min_request: minReq ? minReq.no : null } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'That item code already exists.' });
    fail(res, err, 'Failed to add the item');
  } finally { client.release(); }
});
router.put('/items/:id', needWrite, async (req, res) => {
  try {
    const o = itemBody(req.body || {});
    delete o.code;
    const keys = Object.keys(o);
    if (!keys.length) return res.status(400).json({ success: false, message: 'Nothing to update.' });
    const r = await pool.query(`UPDATE pm_item SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_by = $${keys.length + 2}, updated_at = NOW() WHERE id = $1 RETURNING id, code`, [Number(req.params.id), ...keys.map((k) => o[k]), actorName(req)]);
    if (!r.rows.length) return res.status(404).json({ success: false, message: 'Item not found' });
    if (o.category) await pool.query('INSERT INTO pm_category (name, created_by) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING', [o.category, actorName(req)]);
    await S.audit(pool, { actor: actorName(req), actorId: req.user.id, action: 'MASTER', entity: 'Item', ref: r.rows[0].code, detail: `Updated ${keys.join(', ')}` });
    res.json({ success: true, data: r.rows[0] });
  } catch (err) { fail(res, err, 'Failed to update the item'); }
});
router.get('/categories', async (req, res) => {
  try {
    const r = await pool.query(`SELECT c.id, c.name, c.sort_order, c.is_active, (SELECT COUNT(*) FROM pm_item p WHERE p.category = c.name)::int AS items FROM pm_category c ORDER BY c.sort_order, c.name`);
    res.json({ success: true, data: r.rows });
  } catch (err) { fail(res, err, 'Failed to load categories'); }
});
router.post('/categories', needWrite, async (req, res) => {
  try {
    const name = str(req.body && req.body.name, 40);
    if (!name) return res.status(400).json({ success: false, message: 'Enter the category name.' });
    const r = await pool.query('INSERT INTO pm_category (name, sort_order, created_by) VALUES ($1, $2, $3) RETURNING *', [name, Number(req.body.sort_order) || 100, actorName(req)]);
    await S.audit(pool, { actor: actorName(req), actorId: req.user.id, action: 'MASTER', entity: 'Category', ref: name, detail: 'Category added' });
    res.status(201).json({ success: true, data: r.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'That category already exists.' });
    fail(res, err, 'Failed to add the category');
  }
});
router.put('/categories/:id', needWrite, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query('SELECT * FROM pm_category WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Category not found' }); }
    const name = str(req.body.name, 40) || cur.name;
    await client.query('UPDATE pm_category SET name = $2, sort_order = $3, is_active = $4 WHERE id = $1', [cur.id, name, req.body.sort_order != null ? Number(req.body.sort_order) || 100 : cur.sort_order, req.body.is_active != null ? req.body.is_active !== false : cur.is_active]);
    if (name !== cur.name) await client.query('UPDATE pm_item SET category = $2 WHERE category = $1', [cur.name, name]);
    await S.audit(client, { actor: actorName(req), actorId: req.user.id, action: 'MASTER', entity: 'Category', ref: name, detail: name !== cur.name ? `Renamed from ${cur.name}` : 'Category updated' });
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'That category already exists.' });
    fail(res, err, 'Failed to update the category');
  } finally { client.release(); }
});

// ─── audit trail ─────────────────────────────────────────────────────────────
router.get('/audit', async (req, res) => {
  try {
    const where = []; const params = [];
    const q = String(req.query.search || '').trim();
    if (q) { params.push(`%${q}%`); where.push(`(ref ILIKE $${params.length} OR actor ILIKE $${params.length} OR detail ILIKE $${params.length} OR action ILIKE $${params.length})`); }
    if (parseDay(req.query.from)) { params.push(parseDay(req.query.from)); where.push(`at >= $${params.length}::date`); }
    if (parseDay(req.query.to)) { params.push(parseDay(req.query.to)); where.push(`at < ($${params.length}::date + 1)`); }
    if (req.query.action) { params.push(String(req.query.action)); where.push(`action = $${params.length}`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 2000);
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM pm_audit ${whereSql}`, params);
    params.push(limit, (page - 1) * limit);
    const r = await pool.query(`SELECT id, at, actor, action, entity, ref, doc_id, detail, via, hash FROM pm_audit ${whereSql} ORDER BY id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    res.json({ success: true, data: r.rows, total: total.rows[0].n, page, limit });
  } catch (err) { fail(res, err, 'Failed to load the audit trail'); }
});
router.get('/audit/verify', async (req, res) => {
  try { res.json({ success: true, data: await S.verifyAudit(pool) }); } catch (err) { fail(res, err, 'Failed to verify the audit trail'); }
});

// ─── settings & periods ──────────────────────────────────────────────────────
router.get('/settings', async (req, res) => {
  try {
    const ids = await approverIds(pool);
    const users = await pool.query(`SELECT u.id, u.name, u.email, r.name AS role_name FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.is_active = true AND u.deleted_at IS NULL ORDER BY u.name`);
    const opening = await pool.query(`SELECT doc_no, status FROM pm_docs WHERE doc_type = 'OPENING' AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`);
    res.json({ success: true, data: {
      approver_user_ids: ids, cutoff_date: await S.cutoffDate(pool), mail: await S.getSetting(pool, 'mail', { on_submit: true, on_result: true }),
      mail_enabled: M.mailEnabled(), users: users.rows, opening: opening.rows[0] || null,
      can_edit: req.pm.admin || req.pm.approver,
    } });
  } catch (err) { fail(res, err, 'Failed to load settings'); }
});
router.put('/settings', async (req, res) => {
  try {
    if (!(req.pm.admin || req.pm.approver)) return res.status(403).json({ success: false, message: 'Only an administrator or the approver can change these settings.' });
    const b = req.body || {};
    const changes = [];
    if (Array.isArray(b.approver_user_ids)) {
      const ids = [...new Set(b.approver_user_ids.map(Number).filter(Boolean))];
      await S.setSetting(pool, 'approver_user_ids', ids, actorName(req));
      const names = ids.length ? (await pool.query('SELECT name FROM users WHERE id = ANY($1) ORDER BY name', [ids])).rows.map((u) => u.name) : [];
      changes.push(`approvers: ${names.join(', ') || '(Packing Material delete access)'}`);
    }
    if (b.cutoff_date !== undefined) {
      const d = parseDay(b.cutoff_date);
      if (!d) return res.status(400).json({ success: false, message: 'Enter a valid cut-off date.' });
      const any = await pool.query(`SELECT 1 FROM pm_docs WHERE status IN ('pending','posted') LIMIT 1`);
      if (any.rows.length && d !== await S.cutoffDate(pool)) return res.status(409).json({ success: false, message: 'Documents are already submitted or posted; the cut-off can no longer move.' });
      await S.setSetting(pool, 'cutoff_date', d, actorName(req));
      await pool.query(`UPDATE pm_docs SET doc_date = $1 WHERE doc_type = 'OPENING' AND status IN ('draft','rejected')`, [d]);
      changes.push(`cut-off ${d}`);
    }
    if (b.mail && typeof b.mail === 'object') {
      await S.setSetting(pool, 'mail', { on_submit: b.mail.on_submit !== false, on_result: b.mail.on_result !== false }, actorName(req));
      changes.push(`mail on submit ${b.mail.on_submit !== false ? 'on' : 'off'}, on result ${b.mail.on_result !== false ? 'on' : 'off'}`);
    }
    if (changes.length) await S.audit(pool, { actor: actorName(req), actorId: req.user.id, action: 'SETTINGS', entity: 'Settings', ref: 'settings', detail: changes.join(' · ') });
    res.json({ success: true });
  } catch (err) { fail(res, err, 'Failed to save settings'); }
});

router.get('/periods', async (req, res) => {
  try {
    const cutoff = await S.cutoffDate(pool);
    const first = addDays(cutoff, 1).slice(0, 7);
    const now = todayStr().slice(0, 7);
    const months = [];
    for (let m = first; m <= now; ) { months.push(m); const d = new Date(`${m}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); m = d.toISOString().slice(0, 7); }
    const stats = await pool.query(`SELECT to_char(doc_date, 'YYYY-MM') AS p, status, COUNT(*)::int AS n FROM pm_docs WHERE doc_type <> 'OPENING' GROUP BY 1, 2`);
    const per = await pool.query('SELECT period, closed, closed_by, closed_at, reopened_by, reopened_at, reopen_reason FROM pm_periods');
    const pm = new Map(per.rows.map((p) => [p.period, p]));
    res.json({ success: true, data: months.reverse().map((m) => {
      const s = (st) => (stats.rows.find((x) => x.p === m && x.status === st) || { n: 0 }).n;
      return { period: m, posted: s('posted'), pending: s('pending'), draft: s('draft') + s('rejected'), ...(pm.get(m) || { closed: false }) };
    }) });
  } catch (err) { fail(res, err, 'Failed to load periods'); }
});
router.post('/periods/:period/close', needApprover, async (req, res) => {
  try {
    const p = String(req.params.period);
    if (!/^\d{4}-\d{2}$/.test(p)) return res.status(400).json({ success: false, message: 'Bad period' });
    const open = await pool.query(`SELECT COUNT(*)::int AS n FROM pm_docs WHERE to_char(doc_date, 'YYYY-MM') = $1 AND status IN ('draft','pending','rejected') AND doc_type <> 'OPENING'`, [p]);
    if (open.rows[0].n) return res.status(409).json({ success: false, message: `${open.rows[0].n} document(s) in ${p} are still draft, waiting or rejected. Finish or delete them first.` });
    await pool.query(`INSERT INTO pm_periods (period, closed, closed_by, closed_at) VALUES ($1, TRUE, $2, NOW()) ON CONFLICT (period) DO UPDATE SET closed = TRUE, closed_by = $2, closed_at = NOW()`, [p, actorName(req)]);
    await S.audit(pool, { actor: actorName(req), actorId: req.user.id, action: 'PERIOD', entity: 'Period', ref: p, detail: 'Period closed' });
    res.json({ success: true });
  } catch (err) { fail(res, err, 'Failed to close the period'); }
});
router.post('/periods/:period/reopen', needApprover, async (req, res) => {
  try {
    const p = String(req.params.period);
    const reason = str(req.body && req.body.reason, 500);
    if (!reason) return res.status(400).json({ success: false, message: 'Give the reason for reopening.' });
    await pool.query(`UPDATE pm_periods SET closed = FALSE, reopened_by = $2, reopened_at = NOW(), reopen_reason = $3 WHERE period = $1`, [p, actorName(req), reason]);
    await S.audit(pool, { actor: actorName(req), actorId: req.user.id, action: 'PERIOD', entity: 'Period', ref: p, detail: `Period reopened — ${reason}` });
    res.json({ success: true });
  } catch (err) { fail(res, err, 'Failed to reopen the period'); }
});

router._internal = { decideDoc, decideMin, loadDoc, approverUsers, permissionsFor };
module.exports = router;
