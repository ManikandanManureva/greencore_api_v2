/**
 * Payment Request emails: the people who must act next get one message with the essentials and
 * a button into the dashboard; the requester hears back when the request is approved, returned,
 * rejected or paid. Same visual shell as the procurement emails. Never throws into a request.
 */
const pool = require('../config/database');
const { mailEnabled, sendMail, mailConfig } = require('./mailer');
const { langOf, userById, esc } = require('./procMail');

const C = { bg: '#eef2f7', card: '#ffffff', text: '#0f172a', muted: '#64748b', line: '#e2e8f0', primary: '#0e5a4a', primaryDark: '#0a4538', ok: '#15803d', okBg: '#ecfdf3', warn: '#b42318', warnBg: '#fef3f2', chip: '#f1f5f9', info: '#1d4ed8', infoBg: '#eff6ff' };
const font = 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;';
const SYM = { IDR: 'Rp', USD: 'US$', EUR: '€', SGD: 'S$', CNY: 'CN¥', JPY: '¥' };
function money(v, cur) { const n = Number(v) || 0; const d = cur === 'IDR' || cur === 'JPY' ? 0 : 2; return `${SYM[cur] || cur} ${n.toLocaleString('id-ID', { minimumFractionDigits: d, maximumFractionDigits: d })}`; }
function fmtDate(v) { if (!v) return '-'; const d = new Date(v); return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); }

const T = {
  en: {
    brand: 'Payment Request', hi: 'Hi {name},', generated: 'Sent automatically by the Greencore dashboard.',
    reviewEyebrow: 'Awaiting your review', reviewSubject: '[PR] {pr} awaiting {stage}: {vendor}, {amount}',
    reviewIntro: '<b>{requester}</b> submitted a payment request that is waiting for your <b>{stage}</b>.',
    reminder: 'Reminder', reminderIntro: 'This payment request is still waiting for your <b>{stage}</b>.',
    transferEyebrow: 'Ready for transfer', transferSubject: '[PR] {pr} approved — ready to transfer {amount} to {vendor}',
    transferIntro: 'Fully approved. Please transfer <b>{amount}</b> to <b>{vendor}</b> and tick it in Bank Transfers.',
    checkEyebrow: 'Transfer to confirm', checkSubject: '[PR] {pr} transferred by {actor} — please confirm',
    checkIntro: '<b>{actor}</b> entered the transfer of <b>{amount}</b> to <b>{vendor}</b> in the bank. Please check it against the statement and confirm.',
    approvedEyebrow: 'Approved', approvedSubject: '[PR] {pr} approved, ready for transfer', approvedIntro: 'Your payment request to <b>{vendor}</b> is fully approved and in the transfer queue.',
    returnedEyebrow: 'Sent back for correction', returnedSubject: '[PR] {pr} returned: please correct', returnedIntro: '<b>{actor}</b> sent your payment request back. Fix what is asked and resubmit.',
    rejectedEyebrow: 'Rejected', rejectedSubject: '[PR] {pr} rejected', rejectedIntro: '<b>{actor}</b> rejected your payment request. It cannot be resubmitted; raise a new one if needed.',
    finalReturnedEyebrow: 'Transfer queried', finalReturnedSubject: '[PR] {pr}: final check found a problem', finalReturnedIntro: '<b>{actor}</b> could not confirm the transfer. The request is back in the transfer queue with this note:',
    paidEyebrow: 'Paid', paidSubject: '[PR] {pr} paid: {amount} to {vendor}', paidIntro: 'The transfer to <b>{vendor}</b> is complete and confirmed.',
    reason: 'Reason', note: 'Note', vendor: 'Vendor', amount: 'Net to transfer', due: 'Due date', purpose: 'Purpose', requester: 'Requested by', type: 'Type', invoices: 'Invoices', account: 'Pay to', open: 'Open in dashboard', stageOf: 'Stage {n} of {total}',
  },
  id: {
    brand: 'Payment Request', hi: 'Halo {name},', generated: 'Dikirim otomatis oleh dashboard Greencore.',
    reviewEyebrow: 'Menunggu review Anda', reviewSubject: '[PR] {pr} menunggu {stage}: {vendor}, {amount}',
    reviewIntro: '<b>{requester}</b> mengajukan payment request yang menunggu <b>{stage}</b> Anda.',
    reminder: 'Pengingat', reminderIntro: 'Payment request ini masih menunggu <b>{stage}</b> Anda.',
    transferEyebrow: 'Siap ditransfer', transferSubject: '[PR] {pr} disetujui — siap transfer {amount} ke {vendor}',
    transferIntro: 'Sudah disetujui penuh. Mohon transfer <b>{amount}</b> ke <b>{vendor}</b> lalu tandai di menu Transfer bank.',
    checkEyebrow: 'Transfer perlu dikonfirmasi', checkSubject: '[PR] {pr} ditransfer oleh {actor} — mohon dicek',
    checkIntro: '<b>{actor}</b> sudah menginput transfer <b>{amount}</b> ke <b>{vendor}</b> di bank. Mohon cocokkan dengan mutasi lalu konfirmasi.',
    approvedEyebrow: 'Disetujui', approvedSubject: '[PR] {pr} disetujui, siap ditransfer', approvedIntro: 'Payment request Anda ke <b>{vendor}</b> sudah disetujui penuh dan masuk antrean transfer.',
    returnedEyebrow: 'Dikembalikan untuk diperbaiki', returnedSubject: '[PR] {pr} dikembalikan: mohon diperbaiki', returnedIntro: '<b>{actor}</b> mengembalikan payment request Anda. Perbaiki sesuai catatan lalu ajukan ulang.',
    rejectedEyebrow: 'Ditolak', rejectedSubject: '[PR] {pr} ditolak', rejectedIntro: '<b>{actor}</b> menolak payment request Anda. PR ini tidak bisa diajukan ulang; buat PR baru bila perlu.',
    finalReturnedEyebrow: 'Transfer dipertanyakan', finalReturnedSubject: '[PR] {pr}: cek final menemukan masalah', finalReturnedIntro: '<b>{actor}</b> tidak bisa mengonfirmasi transfer ini. PR kembali ke antrean transfer dengan catatan:',
    paidEyebrow: 'Lunas', paidSubject: '[PR] {pr} lunas: {amount} ke {vendor}', paidIntro: 'Transfer ke <b>{vendor}</b> sudah selesai dan dikonfirmasi.',
    reason: 'Alasan', note: 'Catatan', vendor: 'Vendor', amount: 'Nilai bersih ditransfer', due: 'Jatuh tempo', purpose: 'Keperluan', requester: 'Diajukan oleh', type: 'Jenis', invoices: 'Invoice', account: 'Rekening tujuan', open: 'Buka di dashboard', stageOf: 'Tahap {n} dari {total}',
  },
};
function tr(lang, key, vars) { const s = (T[lang] || T.en)[key] || T.en[key] || key; return s.replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : m)); }

