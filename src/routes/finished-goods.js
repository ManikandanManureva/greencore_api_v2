const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const pdfParse = require('pdf-parse');
const ai = require('../utils/aiClient');
const pool = require('../config/database');
const { authenticateToken } = require('../middleware/auth');
const { requireModule } = require('../middleware/permissions');
const { isS3Configured, uploadBuffer, getSignedUrlForKey, keyFromS3Url } = require('../config/s3');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

const PACKING_LIST_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'finished-goods');
fs.mkdirSync(PACKING_LIST_UPLOAD_DIR, { recursive: true });

function makeUploadFilename(originalname) {
  const ext = path.extname(originalname || '').toLowerCase() || '.pdf';
  return `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
}

function normalizePackingListForStorage(value) {
  if (!value) return value;
  const key = keyFromS3Url(value);
  return key || value;
}

async function resolvePackingListUrl(value) {
  if (!value) return value;
  if (/^https?:\/\//i.test(value) && !keyFromS3Url(value)) return value;
  if (isS3Configured()) {
    const key = keyFromS3Url(value) || value;
    try { return await getSignedUrlForKey(key); }
    catch (err) { console.error('Failed to sign packing list URL for key', key, err); return value; }
  }
  return value;
}

async function persistPackingList(req, buffer, mimetype, originalname) {
  const filename = makeUploadFilename(originalname);
  if (isS3Configured()) {
    const key = `finished-goods/${filename}`;
    const url = await uploadBuffer(buffer, key, mimetype);
    return { stored: key, url };
  }
  fs.writeFileSync(path.join(PACKING_LIST_UPLOAD_DIR, filename), buffer);
  const url = `${req.protocol}://${req.get('host')}/uploads/finished-goods/${filename}`;
  return { stored: url, url };
}

/**
 * Outgoing / Sales — three categories sharing one shipments table (finished_goods_shipments.category):
 *   finished_goods — finished pellets. Produced = Completed, unconsumed output at the material's
 *                     finishing station(s) (Extrusion and/or Packing — see CATEGORY_STATIONS).
 *   flakes         — Produced = Completed, unconsumed output at the Washing station.
 *   by_products    — Produced = SUM(weight) already logged per shift in by_product_logs (the
 *                     per-station by-products collection that already exists) — no lineage
 *                     exclusion, since by-products aren't re-processed as input to another step.
 * Quantities only — no pricing.
 */
const CATEGORIES = ['finished_goods', 'flakes', 'by_products'];
const MATERIALS = ['PC', 'PE', 'PET'];
const PET_TYPES = ['Bottle', 'Gallon'];

// PET is sold as two distinct types (Bottle-sourced vs Gallon-sourced) that the sales team
// tracks separately — PC and PE don't have this distinction, so they use the sentinel 'NA'.
// Every row in the summary/opening-stock/shipments flow is keyed by (material, pet_type); for
// PC/PE that's always ('PC'|'PE', 'NA'), for PET it's ('PET', 'Bottle') or ('PET', 'Gallon').
const SUMMARY_ROWS = [
  { material: 'PC', petType: 'NA' },
  { material: 'PE', petType: 'NA' },
  { material: 'PET', petType: 'Bottle' },
  { material: 'PET', petType: 'Gallon' },
];

function rowKey(material, petType) {
  return `${material}|${petType}`;
}

// material -> pet_type the client sent, validated. PC/PE are always forced to 'NA'; PET must
// pick one of PET_TYPES. Returns null if a PET row didn't supply a valid type.
function normalizePetType(material, value) {
  if (material !== 'PET') return 'NA';
  return PET_TYPES.includes(value) ? value : null;
}

router.use(authenticateToken, requireModule('outgoing', 'Outgoing / Sales'));

function parseCategory(value) {
  return CATEGORIES.includes(value) ? value : 'finished_goods';
}

// Finished Goods and Flakes are tracked bag-by-bag (jumbo bags scanned at the finishing / washing
// station); By Products are a typed weight that was either sold or discarded.
function usesBags(category) {
  return category === 'finished_goods' || category === 'flakes';
}
function parseBagCategory(value) {
  return value === 'flakes' ? 'flakes' : 'finished_goods';
}
const DISPOSITIONS = ['sold', 'discarded'];
function normalizeDisposition(category, value) {
  if (category !== 'by_products') return 'sold';
  return DISPOSITIONS.includes(value) ? value : 'sold';
}

function actorName(req) {
  return (req.user && (req.user.name || req.user.employeeId)) || null;
}

// Material -> station codes whose Completed, unconsumed output counts as produced stock,
// per category. by_products has no entry here — it's computed from by_product_logs instead.
// PE was Extrusion-only at first; since Nov 2026 PE pellets are also re-packed (Re-Packaging = PKG,
// bags like 2026xxxx-PE-S1-PKG-007) and shipped from there.
const CATEGORY_STATIONS = {
  finished_goods: { PC: ['EXT', 'PKG'], PE: ['EXT', 'PKG'], PET: ['EXT', 'PKG'] },
  flakes: { PC: ['WSH'], PE: ['WSH'], PET: ['WSH'] },
};

// Each material clause optionally gets "AND pl.created_at >= cutoff" when an opening stock
// balance has been set for that material — so produced is counted only from the point the
// opening balance was taken, instead of double-counting production already folded into it.
// A material with no opening stock yet keeps the old all-time behaviour (no cutoff).
//
// The cutoff is the balance's as_of_date when one was entered (the balance is a closing figure
// for that day, so production counts from the next day, in the DB session's time zone), else
// the timestamp the balance was first saved.
function cutoffSql(cutoff, paramIndex) {
  return cutoff.kind === 'date' ? `($${paramIndex}::date + 1)` : `$${paramIndex}`;
}

function stationsSql(stationMap, cutoffMap, paramsOffset) {
  const clauses = [];
  const params = [];
  let i = paramsOffset;
  for (const [material, codes] of Object.entries(stationMap)) {
    params.push(material, codes);
    let clause = `(mt.name = $${i + 1} AND s.code = ANY($${i + 2})`;
    i += 2;
    const cutoff = cutoffMap[material];
    if (cutoff) {
      params.push(cutoff.value);
      i += 1;
      clause += ` AND pl.created_at >= ${cutoffSql(cutoff, i)}`;
    }
    clauses.push(`${clause})`);
  }
  return { sql: clauses.join(' OR '), params };
}

async function producedByStation(client, stationMap, cutoffMap) {
  const { sql, params } = stationsSql(stationMap, cutoffMap, 0);
  const r = await client.query(
    `SELECT mt.name AS material, COALESCE(SUM(pl.weight), 0)::numeric AS produced_weight, COUNT(*)::int AS bag_count
     FROM production_logs pl
     JOIN stations s ON s.id = pl.station_id
     JOIN material_types mt ON mt.id = pl.material_type_id
     WHERE pl.status = 'Completed'
       AND (${sql})
       AND NOT EXISTS (
         SELECT 1 FROM production_logs px
         WHERE px.input_bag_qr = pl.output_bag_qr AND px.input_bag_qr IS NOT NULL AND px.input_bag_qr <> ''
       )
     GROUP BY mt.name`,
    params,
  );
  return r.rows;
}

function byProductSql(cutoffMap, paramsOffset) {
  const clauses = [];
  const params = [];
  let i = paramsOffset;
  for (const material of MATERIALS) {
    params.push(material);
    let clause = `(mt.name = $${i + 1}`;
    i += 1;
    const cutoff = cutoffMap[material];
    if (cutoff) {
      params.push(cutoff.value);
      i += 1;
      clause += ` AND b.created_at >= ${cutoffSql(cutoff, i)}`;
    }
    clauses.push(`${clause})`);
  }
  return { sql: clauses.join(' OR '), params };
}

async function producedByProduct(client, cutoffMap) {
  const { sql, params } = byProductSql(cutoffMap, 0);
  const r = await client.query(
    `SELECT mt.name AS material, COALESCE(SUM(b.weight), 0)::numeric AS produced_weight, COUNT(*)::int AS bag_count
     FROM by_product_logs b
     JOIN operator_shifts os ON os.id = b.shift_id
     JOIN material_types mt ON mt.id = os.material_type_id
     WHERE (${sql})
     GROUP BY mt.name`,
    params,
  );
  return r.rows;
}

async function producedByMaterial(client, category, cutoffMap = {}) {
  if (category === 'by_products') return producedByProduct(client, cutoffMap);
  return producedByStation(client, CATEGORY_STATIONS[category], cutoffMap);
}

async function openingStockByMaterial(client, category) {
  const r = await client.query(
    `SELECT mt.name AS material, o.pet_type, o.weight_kg::numeric AS weight_kg, o."createdAt" AS created_at,
            to_char(o.as_of_date, 'YYYY-MM-DD') AS as_of_date
     FROM finished_goods_opening_stock o
     JOIN material_types mt ON mt.id = o.material_type_id
     WHERE o.category = $1`,
    [category],
  );
  return Object.fromEntries(r.rows.map((row) => [rowKey(row.material, row.pet_type), { weight: Number(row.weight_kg), createdAt: row.created_at, asOfDate: row.as_of_date }]));
}

