/**
 * QC Lab — split into Finished Goods Pellet / Finished Goods Flakes, plus tested-by / approved-by.
 *
 *   product        'pellet' | 'flakes'  — which Final Analyses page the sample belongs to
 *   flakes_status  'Dispatch' | 'Flakes for Production' (flakes only)
 *   pvc_ppm        PVC content reading (flakes only)
 *   tested_by/_at  the user who entered / last edited the results (auto)
 *   approved_by/_at set by a QC supervisor; while set the sample is locked for edit and delete
 *
 * Roles: "QC Lab: Write" = analyst (enters and edits results); "QC Lab: Full (delete)" = supervisor
 * (approves and unlocks). Two ready-made roles are seeded when the roles tables exist.
 *
 * Idempotent — safe to re-run.  Usage: node src/scripts/add-qc-lab-approval-flakes.js
 */
require('dotenv').config();
const pool = require('../config/database');
const { MODULE_KEYS, normalizePermissions } = require('../middleware/permissions');

const ROLES = [
  { key: 'qc_analyst',    name: 'QC Analyst',    description: 'Enters and edits QC Lab sample results (pellet and flakes). Cannot approve.', permissions: { qc_lab: { read: true, write: true, delete: false } } },
  { key: 'qc_supervisor', name: 'QC Supervisor', description: 'QC Lab results plus approval: approves samples (which locks them) and can unlock them again.', permissions: { qc_lab: { read: true, write: true, delete: true } } },
];

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      ALTER TABLE qc_lab_samples
        ADD COLUMN IF NOT EXISTS product       VARCHAR(10) NOT NULL DEFAULT 'pellet',
        ADD COLUMN IF NOT EXISTS flakes_status VARCHAR(30),
        ADD COLUMN IF NOT EXISTS pvc_ppm       NUMERIC(10,3),
        ADD COLUMN IF NOT EXISTS tested_by     VARCHAR(120),
        ADD COLUMN IF NOT EXISTS tested_at     TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS approved_by   VARCHAR(120),
        ADD COLUMN IF NOT EXISTS approved_at   TIMESTAMPTZ
    `);
    await client.query(`UPDATE qc_lab_samples SET tested_by = "createdBy", tested_at = "createdAt" WHERE tested_by IS NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qclab_product ON qc_lab_samples (product)`);
    await client.query('COMMIT');

    // Roles in their own transaction: a missing roles table must not undo the columns above.
    let seeded = 0;
    try {
      await client.query('BEGIN');
      for (const role of ROLES) {
        const ins = await client.query(
          `INSERT INTO roles (key, name, description, is_system) VALUES ($1, $2, $3, false) ON CONFLICT (key) DO NOTHING RETURNING id`,
          [role.key, role.name, role.description],
        );
        if (ins.rows.length === 0) continue;
        const perms = normalizePermissions(role.permissions);
        for (const k of MODULE_KEYS) {
          await client.query(
            `INSERT INTO role_permissions (role_id, module_key, can_read, can_write, can_delete) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [ins.rows[0].id, k, perms[k].read, perms[k].write, perms[k].delete],
          );
        }
        seeded += 1;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code !== '42P01') throw err; // roles tables not migrated yet — columns are still in place
      console.warn('roles tables missing — QC roles not seeded (run create-roles-permissions.js first).');
    }
    console.log(`✅ QC Lab approval + flakes columns ensured; ${seeded} QC role(s) seeded.`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}
run();
