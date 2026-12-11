'use strict';
/**
 * Packing Material stock engine (tables: scripts/create-packing-docs.js).
 *
 * Four stock places per item: loc G (Warehouse) | P (Production) × purpose S (for sale) |
 * U (production circulation). A document's lines turn into signed effects (lineEffects); only a
 * posted document writes them to pm_moves, so a balance is simply SUM(delta).
 *
 * Production stock is also kept as batches (pm_batches): every inflow to Production opens a
 * batch dated the day it entered production (or the date typed on the opening / adjustment
 * line), every outflow from Production uses batches up (pm_batch_use) FIFO, LIFO or by hand.
 * Remaining per batch = qty_in − SUM(use); the sum of a product's open batches always equals its
 * Production balance, which is what makes the batch aging report trustworthy.
 */
const crypto = require('crypto');

const LOCS = ['G', 'P'];
const PURPOSES = ['S', 'U'];
const MACHINES = ['PET', 'PC', 'PE'];
const ALLOC_MODES = ['FIFO', 'LIFO', 'MANUAL'];

/** Document types. `entry` = typed by the Production Admin on the Documents page. */
const TYPES = {
  OPENING: { prefix: 'OPN', label: 'Opening balance (cut-off)', entry: false },
  RECEIVE: { prefix: 'RCV', label: 'Stock IN (LPB)', entry: false },
  TO_PROD: { prefix: 'TRF', label: 'Transfer to Production', entry: true },
  SOLD: { prefix: 'DLV', label: 'Delivery (sales)', entry: true },
  RETURN_WH: { prefix: 'RTN', label: 'Return to Warehouse', entry: true },
  RECLASS: { prefix: 'RCL', label: 'Change of purpose', entry: true },
  PROD_USE: { prefix: 'CNS', label: 'Production consumption', entry: true },
  DAMAGE: { prefix: 'SCR', label: 'Scrap / waste container', entry: true },
  ADJ: { prefix: 'ADJ', label: 'Stock adjustment', entry: true },
};
const DOC_TYPES = Object.keys(TYPES);

const DAMAGE_KINDS = ['DAMAGED', 'WASTE', 'LOST', 'WASTE_CONTAINER'];
const ADJ_REASONS = {
  OPNAME: { needs: 'evidence' },
  OPENING_ADJ: { needs: 'evidence' },
  WRONG_INPUT: { needs: 'refDoc' },
  UNRECORDED: { needs: null },
  FOUND: { needs: null },
  WRONG_LOC: { needs: null },
  OTHER: { needs: null },
};
const SALE_KINDS = ['EXPORT', 'LOCAL'];

const SERIES = [
  'OPENING', 'RECEIPT', 'TRF_OUT', 'TRF_IN', 'RTN_OUT', 'RTN_IN', 'SALES', 'CONSUME', 'SCRAP', 'WASTE_IN',
  'RECLASS_OUT', 'RECLASS_IN', 'ADJ_IN', 'ADJ_OUT',
];

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round2 = (n) => Math.round(n * 100) / 100;
const other = (p) => (p === 'S' ? 'U' : 'S');

function httpErr(status, message, extra) { return Object.assign(new Error(message), { status, ...(extra || {}) }); }

/**
 * Signed effects of one line. Each effect: { loc, purpose, delta, series, layer?, consume?,
 * mirror?, waste? }. layer = opens a Production batch; consume = uses Production batches up;
 * mirror = re-opens the consumed batches under the other purpose (change of purpose keeps the
 * original production date); waste = the effect lands on the waste-container item.
 */