// Only PC/PE get a cutoff — production doesn't distinguish PET's Bottle/Gallon types, so those
// never get a live "produced" figure regardless of opening stock (see producedByMaterial).
function cutoffMapFrom(opening) {
  const map = {};
  for (const material of ['PC', 'PE']) {
    const o = opening[rowKey(material, 'NA')];
    if (o) map[material] = o.asOfDate ? { kind: 'date', value: o.asOfDate } : { kind: 'ts', value: o.createdAt };
  }
  return map;
}

// The day production starts counting on top of the opening balance, as YYYY-MM-DD (null = never set).
function producedFrom(o) {
  if (!o) return null;
  if (o.asOfDate) {
    const d = new Date(`${o.asOfDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }
  return o.createdAt ? new Date(o.createdAt).toISOString() : null;
}

const AS_OF_RE = /^\d{4}-\d{2}-\d{2}$/;
function parseAsOfDate(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).slice(0, 10);
  if (!AS_OF_RE.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) return undefined;
  return s;
}

function fmtKg(n) {
  return `${Number(n).toLocaleString()} kg`;
}

async function logShipmentHistory(client, { shipmentId, category, materialTypeId, petType, action, details, actor }) {
  await client.query(
    `INSERT INTO finished_goods_shipment_history (shipment_id, category, material_type_id, pet_type, action, details, "createdBy")
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [shipmentId, category, materialTypeId, petType || 'NA', action, details, actor],
  );
}

async function logOpeningStockHistory(client, { category, materialTypeId, petType, weightKg, action, details, actor }) {
  await client.query(
    `INSERT INTO finished_goods_opening_stock_history (category, material_type_id, pet_type, weight_kg, action, details, "createdBy")
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [category, materialTypeId, petType || 'NA', weightKg, action, details, actor],
  );
}

// ─── Jumbo bags (Finished Goods only) ──────────────────────────────────────────
// A Finished Goods shipment is made up of many individual jumbo bags, each one a row already
// recorded in production_logs (Completed, unconsumed output at a finishing station). Rather than
// typing a total weight, the user picks/scans the exact bags shipped; the shipment's weight is
// the sum of its bags' own recorded weight. A bag is "available" once: it's Completed at the
// material's finishing station, wasn't later consumed as input to a further step, and isn't
// already linked to another shipment.
async function findAvailableBag(client, material, bagQr, category = 'finished_goods') {
  const codes = (CATEGORY_STATIONS[category] || CATEGORY_STATIONS.finished_goods)[material];
  if (!codes) return null;
  const r = await client.query(
    `SELECT pl.id AS production_log_id, pl.output_bag_qr AS bag_qr, pl.weight::numeric AS weight_kg
     FROM production_logs pl
     JOIN stations s ON s.id = pl.station_id
     JOIN material_types mt ON mt.id = pl.material_type_id
     WHERE pl.status = 'Completed'
       AND mt.name = $1
       AND s.code = ANY($2)
       AND pl.output_bag_qr = $3
       AND NOT EXISTS (
         SELECT 1 FROM production_logs px
         WHERE px.input_bag_qr = pl.output_bag_qr AND px.input_bag_qr IS NOT NULL AND px.input_bag_qr <> ''
       )
       AND NOT EXISTS (SELECT 1 FROM finished_goods_shipment_bags b WHERE b.bag_qr = pl.output_bag_qr)
     LIMIT 1`,
    [material, codes, bagQr],
  );
  return r.rows[0] || null;
}

async function searchAvailableBags(client, material, query, category = 'finished_goods') {
  const codes = (CATEGORY_STATIONS[category] || CATEGORY_STATIONS.finished_goods)[material];
  if (!codes) return [];
  const params = [material, codes];
  let extra = '';
  if (query) { params.push(`%${query}%`); extra = `AND pl.output_bag_qr ILIKE $${params.length}`; }
  const r = await client.query(
    `SELECT pl.output_bag_qr AS bag_qr, pl.weight::numeric AS weight_kg
     FROM production_logs pl
     JOIN stations s ON s.id = pl.station_id
     JOIN material_types mt ON mt.id = pl.material_type_id
     WHERE pl.status = 'Completed'
       AND mt.name = $1 AND s.code = ANY($2)
       AND pl.output_bag_qr IS NOT NULL AND pl.output_bag_qr <> ''
       ${extra}
       AND NOT EXISTS (
         SELECT 1 FROM production_logs px
         WHERE px.input_bag_qr = pl.output_bag_qr AND px.input_bag_qr IS NOT NULL AND px.input_bag_qr <> ''
       )
       AND NOT EXISTS (SELECT 1 FROM finished_goods_shipment_bags b WHERE b.bag_qr = pl.output_bag_qr)
     ORDER BY pl.created_at DESC
     LIMIT 20`,
    params,
  );
  return r.rows;
}

// Validates every bag in the list is available right now, rejects duplicates, and sums their
// weight — this sum becomes the shipment's weight_kg (never a manually typed figure).
async function validateAndSumBags(client, material, bagQrList, category = 'finished_goods') {
  if (!Array.isArray(bagQrList) || bagQrList.length === 0) {
    const err = new Error('Add at least one jumbo bag for this shipment.');
    err.status = 400;
    throw err;
  }
  const trimmed = bagQrList.map((b) => String(b).trim()).filter(Boolean);
  const unique = [...new Set(trimmed)];
  if (unique.length !== trimmed.length) {
    const err = new Error('The same jumbo bag was entered twice — each bag can only be added once.');
    err.status = 400;
    throw err;
  }
  const bags = [];
  for (const bagQr of unique) {
    const found = await findAvailableBag(client, material, bagQr, category);
    if (!found) {
      const err = new Error(`Jumbo bag "${bagQr}" isn't available — check it exists, is marked Completed, matches ${material}, and isn't already in another shipment.`);
      err.status = 400;
      throw err;
    }
    bags.push(found);
  }
  const totalWeight = bags.reduce((sum, b) => sum + Number(b.weight_kg), 0);
  return { bags, totalWeight };
}

async function linkShipmentBags(client, shipmentId, bags) {
  for (const bag of bags) {
    await client.query(
      `INSERT INTO finished_goods_shipment_bags (shipment_id, bag_qr, weight_kg, production_log_id)
       VALUES ($1, $2, $3, $4)`,
      [shipmentId, bag.bag_qr, bag.weight_kg, bag.production_log_id],
    );
  }
}

router.get('/bags/search', async (req, res) => {
  try {
    const { material, q } = req.query;
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    const rows = await searchAvailableBags(pool, material, q ? String(q).trim() : '', parseBagCategory(req.query.category));
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Bag search error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to search jumbo bags' });
  }
});

router.get('/bags/scan', async (req, res) => {
  try {
    const { material, code } = req.query;
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    if (!code || !String(code).trim()) {
      return res.status(400).json({ success: false, message: 'No code scanned' });
    }
    const bag = await findAvailableBag(pool, material, String(code).trim(), parseBagCategory(req.query.category));
    if (!bag) {
      return res.status(404).json({ success: false, message: `Bag "${code}" isn't available for ${material} — check it's Completed and not already shipped.` });
    }
    res.json({ success: true, data: bag });
  } catch (err) {
    console.error('Bag scan error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to look up scanned bag' });
  }
});

// One REF/DN often covers 20-30 bags — pasting a whole list (copied straight from a packing
// sheet) is validated in one round trip instead of the user adding each bag one at a time.
router.post('/bags/bulk-check', async (req, res) => {
  try {
    const { material, codes } = req.body || {};
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    if (!Array.isArray(codes) || codes.length === 0) {
      return res.status(400).json({ success: false, message: 'codes must be a non-empty array' });
    }
    const bagCategory = parseBagCategory(req.body.category);
    const trimmed = [...new Set(codes.map((c) => String(c).trim()).filter(Boolean))];
    const results = [];
    for (const code of trimmed.slice(0, 200)) {
      const bag = await findAvailableBag(pool, material, code, bagCategory);
      results.push(bag
        ? { code, ok: true, bag_qr: bag.bag_qr, weight_kg: Number(bag.weight_kg) }
        : { code, ok: false, reason: 'Not available — check it exists, is Completed, matches the material, and isn\'t already shipped.' });
    }
    res.json({ success: true, data: results });
  } catch (err) {
    console.error('Bag bulk-check error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to check jumbo bags' });
  }
});

// ─── Bag Refs (Finished Goods only) ────────────────────────────────────────────
// One REF/DN number (e.g. "2026255") often covers 10-30 jumbo bags. Rather than re-pasting that
// same bag list every time a shipment references it, the user builds the list once under the
// REF number here, then Record/Amend Shipment just picks the REF and the bags come along.
router.post('/bag-refs', async (req, res) => {
  try {
    const { material, ref_no, codes } = req.body || {};
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    const refNo = String(ref_no || '').trim();
    if (!refNo) return res.status(400).json({ success: false, message: 'REF / DN number is required' });
    if (!Array.isArray(codes) || codes.length === 0) {
      return res.status(400).json({ success: false, message: 'codes must be a non-empty array' });
    }
    const trimmed = [...new Set(codes.map((c) => String(c).trim()).filter(Boolean))];
    const ok = [];
    const bad = [];
    for (const code of trimmed.slice(0, 200)) {
      const bag = await findAvailableBag(pool, material, code);
      if (bag) ok.push({ bag_qr: bag.bag_qr, weight_kg: Number(bag.weight_kg) });
      else bad.push({ code, reason: 'Not available — check it exists, is Completed, matches the material, and isn\'t already shipped.' });
    }
    if (ok.length === 0) {
      return res.status(400).json({ success: false, message: 'None of those bag codes are available right now.', data: { ok, bad } });
    }
    const mtRes = await pool.query('SELECT id FROM material_types WHERE name = $1', [material]);
    if (mtRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Unknown material type' });
    }
    const materialTypeId = mtRes.rows[0].id;
    const weightKg = ok.reduce((sum, b) => sum + b.weight_kg, 0);
    const actor = actorName(req);
    const r = await pool.query(
      `INSERT INTO finished_goods_bag_refs (material_type_id, ref_no, bags, bag_count, weight_kg, "createdBy")
       VALUES ($1, $2, $3::jsonb, $4, $5, $6)
       ON CONFLICT (material_type_id, ref_no)
       DO UPDATE SET bags = $3::jsonb, bag_count = $4, weight_kg = $5, "updatedAt" = NOW()
       RETURNING id, ref_no, bag_count, weight_kg`,
      [materialTypeId, refNo, JSON.stringify(ok), ok.length, weightKg, actor],
    );
    res.json({ success: true, data: { ...r.rows[0], bags: ok, bad } });
  } catch (err) {
    console.error('Bag ref save error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save REF bag list' });
  }
});

router.get('/bag-refs/search', async (req, res) => {
  try {
    const { material, q } = req.query;
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    const mtRes = await pool.query('SELECT id FROM material_types WHERE name = $1', [material]);
    if (mtRes.rows.length === 0) return res.json({ success: true, data: [] });
    const params = [mtRes.rows[0].id];
    let extra = '';
    if (q && String(q).trim()) { params.push(`%${String(q).trim()}%`); extra = `AND ref_no ILIKE $${params.length}`; }
    const r = await pool.query(
      `SELECT id, ref_no, bag_count, weight_kg::numeric AS weight_kg, "createdAt", used_at
       FROM finished_goods_bag_refs
       WHERE material_type_id = $1 ${extra}
       ORDER BY "createdAt" DESC
       LIMIT 20`,
      params,
    );
    res.json({ success: true, data: r.rows });
  } catch (err) {
    console.error('Bag ref search error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to search REF numbers' });
  }
});

// Full list for the standalone "Bag REF Lists" management page (vs. /search, used by the
// shipment picker's quick autocomplete).
router.get('/bag-refs', async (req, res) => {
  try {
    const { material, q } = req.query;
    const where = [];
    const params = [];
    if (material && MATERIALS.includes(material)) {
      params.push(material);
      where.push(`mt.name = $${params.length}`);
    }
    if (q && String(q).trim()) {
      params.push(`%${String(q).trim()}%`);
      where.push(`r.ref_no ILIKE $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const r = await pool.query(
      `SELECT r.id, r.ref_no, r.bag_count, r.weight_kg::numeric AS weight_kg, r."createdAt", r."createdBy", r.used_at, r.shipment_id, mt.name AS material
       FROM finished_goods_bag_refs r
       JOIN material_types mt ON mt.id = r.material_type_id
       ${whereSql}
       ORDER BY r."createdAt" DESC
       LIMIT 200`,
      params,
    );
    res.json({ success: true, data: r.rows });
  } catch (err) {
    console.error('Bag ref list error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load REF bag lists' });
  }
});

