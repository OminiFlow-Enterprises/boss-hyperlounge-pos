import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { nextSequence } from "../lib/ids.js";
import { seedInitialHotelBookings } from "../services/hotelBookingService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface OpenDbOptions {
  filePath?: string;
  memory?: boolean;
  existingOnly?: boolean;
}

export function openDatabase(options: OpenDbOptions = {}): Database.Database {
  const db = options.memory
    ? new Database(":memory:")
    : new Database(options.filePath ?? defaultDbPath(), { fileMustExist: options.existingOnly === true });

  try {
    db.pragma("foreign_keys = ON");
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    if (options.existingOnly && !hasColumn(db, "invoices", "id")) {
      throw new Error("The existing POS database is missing its invoices table. Restore the database before starting.");
    }
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function defaultDbPath(): string {
  const dir = process.env.POS_DATA_DIR
    ? path.resolve(process.env.POS_DATA_DIR)
    : path.resolve(process.cwd(), "data");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "hyperlounge.sqlite");
}

function separateTableCodesByOutlet(db: Database.Database) {
  if (!hasColumn(db, "dining_tables", "outlet")) return;
  const indexes = db.prepare("PRAGMA index_list(dining_tables)").all() as Array<{ name: string; unique: number; origin: string }>;
  const codeOnly = indexes.some((idx) => {
    if (!idx.unique || idx.origin === "pk") return false;
    const cols = db.prepare(`PRAGMA index_info('${idx.name.replace(/'/g, "''")}')`).all() as Array<{ name: string }>;
    return cols.length === 1 && cols[0]?.name === "code";
  });
  if (!codeOnly) return;
  db.exec(`
      CREATE TABLE dining_tables_new (
        id TEXT PRIMARY KEY,
        floor_id TEXT NOT NULL,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 4,
        status TEXT NOT NULL DEFAULT 'AVAILABLE',
        current_session_id TEXT,
        merged_into_table_id TEXT,
        outlet TEXT NOT NULL DEFAULT 'BAR',
        UNIQUE(outlet, code)
      );
      INSERT INTO dining_tables_new (id, floor_id, code, name, capacity, status, current_session_id, merged_into_table_id, outlet)
      SELECT id, floor_id, code, name, capacity, status, current_session_id, merged_into_table_id, COALESCE(outlet, 'BAR')
      FROM dining_tables;
      DROP TABLE dining_tables;
      ALTER TABLE dining_tables_new RENAME TO dining_tables;
    `);
}

function hasColumn(db: Database.Database, table: string, column: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function installBaseline(db: Database.Database): void {
  const schemaPath = path.join(__dirname, "schema.sql");
  const sql = fs.readFileSync(schemaPath, "utf8");
  db.exec(sql);
  if (hasColumn(db, "dining_tables", "id") && !hasColumn(db, "dining_tables", "outlet")) {
    db.exec("ALTER TABLE dining_tables ADD COLUMN outlet TEXT NOT NULL DEFAULT 'BAR'");
  }
  if (hasColumn(db, "table_sessions", "id") && !hasColumn(db, "table_sessions", "outlet")) {
    db.exec("ALTER TABLE table_sessions ADD COLUMN outlet TEXT NOT NULL DEFAULT 'BAR'");
  }
  separateTableCodesByOutlet(db);
  const productCols: Array<[string, string]> = [
    ["sales_group", "TEXT NOT NULL DEFAULT ''"],
    ["item_group", "TEXT NOT NULL DEFAULT ''"],
    ["cost_price", "INTEGER NOT NULL DEFAULT 0"],
    ["is_veg", "INTEGER NOT NULL DEFAULT 1"],
    ["stock_item", "TEXT NOT NULL DEFAULT ''"],
    ["allow_complimentary", "INTEGER NOT NULL DEFAULT 0"],
    ["hide_in_web", "INTEGER NOT NULL DEFAULT 0"],
    ["name_hindi", "TEXT NOT NULL DEFAULT ''"],
    ["mix_item", "INTEGER NOT NULL DEFAULT 0"],
    ["logo", "TEXT NOT NULL DEFAULT ''"],
  ];
  if (hasColumn(db, "products", "id")) {
    for (const [name, def] of productCols) {
      if (!hasColumn(db, "products", name)) db.exec(`ALTER TABLE products ADD COLUMN ${name} ${def}`);
    }
  }
  if (hasColumn(db, "payments", "id")) {
    if (!hasColumn(db, "payments", "remark")) db.exec("ALTER TABLE payments ADD COLUMN remark TEXT NOT NULL DEFAULT ''");
    if (!hasColumn(db, "payments", "receipt_no")) db.exec("ALTER TABLE payments ADD COLUMN receipt_no INTEGER");
    if (!hasColumn(db, "payments", "voucher_no")) db.exec("ALTER TABLE payments ADD COLUMN voucher_no INTEGER");
    const missing = db
      .prepare("SELECT id FROM payments WHERE receipt_no IS NULL OR voucher_no IS NULL ORDER BY created_at, id")
      .all() as Array<{ id: string }>;
    const fill = db.prepare("UPDATE payments SET receipt_no = COALESCE(receipt_no, ?), voucher_no = COALESCE(voucher_no, ?) WHERE id = ?");
    for (const row of missing) {
      fill.run(nextSequence(db, "settlement_receipt", 32901), nextSequence(db, "settlement_voucher", 47201), row.id);
    }
  }
  if (hasColumn(db, "invoices", "id")) {
    if (!hasColumn(db, "invoices", "complimentary_account_id")) {
      db.exec("ALTER TABLE invoices ADD COLUMN complimentary_account_id TEXT");
    }
    if (!hasColumn(db, "invoices", "complimentary_name")) {
      db.exec("ALTER TABLE invoices ADD COLUMN complimentary_name TEXT NOT NULL DEFAULT ''");
    }
    if (!hasColumn(db, "invoices", "customer_display_name")) db.exec("ALTER TABLE invoices ADD COLUMN customer_display_name TEXT NOT NULL DEFAULT ''");
    if (!hasColumn(db, "invoices", "bill_details")) db.exec("ALTER TABLE invoices ADD COLUMN bill_details TEXT NOT NULL DEFAULT '{}'");
    if (!hasColumn(db, "invoices", "customer_gstin")) db.exec("ALTER TABLE invoices ADD COLUMN customer_gstin TEXT NOT NULL DEFAULT ''");
  }
  if (hasColumn(db, "staff", "id")) {
    const staffCols: Array<[string, string]> = [
      ["user_role", "TEXT"],
      ["discount_pct", "REAL"],
      ["old_date_record", "INTEGER"],
      ["mis_report", "TEXT"],
      ["hide_collection", "INTEGER"],
      ["hide_estimate", "INTEGER"],
      ["allow_complementary", "INTEGER"],
      ["advance_card_update", "INTEGER"],
      ["show_checkin_rooms", "INTEGER"],
      ["bill_flags", "TEXT"],
      ["rights_json", "TEXT"],
      ["outlet_rights", "TEXT"],
    ];
    for (const [name, def] of staffCols) {
      if (!hasColumn(db, "staff", name)) db.exec(`ALTER TABLE staff ADD COLUMN ${name} ${def}`);
    }
  }
}

// Append a numbered step for future schema changes. Keep released steps and schema.sql unchanged.
const migrations: Array<{ version: number; apply: (db: Database.Database) => void; foreignKeysOff?: boolean }> = [
  { version: 1, apply: installBaseline, foreignKeysOff: true },
  { version: 2, apply: (db) => db.exec("ALTER TABLE payments ADD COLUMN cashier_id TEXT REFERENCES staff(id)") },
  { version: 3, apply: (db) => db.exec("ALTER TABLE invoices ADD COLUMN service_charge_gst INTEGER NOT NULL DEFAULT 0") },
  {
    version: 4,
    foreignKeysOff: true,
    apply: (db) => db.exec(`
      CREATE TABLE dining_tables_new (
        id TEXT PRIMARY KEY,
        floor_id TEXT NOT NULL REFERENCES floors(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 4,
        status TEXT NOT NULL DEFAULT 'AVAILABLE',
        current_session_id TEXT,
        merged_into_table_id TEXT,
        outlet TEXT NOT NULL DEFAULT 'BAR'
      );
      INSERT INTO dining_tables_new
        (id, floor_id, code, name, capacity, status, current_session_id, merged_into_table_id, outlet)
      SELECT id, floor_id, code, name, capacity, status, current_session_id, merged_into_table_id, outlet
      FROM dining_tables;
      DROP TABLE dining_tables;
      ALTER TABLE dining_tables_new RENAME TO dining_tables;
      CREATE UNIQUE INDEX dining_tables_outlet_code ON dining_tables(outlet, code)
        WHERE outlet <> 'THE BOSS CLUB';
      CREATE INDEX dining_tables_club_code ON dining_tables(lower(code))
        WHERE outlet = 'THE BOSS CLUB';
    `),
  },
  { version: 5, apply: installCardExpiryGuards },
  {
    version: 6,
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS hotel_bookings (
          id TEXT PRIMARY KEY,
          bill_no TEXT NOT NULL,
          gr_no TEXT NOT NULL,
          receipt_no INTEGER NOT NULL,
          guest_name TEXT NOT NULL,
          bill_to TEXT NOT NULL DEFAULT '',
          company_name TEXT NOT NULL DEFAULT '',
          company_address TEXT NOT NULL DEFAULT '',
          gstin TEXT NOT NULL DEFAULT '',
          address TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT '',
          nationality TEXT NOT NULL DEFAULT 'INDIAN',
          mobile TEXT NOT NULL DEFAULT '',
          purpose TEXT NOT NULL DEFAULT 'stay',
          no_of_person TEXT NOT NULL DEFAULT '',
          room_no TEXT NOT NULL,
          room_category TEXT NOT NULL DEFAULT 'DELUXE',
          plan_type TEXT NOT NULL DEFAULT 'EP',
          source TEXT NOT NULL DEFAULT 'Direct',
          arrival_date TEXT NOT NULL,
          arrival_time TEXT NOT NULL DEFAULT '',
          departure_date TEXT NOT NULL,
          departure_time TEXT NOT NULL DEFAULT '',
          days INTEGER NOT NULL DEFAULT 1,
          room_count INTEGER NOT NULL DEFAULT 1,
          rate_per_room_paise INTEGER NOT NULL DEFAULT 750000,
          sgst_rate REAL NOT NULL DEFAULT 9,
          cgst_rate REAL NOT NULL DEFAULT 9,
          other_dues_paise INTEGER NOT NULL DEFAULT 0,
          allowance_paise INTEGER NOT NULL DEFAULT 0,
          advance_paise INTEGER NOT NULL DEFAULT 0,
          payment_mode TEXT NOT NULL DEFAULT 'CASH',
          created_by TEXT NOT NULL DEFAULT 'adminRD',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_hotel_bookings_departure ON hotel_bookings(departure_date);
      `);
      seedInitialHotelBookings(db);
    },
  },
];

export function installCardExpiryGuards(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS card_expiry_requires_funds
    BEFORE INSERT ON card_ledger
    WHEN NEW.type = 'EXPIRY' AND NEW.direction = 'DEBIT'
    BEGIN
      SELECT CASE WHEN NEW.paid_amount > MAX(0, COALESCE(SUM(
                    CASE direction WHEN 'CREDIT' THEN paid_amount ELSE -paid_amount END), 0))
          OR NEW.bonus_amount > MAX(0, COALESCE(SUM(
                    CASE direction WHEN 'CREDIT' THEN bonus_amount ELSE -bonus_amount END), 0))
        THEN RAISE(ABORT, 'Card expiry exceeds its funded ledger balance') END
        FROM card_ledger
       WHERE card_id = NEW.card_id AND created_at <= NEW.created_at;
    END;

    CREATE TRIGGER IF NOT EXISTS card_expiry_preserve_credits
    BEFORE DELETE ON card_ledger
    WHEN OLD.direction = 'CREDIT' AND EXISTS (
      SELECT 1 FROM card_ledger
       WHERE card_id = OLD.card_id AND type = 'EXPIRY' AND direction = 'DEBIT'
         AND created_at >= OLD.created_at
    )
    BEGIN
      SELECT RAISE(ABORT, 'Card credit has expiry history; use a ledger adjustment');
    END;

    CREATE TRIGGER IF NOT EXISTS card_expiry_preserve_credit_amount
    BEFORE UPDATE OF card_id, direction, paid_amount, bonus_amount, created_at ON card_ledger
    WHEN OLD.direction = 'CREDIT'
      AND (NEW.card_id <> OLD.card_id OR NEW.direction <> OLD.direction
        OR NEW.paid_amount < OLD.paid_amount OR NEW.bonus_amount < OLD.bonus_amount
        OR NEW.created_at > OLD.created_at)
      AND EXISTS (
        SELECT 1 FROM card_ledger
         WHERE card_id = OLD.card_id AND type = 'EXPIRY' AND direction = 'DEBIT'
           AND created_at >= OLD.created_at
      )
    BEGIN
      SELECT RAISE(ABORT, 'Card credit has expiry history; use a ledger adjustment');
    END;
  `);
}

export function migrate(db: Database.Database): void {
  const version = () => Number(db.pragma("user_version", { simple: true }));
  const installed = version();
  const supported = migrations.at(-1)!.version;
  if (installed > supported) throw new Error(`Database version ${installed} requires a newer POS build.`);
  const pending = migrations.filter((migration) => migration.version > installed);
  if (!pending.length) return;

  const hasSchema = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
  if (!db.memory && hasSchema) {
    const folder = path.join(path.dirname(db.name), "migration-backups");
    fs.mkdirSync(folder, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    db.prepare("VACUUM INTO ?").run(path.join(folder, `hyperlounge-v${installed}-${stamp}.sqlite`));
  }

  for (const migration of pending) {
    const manageForeignKeys = migration.foreignKeysOff && db.pragma("foreign_keys", { simple: true }) === 1;
    if (manageForeignKeys) db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        if (version() >= migration.version) return;
        migration.apply(db);
        db.pragma(`user_version = ${migration.version}`);
      }).immediate();
    } finally {
      if (manageForeignKeys) db.pragma("foreign_keys = ON");
    }
  }
}

export function resetDatabase(db: Database.Database): void {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE IF EXISTS kot_print_jobs;
    DROP TABLE IF EXISTS day_closes;
    DROP TABLE IF EXISTS sync_queue;
    DROP TABLE IF EXISTS audit_log;
    DROP TABLE IF EXISTS settings;
    DROP TABLE IF EXISTS refunds;
    DROP TABLE IF EXISTS payments;
    DROP TABLE IF EXISTS invoice_items;
    DROP TABLE IF EXISTS invoices;
    DROP TABLE IF EXISTS kot_reprints;
    DROP TABLE IF EXISTS kot_items;
    DROP TABLE IF EXISTS kots;
    DROP TABLE IF EXISTS order_items;
    DROP TABLE IF EXISTS orders;
    DROP TABLE IF EXISTS expenses;
    DROP TABLE IF EXISTS purchase_items;
    DROP TABLE IF EXISTS purchases;
    DROP TABLE IF EXISTS inventory_movements;
    DROP TABLE IF EXISTS inventory;
    DROP TABLE IF EXISTS happy_hour_prices;
    DROP TABLE IF EXISTS happy_hours;
    DROP TABLE IF EXISTS product_dept_rates;
    DROP TABLE IF EXISTS item_groups;
    DROP TABLE IF EXISTS sales_groups;
    DROP TABLE IF EXISTS product_prices;
    DROP TABLE IF EXISTS products;
    DROP TABLE IF EXISTS categories;
    DROP TABLE IF EXISTS table_splits;
    DROP TABLE IF EXISTS table_merges;
    DROP TABLE IF EXISTS table_transfers;
    DROP TABLE IF EXISTS checkins;
    DROP TABLE IF EXISTS table_sessions;
    DROP TABLE IF EXISTS dining_tables;
    DROP TABLE IF EXISTS floors;
    DROP TABLE IF EXISTS bonus_rules;
    DROP TABLE IF EXISTS card_swaps;
    DROP TABLE IF EXISTS card_ledger;
    DROP TABLE IF EXISTS member_cards;
    DROP TABLE IF EXISTS card_types;
    DROP TABLE IF EXISTS complimentary_accounts;
    DROP TABLE IF EXISTS customers;
    DROP TABLE IF EXISTS sessions;
    DROP TABLE IF EXISTS staff;
    DROP TABLE IF EXISTS terminals;
    DROP TABLE IF EXISTS hotel_bookings;
    DROP TABLE IF EXISTS bookings;
    DROP TABLE IF EXISTS sequences;
    PRAGMA user_version = 0;
    PRAGMA foreign_keys = ON;
  `);
  migrate(db);
}