function lineEffects(doc, line) {
  const q = num(line.qty);
  const p = line.purpose === 'U' ? 'U' : 'S';
  const loc = line.loc === 'P' ? 'P' : 'G';
  switch (doc.doc_type) {
    case 'OPENING':
      return [{ loc, purpose: p, delta: q, series: 'OPENING', layer: loc === 'P' }];
    case 'RECEIVE':
      return [{ loc: 'G', purpose: p, delta: q, series: 'RECEIPT' }];
    case 'TO_PROD':
      return [{ loc: 'G', purpose: p, delta: -q, series: 'TRF_OUT' }, { loc: 'P', purpose: p, delta: q, series: 'TRF_IN', layer: true }];
    case 'RETURN_WH':
      return [{ loc: 'P', purpose: p, delta: -q, series: 'RTN_OUT', consume: true }, { loc: 'G', purpose: p, delta: q, series: 'RTN_IN' }];
    case 'RECLASS':
      return [
        { loc, purpose: p, delta: -q, series: 'RECLASS_OUT', consume: loc === 'P' },
        { loc, purpose: other(p), delta: q, series: 'RECLASS_IN', mirror: loc === 'P' },
      ];
    case 'DAMAGE': {
      const out = [{ loc, purpose: p, delta: -q, series: 'SCRAP', consume: loc === 'P' }];
      if (doc.damage_kind === 'WASTE_CONTAINER') out.push({ loc: 'P', purpose: 'U', delta: q, series: 'WASTE_IN', layer: true, waste: true });
      return out;
    }
    case 'SOLD':
      return [{ loc, purpose: p, delta: -q, series: 'SALES', consume: loc === 'P' }];
    case 'PROD_USE':
      return [{ loc, purpose: p, delta: -q, series: 'CONSUME', consume: loc === 'P' }];
    case 'ADJ':
      return line.dir === 'IN'
        ? [{ loc, purpose: p, delta: q, series: 'ADJ_IN', layer: loc === 'P' }]
        : [{ loc, purpose: p, delta: -q, series: 'ADJ_OUT', consume: loc === 'P' }];
    default:
      return [];
  }
}