router.delete('/bag-refs/:id', async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM finished_goods_bag_refs WHERE id = $1 RETURNING id', [req.params.id]);
    if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'REF not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('Bag ref delete error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to delete this REF' });
  }
});

router.get('/bag-refs/:id/bags', async (req, res) => {
  try {
    const refRes = await pool.query(
      `SELECT r.*, mt.name AS material FROM finished_goods_bag_refs r
       JOIN material_types mt ON mt.id = r.material_type_id WHERE r.id = $1`,
      [req.params.id],
    );
    if (refRes.rows.length === 0) return res.status(404).json({ success: false, message: 'REF not found' });
    const ref = refRes.rows[0];
    // Re-check each bag is still available — some may have shipped under a different REF since
    // this list was saved, so we only hand back the ones still usable right now.
    const available = [];
    const dropped = [];
    for (const b of ref.bags || []) {
      const found = await findAvailableBag(pool, ref.material, b.bag_qr);
      if (found) available.push({ bag_qr: found.bag_qr, weight_kg: Number(found.weight_kg) });
      else dropped.push(b.bag_qr);
    }
    res.json({ success: true, data: { ref_no: ref.ref_no, material: ref.material, bags: available, dropped } });
  } catch (err) {
    console.error('Bag ref bags error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load bags for this REF' });
  }
});

// Walks the production chain backward from a Finished Goods bag through every re-process step
// (e.g. Packing <- Extrusion <- Washing <- Crusher) via the single-parent input_bag_qr link each
// production_logs row carries, surfacing the batch/process trail that bag came from.
// Shared by both the lineage popup and the traceability export — walks the production chain
// backward via input_bag_qr and brings in each stage's shift (MFG date, shift name, line/unit,
// shift leader) so PIC no longer has to look this up and type it into a separate spreadsheet.
async function bagLineage(client, bagQr) {
  const r = await client.query(
    `WITH RECURSIVE dedup AS (
       -- A QR code can end up logged more than once in real data (e.g. re-scanned, corrected).
       -- Without this, the recursive join below fans out once per duplicate at every depth —
       -- harmless with clean data, but it can blow up (or error on a deep/messy real chain) once
       -- duplicates exist, so each output_bag_qr is collapsed to its single most recent row first.
       SELECT DISTINCT ON (pl.output_bag_qr)
              pl.id, pl.output_bag_qr, pl.input_bag_qr, pl.station_id, pl.weight::numeric AS weight,
              pl.status, pl.created_at, pl.pet_batch_no, pl.sub_line, pl.remark, pl.dn_no, pl.shift_id
       FROM production_logs pl
       WHERE pl.output_bag_qr IS NOT NULL AND pl.output_bag_qr <> ''
       ORDER BY pl.output_bag_qr, pl.created_at DESC
     ),
     chain AS (
       SELECT d.*, 1 AS depth FROM dedup d WHERE d.output_bag_qr = $1
       UNION ALL
       SELECT d2.*, chain.depth + 1
       FROM dedup d2
       JOIN chain ON d2.output_bag_qr = chain.input_bag_qr
       WHERE chain.input_bag_qr IS NOT NULL AND chain.input_bag_qr <> '' AND chain.depth < 25
     )
     SELECT chain.*, s.name AS station_name, s.code AS station_code,
            st.name AS shift_name,
            -- UNIT = the sub-line the operator picked when scanning (e.g. crusher 3E, washing line 2).
            -- operator_shifts has no line column in production, so this comes from the log row itself.
            NULLIF(chain.sub_line, '') AS unit, u.name AS shift_leader
     FROM chain
     JOIN stations s ON s.id = chain.station_id
     LEFT JOIN operator_shifts os ON os.id = chain.shift_id
     LEFT JOIN shift_types st ON st.id = os.shift_type_id
     LEFT JOIN users u ON u.id = os.user_id
     ORDER BY chain.depth ASC`,
    [bagQr],
  );
  return r.rows;
}

router.get('/bags/:bagQr/lineage', async (req, res) => {
  try {
    const bagQr = String(req.params.bagQr).trim();
    const rows = await bagLineage(pool, bagQr);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: `No production record found for bag "${bagQr}"` });
    }
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Bag lineage error:', err.message);
    res.status(500).json({ success: false, message: "Failed to load this bag's process history" });
  }
});

