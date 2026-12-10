'use strict';
/**
 * QC sample return bags (see scripts/create-qc-sample-return-bags.js for the agreed flow).
 *
 * A bag counts as reworked when either
 *   - the Production app consumed it: a production_logs row has input_bag_qr = bag_no
 *     (any status except Cancelled), which is how Boretech scans an input bag, or
 *   - PPIC marked it reworked by hand (reworked_at), for bags reworked outside the app.
 */

const PRODUCTS = ['flakes', 'pellet'];
const MATERIALS = ['PC', 'PE', 'PET'];
const STATUSES = ['waiting', 'reworked'];

/** First production log that consumed the bag — joined as `rw` onto `qc_sample_return_bags b`. */
const REWORK_JOIN = `
  LEFT JOIN LATERAL (
    SELECT pl.id, pl.created_at, pl.sub_line, st.code AS station_code, st.name AS station_name
    FROM production_logs pl
    LEFT JOIN stations st ON st.id = pl.station_id
    WHERE pl.input_bag_qr = b.bag_no
      AND LOWER(COALESCE(pl.status, '')) <> 'cancelled'
    ORDER BY pl.created_at ASC
    LIMIT 1
  ) rw ON TRUE`;

const STATUS_SQL = `(CASE WHEN rw.id IS NOT NULL OR b.reworked_at IS NOT NULL THEN 'reworked' ELSE 'waiting' END)`;

const SELECT_SQL = `
  SELECT b.*, to_char(b.packed_date, 'YYYY-MM-DD') AS packed_day, mt.name AS material, ${STATUS_SQL} AS status,
         rw.id AS rework_log_id, rw.created_at AS rework_log_at, rw.sub_line AS rework_sub_line,
         rw.station_code AS rework_station_code, rw.station_name AS rework_station_name
  FROM qc_sample_return_bags b
  JOIN material_types mt ON mt.id = b.material_type_id
  ${REWORK_JOIN}`;

/** What the operator's station is called on the floor: PET's extrusion station is Boretech. */
function reworkStationLabel(row) {
  if (!row.rework_log_id) return null;
  const code = String(row.rework_station_code || '').toUpperCase();
  if (row.rework_sub_line === 'Flakes PET' || (row.material === 'PET' && (code === 'EXT' || code === 'EXTR'))) return 'Boretech';
  return row.rework_station_name || row.rework_station_code || null;
}

function shapeRow(row) {
  const scanned = !!row.rework_log_id;
  return {
    id: row.id,
    bag_no: row.bag_no,
    product: row.product,
    material: row.material,
    weight_kg: Number(row.weight_kg),
    packed_date: row.packed_day,
    notes: row.notes,
    status: row.status,
    rework_via: scanned ? 'scan' : row.reworked_at ? 'manual' : null,
    reworked_at: scanned ? row.rework_log_at : row.reworked_at,
    reworked_by: scanned ? null : row.reworked_by,
    rework_station: scanned ? reworkStationLabel(row) : null,
    rework_note: row.rework_note,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  };
}

/**
 * Is this /production/search-logs call the PET Boretech input lookup for Washing bags? The
 * Production app asks for pending Washing bags with the Boretech (PET extrusion) station as the
 * current station — the same call for the list and for a scanned QR. Flakes return bags are
 * offered there so the operator can rework them like any other input bag.
 */
function isBoretechWashingInputLookup({ currentStationCode, materialTypeName, targetStationCode, targetStatus, sourceSubLines, shiftId }) {
  const cur = String(currentStationCode || '').toUpperCase();
  return (cur === 'EXT' || cur === 'EXTR')
    && materialTypeName === 'PET'
    && String(targetStationCode || '').toUpperCase() === 'WSH'
    && String(targetStatus || '').toLowerCase() === 'pending'
    && !sourceSubLines
    && !shiftId;
}

/** Flakes return bags still waiting for rework, shaped like production_logs rows for the app. */
async function returnBagsAsInputRows(db, { materialTypeId, query, stationId }) {
  const params = [materialTypeId];
  let qSql = '';
  const q = (query && String(query).trim()) || '';
  if (q) {
    params.push(`%${q}%`, q);
    qSql = `AND (b.bag_no ILIKE $2 OR b.bag_no = $3)`;
  }
  const r = await db.query(
    `SELECT b.id, b.bag_no, b.weight_kg, b.material_type_id, b."createdAt"
     FROM qc_sample_return_bags b
     WHERE b.product = 'flakes'
       AND b.material_type_id = $1
       AND b.reworked_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM production_logs pl
         WHERE pl.input_bag_qr = b.bag_no AND LOWER(COALESCE(pl.status, '')) <> 'cancelled'
       )
       ${qSql}
     ORDER BY b.packed_date ASC, b.id ASC
     LIMIT 50`,
    params,
  );
  return r.rows.map((b) => ({
    // Negative id: never collides with a real production_logs id in the app's lists.
    id: -b.id,
    shift_id: null,
    station_id: stationId != null ? Number(stationId) : null,
    material_type_id: b.material_type_id,
    input_bag_qr: null,
    output_bag_qr: b.bag_no,
    weight: b.weight_kg,
    photo_url: null,
    status: 'pending',
    sub_line: 'QC Sample Return',
    remark: 'QC sample return bag (rework)',
    dn_no: null,
    created_at: b.createdAt,
    is_qc_sample_return: true,
  }));
}

module.exports = {
  PRODUCTS, MATERIALS, STATUSES, STATUS_SQL, SELECT_SQL, REWORK_JOIN,
  shapeRow, isBoretechWashingInputLookup, returnBagsAsInputRows,
};