function shell({ appUrl, lang, eyebrow, title, chip, bodyHtml, cta, footerNote }) {
  const chipHtml = chip ? `<span style="display:inline-block;margin-left:8px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:${chip.bg};color:${chip.fg};vertical-align:middle">${esc(chip.text)}</span>` : '';
  const ctaHtml = cta ? `<tr><td style="padding:6px 28px 26px"><table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%"><tr><td align="center" style="border-radius:12px;background:${C.primary}"><a href="${cta.href}" style="display:block;padding:15px 20px;${font}font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:12px">${esc(cta.label)} →</a></td></tr></table></td></tr>` : '';
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};${font}color:${C.text}">
<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="background:${C.bg}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="max-width:600px">
  <tr><td style="padding:0 6px 14px"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
    <td style="padding-right:10px"><img src="${appUrl}/brand-mark.png" width="34" height="29" alt="" style="display:block;border:0"></td>
    <td style="${font}font-size:15px;font-weight:800;color:${C.text};letter-spacing:-.01em">Greencore <span style="font-weight:500;color:${C.muted}">${esc(tr(lang, 'brand'))}</span></td></tr></table></td></tr>
  <tr><td style="background:${C.card};border:1px solid ${C.line};border-radius:18px;overflow:hidden"><table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
    <tr><td style="height:6px;background:linear-gradient(90deg,${C.primary},${C.primaryDark});font-size:0;line-height:0">&nbsp;</td></tr>
    <tr><td style="padding:24px 28px 6px"><div style="${font}font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:${C.muted}">${esc(eyebrow)}</div>
      <div style="${font}font-size:24px;font-weight:800;letter-spacing:-.02em;margin-top:6px;color:${C.text}">${esc(title)}${chipHtml}</div></td></tr>
    ${bodyHtml}${ctaHtml}</table></td></tr>
  <tr><td style="padding:16px 10px 0;${font}font-size:12px;line-height:18px;color:${C.muted};text-align:center">${footerNote ? `${footerNote}<br>` : ''}${esc(tr(lang, 'generated'))}</td></tr>