router.get('/shipments/:id/bags', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT bag_qr, weight_kg::numeric AS weight_kg FROM finished_goods_shipment_bags WHERE shipment_id = $1 ORDER BY bag_qr`,
      [req.params.id],
    );
    res.json({ success: true, data: r.rows });
  } catch (err) {
    console.error('Shipment bags error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load jumbo bags for this shipment' });
  }
});

// The per-stage (Crusher/Washing/Extruder) MFG date, shift, line and shift leader that PIC was
// manually looking up and retyping into a separate traceability spreadsheet per shipment — this
// is already recorded against each bag via its production lineage, so it's generated instead.
const TRACE_STAGES = [
  { code: 'CRS', label: 'CRUSHER' },
  { code: 'WSH', label: 'WASHING' },
  { code: 'EXT', label: 'EXTRUDER' },
];
// Flakes leave the plant after washing, so their trail stops there.
function stagesFor(category) {
  return category === 'flakes' ? TRACE_STAGES.slice(0, 2) : TRACE_STAGES;
}

// Every jumbo bag on a shipment (one DN / container) with the first Crusher / Washing / Extruder
// step found walking its production lineage — the same data the viewer and the Excel export show.
async function traceShipmentBags(shipmentId) {
  const bagsRes = await pool.query(
    `SELECT bag_qr, weight_kg::numeric AS weight_kg FROM finished_goods_shipment_bags WHERE shipment_id = $1 ORDER BY bag_qr`,
    [shipmentId],
  );
  const out = [];
  for (const bag of bagsRes.rows) {
    const lineage = await bagLineage(pool, bag.bag_qr);
    const stages = {};
    for (const entry of lineage) {
      if (stages[entry.station_code]) continue;
      stages[entry.station_code] = {
        mfg_date: entry.created_at, shift: entry.shift_name || null, unit: entry.unit ?? null,
        leader: entry.shift_leader || null, batch_no: entry.pet_batch_no || null, station: entry.station_name,
      };
    }
    out.push({ bag_qr: bag.bag_qr, weight_kg: Number(bag.weight_kg), stages, traced: lineage.length > 0 });
  }
  return out;
}

// Shipment ids from a comma-separated query value, capped so one REF can't ask for the world.
function parseIdList(value, max = 100) {
  return String(value || '')
    .split(',')
    .map((s) => parseInt(String(s).trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, max);
}

async function shipmentsByIds(ids) {
  if (ids.length === 0) return [];
  const r = await pool.query(
    `SELECT s.*, mt.name AS material FROM finished_goods_shipments s
     JOIN material_types mt ON mt.id = s.material_type_id
     WHERE s.id = ANY($1::int[])
     ORDER BY s.dn_no NULLS LAST, s.id`,
    [ids],
  );
  return r.rows;
}

// Column layout mirrors the traceability sheet PIC fills per shipment (2026346-SHEKOU.xlsx):
// invoice/REF, DN, shipment date, customer, pallet, bag, net weight, then per stage the MFG date,
// shift, unit (sub-line), shift leader and a QC stamp column left for QC to fill.
async function buildTraceabilityWorkbook(shipments) {
  const ExcelJS = require('exceljs');
  const stages = stagesFor(shipments[0]?.category);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Greencore API';
  const ws = wb.addWorksheet('Traceability', { views: [{ state: 'frozen', ySplit: 2 }] });

  const baseHeaders = ['No. Invoice', 'No. DN', 'Tgl Shipment', 'Customer', 'No. Palet', 'No. Bag (Ext)', 'Qty/Net Weight (kg)'];
  const stageHeaders = ['MFG DATE', 'SHIFT', 'UNIT', 'SHIFT LEADER', 'STAMP QC'];
  // Base headers live in row 1 (the merged cell keeps its top-left value); stage headers in row 2.
  const groupRow = ws.addRow([...baseHeaders, ...stages.flatMap((st) => stageHeaders.map(() => `BATCH NUMBER ${st.label}`))]);
  const headerRow = ws.addRow([...baseHeaders.map(() => null), ...stages.flatMap(() => stageHeaders)]);
  for (let i = 0; i < baseHeaders.length; i += 1) ws.mergeCells(1, i + 1, 2, i + 1);
  let col = baseHeaders.length + 1;
  for (const stage of stages) {
    ws.mergeCells(1, col, 1, col + stageHeaders.length - 1);
    col += stageHeaders.length;
  }
  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
  [groupRow, headerRow].forEach((row) => row.eachCell({ includeEmpty: true }, (cell, n) => {
    const base = n <= baseHeaders.length;
    cell.font = { bold: true, color: { argb: base ? 'FFFFFFFF' : 'FF000000' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = border;
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: base ? 'FF1F3864' : 'FFFFFF00' } };
  }));

  // Excel stores dates as UTC serials; a DATE / timestamp read in server-local time would shift a
  // day near midnight, so write the calendar day as UTC midnight.
  const asDay = (v) => {
    if (!v) return '';
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? '' : new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  };

  let rows = 0;
  for (const shipment of shipments) {
    const bags = await traceShipmentBags(shipment.id);
    for (const bag of bags) {
      const row = [shipment.ref_no || '', shipment.dn_no || '', asDay(shipment.shipment_date), shipment.customer || '', '', bag.bag_qr, Number(bag.weight_kg)];
      for (const stage of stages) {
        const e = bag.stages[stage.code];
        row.push(asDay(e?.mfg_date), e?.shift || '', e?.unit ?? '', e?.leader || '', '');
      }
      const added = ws.addRow(row);
      added.getCell(3).numFmt = 'dd/mm/yyyy';
      stages.forEach((_, i) => { added.getCell(baseHeaders.length + 1 + i * stageHeaders.length).numFmt = 'dd/mm/yyyy'; });
      added.eachCell({ includeEmpty: true }, (cell) => { cell.border = border; cell.alignment = { horizontal: 'center' }; });
      rows += 1;
    }
  }

  ws.columns.forEach((c) => { c.width = 14; });
  ws.getColumn(4).width = 20;
  ws.getColumn(6).width = 30;
  return { wb, rows };
}

async function sendWorkbook(res, wb, filename) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}

// JSON twin of the Excel export for the on-screen "Shipment Traceability" viewer: the REF's
// containers (one shipment row = one DN) each with their bags and per-stage batch details.
router.get('/shipments/traceability', async (req, res) => {
  try {
    const ids = parseIdList(req.query.ids);
    if (ids.length === 0) return res.status(400).json({ success: false, message: 'ids is required' });
    const shipments = await shipmentsByIds(ids);
    if (shipments.length === 0) return res.status(404).json({ success: false, message: 'Shipment not found' });
    const containers = [];
    for (const s of shipments) {
      const bags = await traceShipmentBags(s.id);
      containers.push({
        id: s.id, dn_no: s.dn_no, vehicle_no: s.vehicle_no, shipment_date: s.shipment_date, weight_kg: Number(s.weight_kg),
        material: s.material, pet_type: s.pet_type, customer: s.customer, destination: s.destination, bags,
      });
    }
    const first = shipments[0];
    res.json({
      success: true,
      data: {
        ref_no: first.ref_no, customer: first.customer, destination: first.destination, material: first.material, pet_type: first.pet_type,
        stages: stagesFor(first.category), containers,
        total_weight: containers.reduce((n, c) => n + c.weight_kg, 0),
        total_bags: containers.reduce((n, c) => n + c.bags.length, 0),
      },
    });
  } catch (err) {
    console.error('Traceability view error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load traceability' });
  }
});

// Every finished-goods shipment in the current list filter, one row per jumbo bag — the main
// "Export" of the Finished Goods page. With ?ids=1,2,3 it exports just those containers (a REF).
router.get('/shipments/traceability-export', async (req, res) => {
  try {
    const { search, material, date_from, date_to } = req.query;
    if (req.query.ids) {
      const shipments = await shipmentsByIds(parseIdList(req.query.ids));
      if (shipments.length === 0) return res.status(404).json({ success: false, message: 'Shipment not found' });
      const { wb, rows } = await buildTraceabilityWorkbook(shipments);
      if (rows === 0) return res.status(400).json({ success: false, message: 'No jumbo bags to trace on this REF.' });
      const tag = (shipments[0].ref_no || shipments[0].dn_no || shipments[0].id).toString().replace(/[^\w.-]+/g, '_');
      return sendWorkbook(res, wb, `traceability-${tag}.xlsx`);
    }
    const where = [`s.category = 'finished_goods'`];
    const params = [];
    if (material && material !== 'all') { params.push(material); where.push(`mt.name = $${params.length}`); }
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      where.push(`(s.customer ILIKE $${params.length} OR s.destination ILIKE $${params.length} OR s.dn_no ILIKE $${params.length} OR s.ref_no ILIKE $${params.length} OR s.vehicle_no ILIKE $${params.length})`);
    }
    if (date_from) { params.push(date_from); where.push(`s.shipment_date >= $${params.length}`); }
    if (date_to) { params.push(date_to); where.push(`s.shipment_date <= $${params.length}`); }
    const shipRes = await pool.query(
      `SELECT s.*, mt.name AS material FROM finished_goods_shipments s
       JOIN material_types mt ON mt.id = s.material_type_id
       WHERE ${where.join(' AND ')}
       ORDER BY s.shipment_date DESC, s.id DESC`,
      params,
    );
    const { wb, rows } = await buildTraceabilityWorkbook(shipRes.rows);
    if (rows === 0) return res.status(400).json({ success: false, message: 'No shipments with jumbo bags to trace in this view.' });
    await sendWorkbook(res, wb, `traceability-${new Date().toISOString().slice(0, 10)}.xlsx`);
  } catch (err) {
    console.error('Traceability export (all) error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to generate traceability export' });
  }
});

router.get('/shipments/:id/traceability-export', async (req, res) => {
  try {
    const shipRes = await pool.query(
      `SELECT s.*, mt.name AS material FROM finished_goods_shipments s
       JOIN material_types mt ON mt.id = s.material_type_id WHERE s.id = $1`,
      [req.params.id],
    );
    if (shipRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Shipment not found' });
    const shipment = shipRes.rows[0];
    const { wb, rows } = await buildTraceabilityWorkbook([shipment]);
    if (rows === 0) return res.status(400).json({ success: false, message: 'This shipment has no jumbo bags to trace.' });
    await sendWorkbook(res, wb, `traceability-${shipment.ref_no || shipment.dn_no || shipment.id}.xlsx`);
  } catch (err) {
    console.error('Traceability export error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to generate traceability export' });
  }
});

// ─── Opening Stock — one-time go-live balance per category + material ─────────
router.get('/opening-stock', async (req, res) => {
  try {
    const category = parseCategory(req.query.category);
    const r = await pool.query(
      `SELECT o.*, to_char(o.as_of_date, 'YYYY-MM-DD') AS as_of_date, mt.name AS material
       FROM finished_goods_opening_stock o
       JOIN material_types mt ON mt.id = o.material_type_id
       WHERE o.category = $1`,
      [category],
    );
    const byKey = Object.fromEntries(r.rows.map((row) => [rowKey(row.material, row.pet_type), row]));
    const data = SUMMARY_ROWS.map(({ material, petType }) => {
      const row = byKey[rowKey(material, petType)];
      return {
        material, pet_type: material === 'PET' ? petType : null,
        weight_kg: Number(row?.weight_kg || 0),
        as_of_date: row?.as_of_date || null,
        produced_from: row ? producedFrom({ asOfDate: row.as_of_date, createdAt: row.createdAt }) : null,
        notes: row?.notes || null,
        updatedAt: row?.updatedAt || null,
        updatedBy: row?.updatedBy || null,
      };
    });
    res.json({ success: true, data });
  } catch (err) {
    console.error('Opening stock list error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load opening stock' });
  }
});

router.put('/opening-stock', async (req, res) => {
  const client = await pool.connect();
  try {
    const category = parseCategory(req.body.category);
    const { material, notes } = req.body || {};
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    const petType = normalizePetType(material, req.body.pet_type);
    if (petType === null) {
      return res.status(400).json({ success: false, message: 'pet_type must be "Bottle" or "Gallon" for PET' });
    }
    const weightNum = Number(req.body.weight_kg);
    if (!Number.isFinite(weightNum) || weightNum < 0) {
      return res.status(400).json({ success: false, message: 'weight_kg must be a non-negative number' });
    }
    const asOfDate = parseAsOfDate(req.body.as_of_date);
    if (asOfDate === undefined) {
      return res.status(400).json({ success: false, message: 'as_of_date must be a date (YYYY-MM-DD) or empty' });
    }
    const mtRes = await client.query('SELECT id FROM material_types WHERE name = $1', [material]);
    if (mtRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Unknown material type' });
    }
    const materialTypeId = mtRes.rows[0].id;
    const actor = actorName(req);
    const label = material === 'PET' ? `PET (${petType})` : material;

    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT weight_kg, to_char(as_of_date, 'YYYY-MM-DD') AS as_of_date
       FROM finished_goods_opening_stock WHERE category = $1 AND material_type_id = $2 AND pet_type = $3`,
      [category, materialTypeId, petType],
    );
    const r = await client.query(
      `INSERT INTO finished_goods_opening_stock (category, material_type_id, pet_type, weight_kg, as_of_date, notes, "createdBy", "updatedBy")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (category, material_type_id, pet_type)
       DO UPDATE SET weight_kg = $4, as_of_date = $5, notes = $6, "updatedBy" = $7, "updatedAt" = NOW()
       RETURNING *, to_char(as_of_date, 'YYYY-MM-DD') AS as_of_date`,
      [category, materialTypeId, petType, weightNum, asOfDate, notes || null, actor],
    );
    const isNew = existing.rows.length === 0;
    const prevAsOf = existing.rows[0]?.as_of_date || null;
    const asOfText = asOfDate ? ` as of ${asOfDate}` : '';
    let details = isNew
      ? `Opening stock set to ${fmtKg(weightNum)}${asOfText} for ${label}.`
      : `Opening stock corrected from ${fmtKg(existing.rows[0].weight_kg)} to ${fmtKg(weightNum)} for ${label}.`;
    if (!isNew && prevAsOf !== asOfDate) {
      details += asOfDate
        ? ` As-of date ${prevAsOf ? `changed from ${prevAsOf} to` : 'set to'} ${asOfDate}; production now counts from the next day.`
        : ` As-of date ${prevAsOf} cleared; production counts from the first save again.`;
    }
    await logOpeningStockHistory(client, {
      category, materialTypeId, petType, weightKg: weightNum, action: isNew ? 'created' : 'amended', details, actor,
    });
    await client.query('COMMIT');

    res.json({ success: true, data: { ...r.rows[0], material } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Opening stock save error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save opening stock' });
  } finally {
    client.release();
  }
});

