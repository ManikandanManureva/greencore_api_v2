'use strict';
/**
 * QC sample return bags — leftover QC samples packed into their own jumbo bags and sent back to
 * production for rework (flow and table: scripts/create-qc-sample-return-bags.js; status logic:
 * services/sampleReturnBags.js). Not saleable stock: nothing here touches Finished Goods / Flakes.
 *
 * The lab records the bags and PPIC logs them, so both QC Lab and Production users work here:
 * a request is allowed when the user's role grants the action on either module (read for GET,
 * write for changes, delete for DELETE).
 *
 * Mounted at /qc-lab/return-bags ahead of the QC Lab router, whose qc_lab-only guard would
 * otherwise turn Production users away.
 */
const express = require('express');
const router = express.Router();
const QRCode = require('qrcode');
const pool = require('../config/database');
const { authenticateToken } = require('../middleware/auth');
const { hasPermission, actionForMethod } = require('../middleware/permissions');
const { PRODUCTS, MATERIALS, STATUSES, STATUS_SQL, SELECT_SQL, shapeRow } = require('../services/sampleReturnBags');

function requireQcLabOrProduction(req, res, next) {
  const action = actionForMethod(req.method);
  if (hasPermission(req.user, 'qc_lab', action) || hasPermission(req.user, 'production', action)) return next();
  const verb = action === 'read' ? 'view' : action === 'delete' ? 'delete' : 'change';
  return res.status(403).json({ success: false, message: `Your role is not allowed to ${verb} sample return bags (needs QC Lab or Production access).` });
}

router.use(authenticateToken, requireQcLabOrProduction);

router.param('id', (req, res, next, id) => {
  if (!/^\d+$/.test(String(id))) return res.status(404).json({ success: false, message: 'Sample return bag not found' });
  return next();
});