</table></td></tr></table></body></html>`;
}
const paragraph = (html) => `<tr><td style="padding:10px 28px 0;${font}font-size:15px;line-height:23px;color:${C.text}">${html}</td></tr>`;
function facts(lang, row) {
  const v = row.vendor_snap || {};
  const cells = [
    [tr(lang, 'vendor'), esc(v.name || '-')], [tr(lang, 'amount'), `<span style="font-size:16px;font-weight:800">${esc(money(row.remaining != null && row.remaining > 0 && row.remaining < Number(row.net) ? row.remaining : row.net, row.currency))}</span>`],
    [tr(lang, 'due'), esc(fmtDate(row.due_date))], [tr(lang, 'requester'), esc(row.requested_by || '-')],
    [tr(lang, 'type'), esc(row.payment_type || '-')], [tr(lang, 'invoices'), esc(row.invoice_nos || row.reference || '-')],
  ];
  const rows = [];
  for (let i = 0; i < cells.length; i += 2) rows.push(`<tr>${[cells[i], cells[i + 1]].map(([k, val]) => `<td width="50%" style="padding:9px 12px;vertical-align:top;${font}"><div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${C.muted}">${esc(k)}</div><div style="font-size:14px;font-weight:600;color:${C.text};margin-top:2px">${val}</div></td>`).join('')}</tr>`);
  const purpose = row.purpose ? `<tr><td colspan="2" style="padding:9px 12px;border-top:1px solid ${C.line};${font}"><div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${C.muted}">${esc(tr(lang, 'purpose'))}</div><div style="font-size:14px;color:${C.text};margin-top:2px">${esc(row.purpose)}</div></td></tr>` : '';
  const acct = v.account_no ? `<tr><td colspan="2" style="padding:9px 12px;border-top:1px solid ${C.line};${font}"><div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${C.muted}">${esc(tr(lang, 'account'))}</div><div style="font-size:13.5px;color:${C.text};margin-top:2px">${esc(v.bank_name || '')} · <span style="font-family:ui-monospace,Menlo,Consolas,monospace">${esc(v.account_no)}</span> · ${esc(v.beneficiary || '')}</div></td></tr>` : '';
  return `<tr><td style="padding:18px 28px 0"><table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="background:${C.chip};border-radius:14px">${rows.join('')}${purpose}${acct}</table></td></tr>`;
}
const noteBox = (lang, label, text, bad) => (text ? `<tr><td style="padding:14px 28px 0"><div style="padding:12px 14px;border-radius:12px;background:${bad ? C.warnBg : C.infoBg};border:1px solid ${bad ? '#fecdca' : '#bfdbfe'};${font}"><div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${bad ? C.warn : C.info}">${esc(tr(lang, label))}</div><div style="font-size:14px;color:${C.text};margin-top:3px">${esc(text)}</div></div></td></tr>` : '');
const stageChip = (lang, row) => (row.stage_index ? `<tr><td style="padding:16px 28px 0"><div style="display:inline-block;padding:6px 12px;border-radius:999px;background:#e8f1fc;color:${C.primaryDark};${font}font-size:12.5px;font-weight:700">${esc(tr(lang, 'stageOf', { n: row.stage_index, total: row.stage_total }))} · ${esc(row.stage_label || '')}</div></td></tr>` : '');
const spacer = '<tr><td style="height:22px"></td></tr>';