router.get('/opening-stock/history', async (req, res) => {
  try {
    const category = parseCategory(req.query.category);
    const { material } = req.query;
    const where = ['h.category = $1'];
    const params = [category];
    if (material && MATERIALS.includes(material)) {
      params.push(material);
      where.push(`mt.name = $${params.length}`);
    }
    if (req.query.pet_type && PET_TYPES.includes(req.query.pet_type)) {
      params.push(req.query.pet_type);
      where.push(`h.pet_type = $${params.length}`);
    }
    const r = await pool.query(
      `SELECT h.*, mt.name AS material
       FROM finished_goods_opening_stock_history h
       JOIN material_types mt ON mt.id = h.material_type_id
       WHERE ${where.join(' AND ')}
       ORDER BY h."createdAt" DESC`,
      params,
    );
    res.json({ success: true, data: r.rows });
  } catch (err) {
    console.error('Opening stock history error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load opening stock history' });
  }
});

// ─── Summary — Produced / Shipped / Available per material, for one category ──
router.get('/summary', async (req, res) => {
  try {
    const category = parseCategory(req.query.category);
    const opening = await openingStockByMaterial(pool, category);
    const produced = await producedByMaterial(pool, category, cutoffMapFrom(opening));
    const shipped = await pool.query(
      `SELECT mt.name AS material, s.pet_type, COALESCE(SUM(s.weight_kg), 0)::numeric AS shipped_weight,
              COALESCE(SUM(s.weight_kg) FILTER (WHERE s.disposition = 'discarded'), 0)::numeric AS discarded_weight
       FROM finished_goods_shipments s
       JOIN material_types mt ON mt.id = s.material_type_id
       WHERE s.category = $1
       GROUP BY mt.name, s.pet_type`,
      [category],
    );
    const producedMap = Object.fromEntries(produced.map((r) => [r.material, r]));
    const shippedMap = Object.fromEntries(shipped.rows.map((r) => [rowKey(r.material, r.pet_type), Number(r.shipped_weight)]));
    const discardedMap = Object.fromEntries(shipped.rows.map((r) => [rowKey(r.material, r.pet_type), Number(r.discarded_weight)]));

    // PET's two types have no live "produced" figure — production doesn't distinguish
    // Bottle-sourced from Gallon-sourced output, so their available stock is opening - shipped
    // only (trackedLive: false tells the frontend to hide the Produced line for those rows).
    const data = SUMMARY_ROWS.map(({ material, petType }) => {
      const trackedLive = material !== 'PET';
      const key = rowKey(material, petType);
      const producedWeight = trackedLive ? Number(producedMap[material]?.produced_weight || 0) : 0;
      const openingWeight = Number(opening[key]?.weight || 0);
      const shippedWeight = shippedMap[key] || 0;
      return {
        material, pet_type: material === 'PET' ? petType : null,
        produced_weight: producedWeight,
        opening_weight: openingWeight,
        bag_count: trackedLive ? Number(producedMap[material]?.bag_count || 0) : 0,
        shipped_weight: shippedWeight,
        discarded_weight: discardedMap[key] || 0,
        available_weight: Math.max(producedWeight + openingWeight - shippedWeight, 0),
        tracked_live: trackedLive,
        // Day (YYYY-MM-DD) or timestamp production is counted from; null when no opening stock yet.
        produced_from: trackedLive ? producedFrom(opening[rowKey(material, 'NA')]) : null,
      };
    });
    res.json({ success: true, data });
  } catch (err) {
    console.error('Outgoing/Sales summary error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load summary' });
  }
});

// ─── Packing list extraction (upload PDF, AI reads it, pre-fills the Record Shipment form) ─
const MATERIAL_HINTS = `
  Use these phrases (seen on real packing lists) to identify the material in the "Description" line:
    - "PC Recycled Pellets", "Grade A - PC Recycled Pellets", "100% Post-Consumer Recycled Pellets",
      "Polycarbonate Recycled Pellets", "PC WATER BOTTLE GRADE PELLET" -> material is "PC"
    - "LOW-DENSITY POLYETHYLENE", "LDPE", "PE Recycled Pellets" -> material is "PE"
    - "PET", "Polyethylene Terephthalate", "rPET" -> material is "PET"
`.trim();