// ─── settings ────────────────────────────────────────────────────────────────
async function getSetting(db, key, fallback) {
  const r = await db.query('SELECT value FROM pm_settings WHERE key = $1', [key]);
  return r.rows.length && r.rows[0].value !== null ? r.rows[0].value : fallback;
}
async function setSetting(db, key, value, by) {
  await db.query(
    `INSERT INTO pm_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [key, JSON.stringify(value), by]);
}
async function cutoffDate(db) {
  const v = await getSetting(db, 'cutoff_date', '2026-11-30');
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : '2026-11-30';
}
async function wasteItem(db) {
  const r = await db.query('SELECT id, code, description, uom FROM pm_item WHERE is_waste_container = TRUE ORDER BY id LIMIT 1');
  return r.rows[0] || null;
}
async function isPeriodClosed(db, day) {
  const r = await db.query('SELECT closed FROM pm_periods WHERE period = $1', [String(day).slice(0, 7)]);
  return !!(r.rows[0] && r.rows[0].closed);
}

// ─── audit trail (hash chained) ──────────────────────────────────────────────
function auditHash(e) {
  return crypto.createHash('sha256')
    .update([e.prev_hash, new Date(e.at).toISOString(), e.actor || '', e.actor_id == null ? '' : String(e.actor_id), e.action, e.entity, e.ref || '', e.detail || '', e.via || ''].join('|'))
    .digest('hex');
}
async function audit(db, entry) {
  // Called with a pool (no transaction): run in a short transaction of its own so the lock holds.
  if (typeof db.release !== 'function' && typeof db.connect === 'function') {
    const c = await db.connect();
    try { await c.query('BEGIN'); await auditTx(c, entry); await c.query('COMMIT'); } catch (err) { await c.query('ROLLBACK').catch(() => {}); throw err; } finally { c.release(); }
    return;
  }
  await auditTx(db, entry);
}
async function auditTx(db, { actor, actorId, action, entity = 'Document', ref, docId = null, detail = '', via = null }) {
  await db.query('LOCK TABLE pm_audit IN SHARE ROW EXCLUSIVE MODE');
  const last = await db.query('SELECT hash FROM pm_audit ORDER BY id DESC LIMIT 1');
  const e = {
    at: new Date(), actor: actor || 'System', actor_id: actorId == null ? null : Number(actorId), action, entity,
    ref: ref || null, detail: String(detail || '').slice(0, 2000), via, prev_hash: last.rows.length ? last.rows[0].hash : 'GENESIS',
  };
  e.hash = auditHash(e);
  await db.query(
    `INSERT INTO pm_audit (at, actor, actor_id, action, entity, ref, doc_id, detail, via, prev_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [e.at, e.actor, e.actor_id, e.action, e.entity, e.ref, docId, e.detail, e.via, e.prev_hash, e.hash]);
}
/** Walks the whole chain; returns { ok, count, brokenAt? }. */
async function verifyAudit(db) {
  const r = await db.query('SELECT * FROM pm_audit ORDER BY id');
  let prev = 'GENESIS';
  for (const e of r.rows) {
    if (e.prev_hash !== prev || auditHash(e) !== e.hash) return { ok: false, count: r.rows.length, brokenAt: e.id };
    prev = e.hash;
  }
  return { ok: true, count: r.rows.length };
}

// ─── numbering ───────────────────────────────────────────────────────────────
/** TRF-2612-001: prefix, YYMM of the document date, running number per prefix and month. */
async function nextNo(db, table, col, prefix, day) {
  const head = `${prefix}-${String(day).slice(2, 4)}${String(day).slice(5, 7)}-`;
  const r = await db.query(`SELECT ${col} AS no FROM ${table} WHERE ${col} LIKE $1`, [`${head}%`]);
  let max = 0;
  for (const x of r.rows) max = Math.max(max, parseInt(String(x.no).slice(head.length), 10) || 0);
  return `${head}${String(max + 1).padStart(3, '0')}`;
}

// ─── balances ────────────────────────────────────────────────────────────────
async function balance(db, itemId, loc, purpose) {
  const r = await db.query('SELECT COALESCE(SUM(delta), 0) AS q FROM pm_moves WHERE item_id = $1 AND loc = $2 AND purpose = $3', [itemId, loc, purpose]);
  return num(r.rows[0].q);
}
/** Open batches of an item/purpose with what is left, oldest first. */
async function openBatches(db, itemId, purpose) {
  const r = await db.query(
    `SELECT b.id, b.batch_date::text AS batch_date, b.machine, b.qty_in, b.doc_id, d.doc_no,
            b.qty_in - COALESCE((SELECT SUM(u.qty) FROM pm_batch_use u WHERE u.batch_id = b.id), 0) AS remaining
     FROM pm_batches b JOIN pm_docs d ON d.id = b.doc_id
     WHERE b.item_id = $1 AND b.purpose = $2
     ORDER BY b.batch_date, b.id`, [itemId, purpose]);
  return r.rows.map((x) => ({ ...x, qty_in: num(x.qty_in), remaining: num(x.remaining) })).filter((x) => x.remaining > 0.0001);
}

async function loadDocFull(db, id) {
  const d = await db.query('SELECT * FROM pm_docs WHERE id = $1', [id]);
  if (!d.rows.length) return null;
  const lines = await db.query(
    `SELECT l.*, i.code, i.description, i.uom, i.category, i.is_waste_container
     FROM pm_doc_lines l JOIN pm_item i ON i.id = l.item_id WHERE l.doc_id = $1 ORDER BY l.line_no, l.id`, [id]);
  return { ...d.rows[0], lines: lines.rows };
}

/**
 * Checks that every outflow of the document is covered by stock right now. Returns a list of
 * human-readable problems (empty = fine). Lines of the same item/place are added up first.
 */
async function stockProblems(db, doc, lines) {
  const need = new Map();
  for (const l of lines) {
    for (const e of lineEffects(doc, l)) {
      if (e.delta >= 0) continue;
      const key = `${l.item_id}|${e.loc}|${e.purpose}`;
      const cur = need.get(key) || { itemId: l.item_id, code: l.code, uom: l.uom, loc: e.loc, purpose: e.purpose, qty: 0 };
      cur.qty += -e.delta;
      need.set(key, cur);
    }
  }
  const out = [];
  for (const n of need.values()) {
    const have = await balance(db, n.itemId, n.loc, n.purpose);
    if (n.qty > have + 0.0001) {
      out.push({ code: n.code, loc: n.loc, purpose: n.purpose, have: round2(have), need: round2(n.qty), uom: n.uom,
        message: `${n.code}: ${placeLabel(n.loc, n.purpose)} has ${round2(have)} ${n.uom || ''}, the document needs ${round2(n.qty)}.` });
    }
  }
  return out;
}
function placeLabel(loc, purpose) {
  return `${loc === 'P' ? 'Production' : 'Warehouse'} – ${purpose === 'U' ? 'Production circulation' : 'For sale'}`;
}

/** Splits `qty` over open batches (FIFO/LIFO) or checks a hand-made split. Throws on shortfall. */
async function allocate(db, line, purpose, qty) {
  const batches = await openBatches(db, line.item_id, purpose);
  if (line.alloc_mode === 'MANUAL') {
    const manual = Array.isArray(line.manual_alloc) ? line.manual_alloc : [];
    const byId = new Map(batches.map((b) => [Number(b.id), b]));
    const out = [];
    let sum = 0;
    for (const m of manual) {
      const q = num(m.qty);
      if (q <= 0) continue;
      const b = byId.get(Number(m.batch_id));
      if (!b) throw httpErr(409, `${line.code}: batch #${m.batch_id} is no longer open in Production.`);
      if (q > b.remaining + 0.0001) throw httpErr(409, `${line.code}: batch from ${b.batch_date} (${b.doc_no}) has only ${round2(b.remaining)} left.`);
      out.push({ batch: b, qty: q });
      sum += q;
    }
    if (Math.abs(sum - qty) > 0.0001) throw httpErr(409, `${line.code}: the batch split adds up to ${round2(sum)}, the line quantity is ${round2(qty)}.`);
    return out;
  }
  const ordered = line.alloc_mode === 'LIFO' ? [...batches].reverse() : batches;
  const out = [];
  let left = qty;
  for (const b of ordered) {
    if (left <= 0.0001) break;
    const take = Math.min(b.remaining, left);
    out.push({ batch: b, qty: round2(take) });
    left -= take;
  }
  if (left > 0.0001) throw httpErr(409, `${line.code}: Production batches cover only ${round2(qty - left)} of ${round2(qty)}. Check the Production balance.`);
  return out;
}

/**
 * Posts a document inside the caller's transaction: checks stock, uses / opens batches, writes
 * pm_moves and marks it posted. Serialised with a table lock so two approvals can never sell
 * the same stock twice.
 */
async function postDoc(db, docId, { skipStockCheck = false } = {}) {
  await db.query('LOCK TABLE pm_moves IN SHARE ROW EXCLUSIVE MODE');
  const doc = await loadDocFull(db, docId);
  if (!doc) throw httpErr(404, 'Document not found');
  if (!doc.lines.length) throw httpErr(400, `${doc.doc_no} has no lines.`);
  if (!skipStockCheck) {
    const probs = await stockProblems(db, doc, doc.lines);
    if (probs.length) throw httpErr(409, probs.map((p) => p.message).join(' '), { problems: probs });
  }
  let waste = null;
  for (const line of doc.lines) {
    const effects = lineEffects(doc, line);
    let consumed = [];
    for (const e of effects) {
      let itemId = line.item_id;
      if (e.waste) {
        waste = waste || await wasteItem(db);
        if (!waste) throw httpErr(400, 'No waste-container item is set up in the item master.');
        itemId = waste.id;
      }
      await db.query(
        'INSERT INTO pm_moves (doc_id, line_id, move_date, item_id, loc, purpose, delta, series) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [doc.id, line.id, doc.doc_date, itemId, e.loc, e.purpose, e.delta, e.series]);
      if (e.consume) {
        consumed = await allocate(db, line, e.purpose, -e.delta);
        for (const a of consumed) {
          await db.query('INSERT INTO pm_batch_use (batch_id, doc_id, line_id, qty) VALUES ($1,$2,$3,$4)', [a.batch.id, doc.id, line.id, a.qty]);
        }
      }
      if (e.mirror) {
        for (const a of consumed) {
          await db.query(
            `INSERT INTO pm_batches (item_id, purpose, batch_date, machine, doc_id, line_id, qty_in, src_batch_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [itemId, e.purpose, a.batch.batch_date, a.batch.machine, doc.id, line.id, a.qty, a.batch.id]);
        }
      } else if (e.layer) {
        const day = line.batch_date || doc.doc_date;
        await db.query(
          `INSERT INTO pm_batches (item_id, purpose, batch_date, machine, doc_id, line_id, qty_in) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [itemId, e.purpose, day, line.machine || doc.machine || null, doc.id, line.id, e.delta]);
      }
    }
  }
  await db.query(`UPDATE pm_docs SET status = 'posted', posted_at = NOW(), updated_at = NOW() WHERE id = $1`, [doc.id]);
  return doc;
}

/**
 * Takes a posted document's effects back out (cancel). Refused when batches it opened were
 * already used by another document, or when a balance would go below zero — unless `force`
 * (an LPB void: the goods never arrived, so the stock must go regardless).
 */
async function unpostDoc(db, doc, { force = false } = {}) {
  await db.query('LOCK TABLE pm_moves IN SHARE ROW EXCLUSIVE MODE');
  const usedBy = await db.query(
    `SELECT DISTINCT d.doc_no FROM pm_batch_use u JOIN pm_batches b ON b.id = u.batch_id JOIN pm_docs d ON d.id = u.doc_id
     WHERE b.doc_id = $1 AND u.doc_id <> $1`, [doc.id]);
  if (usedBy.rows.length && !force) {
    throw httpErr(409, `Production batches from ${doc.doc_no} were already used by ${usedBy.rows.map((r) => r.doc_no).join(', ')}. Cancel those first.`);
  }
  const places = await db.query('SELECT DISTINCT item_id, loc, purpose FROM pm_moves WHERE doc_id = $1', [doc.id]);
  if (usedBy.rows.length) {
    // forced: the later documents keep their quantities but lose the batch link.
    await db.query('DELETE FROM pm_batch_use u USING pm_batches b WHERE u.batch_id = b.id AND b.doc_id = $1 AND u.doc_id <> $1', [doc.id]);
  }
  await db.query('DELETE FROM pm_batch_use WHERE doc_id = $1', [doc.id]);
  await db.query('DELETE FROM pm_batches WHERE doc_id = $1', [doc.id]);
  await db.query('DELETE FROM pm_moves WHERE doc_id = $1', [doc.id]);
  const negative = [];
  for (const p of places.rows) {
    const b = await balance(db, p.item_id, p.loc, p.purpose);
    if (b < -0.0001) {
      const it = await db.query('SELECT code FROM pm_item WHERE id = $1', [p.item_id]);
      negative.push(`${it.rows[0] ? it.rows[0].code : p.item_id} (${placeLabel(p.loc, p.purpose)} ${round2(b)})`);
    }
  }
  if (negative.length && !force) throw httpErr(409, `Cancelling ${doc.doc_no} would make stock negative: ${negative.join(', ')}.`);
  return { negative };
}

// ─── LPB → Stock IN ──────────────────────────────────────────────────────────
/**
 * Called by procurement.postToStock for packaging lines. Lines of one LPB saved in one go land on
 * one RECEIVE document (created_at = NOW() is the transaction's start time); a later QC-hold
 * release gets its own. LPBs dated on or before the cut-off are part of the opening count and
 * are not posted again. Returns the stock reference 'PM:<doc_no>' or null.
 */
async function receiveFromLpb(db, { itemId, qty, pool, receipt, receiptItemId = null, poNo = null, actor, actorId = null }) {
  const q = num(qty);
  if (!(q > 0)) return null;
  const day = String(receipt.receipt_date instanceof Date ? isoDay(receipt.receipt_date) : receipt.receipt_date).slice(0, 10);
  if (day <= await cutoffDate(db)) return null;
  const purpose = pool === 'MOVING' || pool === 'U' ? 'U' : 'S';
  let doc = (await db.query(
    `SELECT * FROM pm_docs WHERE receipt_id = $1 AND doc_type = 'RECEIVE' AND status = 'posted' AND created_at = NOW() ORDER BY id DESC LIMIT 1`, [receipt.id])).rows[0];
  if (!doc) {
    await db.query('LOCK TABLE pm_docs IN SHARE ROW EXCLUSIVE MODE');
    const docNo = await nextNo(db, 'pm_docs', 'doc_no', TYPES.RECEIVE.prefix, day);
    doc = (await db.query(
      `INSERT INTO pm_docs (doc_no, doc_type, doc_date, status, ref_no, partner, invoice_no, note, receipt_id, created_by, created_by_id, submitted_at, posted_at, decided_by, decided_at, decided_via, decision_note)
       VALUES ($1,'RECEIVE',$2,'posted',$3,$4,$5,$6,$7,$8,$9,NOW(),NOW(),'System',NOW(),'lpb','Posted automatically from the LPB') RETURNING *`,
      [docNo, day, receipt.grn_no, receipt.supplier_name || null, poNo, receipt.delivery_note ? `SJ ${receipt.delivery_note}` : null, receipt.id, actor || 'Warehouse', actorId])).rows[0];
    await audit(db, { actor: actor || 'Warehouse', actorId, action: 'POST', ref: doc.doc_no, docId: doc.id, detail: `Stock IN from ${receipt.grn_no}${receipt.supplier_name ? ` · ${receipt.supplier_name}` : ''}`, via: 'lpb' });
  }
  const n = await db.query('SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM pm_doc_lines WHERE doc_id = $1', [doc.id]);
  const line = (await db.query(
    `INSERT INTO pm_doc_lines (doc_id, line_no, item_id, loc, purpose, qty, receipt_item_id) VALUES ($1,$2,$3,'G',$4,$5,$6) RETURNING id`,
    [doc.id, n.rows[0].n, itemId, purpose, q, receiptItemId])).rows[0];
  await db.query(
    `INSERT INTO pm_moves (doc_id, line_id, move_date, item_id, loc, purpose, delta, series) VALUES ($1,$2,$3,$4,'G',$5,$6,'RECEIPT')`,
    [doc.id, line.id, day, itemId, purpose, q]);
  return `PM:${doc.doc_no}`;
}

/** An LPB was voided: its Stock IN documents are cancelled (stock removed even if already moved on). */
async function voidLpb(db, { receipt, reason, actor, actorId = null }) {
  const docs = await db.query(`SELECT * FROM pm_docs WHERE receipt_id = $1 AND doc_type = 'RECEIVE' AND status = 'posted'`, [receipt.id]);
  for (const d of docs.rows) {
    const r = await unpostDoc(db, d, { force: true });
    await db.query(`UPDATE pm_docs SET status = 'cancelled', cancelled_by = $2, cancelled_at = NOW(), cancel_reason = $3, updated_at = NOW() WHERE id = $1`, [d.id, actor || 'Warehouse', `LPB ${receipt.grn_no} voided: ${reason}`]);
    await audit(db, { actor: actor || 'Warehouse', actorId, action: 'CANCEL', ref: d.doc_no, docId: d.id, via: 'lpb',
      detail: `LPB ${receipt.grn_no} voided — ${reason}${r.negative.length ? ` · stock now negative: ${r.negative.join(', ')}` : ''}` });
  }
  return docs.rows.length;
}

function isoDay(d) {
  const x = d instanceof Date ? d : new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

/** SQL fragment: warehouse stock (For sale + Production circulation) of pm_item alias `p`. */
function warehouseStockSql(alias = 'p') {
  return `COALESCE((SELECT SUM(m.delta) FROM pm_moves m WHERE m.item_id = ${alias}.id AND m.loc = 'G'), 0)`;
}
function productionStockSql(alias = 'p') {
  return `COALESCE((SELECT SUM(m.delta) FROM pm_moves m WHERE m.item_id = ${alias}.id AND m.loc = 'P'), 0)`;
}

module.exports = {
  LOCS, PURPOSES, MACHINES, ALLOC_MODES, TYPES, DOC_TYPES, DAMAGE_KINDS, ADJ_REASONS, SALE_KINDS, SERIES,
  num, round2, httpErr, isoDay, placeLabel, lineEffects,
  getSetting, setSetting, cutoffDate, wasteItem, isPeriodClosed,
  audit, verifyAudit, nextNo, balance, openBatches, loadDocFull, stockProblems, postDoc, unpostDoc,
  receiveFromLpb, voidLpb, warehouseStockSql, productionStockSql,
};
