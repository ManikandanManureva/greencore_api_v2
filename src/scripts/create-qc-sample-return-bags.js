/**
 * QC sample return bags — leftover QC samples packed into their own jumbo bags for rework.
 *
 * Flow agreed with QC (10 Dec 2026): samples are taken before a jumbo bag is weighed, so production
 * bag weights are already net. After testing, the lab keeps a retain sample and packs the leftover
 * into a separate return bag (flakes and pellet never mixed, one material per bag) instead of
 * pouring it back into random production bags. PPIC logs each return bag here. A flakes bag goes
 * back through Boretech: the operator scans its bag number as input in the Production app, which
 * marks it reworked. Pellet has no rework line yet, so pellet bags stay on hold.
 *
 * Return bags are rework material, NOT saleable stock: they never count in Finished Goods / Flakes.
 *
 *   bag_no       label on the bag (auto: YYYYMMDD-<MAT>-SR-<FL|PL>-NNN, or typed by the user)
 *   reworked_*   set only when PPIC marks a bag reworked by hand; a bag scanned as input in the
 *                Production app is detected from production_logs.input_bag_qr instead
 *
 * Idempotent — safe to re-run.  Usage: node src/scripts/create-qc-sample-return-bags.js
 */
require('dotenv').config();
const pool = require('../config/database');

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TABLE IF NOT EXISTS qc_sample_return_bags (
        id               SERIAL PRIMARY KEY,
        bag_no           VARCHAR(60)   NOT NULL UNIQUE,
        product          VARCHAR(10)   NOT NULL CHECK (product IN ('pellet', 'flakes')),
        material_type_id INTEGER       NOT NULL REFERENCES material_types(id),
        weight_kg        NUMERIC(12,2) NOT NULL CHECK (weight_kg > 0),
        packed_date      DATE          NOT NULL,
        notes            TEXT,
        reworked_at      TIMESTAMPTZ,
        reworked_by      VARCHAR(120),
        rework_note      TEXT,
        "createdBy"      VARCHAR(120),
        "updatedBy"      VARCHAR(120),
        "createdAt"      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        "updatedAt"      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_qc_return_bags_product ON qc_sample_return_bags (product, material_type_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_qc_return_bags_packed ON qc_sample_return_bags (packed_date)');
    // Rework detection looks up production_logs by input bag; keep that lookup indexed.
    await client.query('CREATE INDEX IF NOT EXISTS idx_production_logs_input_bag_qr ON production_logs (input_bag_qr)');
    await client.query('COMMIT');
    console.log('✅ qc_sample_return_bags ensured');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

run();