router.post('/extract-packing-list', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    if (req.file.mimetype !== 'application/pdf' && !req.file.originalname.toLowerCase().endsWith('.pdf')) {
      return res.status(400).json({ success: false, message: 'Please upload a PDF packing list / invoice' });
    }

    const parsed = await pdfParse(req.file.buffer).catch(() => null);
    const text = (parsed?.text || '').trim();
    if (!ai.isConfigured()) {
      return res.status(500).json({ success: false, message: 'OCR is not configured (missing ANTHROPIC_API_KEY / OPENAI_API_KEY)' });
    }
    // Claude reads the PDF itself, so scanned PDFs (no text layer) still work. Without Claude,
    // we only have the text layer to go on.
    if (!text && !ai.canReadScannedPdf()) {
      return res.status(422).json({ success: false, message: 'Could not read text from that PDF' });
    }

    const prompt = `You are reading a packing list / shipping invoice from a plastic recycling exporter.
Extract shipment details as JSON only (no prose, no markdown fences). Fields:
{
  "material": "PC" | "PE" | "PET" | null,
  "pet_type": "Bottle" | "Gallon" | null,  // ONLY when material is "PET": which PET grade this is, if the document says so (e.g. "PET Bottle Grade" / "PET Gallon Grade"); otherwise null and the user will pick it
  "weight_kg": number | null,       // the Net Weight in kg
  "customer": string | null,        // the company name under "Invoicing and shipping address"
  "destination": string | null,     // the city/country from that same address block
  "dn_no": string | null,           // the Packing List No. / Invoice No.
  "shipment_date": "YYYY-MM-DD" | null,  // the Date field on the document
  "vehicle_no": string | null,      // container number(s) if present, else null
  "notes": string | null            // short summary of extra shipping details (vessel, pallets, package count, gross weight) if present, else null
}
${MATERIAL_HINTS}
If a field isn't present in the document, use null. Respond with JSON only.`;

    let raw = '';
    try {
      ({ text: raw } = await ai.askPdf({
        buffer: req.file.buffer, text, prompt, maxTokens: 500, label: 'Packing list OCR',
      }));
    } catch (aiErr) {
      console.error('Packing list OCR error:', aiErr.message, aiErr.details || '');
      return res.status(502).json({ success: false, message: 'Could not read the packing list right now' });
    }
    let extracted = {};
    try {
      const match = raw.match(/\{[\s\S]*\}/);
      extracted = match ? JSON.parse(match[0]) : {};
    } catch {
      extracted = {};
    }
    if (extracted.material && !MATERIALS.includes(extracted.material)) extracted.material = null;
    if (extracted.pet_type && !PET_TYPES.includes(extracted.pet_type)) extracted.pet_type = null;

    const { stored, url } = await persistPackingList(req, req.file.buffer, req.file.mimetype, req.file.originalname);

    res.json({ success: true, data: extracted, stored, packing_list_url: url });
  } catch (err) {
    console.error('Packing list extraction error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to extract packing list' });
  }
});

// ─── Shipments (Outgoing / Sales) ──────────────────────────────────────────────
router.get('/shipments', async (req, res) => {
  try {
    const category = parseCategory(req.query.category);
    const { search, material, date_from, date_to } = req.query;
    const { page = 1, limit = 20 } = req.query;
    const where = [`s.category = $1`];
    const params = [category];

    if (material && material !== 'all') {
      params.push(material);
      where.push(`mt.name = $${params.length}`);
    }
    if (req.query.pet_type && PET_TYPES.includes(req.query.pet_type)) {
      params.push(req.query.pet_type);
      where.push(`s.pet_type = $${params.length}`);
    }
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      where.push(`(s.customer ILIKE $${params.length} OR s.destination ILIKE $${params.length} OR s.dn_no ILIKE $${params.length} OR s.ref_no ILIKE $${params.length} OR s.vehicle_no ILIKE $${params.length})`);
    }
    if (date_from) { params.push(date_from); where.push(`s.shipment_date >= $${params.length}`); }
    if (date_to) { params.push(date_to); where.push(`s.shipment_date <= $${params.length}`); }
    const whereSql = `WHERE ${where.join(' AND ')}`;

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM finished_goods_shipments s JOIN material_types mt ON mt.id = s.material_type_id ${whereSql}`,
      params,
    );
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const listParams = [...params, parseInt(limit), offset];
    const rowsRes = await pool.query(
      `SELECT s.*, mt.name AS material,
              (SELECT COUNT(*)::int FROM finished_goods_shipment_bags b WHERE b.shipment_id = s.id) AS bag_count
       FROM finished_goods_shipments s JOIN material_types mt ON mt.id = s.material_type_id
       ${whereSql}
       ORDER BY s.shipment_date DESC, s.id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );
    const total = countRes.rows[0].total;
    const data = await Promise.all(rowsRes.rows.map(async (row) => ({
      ...row, packing_list_url: await resolvePackingListUrl(row.packing_list_url),
    })));
    res.json({
      success: true, data, page: parseInt(page), limit: parseInt(limit),
      total, totalPages: Math.max(1, Math.ceil(total / parseInt(limit))),
    });
  } catch (err) {
    console.error('Outgoing/Sales shipments list error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load shipments' });
  }
});

// One row of the Outgoing list = one REF on one day for one material. The same invoice number is
// reused for loads that leave on different days (client, 18 Dec 2026), and those must stay
// separate shipments rather than merge into the first one. A row with no REF stands on its own.
const FG_GROUP_KEY = `CASE WHEN NULLIF(s.ref_no, '') IS NULL THEN '#' || s.id
  ELSE s.ref_no || ' / ' || to_char(s.shipment_date, 'YYYY-MM-DD') || ' / ' || mt.name || COALESCE(' ' || NULLIF(s.pet_type, 'NA'), '') END`;

// Finished Goods, the way the customer paperwork is organised: the REF / invoice is the parent,
// and each delivery note (DN) under it is one container with its own jumbo bags. A shipment row
// is still one DN, so this groups the rows by FG_GROUP_KEY (REF + date + material).
router.get('/shipments/grouped', async (req, res) => {
  try {
    const category = parseCategory(req.query.category);
    const { search, material, date_from, date_to } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 25));
    const where = [`s.category = $1`];
    const params = [category];
    if (material && material !== 'all') { params.push(material); where.push(`mt.name = $${params.length}`); }
    if (req.query.pet_type && PET_TYPES.includes(req.query.pet_type)) { params.push(req.query.pet_type); where.push(`s.pet_type = $${params.length}`); }
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      where.push(`(s.customer ILIKE $${params.length} OR s.destination ILIKE $${params.length} OR s.dn_no ILIKE $${params.length} OR s.ref_no ILIKE $${params.length} OR s.vehicle_no ILIKE $${params.length})`);
    }
    if (date_from) { params.push(date_from); where.push(`s.shipment_date >= $${params.length}`); }
    if (date_to) { params.push(date_to); where.push(`s.shipment_date <= $${params.length}`); }

    // A matching DN pulls in its whole REF (that day), so a search for one DN number still shows
    // the parent with all of its containers.
    const rowsRes = await pool.query(
      `WITH hit AS (
         SELECT DISTINCT ${FG_GROUP_KEY} AS gkey
         FROM finished_goods_shipments s JOIN material_types mt ON mt.id = s.material_type_id
         WHERE ${where.join(' AND ')}
       )
       SELECT s.*, mt.name AS material, ${FG_GROUP_KEY} AS gkey,
              (SELECT COUNT(*)::int FROM finished_goods_shipment_bags b WHERE b.shipment_id = s.id) AS bag_count
       FROM finished_goods_shipments s
       JOIN material_types mt ON mt.id = s.material_type_id
       WHERE s.category = $1 AND ${FG_GROUP_KEY} IN (SELECT gkey FROM hit)
       ORDER BY s.shipment_date DESC, s.id DESC`,
      params,
    );

    const groups = new Map();
    for (const row of rowsRes.rows) {
      let g = groups.get(row.gkey);
      if (!g) {
        g = {
          key: row.gkey, ref_no: row.ref_no || null, shipment_date: row.shipment_date, material: row.material, pet_type: row.pet_type,
          customer: row.customer, destination: row.destination, notes: row.notes, packing_list_url: row.packing_list_url,
          weight_kg: 0, bag_count: 0, container_count: 0, containers: [], createdBy: row.createdBy,
        };
        groups.set(row.gkey, g);
      }
      g.weight_kg += Number(row.weight_kg);
      g.bag_count += row.bag_count;
      g.container_count += 1;
      if (!g.customer && row.customer) g.customer = row.customer;
      if (!g.destination && row.destination) g.destination = row.destination;
      if (!g.packing_list_url && row.packing_list_url) g.packing_list_url = row.packing_list_url;
      const { gkey, ...container } = row;
      g.containers.push(container);
    }
    const all = [...groups.values()];
    const total = all.length;
    const pageGroups = all.slice((page - 1) * limit, page * limit);
    for (const g of pageGroups) {
      g.packing_list_url = await resolvePackingListUrl(g.packing_list_url);
      g.containers.sort((a, b) => String(a.dn_no || '').localeCompare(String(b.dn_no || '')) || a.id - b.id);
      for (const c of g.containers) c.packing_list_url = await resolvePackingListUrl(c.packing_list_url);
    }
    res.json({ success: true, data: pageGroups, page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error('Grouped shipments list error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load shipments' });
  }
});