function actorName(req) {
  return (req.user && (req.user.name || req.user.employeeId)) || null;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function parseDay(v) {
  const s = String(v || '').slice(0, 10);
  if (!DAY_RE.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) return null;
  return s;
}

async function materialId(db, name) {
  const r = await db.query('SELECT id FROM material_types WHERE UPPER(name) = $1 LIMIT 1', [String(name || '').toUpperCase()]);
  return r.rows[0] ? r.rows[0].id : null;
}

async function loadBag(db, id) {
  const r = await db.query(`${SELECT_SQL} WHERE b.id = $1`, [id]);
  return r.rows[0] ? shapeRow(r.rows[0]) : null;
}

/** YYYYMMDD-<MAT>-SR-<FL|PL>-NNN, numbered per packed day, material and product. */
async function nextBagNo(db, day, material, product) {
  const prefix = `${day.replace(/-/g, '')}-${material}-SR-${product === 'flakes' ? 'FL' : 'PL'}-`;
  const r = await db.query('SELECT bag_no FROM qc_sample_return_bags WHERE bag_no LIKE $1', [`${prefix}%`]);
  let max = 0;
  for (const row of r.rows) {
    const n = parseInt(String(row.bag_no).slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

/** A typed bag number must not clash with another return bag or a production jumbo bag. */
async function bagNoClash(db, bagNo, exceptId) {
  const own = await db.query('SELECT 1 FROM qc_sample_return_bags WHERE UPPER(bag_no) = UPPER($1) AND id <> $2 LIMIT 1', [bagNo, exceptId || 0]);
  if (own.rows.length) return 'Another sample return bag already has this bag number.';
  const prod = await db.query('SELECT 1 FROM production_logs WHERE UPPER(output_bag_qr) = UPPER($1) LIMIT 1', [bagNo]);
  if (prod.rows.length) return 'This bag number belongs to a production jumbo bag — use a different number.';
  return null;
}

/** Validates the editable fields. Returns { values } or { error }. */
async function readBody(db, b, prev) {
  const product = b.product !== undefined ? String(b.product || '').toLowerCase() : prev && prev.product;
  if (!PRODUCTS.includes(product)) return { error: 'Product must be flakes or pellet.' };
  const material = b.material !== undefined ? String(b.material || '').toUpperCase() : prev && prev.material;
  if (!MATERIALS.includes(material)) return { error: 'Material must be PC, PE or PET (one material per bag).' };
  const mtId = await materialId(db, material);
  if (!mtId) return { error: `Material ${material} is not set up.` };
  const weightRaw = b.weight_kg !== undefined ? b.weight_kg : prev && prev.weight_kg;
  const weight = Number(weightRaw);
  if (!Number.isFinite(weight) || weight <= 0 || weight > 100000) return { error: 'Weight (kg) must be a positive number.' };
  const day = b.packed_date !== undefined ? parseDay(b.packed_date) : prev && prev.packed_date;
  if (!day) return { error: 'Packed date is required.' };
  const notes = b.notes !== undefined ? (String(b.notes || '').trim().slice(0, 2000) || null) : prev ? prev.notes : null;
  return { values: { product, material, mtId, weight: Math.round(weight * 100) / 100, day, notes } };
}

function lockedResponse(res, bag) {
  const how = bag.rework_via === 'scan'
    ? `was scanned into ${bag.rework_station || 'production'} for rework`
    : `was marked reworked${bag.reworked_by ? ` by ${bag.reworked_by}` : ''}`;
  return res.status(409).json({ success: false, message: `Bag ${bag.bag_no} ${how}, so it can no longer be changed.` });
}

function buildFilters(query) {
  const { search, product, material, status, date_from, date_to } = query;
  const where = [];
  const params = [];
  if (search && String(search).trim()) {
    params.push(`%${String(search).trim()}%`);
    where.push(`(b.bag_no ILIKE $${params.length} OR b.notes ILIKE $${params.length} OR b."createdBy" ILIKE $${params.length})`);
  }
  if (PRODUCTS.includes(product)) { params.push(product); where.push(`b.product = $${params.length}`); }
  if (MATERIALS.includes(String(material || '').toUpperCase())) { params.push(String(material).toUpperCase()); where.push(`mt.name = $${params.length}`); }
  if (STATUSES.includes(status)) { params.push(status); where.push(`${STATUS_SQL} = $${params.length}`); }
  if (parseDay(date_from)) { params.push(parseDay(date_from)); where.push(`b.packed_date >= $${params.length}`); }
  if (parseDay(date_to)) { params.push(parseDay(date_to)); where.push(`b.packed_date <= $${params.length}`); }
  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

// ─── List ───────────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const { whereSql, params } = buildFilters(req.query);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM (${SELECT_SQL} ${whereSql}) x`, params);
    const listParams = [...params, limit, (page - 1) * limit];
    const r = await pool.query(
      `${SELECT_SQL} ${whereSql}
       ORDER BY b.packed_date DESC, b.id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );
    const total = countRes.rows[0].total;
    res.json({ success: true, data: r.rows.map(shapeRow), page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error('QC return bags list error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load sample return bags' });
  }
});

// ─── Summary: bags and kg per product × status × material ───────────────────────
router.get('/summary', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT x.product, x.material, x.status, COUNT(*)::int AS bags, COALESCE(SUM(x.weight_kg), 0)::numeric AS weight_kg
       FROM (${SELECT_SQL}) x
       GROUP BY x.product, x.material, x.status
       ORDER BY x.product, x.material, x.status`,
    );
    res.json({ success: true, data: r.rows.map((row) => ({ ...row, weight_kg: Number(row.weight_kg) })) });
  } catch (err) {
    console.error('QC return bags summary error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load the summary' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const bag = await loadBag(pool, req.params.id);
    if (!bag) return res.status(404).json({ success: false, message: 'Sample return bag not found' });
    res.json({ success: true, data: bag });
  } catch (err) {
    console.error('QC return bag get error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load the sample return bag' });
  }
});

// ─── Printable label (QR of the bag number, scanned at Boretech) ────────────────
router.get('/:id/label', async (req, res) => {
  try {
    const bag = await loadBag(pool, req.params.id);
    if (!bag) return res.status(404).json({ success: false, message: 'Sample return bag not found' });
    const qr_svg = await QRCode.toString(bag.bag_no, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.json({ success: true, data: { ...bag, qr_svg } });
  } catch (err) {
    console.error('QC return bag label error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to build the label' });
  }
});

// ─── Create ─────────────────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  const client = await pool.connect();
  try {
    const b = req.body || {};
    const { values, error } = await readBody(client, b, null);
    if (error) return res.status(400).json({ success: false, message: error });
    const typed = String(b.bag_no || '').trim().slice(0, 60);
    if (typed) {
      const clash = await bagNoClash(client, typed, 0);
      if (clash) return res.status(409).json({ success: false, message: clash });
    }
    const actor = actorName(req);
    // Auto numbers can race with a second user saving the same day: retry on the unique key.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const bagNo = typed || await nextBagNo(client, values.day, values.material, values.product);
      try {
        const ins = await client.query(
          `INSERT INTO qc_sample_return_bags (bag_no, product, material_type_id, weight_kg, packed_date, notes, "createdBy", "updatedBy")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
          [bagNo, values.product, values.mtId, values.weight, values.day, values.notes, actor],
        );
        return res.status(201).json({ success: true, data: await loadBag(client, ins.rows[0].id) });
      } catch (e) {
        if (e.code !== '23505' || typed) throw e;
      }
    }
    return res.status(409).json({ success: false, message: 'Could not assign a bag number — please try again.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'Another sample return bag already has this bag number.' });
    console.error('QC return bag create error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save the sample return bag' });
  } finally {
    client.release();
  }
});

// ─── Update (only while waiting for rework) ─────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const prev = await loadBag(pool, req.params.id);
    if (!prev) return res.status(404).json({ success: false, message: 'Sample return bag not found' });
    if (prev.status === 'reworked') return lockedResponse(res, prev);
    const b = req.body || {};
    const { values, error } = await readBody(pool, b, prev);
    if (error) return res.status(400).json({ success: false, message: error });
    let bagNo = prev.bag_no;
    if (b.bag_no !== undefined && String(b.bag_no || '').trim() && String(b.bag_no).trim() !== prev.bag_no) {
      bagNo = String(b.bag_no).trim().slice(0, 60);
      const clash = await bagNoClash(pool, bagNo, prev.id);
      if (clash) return res.status(409).json({ success: false, message: clash });
    }
    await pool.query(
      `UPDATE qc_sample_return_bags
       SET bag_no = $1, product = $2, material_type_id = $3, weight_kg = $4, packed_date = $5, notes = $6,
           "updatedBy" = $7, "updatedAt" = NOW()
       WHERE id = $8`,
      [bagNo, values.product, values.mtId, values.weight, values.day, values.notes, actorName(req), prev.id],
    );
    res.json({ success: true, data: await loadBag(pool, prev.id) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ success: false, message: 'Another sample return bag already has this bag number.' });
    console.error('QC return bag update error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to update the sample return bag' });
  }
});

// ─── Delete (only while waiting for rework) ─────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const prev = await loadBag(pool, req.params.id);
    if (!prev) return res.status(404).json({ success: false, message: 'Sample return bag not found' });
    if (prev.status === 'reworked') return lockedResponse(res, prev);
    await pool.query('DELETE FROM qc_sample_return_bags WHERE id = $1', [prev.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('QC return bag delete error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to delete the sample return bag' });
  }
});

// ─── Mark reworked by hand (bags reworked without a scan in the Production app) ─
router.post('/:id/rework', async (req, res) => {
  try {
    const prev = await loadBag(pool, req.params.id);
    if (!prev) return res.status(404).json({ success: false, message: 'Sample return bag not found' });
    if (prev.status === 'reworked') return lockedResponse(res, prev);
    const note = String((req.body && req.body.note) || '').trim().slice(0, 500) || null;
    await pool.query(
      `UPDATE qc_sample_return_bags SET reworked_at = NOW(), reworked_by = $1, rework_note = $2, "updatedBy" = $1, "updatedAt" = NOW() WHERE id = $3`,
      [actorName(req), note, prev.id],
    );
    res.json({ success: true, data: await loadBag(pool, prev.id) });
  } catch (err) {
    console.error('QC return bag rework error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to mark the bag reworked' });
  }
});

router.post('/:id/unrework', async (req, res) => {
  try {
    const prev = await loadBag(pool, req.params.id);
    if (!prev) return res.status(404).json({ success: false, message: 'Sample return bag not found' });
    if (prev.rework_via === 'scan') return lockedResponse(res, prev);
    if (prev.rework_via !== 'manual') return res.status(409).json({ success: false, message: 'This bag is not marked reworked.' });
    await pool.query(
      `UPDATE qc_sample_return_bags SET reworked_at = NULL, reworked_by = NULL, rework_note = NULL, "updatedBy" = $1, "updatedAt" = NOW() WHERE id = $2`,
      [actorName(req), prev.id],
    );
    res.json({ success: true, data: await loadBag(pool, prev.id) });
  } catch (err) {
    console.error('QC return bag unrework error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to undo the rework mark' });
  }
});

module.exports = router;
