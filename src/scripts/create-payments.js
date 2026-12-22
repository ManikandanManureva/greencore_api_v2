/**
 * Payment Request module — finance pays vendors: Payment Request (PR) → configurable review /
 * approval chain → bank transfer by the payer → optional final check → paid. Built from the
 * finance team's prototype (Nov 2026): Admin Finance raises the PR with the invoice lines and tax
 * codes; Tax, Senior FAT and the Director review in turn; the Director (or treasury) transfers
 * from a company account and ticks "entered in the bank"; a final checker confirms against the
 * bank statement.
 *
 *   pay_vendors          — payee master with the bank account that gets paid (changes are logged)
 *   pay_tax_codes        — PPN / PPh codes and rates used on PR lines
 *   pay_bank_accounts    — the company's own accounts money is paid from
 *   pay_projects         — optional project tags per line
 *   pay_approval_stages  — the review chain, in order (role and/or named users per stage)
 *   pay_settings         — key/value JSON: payers, final checkers, reference rates, company name
 *   pay_requests         — one PR per row: header, status, vendor snapshot, totals, attachments
 *   pay_request_lines    — invoice lines with qty, price, discount, VAT and withholding
 *   pay_request_dp       — down payments (earlier PRs) deducted from this PR
 *   pay_payments         — every transfer recorded against a PR, with verification
 *   pay_history          — the audit trail
 *
 * Seeds the tax codes, the default three-stage chain and the roles it relies on. Idempotent.
 */
require('dotenv').config();
const pool = require('../config/database');

const ROLES = [
  { key: 'finance_admin', name: 'Finance Admin (PR)', description: 'Raises payment requests, maintains vendors and bank details.', perms: { payments: { read: true, write: true, delete: false } } },
  { key: 'tax_reviewer',  name: 'Tax Reviewer',       description: 'Checks VAT / withholding codes and tax invoices on payment requests.', perms: { payments: { read: true, write: false, delete: false } } },
  { key: 'senior_fat',    name: 'Senior FAT',         description: 'Finance, accounting & tax review of payment requests before the Director.', perms: { payments: { read: true, write: false, delete: false } } },
  { key: 'treasury',      name: 'Treasury (Payer)',   description: 'Transfers approved payment requests from the company bank accounts.', perms: { payments: { read: true, write: false, delete: false } } },
];
// Existing roles that take part in the payment flow get Read on the new module.
const GRANT_READ = ['director', 'final_approver'];

const TAX_CODES = [
  ['NON-VAT', 'PPN', 'PPN', 'Non-PPN / VAT exempt', 0],
  ['VAT-11', 'PPN', 'PPN', 'Domestic input VAT 11%', 11],
  ['VAT-12', 'PPN', 'PPN', 'VAT 12%', 12],
  ['NONE', 'PPh', '—', 'No withholding', 0],
  ['23-JASA', 'PPh', 'PPh 23', 'Services', 2],
  ['23-SEWA', 'PPh', 'PPh 23', 'Rent other than land & buildings', 2],
  ['23-ROY', 'PPh', 'PPh 23', 'Royalties / interest / dividends', 15],
  ['42-SEWA', 'PPh', 'PPh 4(2)', 'Land & building rent (final)', 10],
  ['42-KONS', 'PPh', 'PPh 4(2)', 'Construction services (final)', 2],
  ['26-JASA', 'PPh', 'PPh 26', 'Foreign taxpayer without tax treaty', 20],
  ['21-OP', 'PPh', 'PPh 21', 'Individuals', 2.5],
];

const DEFAULT_STAGES = [
  { stage_no: 1, label: 'Tax review', role_key: 'tax_reviewer' },
  { stage_no: 2, label: 'Senior FAT review', role_key: 'senior_fat' },
  { stage_no: 3, label: 'Director approval', role_key: 'director' },
];