// Record one REF with several containers at once — each container becomes its own shipment row
// (one DN, one vehicle, its own bags) sharing the REF, customer, destination and date. All or
// nothing: if any bag or the stock check fails, nothing is written.
router.post('/shipments/batch', async (req, res) => {
  const client = await pool.connect();
  try {
    const { material, customer, destination, notes, packing_list_url } = req.body || {};
    const category = parseCategory(req.body.category);
    if (!usesBags(category)) {
      return res.status(400).json({ success: false, message: 'Multi-container shipments are for Finished Goods and Flakes' });
    }
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    const petType = normalizePetType(material, req.body.pet_type);
    if (petType === null) {
      return res.status(400).json({ success: false, message: 'pet_type must be "Bottle" or "Gallon" for PET' });
    }
    const refNo = String(req.body.ref_no || '').trim().slice(0, 80);
    if (!refNo) return res.status(400).json({ success: false, message: 'REF / Invoice No. is required — it is the parent of every DN.' });
    const shipment_date = req.body.shipment_date || null;
    const containers = Array.isArray(req.body.containers) ? req.body.containers : [];
    if (containers.length === 0) return res.status(400).json({ success: false, message: 'Add at least one container (DN).' });
    if (containers.length > 50) return res.status(400).json({ success: false, message: 'At most 50 containers per REF.' });

    const seenDn = new Set();
    const seenBag = new Map();
    for (let i = 0; i < containers.length; i += 1) {
      const c = containers[i] || {};
      const dn = String(c.dn_no || '').trim();
      if (!dn) return res.status(400).json({ success: false, message: `Container ${i + 1}: DN (container) number is required.` });
      if (seenDn.has(dn.toLowerCase())) return res.status(400).json({ success: false, message: `DN "${dn}" is entered twice — each container needs its own DN.` });
      seenDn.add(dn.toLowerCase());
      const bags = Array.isArray(c.bags) ? c.bags.map((b) => String(b).trim()).filter(Boolean) : [];
      if (bags.length === 0) return res.status(400).json({ success: false, message: `Container ${i + 1} (DN ${dn}): add at least one jumbo bag.` });
      for (const b of bags) {
        if (seenBag.has(b)) return res.status(400).json({ success: false, message: `Jumbo bag "${b}" is in both DN ${seenBag.get(b)} and DN ${dn} — a bag can only ship once.` });
        seenBag.set(b, dn);
      }
    }

    await client.query('BEGIN');
    const mtRes = await client.query('SELECT id FROM material_types WHERE name = $1', [material]);
    if (mtRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Unknown material type' });
    }
    const materialTypeId = mtRes.rows[0].id;

    // Validate every container's bags first (duplicates across containers were caught above, and
    // bags are only linked after all validate), then check the REF's total against stock.
    const prepared = [];
    for (const c of containers) {
      const { bags: validatedBags, totalWeight } = await validateAndSumBags(client, material, c.bags, category);
      prepared.push({ dn_no: String(c.dn_no).trim().slice(0, 60), vehicle_no: c.vehicle_no ? String(c.vehicle_no).trim().slice(0, 60) : null, ref_id: c.ref_id || null, bags: validatedBags, weight: totalWeight });
    }
    const requested = prepared.reduce((n, p) => n + p.weight, 0);
    const opening = await openingStockByMaterial(client, category);
    const produced = await producedByMaterial(client, category, cutoffMapFrom(opening));
    const producedWeight = material === 'PET' ? 0 : Number(produced.find((r) => r.material === material)?.produced_weight || 0);
    const openingWeight = Number(opening[rowKey(material, petType)]?.weight || 0);
    const shippedRes = await client.query(
      'SELECT COALESCE(SUM(weight_kg), 0)::numeric AS n FROM finished_goods_shipments WHERE material_type_id = $1 AND category = $2 AND pet_type = $3',
      [materialTypeId, category, petType],
    );
    const availableWeight = producedWeight + openingWeight - Number(shippedRes.rows[0].n);
    if (requested > availableWeight) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: `Insufficient stock. Available: ${availableWeight.toFixed(2)} kg, Requested: ${requested} kg across ${prepared.length} container${prepared.length === 1 ? '' : 's'}` });
    }

    const actor = actorName(req);
    const label = material === 'PET' ? `PET (${petType})` : material;
    const created = [];
    for (const p of prepared) {
      const r = await client.query(
        `INSERT INTO finished_goods_shipments
           (shipment_date, material_type_id, pet_type, weight_kg, customer, destination, vehicle_no, dn_no, notes, packing_list_url, category, "createdBy", ref_no)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [shipment_date, materialTypeId, petType, p.weight, customer || null, destination || null, p.vehicle_no, p.dn_no, notes || null, normalizePackingListForStorage(packing_list_url) || null, category, actor, refNo],
      );
      const row = r.rows[0];
      await linkShipmentBags(client, row.id, p.bags);
      if (p.ref_id) {
        await client.query(`UPDATE finished_goods_bag_refs SET used_at = NOW(), shipment_id = $1 WHERE id = $2 AND used_at IS NULL`, [row.id, p.ref_id]);
      }
      await logShipmentHistory(client, {
        shipmentId: row.id, category, materialTypeId, petType, action: 'created', actor,
        details: `${fmtKg(p.weight)} ${label} recorded across ${p.bags.length} jumbo bag${p.bags.length === 1 ? '' : 's'}${customer ? ` for ${customer}` : ''} (REF ${refNo}, DN ${p.dn_no}${p.vehicle_no ? `, vehicle ${p.vehicle_no}` : ''}; ${prepared.length} container${prepared.length === 1 ? '' : 's'} on this REF).`,
      });
      created.push({ ...row, material });
    }
    await client.query('COMMIT');
    res.status(201).json({ success: true, data: { ref_no: refNo, container_count: created.length, weight_kg: requested, shipments: created } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.status === 400) return res.status(400).json({ success: false, message: err.message });
    console.error('Multi-container shipment create error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to record shipment' });
  } finally {
    client.release();
  }
});

// The shipment's parent REF / invoice number. Typed by the user, or taken from the REF bag list
// the bags were loaded from when the field was left blank.
async function resolveRefNo(client, typed, refId) {
  const t = String(typed || '').trim();
  if (t) return t.slice(0, 80);
  if (!refId) return null;
  const r = await client.query('SELECT ref_no FROM finished_goods_bag_refs WHERE id = $1', [refId]);
  return r.rows[0]?.ref_no || null;
}

router.post('/shipments', async (req, res) => {
  const client = await pool.connect();
  try {
    const { material, weight_kg, customer, destination, vehicle_no, dn_no, notes, packing_list_url, bags, ref_id } = req.body || {};
    const refNo = await resolveRefNo(client, req.body.ref_no, ref_id);
    const category = parseCategory(req.body.category);
    const disposition = normalizeDisposition(category, req.body.disposition);
    const shipment_date = req.body.shipment_date || null;
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    const petType = normalizePetType(material, req.body.pet_type);
    if (petType === null) {
      return res.status(400).json({ success: false, message: 'pet_type must be "Bottle" or "Gallon" for PET' });
    }

    await client.query('BEGIN');

    // Finished Goods is tracked bag-by-bag: the user picks/scans the physical jumbo bags
    // shipped, and the shipment's weight is the sum of those bags — never a typed-in figure.
    let weightNum;
    let bagsToLink = null;
    if (usesBags(category)) {
      const { bags: validatedBags, totalWeight } = await validateAndSumBags(client, material, bags, category);
      weightNum = totalWeight;
      bagsToLink = validatedBags;
    } else {
      weightNum = Number(weight_kg);
      if (!Number.isFinite(weightNum) || weightNum <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'weight_kg must be a positive number' });
      }
    }

    const mtRes = await client.query('SELECT id FROM material_types WHERE name = $1', [material]);
    if (mtRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Unknown material type' });
    }
    const materialTypeId = mtRes.rows[0].id;

    const opening = await openingStockByMaterial(client, category);
    const produced = await producedByMaterial(client, category, cutoffMapFrom(opening));
    const producedWeight = material === 'PET' ? 0 : Number(produced.find((r) => r.material === material)?.produced_weight || 0);
    const openingWeight = Number(opening[rowKey(material, petType)]?.weight || 0);
    const shippedRes = await client.query(
      'SELECT COALESCE(SUM(weight_kg), 0)::numeric AS n FROM finished_goods_shipments WHERE material_type_id = $1 AND category = $2 AND pet_type = $3',
      [materialTypeId, category, petType],
    );
    const availableWeight = producedWeight + openingWeight - Number(shippedRes.rows[0].n);
    if (weightNum > availableWeight) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: `Insufficient stock. Available: ${availableWeight.toFixed(2)} kg, Requested: ${weightNum} kg` });
    }

    const actor = actorName(req);
    const label = material === 'PET' ? `PET (${petType})` : material;
    const r = await client.query(
      `INSERT INTO finished_goods_shipments
         (shipment_date, material_type_id, pet_type, weight_kg, customer, destination, vehicle_no, dn_no, notes, packing_list_url, category, "createdBy", ref_no, disposition)
       VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [shipment_date, materialTypeId, petType, weightNum, customer || null, destination || null, vehicle_no || null, dn_no || null, notes || null, normalizePackingListForStorage(packing_list_url) || null, category, actor, refNo, disposition],
    );
    const row = r.rows[0];
    if (bagsToLink) await linkShipmentBags(client, row.id, bagsToLink);
    if (ref_id) {
      await client.query(
        `UPDATE finished_goods_bag_refs SET used_at = NOW(), shipment_id = $1 WHERE id = $2 AND used_at IS NULL`,
        [row.id, ref_id],
      );
    }
    const bagDetail = bagsToLink ? ` across ${bagsToLink.length} jumbo bag${bagsToLink.length === 1 ? '' : 's'}` : '';
    await logShipmentHistory(client, {
      shipmentId: row.id, category, materialTypeId, petType, action: 'created', actor,
      details: disposition === 'discarded'
        ? `${fmtKg(weightNum)} ${label} discarded (no value)${notes ? ` — ${notes}` : ''}.`
        : `${fmtKg(weightNum)} ${label} recorded${bagDetail}${customer ? ` for ${customer}` : ''}${refNo ? ` (REF ${refNo})` : ''}${dn_no ? ` (DN ${dn_no})` : ''}.`,
    });
    await client.query('COMMIT');
    const resolvedUrl = await resolvePackingListUrl(row.packing_list_url);
    res.status(201).json({ success: true, data: { ...row, material, packing_list_url: resolvedUrl } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.status === 400) {
      return res.status(400).json({ success: false, message: err.message });
    }
    console.error('Outgoing/Sales shipment create error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to record shipment' });
  } finally {
    client.release();
  }
});