async function send({ user, row, kind, actor, note, href, reminder }) {
  const lang = langOf(user); const appUrl = mailConfig().appUrl;
  const v = row.vendor_snap || {}; const amount = money(row.remaining > 0 && row.remaining < Number(row.net) ? row.remaining : row.net, row.currency);
  const vars = { pr: row.pr_no, vendor: esc(v.name || ''), amount, stage: esc(row.stage_label || ''), requester: esc(row.requested_by || ''), actor: esc(actor || '') };
  const plainVars = { ...vars, vendor: v.name || '', stage: row.stage_label || '', requester: row.requested_by || '', actor: actor || '' };
  const map = {
    review: { eyebrow: reminder ? `${tr(lang, 'reminder')} · ${tr(lang, 'reviewEyebrow')}` : tr(lang, 'reviewEyebrow'), subject: tr(lang, 'reviewSubject', plainVars), intro: tr(lang, reminder ? 'reminderIntro' : 'reviewIntro', vars), chip: null, extra: stageChip(lang, row) },
    transfer: { eyebrow: reminder ? `${tr(lang, 'reminder')} · ${tr(lang, 'transferEyebrow')}` : tr(lang, 'transferEyebrow'), subject: tr(lang, 'transferSubject', plainVars), intro: tr(lang, 'transferIntro', vars), chip: { text: 'Approved', bg: C.okBg, fg: C.ok } },
    check: { eyebrow: reminder ? `${tr(lang, 'reminder')} · ${tr(lang, 'checkEyebrow')}` : tr(lang, 'checkEyebrow'), subject: tr(lang, 'checkSubject', plainVars), intro: tr(lang, 'checkIntro', vars), chip: { text: 'Check', bg: C.infoBg, fg: C.info } },
    approved: { eyebrow: tr(lang, 'approvedEyebrow'), subject: tr(lang, 'approvedSubject', plainVars), intro: tr(lang, 'approvedIntro', vars), chip: { text: 'Approved', bg: C.okBg, fg: C.ok } },
    returned: { eyebrow: tr(lang, 'returnedEyebrow'), subject: tr(lang, 'returnedSubject', plainVars), intro: tr(lang, 'returnedIntro', vars), chip: { text: 'Revise', bg: C.warnBg, fg: C.warn }, extra: noteBox(lang, 'note', note, true) },
    rejected: { eyebrow: tr(lang, 'rejectedEyebrow'), subject: tr(lang, 'rejectedSubject', plainVars), intro: tr(lang, 'rejectedIntro', vars), chip: { text: 'Rejected', bg: C.warnBg, fg: C.warn }, extra: noteBox(lang, 'reason', note, true) },
    final_returned: { eyebrow: tr(lang, 'finalReturnedEyebrow'), subject: tr(lang, 'finalReturnedSubject', plainVars), intro: tr(lang, 'finalReturnedIntro', vars), chip: { text: 'Check', bg: C.warnBg, fg: C.warn }, extra: noteBox(lang, 'note', note, true) },
    paid: { eyebrow: tr(lang, 'paidEyebrow'), subject: tr(lang, 'paidSubject', plainVars), intro: tr(lang, 'paidIntro', vars), chip: { text: 'Paid', bg: C.okBg, fg: C.ok } },
  }[kind];
  const html = shell({ appUrl, lang, eyebrow: map.eyebrow, title: row.pr_no, chip: map.chip, bodyHtml: paragraph(`${esc(tr(lang, 'hi', { name: user.name }))}<br>${map.intro}`) + (map.extra || '') + facts(lang, row) + spacer, cta: { href: `${appUrl}${href}`, label: tr(lang, 'open') } });
  const text = [`${row.pr_no} — ${map.eyebrow}`, '', map.intro.replace(/<\/?b>/g, ''), note ? `${tr(lang, 'note')}: ${note}` : '', '', `${tr(lang, 'vendor')}: ${v.name || ''}`, `${tr(lang, 'amount')}: ${amount}`, `${tr(lang, 'due')}: ${fmtDate(row.due_date)}`, '', `${tr(lang, 'open')}: ${appUrl}${href}`].filter((x) => x != null).join('\n');
  return sendMail({ to: user.email, subject: reminder ? `${tr(lang, 'reminder')} — ${map.subject}` : map.subject, html, text });
}

/** Email everyone who must act on the row now (approvers / payers / checkers). Returns { sent, skipped }. */
async function notifyActors(row, helpers, { reminder = false, onlyUserId = null } = {}) {
  const out = { sent: [], skipped: [] };
  if (!mailEnabled()) return out;
  try {
    const kind = row.status === 'pending' ? 'review' : ['approved', 'partially_paid'].includes(row.status) ? 'transfer' : row.status === 'final_check' ? 'check' : null;
    if (!kind) return out;
    const href = kind === 'review' ? `/payments/approvals/${row.id}` : kind === 'transfer' ? '/payments/transfers' : `/payments/requests/${row.id}`;
    const users = (await helpers.actors(row)).filter((u) => !onlyUserId || Number(u.id) === Number(onlyUserId));
    for (const u of users) {
      const full = await userById(u.id);
      if (!full || !full.email) { out.skipped.push(u.name); continue; }
      const r = await send({ user: full, row, kind, href, reminder, actor: row.bank_input ? row.bank_input.by : null });
      (r.ok ? out.sent : out.skipped).push(u.name);
    }
  } catch (err) { console.error('Payments mail (actors) failed:', err.message); }
  return out;
}

async function toRequester(row, kind, actorName, note) {
  const requester = await userById(row.requested_by_id);
  if (requester && requester.email) await send({ user: requester, row, kind, actor: actorName, note, href: `/payments/requests/${row.id}` });
}

/** Called after every status change (fire-and-forget). */
async function afterTransition({ action, row, helpers, actorName, extra }) {
  if (!mailEnabled()) return;
  try {
    if (action === 'submitted' || (action === 'approved' && row.status === 'pending')) { await notifyActors(row, helpers); return; }
    if (action === 'approved' && row.status === 'approved') { await notifyActors(row, helpers); await toRequester(row, 'approved', actorName); return; }
    if (action === 'returned') { await toRequester(row, 'returned', actorName, row.return_note); return; }
    if (action === 'rejected') { await toRequester(row, 'rejected', actorName, row.reject_reason); return; }
    if (action === 'paid' && row.status === 'final_check') { await notifyActors(row, helpers); return; }
    if ((action === 'paid' || action === 'final_approved') && row.status === 'paid') { await toRequester(row, 'paid', actorName); return; }
    if (action === 'final_returned') { await notifyActors(row, helpers); return; }
  } catch (err) { console.error('Payments mail (outcome) failed:', err.message, extra ? '' : ''); }
}

module.exports = { afterTransition, notifyActors, money };
