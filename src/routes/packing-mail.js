'use strict';
/**
 * Approve / reject a Packing Material document or minimum-stock change from the email link — no
 * login, the personal token identifies the approver. Mounted at /api/packing/mail BEFORE the
 * authenticated packing router.
 *
 *   GET  /a/:token   review page (never changes anything)
 *   POST /a/:token   action=approve [note] | action=reject reason=…
 *
 * The decision runs through the same decideDoc / decideMin as the dashboard, as that user, so
 * the segregation-of-duties check, stock check, audit trail and result email are identical.
 */
const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { loadPermissions, hasPermission } = require('../middleware/permissions');
const { mailConfig } = require('../services/mailer');
const M = require('../services/pmMail');
const S = require('../services/pmStock');

const internals = () => require('./packing')._internal;

async function resolve(raw) {
  const tok = await M.findToken(raw);
  if (!tok || new Date(tok.expires_at) < new Date()) return { error: 'invalid' };
  const userRow = (await pool.query('SELECT * FROM users WHERE id = $1 AND is_active = true AND deleted_at IS NULL', [tok.user_id])).rows[0];
  if (!userRow) return { error: 'invalid' };
  const access = await loadPermissions(pool, userRow);
  const user = { id: userRow.id, roleKey: access.roleKey, roleName: access.roleName, permissions: access.permissions, name: userRow.name, email: userRow.email, employeeId: userRow.employee_id, language: userRow.language };
  const ids = await S.getSetting(pool, 'approver_user_ids', []);
  const list = Array.isArray(ids) ? ids.map(Number) : [];
  const approver = String(access.roleKey).toLowerCase() === 'super_admin' || list.includes(Number(userRow.id)) || (!list.length && hasPermission(user, 'parts', 'delete'));
  const req = { user, pm: { read: true, write: hasPermission(user, 'parts', 'write'), approver, admin: ['super_admin', 'admin'].includes(String(access.roleKey).toLowerCase()) }, body: {} };
  if (tok.kind === 'min') {
    const row = (await pool.query(`SELECT r.*, i.code, i.description FROM pm_min_requests r JOIN pm_item i ON i.id = r.item_id WHERE r.id = $1`, [tok.target_id])).rows[0];
    if (!row) return { error: 'invalid' };
    if (tok.used_at || row.status !== 'pending' || !approver) return { error: 'gone', kind: 'min', row, user };
    return { tok, kind: 'min', row, user, req };
  }
  const doc = await internals().loadDoc(pool, tok.target_id);
  if (!doc) return { error: 'invalid' };
  if (tok.used_at || doc.status !== 'pending' || !internals().permissionsFor(req, doc).approve) return { error: 'gone', kind: 'doc', row: doc, user };
  return { tok, kind: 'doc', row: doc, user, req };
}

const send = (res, out) => res.status(out.status).type('html').send(out.html);
const titleOf = (r) => (r.kind === 'min' ? r.row.req_no : r.row.doc_no);
const linkOf = (r) => `${mailConfig().appUrl}${r.kind === 'min' ? '/packing/approvals' : `/packing/docs/${r.row.id}`}`;

function errorPage(res, r, lang) {
  if (r.error === 'gone') {
    const st = (M.tr(lang, 'statuses') || {})[r.row.status] || r.row.status;
    return send(res, M.page({ lang, title: titleOf(r), eyebrow: M.tr(lang, 'reviewTitle'), status: 410,
      inner: M.resultBody(M.esc(M.tr(lang, 'gone')), M.esc(M.tr(lang, 'goneDetail', { status: st })), `<a class="link" href="${linkOf(r)}">${M.esc(M.tr(lang, 'open'))} →</a>`) }));
  }
  return send(res, M.page({ lang, title: M.tr(lang, 'reviewTitle'), eyebrow: 'Greencore Packing Material', status: 404,
    inner: M.resultBody(M.esc(M.tr(lang, 'invalid')), M.esc(M.tr(lang, 'invalidDetail')), `<a class="link" href="${mailConfig().appUrl}/packing/approvals">${M.esc(M.tr(lang, 'open'))} →</a>`) }));
}
const body = (r, lang, err) => (r.kind === 'min' ? M.minReviewBody(lang, { ...r.row, from_min: Number(r.row.from_min), to_min: Number(r.row.to_min) }, r.user, err) : M.docReviewBody(lang, r.row, r.user, err));

router.get('/a/:token', async (req, res) => {
  try {
    const r = await resolve(req.params.token);
    const lang = M.langOf(r.user);
    if (r.error) return errorPage(res, r, lang);
    send(res, M.page({ lang, title: titleOf(r), eyebrow: M.tr(lang, 'reviewTitle'), inner: body(r, lang) }));
  } catch (err) {
    console.error('[packing-mail] review page error:', err.message);
    res.status(500).type('html').send('<p style="font-family:sans-serif;padding:24px">Something went wrong. Please open the dashboard instead.</p>');
  }
});

router.post('/a/:token', async (req, res) => {
  try {
    const r = await resolve(req.params.token);
    const lang = M.langOf(r.user);
    if (r.error) return errorPage(res, r, lang);
    const action = String((req.body && req.body.action) || '');
    const note = String((req.body && req.body.note) || '').trim().slice(0, 300);
    const reason = String((req.body && req.body.reason) || '').trim().slice(0, 500);
    if (action !== 'approve' && action !== 'reject') return res.status(400).type('html').send('Bad request');
    if (action === 'reject' && !reason) return send(res, M.page({ lang, title: titleOf(r), eyebrow: M.tr(lang, 'reviewTitle'), status: 400, inner: body(r, lang, M.tr(lang, 'needReason')) }));
    try {
      if (r.kind === 'min') await internals().decideMin(r.req, r.row.id, action, action === 'approve' ? note : reason, 'email');
      else await internals().decideDoc(r.req, r.row.id, action, action === 'approve' ? note : reason, 'email');
    } catch (err) {
      return send(res, M.page({ lang, title: titleOf(r), eyebrow: M.tr(lang, 'reviewTitle'), status: err.status || 409, inner: body(r, lang, err.message || 'Could not record the decision.') }));
    }
    await M.markUsed(r.tok.id, action);
    const ok = action === 'approve';
    return send(res, M.page({ lang, title: titleOf(r), eyebrow: M.tr(lang, 'reviewTitle'),
      chip: ok ? { text: M.tr(lang, 'statuses').approved, bg: M.C.okBg, fg: M.C.ok } : { text: M.tr(lang, 'statuses').rejected, bg: M.C.warnBg, fg: M.C.warn },
      inner: M.resultBody(`${ok ? '✓' : '✗'} ${M.esc(M.tr(lang, ok ? 'doneApproved' : 'doneRejected'))}`, M.esc(ok ? note : reason), `<a class="link" href="${linkOf(r)}">${M.esc(M.tr(lang, 'open'))} →</a>`) }));
  } catch (err) {
    console.error('[packing-mail] action error:', err.message);
    res.status(500).type('html').send('<p style="font-family:sans-serif;padding:24px">Something went wrong. Please open the dashboard instead.</p>');
  }
});

module.exports = router;