router.put('/shipments/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const existingRes = await client.query(
      `SELECT s.*, mt.name AS material FROM finished_goods_shipments s
       JOIN material_types mt ON mt.id = s.material_type_id WHERE s.id = $1`,
      [req.params.id],
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }
    const existing = existingRes.rows[0];
    const category = existing.category;

    const { material, weight_kg, customer, destination, vehicle_no, dn_no, notes, packing_list_url, bags, ref_id } = req.body || {};
    const refNo = await resolveRefNo(client, req.body.ref_no, ref_id);
    const disposition = normalizeDisposition(category, req.body.disposition ?? existing.disposition);
    const shipment_date = req.body.shipment_date || existing.shipment_date;
    if (!material || !MATERIALS.includes(material)) {
      return res.status(400).json({ success: false, message: 'material must be one of PC, PE, PET' });
    }
    const petType = normalizePetType(material, req.body.pet_type);
    if (petType === null) {
      return res.status(400).json({ success: false, message: 'pet_type must be "Bottle" or "Gallon" for PET' });
    }

    await client.query('BEGIN');

    // Free this shipment's currently-linked bags first, so re-saving the same bags (or a mix of
    // kept + new ones) validates against availability correctly instead of seeing them as taken.
    let weightNum;
    let bagsToLink = null;
    let bagCountChanged = false;
    // Flakes shipments recorded before bag tracking carry a typed weight and no bag list; those
    // keep the typed-weight path when amended (the form sends no `bags` for them).
    if (usesBags(category) && Array.isArray(bags)) {
      const prevBags = await client.query('SELECT bag_qr FROM finished_goods_shipment_bags WHERE shipment_id = $1', [existing.id]);
      await client.query('DELETE FROM finished_goods_shipment_bags WHERE shipment_id = $1', [existing.id]);
      const { bags: validatedBags, totalWeight } = await validateAndSumBags(client, material, bags, category);
      weightNum = totalWeight;
      bagsToLink = validatedBags;
      const prevSet = new Set(prevBags.rows.map((r) => r.bag_qr));
      const nextSet = new Set(validatedBags.map((b) => b.bag_qr));
      bagCountChanged = prevSet.size !== nextSet.size || [...prevSet].some((q) => !nextSet.has(q));
    } else {
      weightNum = Number(weight_kg);
      if (!Number.isFinite(weightNum) || weightNum <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'weight_kg must be a positive number' });
      }
    }

    const mtRes = await client.query('SELECT id FROM material_types WHERE name = $1', [material]);
    if (mtRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Unknown material type' });
    }
    const materialTypeId = mtRes.rows[0].id;

    // Available stock as if this shipment hadn't been shipped yet, so amending it (even to a
    // larger weight for the same material) is checked against the true remaining balance.
    const opening = await openingStockByMaterial(client, category);
    const produced = await producedByMaterial(client, category, cutoffMapFrom(opening));
    const producedWeight = material === 'PET' ? 0 : Number(produced.find((r) => r.material === material)?.produced_weight || 0);
    const openingWeight = Number(opening[rowKey(material, petType)]?.weight || 0);
    const shippedRes = await client.query(
      'SELECT COALESCE(SUM(weight_kg), 0)::numeric AS n FROM finished_goods_shipments WHERE material_type_id = $1 AND category = $2 AND pet_type = $3 AND id <> $4',
      [materialTypeId, category, petType, existing.id],
    );
    const availableWeight = producedWeight + openingWeight - Number(shippedRes.rows[0].n);
    if (weightNum > availableWeight) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: `Insufficient stock. Available: ${availableWeight.toFixed(2)} kg, Requested: ${weightNum} kg` });
    }

    const actor = actorName(req);
    const r = await client.query(
      `UPDATE finished_goods_shipments SET
         shipment_date = COALESCE($1::date, shipment_date), material_type_id = $2, pet_type = $3, weight_kg = $4,
         customer = $5, destination = $6, vehicle_no = $7, dn_no = $8, notes = $9, packing_list_url = $10, ref_no = $12, disposition = $13
       WHERE id = $11
       RETURNING *`,
      [shipment_date, materialTypeId, petType, weightNum, customer || null, destination || null, vehicle_no || null, dn_no || null, notes || null,
        normalizePackingListForStorage(packing_list_url) || existing.packing_list_url, existing.id, refNo, disposition],
    );
    const row = r.rows[0];
    if (bagsToLink) await linkShipmentBags(client, existing.id, bagsToLink);
    if (ref_id) {
      await client.query(
        `UPDATE finished_goods_bag_refs SET used_at = NOW(), shipment_id = $1 WHERE id = $2 AND used_at IS NULL`,
        [existing.id, ref_id],
      );
    }

    const existingLabel = existing.material === 'PET' ? `PET (${existing.pet_type})` : existing.material;
    const newLabel = material === 'PET' ? `PET (${petType})` : material;
    const changes = [];
    if (Number(existing.weight_kg) !== weightNum) changes.push(`weight ${fmtKg(existing.weight_kg)} → ${fmtKg(weightNum)}`);
    if (existingLabel !== newLabel) changes.push(`material ${existingLabel} → ${newLabel}`);
    if (bagCountChanged) changes.push(`jumbo bags updated (${bagsToLink.length} bag${bagsToLink.length === 1 ? '' : 's'})`);
    if ((existing.customer || '') !== (customer || '')) changes.push(`customer "${existing.customer || '—'}" → "${customer || '—'}"`);
    if ((existing.destination || '') !== (destination || '')) changes.push(`destination "${existing.destination || '—'}" → "${destination || '—'}"`);
    if ((existing.ref_no || '') !== (refNo || '')) changes.push(`REF no. "${existing.ref_no || '—'}" → "${refNo || '—'}"`);
    if ((existing.dn_no || '') !== (dn_no || '')) changes.push(`DN no. "${existing.dn_no || '—'}" → "${dn_no || '—'}"`);
    if ((existing.vehicle_no || '') !== (vehicle_no || '')) changes.push(`vehicle "${existing.vehicle_no || '—'}" → "${vehicle_no || '—'}"`);
    if ((existing.disposition || 'sold') !== disposition) changes.push(`outcome ${existing.disposition || 'sold'} → ${disposition}`);
    const details = changes.length ? `Amended: ${changes.join('; ')}.` : 'Amended (no field changes detected).';
    await logShipmentHistory(client, { shipmentId: existing.id, category, materialTypeId, petType, action: 'amended', details, actor });

    await client.query('COMMIT');
    const resolvedUrl = await resolvePackingListUrl(row.packing_list_url);
    res.json({ success: true, data: { ...row, material, packing_list_url: resolvedUrl } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.status === 400) {
      return res.status(400).json({ success: false, message: err.message });
    }
    console.error('Outgoing/Sales shipment amend error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to amend shipment' });
  } finally {
    client.release();
  }
});

router.get('/shipments/:id/history', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT h.* FROM finished_goods_shipment_history h WHERE h.shipment_id = $1 ORDER BY h."createdAt" DESC`,
      [req.params.id],
    );
    res.json({ success: true, data: r.rows });
  } catch (err) {
    console.error('Shipment history error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load shipment history' });
  }
});

router.post('/shipments/:id/notes', async (req, res) => {
  try {
    const { note } = req.body || {};
    if (!note || !String(note).trim()) {
      return res.status(400).json({ success: false, message: 'Note text is required' });
    }
    const existing = await pool.query('SELECT category, material_type_id FROM finished_goods_shipments WHERE id = $1', [req.params.id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }
    const actor = actorName(req);
    await logShipmentHistory(pool, {
      shipmentId: req.params.id, category: existing.rows[0].category, materialTypeId: existing.rows[0].material_type_id,
      action: 'note', details: String(note).trim(), actor,
    });
    res.status(201).json({ success: true, message: 'Note added' });
  } catch (err) {
    console.error('Shipment note error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to add note' });
  }
});

router.delete('/shipments/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const existingRes = await client.query(
      `SELECT s.*, mt.name AS material FROM finished_goods_shipments s
       JOIN material_types mt ON mt.id = s.material_type_id WHERE s.id = $1`,
      [req.params.id],
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }
    const existing = existingRes.rows[0];
    const actor = actorName(req);

    const label = existing.material === 'PET' ? `PET (${existing.pet_type})` : existing.material;
    await client.query('BEGIN');
    await logShipmentHistory(client, {
      shipmentId: existing.id, category: existing.category, materialTypeId: existing.material_type_id, petType: existing.pet_type, action: 'deleted', actor,
      details: `${fmtKg(existing.weight_kg)} ${label} ${existing.disposition === 'discarded' ? 'discard record' : 'shipment'}${existing.customer ? ` to ${existing.customer}` : ''} deleted — stock restored.`,
    });
    await client.query('DELETE FROM finished_goods_shipments WHERE id = $1', [existing.id]);
    await client.query('COMMIT');
    res.json({ success: true, message: 'Shipment deleted' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Outgoing/Sales shipment delete error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to delete shipment' });
  } finally {
    client.release();
  }
});

module.exports = router;
