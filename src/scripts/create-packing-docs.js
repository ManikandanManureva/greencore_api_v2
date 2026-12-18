/**
 * Packing Material — document-based stock (client sign-off 11 Dec 2026).
 *
 * Stock lives in four places: Warehouse / Production × For Sale / Production circulation
 * (loc G|P × purpose S|U). Every movement is a document (pm_docs + pm_doc_lines) that the
 * Production Admin enters and the SCM approver approves; only a posted document writes
 * pm_moves, and balances are SUM(pm_moves.delta). Stock IN comes only from the LPB (posted
 * automatically). Jumbo bags in Production are tracked as batches (pm_batches) dated the day
 * they entered production, so batch aging is correct; outflows from Production use them up
 * FIFO / LIFO / by hand (pm_batch_use).
 *
 * Opening balance: one OPENING document at the cut-off date (default 30 Nov 2026), entered in
 * the new screens. The old two-pool tables (parts_stock_in / parts_outgoing / …) stay as history.
 *
 * Idempotent.
 */
require('dotenv').config();
const pool = require('../config/database');

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_category (
        id          SERIAL PRIMARY KEY,
        name        VARCHAR(40) UNIQUE NOT NULL,
        sort_order  INTEGER NOT NULL DEFAULT 100,
        is_active   BOOLEAN NOT NULL DEFAULT TRUE,
        created_by  VARCHAR(120),
        created_at  TIMESTAMPTZ DEFAULT NOW()
      )`);
    await client.query(`
      INSERT INTO pm_category (name, sort_order, created_by)
      SELECT DISTINCT TRIM(category), 100, 'migration' FROM pm_item WHERE category IS NOT NULL AND TRIM(category) <> ''
      ON CONFLICT (name) DO NOTHING`);

    // Default purpose of an item (S = for sale, U = production circulation) and the "used jumbo
    // bag as waste container" item that scrap-to-waste-container documents fill.
    await client.query(`ALTER TABLE pm_item
      ADD COLUMN IF NOT EXISTS default_purpose VARCHAR(1) NOT NULL DEFAULT 'S',
      ADD COLUMN IF NOT EXISTS is_waste_container BOOLEAN NOT NULL DEFAULT FALSE`);
    const waste = await client.query('SELECT 1 FROM pm_item WHERE is_waste_container = TRUE LIMIT 1');
    if (!waste.rows.length) {
      await client.query(`
        INSERT INTO pm_item (code, description, category, uom, size_spec, variant, use_stage, unit_price, reorder_level, default_purpose, is_waste_container, created_by)
        VALUES ('PM-JMB-WST', 'Jumbo Bag Bekas - Wadah Waste', 'Jumbo Bag', 'PCS', '95x95x115', 'Bekas', 'Waste', 0, 0, 'U', TRUE, 'migration')
        ON CONFLICT (code) DO UPDATE SET is_waste_container = TRUE, default_purpose = 'U'`);
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_settings (
        key         VARCHAR(40) PRIMARY KEY,
        value       JSONB,
        updated_by  VARCHAR(120),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      )`);
    await client.query(`INSERT INTO pm_settings (key, value, updated_by) VALUES ('cutoff_date', '"2026-11-30"', 'migration') ON CONFLICT (key) DO NOTHING`);
    await client.query(`INSERT INTO pm_settings (key, value, updated_by) VALUES ('approver_user_ids', '[]', 'migration') ON CONFLICT (key) DO NOTHING`);
    await client.query(`INSERT INTO pm_settings (key, value, updated_by) VALUES ('mail', '{"on_submit": true, "on_result": true}', 'migration') ON CONFLICT (key) DO NOTHING`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_docs (
        id              SERIAL PRIMARY KEY,
        doc_no          VARCHAR(30) UNIQUE NOT NULL,
        doc_type        VARCHAR(12) NOT NULL,
        doc_date        DATE NOT NULL,
        status          VARCHAR(12) NOT NULL DEFAULT 'draft',
        machine         VARCHAR(40),
        ref_no          VARCHAR(80),
        partner         VARCHAR(160),
        sale_kind       VARCHAR(12),
        invoice_no      VARCHAR(80),
        shipment_ref    VARCHAR(80),
        container       VARCHAR(240),
        damage_kind     VARCHAR(40),
        cause           VARCHAR(160),
        use_purpose     VARCHAR(160),
        adj_reason      VARCHAR(20),
        evidence        VARCHAR(80),
        ref_doc         VARCHAR(30),
        note            TEXT,
        receipt_id      INTEGER,
        count_id        INTEGER,
        created_by      VARCHAR(120),
        created_by_id   INTEGER,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW(),
        submitted_at    TIMESTAMPTZ,
        posted_at       TIMESTAMPTZ,
        decided_by      VARCHAR(120),
        decided_by_id   INTEGER,
        decided_at      TIMESTAMPTZ,
        decided_via     VARCHAR(10),
        decision_note   TEXT,
        cancelled_by    VARCHAR(120),
        cancelled_at    TIMESTAMPTZ,
        cancel_reason   TEXT,
        print_count     INTEGER NOT NULL DEFAULT 0
      )`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_docs_type_status ON pm_docs (doc_type, status)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_docs_date ON pm_docs (doc_date)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_docs_receipt ON pm_docs (receipt_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_docs_shipment ON pm_docs (shipment_ref)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_doc_lines (
        id           SERIAL PRIMARY KEY,
        doc_id       INTEGER NOT NULL REFERENCES pm_docs(id) ON DELETE CASCADE,
        line_no      INTEGER NOT NULL,
        item_id      INTEGER NOT NULL REFERENCES pm_item(id),
        loc          VARCHAR(1) NOT NULL DEFAULT 'G',
        purpose      VARCHAR(1) NOT NULL DEFAULT 'S',
        dir          VARCHAR(3),
        qty          NUMERIC(14,2) NOT NULL,
        machine      VARCHAR(40),
        batch_date   DATE,
        alloc_mode   VARCHAR(6) NOT NULL DEFAULT 'FIFO',
        manual_alloc JSONB,
        receipt_item_id INTEGER,
        note         TEXT
      )`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_doc_lines_doc ON pm_doc_lines (doc_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_doc_lines_item ON pm_doc_lines (item_id)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_batches (
        id            SERIAL PRIMARY KEY,
        item_id       INTEGER NOT NULL REFERENCES pm_item(id),
        purpose       VARCHAR(1) NOT NULL DEFAULT 'S',
        batch_date    DATE NOT NULL,
        machine       VARCHAR(40),
        doc_id        INTEGER NOT NULL REFERENCES pm_docs(id) ON DELETE CASCADE,
        line_id       INTEGER REFERENCES pm_doc_lines(id) ON DELETE CASCADE,
        qty_in        NUMERIC(14,2) NOT NULL,
        src_batch_id  INTEGER,
        created_at    TIMESTAMPTZ DEFAULT NOW()
      )`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_batches_item ON pm_batches (item_id, purpose)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_batch_use (
        id        SERIAL PRIMARY KEY,
        batch_id  INTEGER NOT NULL REFERENCES pm_batches(id) ON DELETE CASCADE,
        doc_id    INTEGER NOT NULL REFERENCES pm_docs(id) ON DELETE CASCADE,
        line_id   INTEGER REFERENCES pm_doc_lines(id) ON DELETE CASCADE,
        qty       NUMERIC(14,2) NOT NULL
      )`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_batch_use_batch ON pm_batch_use (batch_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_batch_use_doc ON pm_batch_use (doc_id)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_moves (
        id         SERIAL PRIMARY KEY,
        doc_id     INTEGER NOT NULL REFERENCES pm_docs(id) ON DELETE CASCADE,
        line_id    INTEGER REFERENCES pm_doc_lines(id) ON DELETE CASCADE,
        move_date  DATE NOT NULL,
        item_id    INTEGER NOT NULL REFERENCES pm_item(id),
        loc        VARCHAR(1) NOT NULL,
        purpose    VARCHAR(1) NOT NULL,
        delta      NUMERIC(14,2) NOT NULL,
        series     VARCHAR(14) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_moves_item ON pm_moves (item_id, loc, purpose)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_moves_date ON pm_moves (move_date)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_moves_doc ON pm_moves (doc_id)');

    // Jumbo bag numbers on a delivery. A bag can be on one live delivery only.
    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_doc_bags (
        id      SERIAL PRIMARY KEY,
        doc_id  INTEGER NOT NULL REFERENCES pm_docs(id) ON DELETE CASCADE,
        bag_no  VARCHAR(120) NOT NULL,
        active  BOOLEAN NOT NULL DEFAULT TRUE
      )`);
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_pm_doc_bags_active ON pm_doc_bags (bag_no) WHERE active');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_doc_bags_doc ON pm_doc_bags (doc_id)');

    // Audit trail — append-only, every row chained to the previous one by SHA-256.
    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_audit (
        id        SERIAL PRIMARY KEY,
        at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        actor     VARCHAR(120),
        actor_id  INTEGER,
        action    VARCHAR(20) NOT NULL,
        entity    VARCHAR(20) NOT NULL,
        ref       VARCHAR(60),
        doc_id    INTEGER,
        detail    TEXT,
        via       VARCHAR(10),
        prev_hash VARCHAR(64) NOT NULL,
        hash      VARCHAR(64) NOT NULL
      )`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_audit_ref ON pm_audit (ref)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_audit_doc ON pm_audit (doc_id)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_mail_actions (
        id          SERIAL PRIMARY KEY,
        token_hash  VARCHAR(64) UNIQUE NOT NULL,
        kind        VARCHAR(8) NOT NULL DEFAULT 'doc',
        target_id   INTEGER NOT NULL,
        user_id     INTEGER NOT NULL,
        expires_at  TIMESTAMPTZ NOT NULL,
        used_at     TIMESTAMPTZ,
        used_action VARCHAR(10),
        created_at  TIMESTAMPTZ DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_min_requests (
        id             SERIAL PRIMARY KEY,
        req_no         VARCHAR(30) UNIQUE NOT NULL,
        item_id        INTEGER NOT NULL REFERENCES pm_item(id),
        from_min       NUMERIC(14,2) NOT NULL,
        to_min         NUMERIC(14,2) NOT NULL,
        reason         TEXT NOT NULL,
        status         VARCHAR(10) NOT NULL DEFAULT 'pending',
        requested_by   VARCHAR(120),
        requested_by_id INTEGER,
        requested_at   TIMESTAMPTZ DEFAULT NOW(),
        decided_by     VARCHAR(120),
        decided_by_id  INTEGER,
        decided_at     TIMESTAMPTZ,
        decided_via    VARCHAR(10),
        decision_note  TEXT
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_counts (
        id           SERIAL PRIMARY KEY,
        count_no     VARCHAR(30) UNIQUE NOT NULL,
        count_date   DATE NOT NULL,
        loc          VARCHAR(2) NOT NULL,
        category     VARCHAR(40) NOT NULL DEFAULT 'ALL',
        status       VARCHAR(12) NOT NULL DEFAULT 'draft',
        counted_by   VARCHAR(120),
        note         TEXT,
        adj_doc_id   INTEGER,
        snapshot_at  TIMESTAMPTZ DEFAULT NOW(),
        created_by   VARCHAR(120),
        created_by_id INTEGER,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        submitted_at TIMESTAMPTZ
      )`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_count_lines (
        id          SERIAL PRIMARY KEY,
        count_id    INTEGER NOT NULL REFERENCES pm_counts(id) ON DELETE CASCADE,
        item_id     INTEGER NOT NULL REFERENCES pm_item(id),
        loc         VARCHAR(1) NOT NULL,
        purpose     VARCHAR(1) NOT NULL,
        system_qty  NUMERIC(14,2) NOT NULL,
        counted_qty NUMERIC(14,2),
        note        TEXT
      )`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_pm_count_lines_count ON pm_count_lines (count_id)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pm_periods (
        period      VARCHAR(7) PRIMARY KEY,
        closed      BOOLEAN NOT NULL DEFAULT TRUE,
        closed_by   VARCHAR(120),
        closed_at   TIMESTAMPTZ,
        reopened_by VARCHAR(120),
        reopened_at TIMESTAMPTZ,
        reopen_reason TEXT
      )`);

    // 18 Dec 2026: a shipment is now "REF / day" (the same invoice number is reused on different
    // days). Deliveries saved with the old plain-REF key move to the new key when that REF has
    // only one shipment day; a REF on several days stays as typed. Re-running changes nothing.
    await client.query(`
      UPDATE pm_docs d SET shipment_ref = x.ref_no || ' / ' || x.day
      FROM (SELECT ref_no, to_char(MIN(shipment_date), 'YYYY-MM-DD') AS day FROM finished_goods_shipments
            WHERE NULLIF(ref_no, '') IS NOT NULL GROUP BY ref_no HAVING COUNT(DISTINCT shipment_date) = 1) x
      WHERE d.shipment_ref = x.ref_no`);

    await client.query('COMMIT');
    console.log('✓ Packing Material documents ready (pm_docs, pm_moves, pm_batches, approvals, audit, opname, periods).');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('✗ create-packing-docs failed:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