const DEFAULT_SETTINGS = {
  final_check: true,
  payer_role_keys: ['director', 'treasury'],
  payer_user_ids: [],
  checker_role_keys: ['final_approver', 'senior_fat'],
  checker_user_ids: [],
  rates: { USD: 15850, EUR: 17200, SGD: 11800, CNY: 2200, JPY: 105 },
  company: { name: 'PT Greencore Resources Indonesia', city: 'Gresik, Jawa Timur' },
  currencies: ['IDR', 'USD', 'EUR', 'SGD', 'CNY', 'JPY'],
};

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_vendors (
        id            SERIAL PRIMARY KEY,
        code          VARCHAR(30) UNIQUE NOT NULL,
        name          VARCHAR(200) NOT NULL,
        bank_name     VARCHAR(160),
        swift         VARCHAR(40),
        branch        VARCHAR(160),
        beneficiary   VARCHAR(200),
        account_no    VARCHAR(80),
        currency      VARCHAR(3) NOT NULL DEFAULT 'IDR',
        npwp          VARCHAR(40),
        email         VARCHAR(160),
        phone         VARCHAR(60),
        address       TEXT,
        notes         TEXT,
        is_active     BOOLEAN NOT NULL DEFAULT true,
        bank_changed_at TIMESTAMPTZ,
        bank_changed_by VARCHAR(120),
        history       JSONB NOT NULL DEFAULT '[]'::jsonb,
        "createdBy"   VARCHAR(120), "updatedBy" VARCHAR(120),
        "createdAt"   TIMESTAMPTZ DEFAULT NOW(), "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_tax_codes (
        code        VARCHAR(20) PRIMARY KEY,
        kind        VARCHAR(4) NOT NULL CHECK (kind IN ('PPN', 'PPh')),
        type        VARCHAR(20),
        description VARCHAR(160),
        rate        NUMERIC(6,2) NOT NULL DEFAULT 0,
        is_active   BOOLEAN NOT NULL DEFAULT true,
        "updatedBy" VARCHAR(120), "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_bank_accounts (
        id          SERIAL PRIMARY KEY,
        bank        VARCHAR(120) NOT NULL,
        account_no  VARCHAR(80) NOT NULL,
        currency    VARCHAR(3) NOT NULL DEFAULT 'IDR',
        label       VARCHAR(120),
        is_active   BOOLEAN NOT NULL DEFAULT true,
        "updatedBy" VARCHAR(120), "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_projects (
        code        VARCHAR(30) PRIMARY KEY,
        name        VARCHAR(160) NOT NULL,
        is_active   BOOLEAN NOT NULL DEFAULT true,
        "updatedBy" VARCHAR(120), "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_approval_stages (
        stage_no          INTEGER PRIMARY KEY,
        label             VARCHAR(80) NOT NULL,
        role_key          VARCHAR(60),
        approver_user_ids INTEGER[] NOT NULL DEFAULT '{}',
        "updatedBy"       VARCHAR(120), "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_settings (
        key         VARCHAR(60) PRIMARY KEY,
        value       JSONB NOT NULL,
        "updatedBy" VARCHAR(120), "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_requests (
        id               SERIAL PRIMARY KEY,
        pr_no            VARCHAR(60) UNIQUE,
        pr_date          DATE NOT NULL DEFAULT CURRENT_DATE,
        due_date         DATE,
        vendor_id        INTEGER REFERENCES pay_vendors(id) ON DELETE SET NULL,
        vendor_snap      JSONB,
        payment_type     VARCHAR(30) NOT NULL DEFAULT 'Vendor invoice',
        currency         VARCHAR(3) NOT NULL DEFAULT 'IDR',
        purpose          TEXT,
        reference        VARCHAR(200),
        department       VARCHAR(60),
        departments      TEXT[] NOT NULL DEFAULT '{}',
        projects         TEXT[] NOT NULL DEFAULT '{}',
        requested_by_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        requested_by     VARCHAR(120),
        status           VARCHAR(20) NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft','pending','approved','final_check','partially_paid','paid','returned','rejected','cancelled')),
        stage_no         INTEGER,
        bank_account_id  INTEGER REFERENCES pay_bank_accounts(id) ON DELETE SET NULL,
        dp_link_id       INTEGER REFERENCES pay_requests(id) ON DELETE SET NULL,
        staged_note      TEXT,
        checks           JSONB NOT NULL DEFAULT '{}'::jsonb,
        attachments      JSONB NOT NULL DEFAULT '[]'::jsonb,
        dpp              NUMERIC(18,2) NOT NULL DEFAULT 0,
        ppn              NUMERIC(18,2) NOT NULL DEFAULT 0,
        pph              NUMERIC(18,2) NOT NULL DEFAULT 0,
        dp_deduction     NUMERIC(18,2) NOT NULL DEFAULT 0,
        net              NUMERIC(18,2) NOT NULL DEFAULT 0,
        paid_amount      NUMERIC(18,2) NOT NULL DEFAULT 0,
        return_note      TEXT,
        returned_stage   INTEGER,
        reject_reason    TEXT,
        cancel_note      TEXT,
        final_note       TEXT,
        bank_input       JSONB,
        dp_closed        JSONB,
        submitted_at     TIMESTAMPTZ,
        approved_at      TIMESTAMPTZ,
        paid_at          TIMESTAMPTZ,
        "createdBy"      VARCHAR(120), "updatedBy" VARCHAR(120),
        "createdAt"      TIMESTAMPTZ DEFAULT NOW(), "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      )`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_requests_status ON pay_requests (status, stage_no)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_requests_vendor ON pay_requests (vendor_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_requests_due ON pay_requests (due_date)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_request_lines (
        id            SERIAL PRIMARY KEY,
        request_id    INTEGER NOT NULL REFERENCES pay_requests(id) ON DELETE CASCADE,
        line_no       INTEGER NOT NULL,
        invoice_no    VARCHAR(80),
        invoice_date  DATE,
        description   VARCHAR(300) NOT NULL,
        dept_code     VARCHAR(40),
        project_code  VARCHAR(30),
        qty           NUMERIC(18,4) NOT NULL DEFAULT 1,
        price         NUMERIC(18,4) NOT NULL DEFAULT 0,
        disc_pct      NUMERIC(6,2) NOT NULL DEFAULT 0,
        vat_code      VARCHAR(20),
        vat_rate      NUMERIC(6,2) NOT NULL DEFAULT 0,
        wht_code      VARCHAR(20),
        wht_rate      NUMERIC(6,2) NOT NULL DEFAULT 0,
        dpp           NUMERIC(18,2) NOT NULL DEFAULT 0,
        ppn           NUMERIC(18,2) NOT NULL DEFAULT 0,
        pph           NUMERIC(18,2) NOT NULL DEFAULT 0
      )`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_lines_request ON pay_request_lines (request_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_lines_invoice ON pay_request_lines (LOWER(invoice_no))`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_request_dp (
        id            SERIAL PRIMARY KEY,
        request_id    INTEGER NOT NULL REFERENCES pay_requests(id) ON DELETE CASCADE,
        dp_request_id INTEGER NOT NULL REFERENCES pay_requests(id) ON DELETE CASCADE,
        amount        NUMERIC(18,2) NOT NULL DEFAULT 0,
        UNIQUE (request_id, dp_request_id)
      )`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_payments (
        id              SERIAL PRIMARY KEY,
        request_id      INTEGER NOT NULL REFERENCES pay_requests(id) ON DELETE CASCADE,
        pay_date        DATE NOT NULL DEFAULT CURRENT_DATE,
        bank_account_id INTEGER REFERENCES pay_bank_accounts(id) ON DELETE SET NULL,
        bank_ref        VARCHAR(120),
        amount          NUMERIC(18,2) NOT NULL,
        kurs            NUMERIC(18,6),
        debit_amount    NUMERIC(18,2),
        debit_currency  VARCHAR(3),
        proof           JSONB,
        pending         BOOLEAN NOT NULL DEFAULT false,
        recorded_by_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        recorded_by     VARCHAR(120),
        verified_by     VARCHAR(120),
        verified_at     TIMESTAMPTZ,
        verify_note     TEXT,
        issue_note      TEXT,
        issue_by        VARCHAR(120),
        issue_at        TIMESTAMPTZ,
        "createdAt"     TIMESTAMPTZ DEFAULT NOW()
      )`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_payments_request ON pay_payments (request_id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS pay_history (
        id          SERIAL PRIMARY KEY,
        request_id  INTEGER NOT NULL REFERENCES pay_requests(id) ON DELETE CASCADE,
        action      VARCHAR(40) NOT NULL,
        from_status VARCHAR(20),
        to_status   VARCHAR(20),
        note        TEXT,
        actor       VARCHAR(120),
        actor_role  VARCHAR(120),
        "createdAt" TIMESTAMPTZ DEFAULT NOW()
      )`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_history_request ON pay_history (request_id, "createdAt")`);

    // Dec 2026: DP / instalment / final payment billed as a % of the full PO value (lines keep the full value),
    // entered either as a percentage or as an amount before VAT; full_* keep the 100% totals.
    await client.query(`
      ALTER TABLE pay_requests
        ADD COLUMN IF NOT EXISTS pct       NUMERIC(9,4),
        ADD COLUMN IF NOT EXISTS pct_mode  VARCHAR(4),
        ADD COLUMN IF NOT EXISTS dp_amount NUMERIC(18,2),
        ADD COLUMN IF NOT EXISTS full_dpp  NUMERIC(18,2),
        ADD COLUMN IF NOT EXISTS full_ppn  NUMERIC(18,2),
        ADD COLUMN IF NOT EXISTS full_pph  NUMERIC(18,2)`);
    // Dec 2026: major projects are flagged on every PR and tracked against an optional budget.
    await client.query(`
      ALTER TABLE pay_projects
        ADD COLUMN IF NOT EXISTS is_major BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS budget   NUMERIC(18,2),
        ADD COLUMN IF NOT EXISTS note     TEXT`);

    // ── seeds ──────────────────────────────────────────────────────────────
    for (const [code, kind, type, description, rate] of TAX_CODES) {
      await client.query(
        `INSERT INTO pay_tax_codes (code, kind, type, description, rate, "updatedBy") VALUES ($1,$2,$3,$4,$5,'seed') ON CONFLICT (code) DO NOTHING`,
        [code, kind, type, description, rate]);
    }
    const stages = await client.query('SELECT COUNT(*)::int AS n FROM pay_approval_stages');
    if (stages.rows[0].n === 0) {
      for (const s of DEFAULT_STAGES) {
        await client.query(`INSERT INTO pay_approval_stages (stage_no, label, role_key, "updatedBy") VALUES ($1,$2,$3,'seed')`, [s.stage_no, s.label, s.role_key]);
      }
    }
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      await client.query(`INSERT INTO pay_settings (key, value, "updatedBy") VALUES ($1, $2::jsonb, 'seed') ON CONFLICT (key) DO NOTHING`, [key, JSON.stringify(value)]);
    }

    const rolesTable = await client.query(`SELECT to_regclass('public.roles') AS t`);
    if (rolesTable.rows[0].t) {
      for (const r of ROLES) {
        const ins = await client.query(
          `INSERT INTO roles (key, name, description, is_system) VALUES ($1, $2, $3, false) ON CONFLICT (key) DO NOTHING RETURNING id`,
          [r.key, r.name, r.description]);
        if (ins.rows.length === 0) continue;
        const p = r.perms.payments;
        await client.query(
          `INSERT INTO role_permissions (role_id, module_key, can_read, can_write, can_delete) VALUES ($1, 'payments', $2, $3, $4) ON CONFLICT DO NOTHING`,
          [ins.rows[0].id, p.read, p.write, p.delete]);
      }
      await client.query(
        `INSERT INTO role_permissions (role_id, module_key, can_read, can_write, can_delete)
         SELECT id, 'payments', true, false, false FROM roles WHERE key = ANY($1::text[]) ON CONFLICT DO NOTHING`, [GRANT_READ]);
      await client.query(
        `INSERT INTO role_permissions (role_id, module_key, can_read, can_write, can_delete)
         SELECT id, 'payments', true, true, true FROM roles WHERE key IN ('admin', 'super_admin') ON CONFLICT DO NOTHING`);
    }

    await client.query('COMMIT');
    console.log('✅ Payment Request tables, tax codes, default approval chain and roles ensured.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ create-payments failed:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}
run();
