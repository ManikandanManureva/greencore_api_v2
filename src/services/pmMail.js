'use strict';
/**
 * Packing Material email: approval requests the SCM approver can act on from the inbox, and the
 * result notice to the Production Admin. Same mechanics as procurement (services/procMail.js):
 * the email link opens a small review page (no login) and only the page's buttons act, links are
 * personal, single-use, valid 7 days and die as soon as the document leaves "waiting".
 * Tokens: pm_mail_actions keeps the SHA-256 only.
 */
const crypto = require('crypto');
const pool = require('../config/database');
const { mailEnabled, sendMail, mailConfig } = require('./mailer');
const { esc, langOf, C } = require('./procMail');

const TOKEN_DAYS = 7;
const MAX_LINES = 14;

const TYPE_LABELS = {
  en: { OPENING: 'Opening balance', RECEIVE: 'Stock IN (LPB)', TO_PROD: 'Transfer to Production', SOLD: 'Delivery', RETURN_WH: 'Return to Warehouse', RECLASS: 'Change of purpose', PROD_USE: 'Production consumption', DAMAGE: 'Scrap / waste container', ADJ: 'Stock adjustment', MIN: 'Minimum stock change' },
  id: { OPENING: 'Saldo awal', RECEIVE: 'Stock IN (LPB)', TO_PROD: 'Transfer ke Production', SOLD: 'Pengiriman', RETURN_WH: 'Retur ke Warehouse', RECLASS: 'Ubah tujuan', PROD_USE: 'Pemakaian produksi', DAMAGE: 'Scrap / wadah waste', ADJ: 'Penyesuaian stok', MIN: 'Perubahan minimum stok' },
};
const PLACE = {
  en: { G: 'Warehouse', P: 'Production', S: 'For sale', U: 'Circulation' },
  id: { G: 'Warehouse', P: 'Production', S: 'Dijual', U: 'Diputar produksi' },
};
const T = {
  en: {
    brand: 'Packing Material', eyebrow: 'Packing Material · approval needed', subject: 'Approval needed: {type} {no}',
    hi: 'Hi {name},', intro: '{by} submitted <b>{type} {no}</b> dated {date}. Stock changes only after you approve it.',
    minIntro: '{by} asks to change the minimum stock of <b>{code}</b> from {from} to {to}.',
    lines: 'Lines ({n})', item: 'Item', place: 'From / at', qty: 'Qty', more: 'and {n} more line(s) on the review page',
    cta: 'Review & approve', open: 'Open in dashboard',
    footer: 'This link is personal to you and valid for {days} days. Decisions made from it go on the audit trail like decisions made in the dashboard.',
    approvedSubject: 'Approved: {type} {no}', rejectedSubject: 'Rejected: {type} {no}',
    approvedIntro: '{actor} approved <b>{type} {no}</b>. The stock is updated.', rejectedIntro: '{actor} rejected <b>{type} {no}</b>. Edit it and submit again.',
    minApprovedIntro: '{actor} approved the new minimum stock for <b>{code}</b>: {to}.', minRejectedIntro: '{actor} rejected the minimum stock change for <b>{code}</b>.',
    reason: 'Reason', note: 'Note', reviewTitle: 'Review packing document', asUser: 'Signed in by link as {name}',
    approve: 'Approve', approveHint: 'Note for the record (optional)', reject: 'Reject', rejectHint: 'Reason for the Production Admin (required)',
    confirmApprove: 'Approve {no}? Stock is updated straight away.', confirmReject: 'Reject {no}?',
    doneApproved: 'Approved — stock updated.', doneRejected: 'Rejected — the Production Admin has been told.',
    gone: 'This document has already been handled.', goneDetail: 'Current status: {status}.', invalid: 'This link has expired or is no longer valid.',
    invalidDetail: 'Open the dashboard to see the document.', needReason: 'Please give a reason.',
    generatedBy: 'Greencore Packing Material · PT Greencore Resources Indonesia', partner: 'Customer / supplier', invoice: 'Invoice', bags: 'Bags', machine: 'Line', reasonLbl: 'Reason / note',
    statuses: { draft: 'Draft', pending: 'Waiting for approval', posted: 'Posted', rejected: 'Rejected', cancelled: 'Cancelled', approved: 'Approved' },
  },
  id: {
    brand: 'Packing Material', eyebrow: 'Packing Material · perlu persetujuan', subject: 'Perlu persetujuan: {type} {no}',
    hi: 'Halo {name},', intro: '{by} mengajukan <b>{type} {no}</b> tanggal {date}. Stok baru berubah setelah Anda setujui.',
    minIntro: '{by} mengajukan perubahan minimum stok <b>{code}</b> dari {from} menjadi {to}.',
    lines: 'Baris ({n})', item: 'Item', place: 'Dari / di', qty: 'Jml', more: 'dan {n} baris lainnya di halaman tinjauan',
    cta: 'Tinjau & setujui', open: 'Buka di dashboard',
    footer: 'Tautan ini khusus untuk Anda dan berlaku {days} hari. Keputusan lewat tautan ini tercatat di jejak audit sama seperti dari dashboard.',
    approvedSubject: 'Disetujui: {type} {no}', rejectedSubject: 'Ditolak: {type} {no}',
    approvedIntro: '{actor} menyetujui <b>{type} {no}</b>. Stok sudah diperbarui.', rejectedIntro: '{actor} menolak <b>{type} {no}</b>. Perbaiki lalu ajukan lagi.',
    minApprovedIntro: '{actor} menyetujui minimum stok baru <b>{code}</b>: {to}.', minRejectedIntro: '{actor} menolak perubahan minimum stok <b>{code}</b>.',
    reason: 'Alasan', note: 'Catatan', reviewTitle: 'Tinjau dokumen packing', asUser: 'Masuk lewat tautan sebagai {name}',
    approve: 'Setujui', approveHint: 'Catatan (opsional)', reject: 'Tolak', rejectHint: 'Alasan untuk Admin Produksi (wajib)',
    confirmApprove: 'Setujui {no}? Stok langsung diperbarui.', confirmReject: 'Tolak {no}?',
    doneApproved: 'Disetujui — stok diperbarui.', doneRejected: 'Ditolak — Admin Produksi sudah diberi tahu.',
    gone: 'Dokumen ini sudah diproses.', goneDetail: 'Status saat ini: {status}.', invalid: 'Tautan ini sudah kedaluwarsa atau tidak berlaku lagi.',
    invalidDetail: 'Buka dashboard untuk melihat dokumen.', needReason: 'Mohon tulis alasannya.',
    generatedBy: 'Greencore Packing Material · PT Greencore Resources Indonesia', partner: 'Customer / supplier', invoice: 'Invoice', bags: 'Bag', machine: 'Line', reasonLbl: 'Alasan / catatan',
    statuses: { draft: 'Draft', pending: 'Menunggu persetujuan', posted: 'Posted', rejected: 'Ditolak', cancelled: 'Dibatalkan', approved: 'Disetujui' },
  },
};
function tr(lang, key, vars = {}) {
  const dict = T[lang] || T.en;
  const s = dict[key] != null ? dict[key] : T.en[key] != null ? T.en[key] : key;
  return typeof s === 'string' ? s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k]))) : s;
}
const typeLabel = (lang, t) => (TYPE_LABELS[lang] || TYPE_LABELS.en)[t] || t;
const fmtQty = (n) => { const x = Number(n); return Number.isInteger(x) ? x.toLocaleString('en-US') : x.toLocaleString('en-US', { maximumFractionDigits: 2 }); };
const fmtDay = (v) => { const s = String(v || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : '-'; };
const font = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";

// ─── tokens ──────────────────────────────────────────────────────────────────
async function createToken({ kind, targetId, userId }) {
  const raw = crypto.randomBytes(24).toString('base64url');
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  await pool.query(
    `INSERT INTO pm_mail_actions (token_hash, kind, target_id, user_id, expires_at) VALUES ($1,$2,$3,$4, NOW() + ($5 || ' days')::interval)`,
    [hash, kind, targetId, userId, String(TOKEN_DAYS)]);
  return raw;
}
async function findToken(raw) {
  if (!raw || !/^[A-Za-z0-9_-]{20,64}$/.test(raw)) return null;
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const r = await pool.query('SELECT * FROM pm_mail_actions WHERE token_hash = $1', [hash]);
  return r.rows[0] || null;
}
async function markUsed(id, action) {
  await pool.query('UPDATE pm_mail_actions SET used_at = NOW(), used_action = $2 WHERE id = $1', [id, action]);
}

// ─── html ────────────────────────────────────────────────────────────────────
function shell({ appUrl, lang, eyebrow, title, chip, body, cta, footerNote }) {
  const logo = `${appUrl}/brand-mark.png`;
  const chipHtml = chip ? `<span style="display:inline-block;margin-left:8px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:${chip.bg};color:${chip.fg};vertical-align:middle">${esc(chip.text)}</span>` : '';
  const ctaHtml = cta ? `<tr><td style="padding:6px 28px 26px"><table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%"><tr>
      <td align="center" style="border-radius:12px;background:${C.primary}"><a href="${cta.href}" style="display:block;padding:15px 20px;${font}font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:12px">${esc(cta.label)}</a></td></tr></table>
      ${cta.secondary ? `<p style="margin:12px 0 0;text-align:center;${font}font-size:13px"><a href="${cta.secondary.href}" style="color:${C.primary};text-decoration:none">${esc(cta.secondary.label)}</a></p>` : ''}</td></tr>` : '';
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};${font}color:${C.text}">
<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="background:${C.bg}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="max-width:600px">
  <tr><td style="padding:0 6px 14px"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
    <td style="padding-right:10px"><img src="${logo}" width="34" height="29" alt="" style="display:block;border:0"></td>
    <td style="${font}font-size:15px;font-weight:800;color:${C.text}">Greencore <span style="font-weight:500;color:${C.muted}">${esc(tr(lang, 'brand'))}</span></td></tr></table></td></tr>
  <tr><td style="background:${C.card};border:1px solid ${C.line};border-radius:18px;overflow:hidden">
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
      <tr><td style="height:6px;background:${C.primary};font-size:0;line-height:0">&nbsp;</td></tr>
      <tr><td style="padding:24px 28px 6px"><div style="${font}font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:${C.muted}">${esc(eyebrow)}</div>
        <div style="${font}font-size:24px;font-weight:800;margin-top:6px;color:${C.text}">${esc(title)}${chipHtml}</div></td></tr>
      ${body}${ctaHtml}
    </table></td></tr>
  <tr><td style="padding:16px 10px 0;${font}font-size:12px;line-height:18px;color:${C.muted};text-align:center">${footerNote ? `${footerNote}<br>` : ''}${esc(tr(lang, 'generatedBy'))}</td></tr>
</table></td></tr></table></body></html>`;
}
const para = (html) => `<tr><td style="padding:10px 28px 0;${font}font-size:15px;line-height:23px;color:${C.text}">${html}</td></tr>`;

function factsOf(lang, doc) {
  const f = [];
  if (doc.partner) f.push([tr(lang, 'partner'), doc.partner]);
  if (doc.invoice_no) f.push([tr(lang, 'invoice'), doc.invoice_no]);
  if (doc.machine) f.push([tr(lang, 'machine'), doc.machine]);
  if (doc.bag_count) f.push([tr(lang, 'bags'), String(doc.bag_count)]);
  const why = [doc.use_purpose, doc.cause, doc.note].filter(Boolean).join(' · ');
  if (why) f.push([tr(lang, 'reasonLbl'), why]);
  return f;
}
function factsHtml(facts) {
  if (!facts.length) return '';
  return `<tr><td style="padding:16px 28px 0"><table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="background:${C.chip};border-radius:14px">${facts.map(([k, v]) => `<tr><td style="padding:8px 12px;${font}"><div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${C.muted}">${esc(k)}</div><div style="font-size:14px;font-weight:600;color:${C.text};margin-top:2px">${esc(v)}</div></td></tr>`).join('')}</table></td></tr>`;
}
function linePlace(lang, doc, l) {
  const P = PLACE[lang] || PLACE.en;
  if (doc.doc_type === 'TO_PROD') return `${P.G} → ${P.P} · ${P[l.purpose]}`;
  if (doc.doc_type === 'RETURN_WH') return `${P.P} → ${P.G} · ${P[l.purpose]}`;
  if (doc.doc_type === 'RECLASS') return `${P[l.loc]} · ${P[l.purpose]} → ${P[l.purpose === 'S' ? 'U' : 'S']}`;
  return `${P[l.loc]} · ${P[l.purpose]}${l.dir ? ` · ${l.dir}` : ''}`;
}
function linesHtml(lang, doc, limit) {
  const lines = doc.lines || [];
  const shown = limit ? lines.slice(0, limit) : lines;
  const trs = shown.map((l, i) => `<tr style="background:${i % 2 ? '#fafbfd' : '#fff'}">
    <td style="padding:8px 10px;border-top:1px solid ${C.line};${font}font-size:13px;vertical-align:top"><div style="font-weight:700">${esc(l.code)}</div><div style="color:${C.muted};font-size:12px">${esc(l.description)}</div></td>
    <td style="padding:8px 10px;border-top:1px solid ${C.line};${font}font-size:12.5px;color:${C.muted};vertical-align:top">${esc(linePlace(lang, doc, l))}</td>
    <td align="right" style="padding:8px 10px;border-top:1px solid ${C.line};${font}font-size:14px;font-weight:700;vertical-align:top;white-space:nowrap">${fmtQty(l.qty)} <span style="font-weight:500;color:${C.muted};font-size:12px">${esc(l.uom || '')}</span></td></tr>`).join('');
  const more = lines.length > shown.length ? `<tr><td colspan="3" style="padding:9px 10px;border-top:1px solid ${C.line};${font}font-size:12.5px;color:${C.muted};font-style:italic">${esc(tr(lang, 'more', { n: lines.length - shown.length }))}</td></tr>` : '';
  return `<tr><td style="padding:18px 28px 0"><div style="${font}font-size:12px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;color:${C.muted};margin-bottom:8px">${esc(tr(lang, 'lines', { n: lines.length }))}</div>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="border:1px solid ${C.line};border-radius:12px;border-collapse:separate;overflow:hidden">
    <tr><th align="left" style="padding:8px 10px;${font}font-size:11px;text-transform:uppercase;color:${C.muted};background:${C.chip}">${esc(tr(lang, 'item'))}</th><th align="left" style="padding:8px 10px;${font}font-size:11px;text-transform:uppercase;color:${C.muted};background:${C.chip}">${esc(tr(lang, 'place'))}</th><th align="right" style="padding:8px 10px;${font}font-size:11px;text-transform:uppercase;color:${C.muted};background:${C.chip}">${esc(tr(lang, 'qty'))}</th></tr>
    ${trs}${more}</table></td></tr>`;
}

async function sendDocApproval({ doc, user }) {
  const lang = langOf(user);
  const appUrl = mailConfig().appUrl;
  const token = await createToken({ kind: 'doc', targetId: doc.id, userId: user.id });
  const link = `${appUrl}/api/packing/mail/a/${token}`;
  const dash = `${appUrl}/packing/docs/${doc.id}`;
  const vars = { by: esc(doc.created_by || ''), type: esc(typeLabel(lang, doc.doc_type)), no: esc(doc.doc_no), date: fmtDay(doc.doc_date) };
  const html = shell({ appUrl, lang, eyebrow: tr(lang, 'eyebrow'), title: doc.doc_no, chip: null,
    body: para(`${esc(tr(lang, 'hi', { name: user.name }))}<br>${tr(lang, 'intro', vars)}`) + factsHtml(factsOf(lang, doc)) + linesHtml(lang, doc, MAX_LINES) + '<tr><td style="height:22px"></td></tr>',
    cta: { href: link, label: tr(lang, 'cta'), secondary: { href: dash, label: tr(lang, 'open') } }, footerNote: esc(tr(lang, 'footer', { days: TOKEN_DAYS })) });
  const text = [`${doc.doc_no} — ${typeLabel(lang, doc.doc_type)}`, '', ...(doc.lines || []).slice(0, MAX_LINES).map((l) => `- ${l.code} ${fmtQty(l.qty)} ${l.uom || ''}`), '', `${tr(lang, 'cta')}: ${link}`].join('\n');
  return sendMail({ to: user.email, subject: tr(lang, 'subject', { type: typeLabel(lang, doc.doc_type), no: doc.doc_no }), html, text });
}

async function sendMinApproval({ reqRow, user }) {
  const lang = langOf(user);
  const appUrl = mailConfig().appUrl;
  const token = await createToken({ kind: 'min', targetId: reqRow.id, userId: user.id });
  const link = `${appUrl}/api/packing/mail/a/${token}`;
  const vars = { by: esc(reqRow.requested_by || ''), code: esc(reqRow.code), from: fmtQty(reqRow.from_min), to: fmtQty(reqRow.to_min) };
  const html = shell({ appUrl, lang, eyebrow: tr(lang, 'eyebrow'), title: reqRow.req_no, chip: null,
    body: para(`${esc(tr(lang, 'hi', { name: user.name }))}<br>${tr(lang, 'minIntro', vars)}`) + factsHtml([[tr(lang, 'item'), `${reqRow.code} · ${reqRow.description || ''}`], [tr(lang, 'reason'), reqRow.reason]]) + '<tr><td style="height:22px"></td></tr>',
    cta: { href: link, label: tr(lang, 'cta'), secondary: { href: `${appUrl}/packing/approvals`, label: tr(lang, 'open') } }, footerNote: esc(tr(lang, 'footer', { days: TOKEN_DAYS })) });
  return sendMail({ to: user.email, subject: tr(lang, 'subject', { type: typeLabel(lang, 'MIN'), no: reqRow.code }), html, text: `${reqRow.code}: ${reqRow.from_min} → ${reqRow.to_min}\n${reqRow.reason}\n${link}` });
}

async function sendResult({ kind = 'doc', row, user, decision, actor, reason }) {
  const lang = langOf(user);
  const appUrl = mailConfig().appUrl;
  const ok = decision === 'approve';
  const isMin = kind === 'min';
  const vars = isMin ? { actor: esc(actor), code: esc(row.code), to: fmtQty(row.to_min) } : { actor: esc(actor), type: esc(typeLabel(lang, row.doc_type)), no: esc(row.doc_no) };
  const intro = isMin ? (ok ? 'minApprovedIntro' : 'minRejectedIntro') : (ok ? 'approvedIntro' : 'rejectedIntro');
  const reasonHtml = reason ? factsHtml([[ok ? tr(lang, 'note') : tr(lang, 'reason'), reason]]) : '';
  const title = isMin ? row.req_no : row.doc_no;
  const html = shell({ appUrl, lang, eyebrow: tr(lang, 'brand'), title, chip: ok ? { text: tr(lang, 'statuses').approved, bg: C.okBg, fg: C.ok } : { text: tr(lang, 'statuses').rejected, bg: C.warnBg, fg: C.warn },
    body: para(`${esc(tr(lang, 'hi', { name: user.name }))}<br>${tr(lang, intro, vars)}`) + reasonHtml + (isMin ? '' : linesHtml(lang, row, MAX_LINES)) + '<tr><td style="height:22px"></td></tr>',
    cta: { href: isMin ? `${appUrl}/packing/items` : `${appUrl}/packing/docs/${row.id}`, label: tr(lang, 'open') } });
  const subject = isMin ? `${ok ? '✓' : '✗'} ${typeLabel(lang, 'MIN')} ${row.code}` : tr(lang, ok ? 'approvedSubject' : 'rejectedSubject', { type: typeLabel(lang, row.doc_type), no: row.doc_no });
  return sendMail({ to: user.email, subject, html, text: `${title}: ${ok ? 'approved' : 'rejected'}${reason ? ` — ${reason}` : ''}` });
}

// ─── review page (no login, by token) ────────────────────────────────────────
function page({ lang, title, eyebrow, chip, inner, status = 200 }) {
  const appUrl = mailConfig().appUrl;
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
  body{margin:0;background:${C.bg};${font}color:${C.text}}.wrap{max-width:640px;margin:0 auto;padding:20px 12px 40px}
  .brand{display:flex;align-items:center;gap:10px;padding:2px 6px 14px;font-weight:800;font-size:15px}.brand span{font-weight:500;color:${C.muted}}
  .card{background:#fff;border:1px solid ${C.line};border-radius:18px;overflow:hidden}.bar{height:6px;background:${C.primary}}
  .pad{padding:22px 22px 0}.eyebrow{font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:${C.muted}}
  h1{margin:6px 0 0;font-size:24px;font-weight:800}.chip{display:inline-block;margin-left:8px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;text-transform:uppercase;vertical-align:middle}
  p{font-size:15px;line-height:23px;margin:10px 0 0}table{width:100%;border-collapse:separate;border-spacing:0}
  .facts{background:${C.chip};border-radius:14px;margin-top:14px}.facts td{padding:8px 12px}.k{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${C.muted}}.v{font-size:14px;font-weight:600;margin-top:2px}
  .items{border:1px solid ${C.line};border-radius:12px;overflow:hidden;margin-top:8px}.items th{text-align:left;padding:8px 10px;font-size:11px;text-transform:uppercase;color:${C.muted};background:${C.chip}}
  .items td{padding:8px 10px;border-top:1px solid ${C.line};font-size:13.5px;vertical-align:top}.s{color:${C.muted};font-size:12px}
  .sec{font-size:12px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;color:${C.muted};margin:18px 0 0}
  .actions{padding:22px;display:grid;gap:14px;margin-top:8px;border-top:1px solid ${C.line};background:#fafbfd}
  form{margin:0;display:grid;gap:8px}label{font-size:12px;font-weight:700;color:${C.muted}}
  textarea,input{width:100%;box-sizing:border-box;border:1px solid ${C.line};border-radius:10px;padding:10px 12px;font:inherit;font-size:14px}
  button{border:0;border-radius:12px;padding:15px 18px;font:inherit;font-size:16px;font-weight:700;cursor:pointer;width:100%}
  .ok{background:${C.ok};color:#fff}.back{background:#fff;color:${C.warn};border:1.5px solid #fecdca}
  .result{padding:26px 22px;text-align:center}.big{font-size:22px;font-weight:800}.sub{margin-top:8px;color:${C.muted};font-size:14px}
  .foot{margin-top:16px;text-align:center;font-size:12px;color:${C.muted}}.err{margin:0 22px;padding:10px 12px;border-radius:10px;background:${C.warnBg};color:${C.warn};font-size:13.5px;font-weight:600}
  a.link{color:${C.primary};text-decoration:none;font-weight:600}
</style></head><body><div class="wrap">
  <div class="brand"><img src="${appUrl}/brand-mark.png" width="34" height="29" alt="">Greencore&nbsp;<span>${esc(tr(lang, 'brand'))}</span></div>
  <div class="card"><div class="bar"></div>
    <div class="pad"><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}${chip ? `<span class="chip" style="background:${chip.bg};color:${chip.fg}">${esc(chip.text)}</span>` : ''}</h1></div>
    ${inner}
  </div><div class="foot">${esc(tr(lang, 'generatedBy'))}</div></div></body></html>`;
  return { status, html };
}
function actionsHtml(lang, no, errorMsg) {
  return `${errorMsg ? `<div class="err">${esc(errorMsg)}</div>` : ''}
    <div class="actions">
      <form method="post" onsubmit="return confirm(${esc(JSON.stringify(tr(lang, 'confirmApprove', { no })))})"><input type="hidden" name="action" value="approve">
        <label>${esc(tr(lang, 'approveHint'))}</label><input name="note" maxlength="300" autocomplete="off"><button class="ok" type="submit">✓ ${esc(tr(lang, 'approve'))}</button></form>
      <form method="post" onsubmit="return confirm(${esc(JSON.stringify(tr(lang, 'confirmReject', { no })))})"><input type="hidden" name="action" value="reject">
        <label>${esc(tr(lang, 'rejectHint'))}</label><textarea name="reason" rows="2" maxlength="500" required></textarea><button class="back" type="submit">✗ ${esc(tr(lang, 'reject'))}</button></form>
    </div>`;
}
function docReviewBody(lang, doc, user, errorMsg) {
  const vars = { by: esc(doc.created_by || ''), type: esc(typeLabel(lang, doc.doc_type)), no: esc(doc.doc_no), date: fmtDay(doc.doc_date) };
  const facts = factsOf(lang, doc);
  const trs = (doc.lines || []).map((l) => `<tr><td><div style="font-weight:700">${esc(l.code)}</div><div class="s">${esc(l.description)}</div></td><td class="s">${esc(linePlace(lang, doc, l))}</td><td style="text-align:right;font-weight:700;white-space:nowrap">${fmtQty(l.qty)} <span class="s">${esc(l.uom || '')}</span></td></tr>`).join('');
  return `<div class="pad"><p>${tr(lang, 'intro', vars)}</p>
      ${facts.length ? `<table class="facts">${facts.map(([k, v]) => `<tr><td><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></td></tr>`).join('')}</table>` : ''}
      <div class="sec">${esc(tr(lang, 'lines', { n: (doc.lines || []).length }))}</div>
      <table class="items"><tr><th>${esc(tr(lang, 'item'))}</th><th>${esc(tr(lang, 'place'))}</th><th style="text-align:right">${esc(tr(lang, 'qty'))}</th></tr>${trs}</table>
      <p class="s" style="margin:14px 0 18px">${esc(tr(lang, 'asUser', { name: user.name }))}</p></div>${actionsHtml(lang, doc.doc_no, errorMsg)}`;
}
function minReviewBody(lang, row, user, errorMsg) {
  const vars = { by: esc(row.requested_by || ''), code: esc(row.code), from: fmtQty(row.from_min), to: fmtQty(row.to_min) };
  return `<div class="pad"><p>${tr(lang, 'minIntro', vars)}</p>
      <table class="facts"><tr><td><div class="k">${esc(tr(lang, 'item'))}</div><div class="v">${esc(row.code)} · ${esc(row.description || '')}</div></td></tr><tr><td><div class="k">${esc(tr(lang, 'reason'))}</div><div class="v">${esc(row.reason)}</div></td></tr></table>
      <p class="s" style="margin:14px 0 18px">${esc(tr(lang, 'asUser', { name: user.name }))}</p></div>${actionsHtml(lang, row.code, errorMsg)}`;
}
function resultBody(big, sub, extra) {
  return `<div class="result"><div class="big">${big}</div>${sub ? `<div class="sub">${sub}</div>` : ''}${extra ? `<div class="sub" style="margin-top:14px">${extra}</div>` : ''}</div>`;
}

module.exports = {
  mailEnabled, tr, typeLabel, langOf, esc, C, createToken, findToken, markUsed,
  sendDocApproval, sendMinApproval, sendResult, page, docReviewBody, minReviewBody, resultBody,
};
