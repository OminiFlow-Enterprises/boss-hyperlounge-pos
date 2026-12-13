import { assertPermission } from "../../shared/permissions.js";
import { cleanPaymentReference, HOOP_BANK_ACCOUNT } from "../../shared/paymentAccounts.js";
import { formatTableNo } from "../../shared/tableLabel.js";
import { businessDateRange as dateRange } from "../../shared/businessDate.js";
import type { AppContext } from "../lib/context.js";
import { AppError, InsufficientBalanceError } from "../lib/errors.js";
import { nextSequence, nowIso, todayDate, uuid } from "../lib/ids.js";
import { audit } from "../lib/audit.js";
import { buildBillTotalLines, type BillTotalLine } from "../hardware/billTotals.js";
import * as cards from "./cardService.js";
import { clubCardChargeLedgerId, syncClubCardCharge } from "./billingService.js";

function dayRange(date = todayDate()) {
  return dateRange(date, date);
}

export function ownerDashboard(ctx: AppContext, date = todayDate()) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const { from, to } = dayRange(date);

  const recharge = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(paid_amount),0) AS n FROM card_ledger WHERE type='RECHARGE' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const cardSales = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(paid_amount + bonus_amount),0) AS n FROM card_ledger WHERE type='PURCHASE' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const refunds = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(paid_amount + bonus_amount),0) AS n FROM card_ledger WHERE type='REFUND' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const bonus = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(bonus_amount),0) AS n FROM card_ledger WHERE type='BONUS' AND direction='CREDIT' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const outstanding = ctx.db
    .prepare("SELECT COALESCE(SUM(paid_balance),0) AS paid, COALESCE(SUM(bonus_balance),0) AS bonus FROM member_cards")
    .get() as { paid: number; bonus: number };
  const swaps = ctx.db.prepare("SELECT COUNT(*) AS n FROM card_swaps WHERE created_at BETWEEN ? AND ?").get(from, to) as {
    n: number;
  };
  const blocked = ctx.db.prepare("SELECT COUNT(*) AS n FROM member_cards WHERE status IN ('BLOCKED','LOST')").get() as {
    n: number;
  };
  const active = ctx.db.prepare("SELECT COUNT(*) AS n FROM member_cards WHERE status = 'ACTIVE'").get() as { n: number };
  const sales = ctx.db
    .prepare("SELECT COALESCE(SUM(grand_total),0) AS n FROM invoices WHERE status='PAID' AND created_at BETWEEN ? AND ?")
    .get(from, to) as { n: number };

  return {
    date,
    todayRecharge: recharge.n,
    cardSales: cardSales.n,
    cardUsage: cardSales.n,
    outstandingPaid: outstanding.paid,
    outstandingBonus: outstanding.bonus,
    outstandingTotal: outstanding.paid + outstanding.bonus,
    bonusIssued: bonus.n,
    refunds: refunds.n,
    cardSwaps: swaps.n,
    blockedCards: blocked.n,
    activeCards: active.n,
    invoiceSales: sales.n,
  };
}

export function reconcile(ctx: AppContext, date = todayDate()) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const { from, to } = dayRange(date);

  const opening = ctx.db
    .prepare(
      `SELECT COALESCE(SUM(
         CASE WHEN direction='CREDIT' THEN paid_amount + bonus_amount ELSE -(paid_amount + bonus_amount) END
       ),0) AS n
       FROM card_ledger WHERE created_at < ?`,
    )
    .get(from) as { n: number };

  const recharges = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(paid_amount),0) AS n FROM card_ledger WHERE type='RECHARGE' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const bonuses = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(bonus_amount),0) AS n FROM card_ledger WHERE type='BONUS' AND direction='CREDIT' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const purchases = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(paid_amount + bonus_amount),0) AS n FROM card_ledger WHERE type='PURCHASE' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const refunds = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(paid_amount + bonus_amount),0) AS n FROM card_ledger WHERE type='REFUND' AND created_at BETWEEN ? AND ?",
    )
    .get(from, to) as { n: number };
  const adjustments = ctx.db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN direction='CREDIT' THEN paid_amount + bonus_amount ELSE -(paid_amount + bonus_amount) END),0) AS n
       FROM card_ledger WHERE type IN ('ADJUSTMENT','EXPIRY','REVERSAL','TRANSFER') AND created_at BETWEEN ? AND ?`,
    )
    .get(from, to) as { n: number };

  const expected = opening.n + recharges.n + bonuses.n - purchases.n + refunds.n + adjustments.n;
  const actual = ctx.db
    .prepare(
      `SELECT COALESCE(SUM(
         CASE WHEN direction='CREDIT' THEN paid_amount + bonus_amount ELSE -(paid_amount + bonus_amount) END
       ),0) AS n
       FROM card_ledger WHERE created_at <= ?`,
    )
    .get(to) as { n: number };

  return {
    date,
    openingLiability: opening.n,
    recharges: recharges.n,
    bonuses: bonuses.n,
    purchases: purchases.n,
    refunds: refunds.n,
    adjustments: adjustments.n,
    expectedClosing: expected,
    actualClosing: actual.n,
    difference: actual.n - expected,
  };
}

export function dayClose(ctx: AppContext, date = todayDate()) {
  assertPermission(ctx.actor.role, "DAY_CLOSE");
  const rec = reconcile(ctx, date);
  const existing = ctx.db.prepare("SELECT id FROM day_closes WHERE business_date = ?").get(date);
  if (existing) throw new Error("Day already closed");
  const id = uuid();
  ctx.db
    .prepare(
      `INSERT INTO day_closes
        (id, business_date, opening_liability, recharges, bonuses, purchases, refunds, adjustments,
         expected_closing, actual_closing, difference, staff_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      date,
      rec.openingLiability,
      rec.recharges,
      rec.bonuses,
      rec.purchases,
      rec.refunds,
      rec.adjustments,
      rec.expectedClosing,
      rec.actualClosing,
      rec.difference,
      ctx.actor.staffId,
      nowIso(),
    );
  audit(ctx, "DAY_CLOSE", "day_close", id, date, null, rec);
  return { id, ...rec };
}

const INVOICE_ORDER_CARD = `(
  SELECT c.card_number FROM member_cards c
   WHERE c.id = COALESCE(
     i.card_id,
     (SELECT o.card_id FROM orders o WHERE o.id = i.order_id),
     (SELECT s.card_id FROM table_sessions s WHERE s.id = i.session_id)
   )
)`;

const KOT_ORDER_CARD = `(
  SELECT c.card_number FROM member_cards c
   WHERE c.id = COALESCE(
     (SELECT o.card_id FROM orders o WHERE o.id = k.order_id),
     (SELECT s.card_id FROM table_sessions s WHERE s.id = k.session_id)
   )
)`;

function stampClubTable<T extends Record<string, unknown>>(row: T): T {
  const outlet = String(row.outlet_name ?? row.outlet ?? "");
  const code = String(row.table_code ?? "").trim();
  const card = String(row.order_card ?? "").trim();
  if (!code) return row;
  const label = formatTableNo(code, card, outlet);
  if (label === code) return row;
  return { ...row, table_label: label, table_no: label } as T;
}

export function itemWiseSales(ctx: AppContext, from?: string, to?: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  const rows = ctx.db
    .prepare(
      `SELECT ii.name AS item_name, i.invoice_number AS bill_no, t.code AS table_no,
              t.code AS table_code,
              COALESCE(NULLIF(t.outlet, ''), 'BAR') AS outlet_name,
              ${INVOICE_ORDER_CARD} AS order_card,
              k.kot_number AS kot, COALESCE(k.created_at, i.created_at) AS kot_at,
              i.created_at AS sale_at,
              ii.qty AS qty, ii.amount AS amount, ii.station AS station,
              COALESCE(p.tax_rate, oi.tax_rate, 0) AS tax_rate,
              COALESCE(p.sales_group, '') AS sales_group,
              COALESCE(p.item_group, '') AS item_group,
              COALESCE(p.unit, '') AS unit,
              COALESCE(w.name, '') AS waiter,
              COALESCE((SELECT GROUP_CONCAT(DISTINCT UPPER(pay.method)) FROM payments pay WHERE pay.invoice_id = i.id), '') AS mop,
              i.status AS bill_status
       FROM invoice_items ii
       JOIN invoices i ON i.id = ii.invoice_id
       JOIN dining_tables t ON t.id = i.table_id
       LEFT JOIN products p ON p.id = ii.product_id
       LEFT JOIN order_items oi ON oi.id = ii.order_item_id
       LEFT JOIN orders o ON o.id = i.order_id
       LEFT JOIN staff w ON w.id = o.waiter_id
       LEFT JOIN kots k ON k.id = oi.kot_id
       WHERE i.created_at BETWEEN ? AND ?
       ORDER BY ii.station, ii.name, i.created_at`,
    )
    .all(range.from, range.to) as Array<Record<string, unknown>>;
  return { from: range.start, to: range.end, rows: rows.map(stampClubTable) };
}

export function tableTransferReport(ctx: AppContext, from?: string, to?: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  return ctx.db.prepare(
    `SELECT tt.id, tt.created_at, f.code AS from_table, t.code AS to_table,
            tt.reason, COALESCE(s.name, '') AS staff_name
       FROM table_transfers tt
       LEFT JOIN dining_tables f ON f.id = tt.from_table_id
       LEFT JOIN dining_tables t ON t.id = tt.to_table_id
       LEFT JOIN staff s ON s.id = tt.staff_id
      WHERE tt.created_at BETWEEN ? AND ? ORDER BY tt.created_at DESC`,
  ).all(range.from, range.to);
}

export function itemTransferReport(ctx: AppContext, from?: string, to?: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  const rows = ctx.db.prepare(
    `SELECT id, entity_id, user_name, old_value, new_value, reason, created_at
       FROM audit_log WHERE action = 'ITEM_TRANSFER' AND created_at BETWEEN ? AND ?
       ORDER BY created_at DESC`,
  ).all(range.from, range.to) as Array<{ id: string; entity_id: string | null; user_name: string | null; old_value: string | null; new_value: string | null; reason: string | null; created_at: string }>;
  return rows.map((row) => {
    let transfer: { to?: string; itemIds?: string[] } = {};
    try { transfer = JSON.parse(row.new_value || "{}"); } catch { /* retain the audit record */ }
    const ids = Array.isArray(transfer.itemIds) ? transfer.itemIds : [];
    const names = ids.length
      ? ctx.db.prepare(`SELECT name FROM order_items WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as Array<{ name: string }>
      : [];
    const source = ctx.db.prepare("SELECT code FROM dining_tables WHERE id = ?").get(row.entity_id) as { code: string } | undefined;
    return { id: row.id, created_at: row.created_at, from_table: source?.code || row.old_value || "", to_table: transfer.to || "", item_names: names.map((item) => item.name).join(", "), item_count: ids.length, reason: row.reason || "", staff_name: row.user_name || "" };
  });
}

export function gstSummary(ctx: AppContext, from?: string, to?: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  const inv = ctx.db
    .prepare(
      `SELECT COALESCE(SUM(grand_total),0) AS total, COALESCE(SUM(discount),0) AS discount,
              COALESCE(SUM(service_charge),0) AS service, COALESCE(SUM(tax),0) AS tax,
              COALESCE(SUM(food_total),0) AS food, COALESCE(SUM(drinks_total),0) AS drinks,
              COUNT(*) AS bills
       FROM invoices WHERE created_at BETWEEN ? AND ? AND status IN ('PAID','UNPAID','PARTIAL')`,
    )
    .get(range.from, range.to) as Record<string, number>;
  const mop = ctx.db
    .prepare(
      `SELECT p.method AS method, COALESCE(SUM(p.amount),0) AS amount
       FROM payments p JOIN invoices i ON i.id = p.invoice_id
       WHERE p.created_at BETWEEN ? AND ?
       GROUP BY p.method`,
    )
    .all(range.from, range.to) as Array<{ method: string; amount: number }>;
  return { from: range.start, to: range.end, ...inv, mop };
}

function mopParticularLabel(method: string, account: string) {
  const m = String(method || "").toUpperCase();
  const acc = String(account || "").trim().toUpperCase();
  if (m === "CASH" || m === "HO CASH") return m;
  if (m === "MEMBER_CARD") return "PREPAID CARD";
  if (m === "CARD" || m === "UPI") {
    // Native slip: "BANK TRANSFER / DINEOUT" (account on same / next line)
    return acc ? `BANK TRANSFER / ${acc}` : "BANK TRANSFER";
  }
  if (acc) return `${m || "OTHER"} / ${acc}`;
  return m || "OTHER";
}

/** Tax Summery Small Print — Crystal GST Summery slip + footer. */
// Older ERP balance edits could leave the booking advance at its original amount.
// Use the recorded post-cover balance only when the ERP entry identifies this booking.
const reportedBookingAdvance = `CASE WHEN b.id LIKE 'erp-sync:%' AND b.advance > 0 THEN COALESCE((
  SELECT balance.new_paid
  FROM card_ledger recharge
  JOIN card_ledger cover ON cover.card_id = recharge.card_id
    AND cover.idempotency_key = 'cover:' || SUBSTR(b.id, LENGTH('erp-sync:') + 1)
    AND cover.reason = 'Server card cover charge'
  JOIN card_ledger balance ON balance.card_id = recharge.card_id
    AND balance.reference_number = cover.reference_number
    AND balance.reason IN ('Server card balance update', 'Server card cover charge')
    AND balance.created_at >= cover.created_at
  WHERE recharge.idempotency_key = 'adv:' || b.id AND cover.created_at >= b.created_at
    AND NOT EXISTS (
      SELECT 1 FROM audit_log a
      WHERE a.entity_type = 'booking' AND a.entity_id = b.id AND a.action = 'ERP_PAYMENT_UPDATE'
        AND a.created_at >= balance.created_at
    )
  ORDER BY balance.created_at DESC, balance.rowid DESC LIMIT 1
), b.advance) ELSE b.advance END`;

export function gstTaxSummary(
  ctx: AppContext,
  from?: string,
  to?: string,
  filters?: { outlet?: string; billNo?: string; taxReport?: string },
) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const bill = gstBillWise(ctx, from, to, filters);
  const t = bill.totals;
  const gst18Tax = (Number(t.sgst_9) || 0) + (Number(t.cgst_9) || 0);
  const roundOff = Number(t.round_off) || 0;
  // Native Total Tax = GST + VAT + Surcharge + Round Off
  const totalTax =
    gst18Tax + (Number(t.vat_20) || 0) + (Number(t.surchar_20) || 0) + roundOff;
  const summary = {
    total: Number(t.amount) || 0,
    discount: Number(t.discount) || 0,
    s_total: Number(t.gross_amount) || 0,
    service: Number(t.service_charge) || 0,
    service_gst: t.service_charge_gst,
    non_gst: 0,
    gst5_base: 0,
    gst5_tax: 0,
    gst18_base: Number(t.net_18) || 0,
    gst18_tax: gst18Tax,
    vat20_base: Number(t.net_20) || 0,
    vat20_tax: Number(t.vat_20) || 0,
    surcharge20_base: Number(t.net_surchar) || 0,
    surcharge20_tax: Number(t.surchar_20) || 0,
    round_off: roundOff,
    total_tax: totalTax,
    net_amount: Number(t.net_amount) || 0,
    bill_advance: Number(bill.footer?.advance) || 0,
  };

  const range = dateRange(from, to);
  const outlet = String(filters?.outlet || "").trim();
  const where = ["i.created_at BETWEEN ? AND ?", "i.status IN ('PAID','UNPAID','PARTIAL')"];
  const args: Array<string | number> = [range.from, range.to];
  if (outlet && outlet !== "Select") {
    where.push("COALESCE(NULLIF(t.outlet, ''), 'BAR') = ?");
    args.push(outlet);
  }

  const payRows = ctx.db
    .prepare(
      `SELECT p.method AS method,
              CASE WHEN p.method IN ('MEMBER_CARD', 'HO CASH') THEN '' ELSE COALESCE(p.reference, '') END AS account,
              COALESCE(SUM(p.amount), 0) AS amount
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       JOIN dining_tables t ON t.id = i.table_id
       WHERE ${where.join(" AND ")}
       GROUP BY p.method, account
       ORDER BY p.method, account`,
    )
    .all(...args) as Array<{ method: string; account: string; amount: number }>;

  const particulars: Array<{ label: string; amount: number }> = [];
  const advanceRows = ctx.db
    .prepare(
      `SELECT COALESCE(NULLIF(mop, ''), 'CARD / PAYTM') AS mop, COALESCE(SUM(${reportedBookingAdvance}), 0) AS amount
       FROM bookings b WHERE created_at BETWEEN ? AND ?
       GROUP BY mop HAVING amount > 0
       ORDER BY mop`,
    )
    .all(range.from, range.to) as Array<{ mop: string; amount: number }>;
  for (const a of advanceRows) {
    // Native: "Advance :CARD / PAYTM"
    const mop = String(a.mop || "CARD / PAYTM").trim();
    particulars.push({ label: `Advance :${mop}`, amount: Number(a.amount) || 0 });
  }
  for (const p of payRows) {
    const amt = Number(p.amount) || 0;
    if (!amt) continue;
    particulars.push({ label: mopParticularLabel(p.method, p.account), amount: amt });
  }

  return {
    from: bill.from,
    to: bill.to,
    summary,
    particulars,
    footer: bill.footer,
  };
}

function gstBillDate(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function splitGstTaxLines(lines: BillTotalLine[]) {
  let net18 = 0;
  let sgst = 0;
  let cgst = 0;
  let net20 = 0;
  let vat = 0;
  let netSur = 0;
  let sur = 0;
  let roundOff = 0;
  for (const line of lines) {
    const label = String(line.label || "");
    if (label.startsWith("CGST")) {
      cgst += line.amount;
      net18 += Number(line.base) || 0;
    } else if (label.startsWith("SGST")) {
      sgst += line.amount;
    } else if (label.startsWith("Vat")) {
      vat += line.amount;
      net20 += Number(line.base) || 0;
    } else if (label === "Surcharge") {
      sur += line.amount;
      netSur += Number(line.base) || 0;
    } else if (label === "Round Off") {
      roundOff += line.amount;
    }
  }
  return { net18, sgst, cgst, net20, vat, netSur, sur, roundOff };
}

/** Bill-wise FnB GST Report grid (Refresh view). */
export function gstBillWise(
  ctx: AppContext,
  from?: string,
  to?: string,
  filters?: { outlet?: string; billNo?: string; taxReport?: string },
) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  const where = ["i.created_at BETWEEN ? AND ?", "i.status IN ('PAID','UNPAID','PARTIAL')"];
  const args: Array<string | number> = [range.from, range.to];
  const outlet = String(filters?.outlet || "").trim();
  if (outlet && outlet !== "Select") {
    where.push("COALESCE(NULLIF(t.outlet, ''), 'BAR') = ?");
    args.push(outlet);
  }
  if (filters?.billNo?.trim()) {
    const bill = filters.billNo.trim().replace(/^.*\//, "");
    where.push("(i.invoice_number = ? OR i.invoice_number LIKE ? OR i.invoice_number LIKE ?)");
    args.push(bill, `%/${bill}`, `%${bill}`);
  }

  const invoices = ctx.db
    .prepare(
      `SELECT i.id AS invoice_id, i.invoice_number AS bill_no, i.created_at, i.discount,
              i.food_total, i.drinks_total, i.service_charge, i.service_charge_pct, i.tax, i.service_charge_gst,
              i.other_charges, i.grand_total,
              COALESCE(NULLIF(i.customer_display_name, ''), cu.name, '') AS client_name,
              COALESCE(i.customer_gstin, '') AS customer_gstin
       FROM invoices i
       JOIN dining_tables t ON t.id = i.table_id
       LEFT JOIN customers cu ON cu.id = i.customer_id
       WHERE ${where.join(" AND ")}
       ORDER BY i.created_at, i.invoice_number`,
    )
    .all(...args) as Array<Record<string, unknown>>;

  const itemStmt = ctx.db.prepare(
    `SELECT ii.amount AS amount, COALESCE(p.tax_rate, 0) AS tax_rate, p.sales_group AS sales_group
     FROM invoice_items ii
     LEFT JOIN products p ON p.id = ii.product_id
     WHERE ii.invoice_id = ?`,
  );
  const payStmt = ctx.db.prepare(
    `SELECT method, COALESCE(NULLIF(reference, ''), '') AS account, COALESCE(SUM(amount), 0) AS amount
     FROM payments WHERE invoice_id = ? GROUP BY method, account`,
  );

  const taxReport = String(filters?.taxReport || "all").toLowerCase();
  const rows: Array<Record<string, unknown>> = [];
  for (const inv of invoices) {
    const food = Number(inv.food_total) || 0;
    const drinks = Number(inv.drinks_total) || 0;
    if (taxReport === "liquor" && drinks <= 0) continue;
    if (taxReport === "fnb" && food <= 0) continue;

    const lines = itemStmt.all(String(inv.invoice_id)) as Array<{
      amount: number;
      tax_rate: number;
      sales_group: string | null;
    }>;
    const taxLines = buildBillTotalLines({
      lines: lines.map((l) => ({
        amount: Number(l.amount) || 0,
        taxRate: Number(l.tax_rate) || 0,
        salesGroup: l.sales_group,
      })),
      discount: Number(inv.discount) || 0,
      discountPct: 0,
      serviceCharge: Number(inv.service_charge) || 0,
      serviceChargeGst: Number(inv.service_charge_gst) || 0,
      serviceChargePct:
        Number(inv.service_charge_pct ?? 0) !== 0 || Number(inv.service_charge) === 0
          ? Number(inv.service_charge_pct ?? 0)
          : 10,
      otherCharges: Number(inv.other_charges) || 0,
      roundOff: 0,
      taxTotal: Number(inv.tax) || 0,
    });
    const tax = splitGstTaxLines(taxLines);
    const amount = food + drinks;
    const discount = Number(inv.discount) || 0;
    const pays = payStmt.all(String(inv.invoice_id)) as Array<{ method: string; account: string; amount: number }>;
    const mopParts: string[] = [];
    for (const p of pays) {
      const label = mopParticularLabel(p.method, p.account);
      if (label && !mopParts.includes(label)) mopParts.push(label);
    }
    const primaryMop = mopParts[0] || "";
    const mopShort = primaryMop.startsWith("BANK TRANSFER")
      ? "BANK TRANSFER"
      : primaryMop === "PREPAID CARD"
        ? "PREPAID CARD"
        : primaryMop || "";
    const paidTotal = pays.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    const mopAmount = paidTotal > 0 ? paidTotal : Number(inv.grand_total) || 0;
    rows.push({
      invoice_id: inv.invoice_id,
      bill_no: String(inv.bill_no || ""),
      bill_date: gstBillDate(String(inv.created_at || "")),
      client_name: String(inv.client_name || ""),
      gstin: String(inv.customer_gstin || ""),
      amount,
      discount,
      gross_amount: Math.max(0, amount - discount),
      service_charge: Number(inv.service_charge) || 0,
      service_charge_gst: Number(inv.service_charge_gst) || 0,
      net_18: tax.net18,
      sgst_9: tax.sgst,
      cgst_9: tax.cgst,
      net_20: tax.net20,
      vat_20: tax.vat,
      net_surchar: tax.netSur,
      surchar_20: tax.sur,
      round_off: tax.roundOff,
      net_amount: Number(inv.grand_total) || 0,
      mop: mopShort ? `${(mopAmount / 100).toFixed(2)}/- ${mopShort}` : "",
      payment_modes: mopParts.join(", "),
      food_total: food,
      drinks_total: drinks,
    });
  }

  const sum = (key: string) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0);
  const columnTotals = {
    amount: sum("amount"),
    discount: sum("discount"),
    gross_amount: sum("gross_amount"),
    service_charge: sum("service_charge"),
    service_charge_gst: sum("service_charge_gst"),
    net_18: sum("net_18"),
    sgst_9: sum("sgst_9"),
    cgst_9: sum("cgst_9"),
    net_20: sum("net_20"),
    vat_20: sum("vat_20"),
    net_surchar: sum("net_surchar"),
    surchar_20: sum("surchar_20"),
    round_off: sum("round_off"),
    net_amount: sum("net_amount"),
  };

  const mopRows = ctx.db
    .prepare(
      `SELECT p.method AS method, COALESCE(SUM(p.amount),0) AS amount
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       JOIN dining_tables t ON t.id = i.table_id
       WHERE i.created_at BETWEEN ? AND ? AND i.status IN ('PAID','UNPAID','PARTIAL')
         ${outlet && outlet !== "Select" ? "AND COALESCE(NULLIF(t.outlet, ''), 'BAR') = ?" : ""}
       GROUP BY p.method`,
    )
    .all(...(outlet && outlet !== "Select" ? [range.from, range.to, outlet] : [range.from, range.to])) as Array<{
    method: string;
    amount: number;
  }>;

  let cash = 0;
  let bank = 0;
  let prepaid = 0;
  for (const m of mopRows) {
    const method = String(m.method || "");
    const amt = Number(m.amount) || 0;
    if (method === "CASH" || method === "HO CASH") cash += amt;
    else if (method === "MEMBER_CARD") prepaid += amt;
    else if (method === "CARD" || method === "UPI") bank += amt;
  }

  const advance = ctx.db
    .prepare(
      `SELECT COALESCE(SUM(${reportedBookingAdvance}), 0) AS n FROM bookings b WHERE created_at BETWEEN ? AND ?`,
    )
    .get(range.from, range.to) as { n: number };

  return {
    from: range.start,
    to: range.end,
    rows,
    totals: columnTotals,
    footer: {
      advance: Number(advance?.n) || 0,
      bank,
      cash,
      prepaid,
      liquor: sum("drinks_total"),
      food: sum("food_total"),
    },
  };
}

export function settlementUsers(ctx: AppContext): string[] {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const users = ctx.db.prepare("SELECT DISTINCT name FROM staff WHERE active = 1 ORDER BY name")
    .all() as Array<{ name: string }>;
  return users.map((user) => user.name);
}

export function settlementReport(
  ctx: AppContext,
  from?: string,
  to?: string,
  outlet?: string,
  filters?: { mop?: string; billNo?: string; account?: string; user?: string; settledOnly?: boolean },
) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  const where = ["p.created_at BETWEEN ? AND ?", "p.amount <> 0", "COALESCE(i.complimentary_account_id, '') = ''"];
  const args: Array<string | number> = [range.from, range.to];
  if (outlet) {
    where.push("COALESCE(t.outlet, 'BAR') = ?");
    args.push(outlet);
  }
  const mop = filters?.mop && filters.mop !== "Select" ? filters.mop : "";
  if (mop === "CASH") where.push("p.method = 'CASH'");
  else if (mop === "HO CASH") where.push("p.method = 'HO CASH'");
  else if (mop === "PREPAID CARD") where.push("p.method = 'MEMBER_CARD'");
  else if (mop === "BANK TRANSFER") where.push("p.method IN ('CARD','UPI')");
  if (filters?.billNo?.trim()) {
    where.push("i.invoice_number LIKE ?");
    args.push(`%${filters.billNo.trim()}%`);
  }
  if (filters?.account && filters.account !== "Select") {
    where.push("COALESCE(p.reference, '') = ?");
    args.push(filters.account);
  }
  if (filters?.user && filters.user !== "Select") {
    where.push("s.name = ?");
    args.push(filters.user);
  }
  if (filters?.settledOnly) where.push("i.status = 'PAID'");
  const rows = ctx.db
    .prepare(
      `SELECT p.id AS payment_id, p.receipt_no, p.voucher_no, p.remark,
              i.id AS invoice_id, i.invoice_number AS bill_no, i.grand_total AS bill_amount,
              COALESCE(NULLIF(t.name, ''), t.code) AS table_no,
              t.code AS table_code,
              ${INVOICE_ORDER_CARD} AS order_card,
              p.created_at AS voucher_date, p.amount AS settled,
              CASE
                WHEN i.status = 'CANCELLED' THEN i.status
                WHEN i.grand_total = (SELECT SUM(amount) FROM payments WHERE invoice_id = i.id) THEN 'PAID'
                ELSE 'PARTIAL'
              END AS status,
              i.discount AS allowance,
              p.method AS method, COALESCE(p.reference, '') AS account,
              s.name AS username, w.name AS waiter, cu.name AS guest,
              COALESCE(t.outlet, 'BAR') AS outlet_name
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       JOIN dining_tables t ON t.id = i.table_id
       LEFT JOIN staff s ON s.id = COALESCE(p.cashier_id, i.cashier_id)
       LEFT JOIN customers cu ON cu.id = i.customer_id
       LEFT JOIN table_sessions ts ON ts.id = i.session_id
       LEFT JOIN staff w ON w.id = ts.waiter_id
       WHERE ${where.join(" AND ")}
       ORDER BY p.created_at, i.invoice_number`,
    )
    .all(...args) as Array<Record<string, unknown>>;
  const seen = new Set<string>();
  let allowance = 0;
  const totals = { CASH: 0, "HO CASH": 0, CARD: 0, UPI: 0, MEMBER_CARD: 0 };
  for (const row of rows) {
    stampClubTable(row);
    const method = String(row.method || "");
    const amount = Number(row.settled) || 0;
    if (method === "CASH" || method === "HO CASH") totals[method] += amount;
    else if (method === "MEMBER_CARD") totals.MEMBER_CARD += amount;
    else if (method === "UPI") totals.UPI += amount;
    else totals.CARD += amount;
    const id = String(row.invoice_id || "");
    if (id && !seen.has(id)) {
      seen.add(id);
      allowance += Number(row.allowance) || 0;
    }
  }
  return {
    from: range.start,
    to: range.end,
    outlet: outlet || "THE BOSS CLUB",
    rows,
    totals: [
      { method: "CASH", amount: totals.CASH },
      { method: "HO CASH", amount: totals["HO CASH"] },
      { method: "CARD", amount: totals.CARD },
      { method: "UPI", amount: totals.UPI },
      { method: "MEMBER_CARD", amount: totals.MEMBER_CARD },
    ],
    allowance,
    users: settlementUsers(ctx),
  };
}

function settlementRow(ctx: AppContext, paymentId: string) {
  const row = ctx.db
    .prepare(
      `SELECT p.id AS payment_id, p.receipt_no, p.voucher_no, COALESCE(p.remark, '') AS remark,
              p.method, p.amount, COALESCE(p.reference, '') AS account, p.created_at AS voucher_date,
              p.member_card_id, p.ledger_id, mc.card_number AS card_number,
              i.id AS invoice_id, i.invoice_number AS bill_no, i.grand_total AS bill_amount,
              i.discount AS allowance, i.status, i.order_id,
              COALESCE(i.card_id, (SELECT o.card_id FROM orders o WHERE o.id = i.order_id)) AS invoice_card_id,
              COALESCE(NULLIF(t.name, ''), t.code) AS table_no,
              t.code AS table_code,
              ${INVOICE_ORDER_CARD} AS order_card,
              COALESCE((SELECT s.outlet FROM table_sessions s WHERE s.id = i.session_id), t.outlet, 'BAR') AS outlet_name,
              cu.name AS guest,
              (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE invoice_id = i.id) AS paid
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       JOIN dining_tables t ON t.id = i.table_id
       LEFT JOIN customers cu ON cu.id = i.customer_id
       LEFT JOIN member_cards mc ON mc.id = p.member_card_id
       WHERE p.id = ?`,
    )
    .get(paymentId) as Record<string, unknown> | undefined;
  return row ? stampClubTable(row) : undefined;
}

export function settlementDetail(ctx: AppContext, paymentId: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const row = settlementRow(ctx, paymentId);
  if (!row) throw new AppError("Settlement not found", 404);
  return row;
}

function applyPaidStatus(ctx: AppContext, invoiceId: string, orderId: string, grand: number, paid: number) {
  if (paid >= grand && grand > 0) {
    ctx.db.prepare("UPDATE invoices SET status = 'PAID', paid_at = COALESCE(paid_at, ?) WHERE id = ?").run(nowIso(), invoiceId);
    ctx.db.prepare("UPDATE orders SET status = 'PAID' WHERE id = ?").run(orderId);
    return;
  }
  ctx.db.prepare("UPDATE invoices SET status = ?, paid_at = NULL WHERE id = ?").run(paid > 0 ? "PARTIAL" : "UNPAID", invoiceId);
  ctx.db.prepare("UPDATE orders SET status = 'SETTLING' WHERE id = ? AND status = 'PAID'").run(orderId);
}

type SettlementPart = { method: string; amount: number; account: string; remark: string; cardNumber?: string };

export function updateSettlement(
  ctx: AppContext,
  paymentId: string,
  input: { original?: Partial<SettlementPart> & { ledger_id?: string | null }; lines?: SettlementPart[]; amount?: number },
) {
  assertPermission(ctx.actor.role, "SETTLE_BILL");
  const { original } = input;
  if (input.amount !== undefined) {
    const amount = input.amount;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new AppError("Enter payment amount");
    return ctx.db.transaction(() => {
      const row = settlementRow(ctx, paymentId);
      if (!row) throw new AppError("Settlement not found", 404);
      if (row.status === "CANCELLED") throw new AppError("Invoice is CANCELLED");
      if (row.amount !== original?.amount) {
        throw new AppError("Settlement changed. Reopen it from the report and try again.", 409);
      }
      if (row.method === "MEMBER_CARD") throw new AppError("Prepaid card settlement amount cannot be changed");
      ctx.db.prepare("UPDATE payments SET amount = ? WHERE id = ?").run(amount, paymentId);
      if (row.outlet_name === "THE BOSS CLUB") syncClubCardCharge(ctx, String(row.order_id), true, String(row.invoice_id));
      audit(ctx, "SETTLEMENT_UPDATE", "payment", paymentId, null, row.amount, amount);
      return settlementRow(ctx, paymentId);
    }).immediate();
  }
  if (!original || !Array.isArray(input.lines) || !input.lines.length) {
    throw new AppError("Enter at least one payment part");
  }
  const lines = input.lines.map((line) => {
    const mode = line?.method;
    const method = mode === "BANK TRANSFER" ? "CARD" : mode === "PREPAID CARD" ? "MEMBER_CARD" : mode === "CASH" ? "CASH" : "";
    if (!method) throw new AppError("Select payment mode");
    const amount = line.amount;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new AppError("Enter settle amount");
    const account = String(line.account || "").trim();
    if (method === "CARD" && (!account || account === "Select" || account === "Cash.")) throw new AppError("Select bank name");
    return { method, amount, account: method === "CASH" ? "Cash." : account,
      remark: String(line.remark ?? "").trim(), cardNumber: String(line.cardNumber ?? "").trim() };
  });

  return ctx.db.transaction(() => {
    const row = settlementRow(ctx, paymentId);
    if (!row) throw new AppError("Settlement not found", 404);
    if (row.status === "CANCELLED") throw new AppError("Invoice is CANCELLED");
    if (row.method !== original.method || row.amount !== original.amount ||
        row.account !== original.account || row.remark !== original.remark ||
        (row.method === "MEMBER_CARD" && row.ledger_id !== original.ledger_id)) {
      throw new AppError("Settlement changed. Reopen it from the report and try again.", 409);
    }
    if (lines.reduce((total, line) => total + line.amount, 0) !== row.amount) {
      throw new AppError("Payment parts must add up to the selected settlement amount");
    }

    const club = row.outlet_name === "THE BOSS CLUB";
    if (club && lines.some((line) => line.method !== "MEMBER_CARD" &&
        (line.method !== "CARD" || line.account !== HOOP_BANK_ACCOUNT))) {
      throw new AppError("Select Prepaid Card or Bank Transfer / HOOP for THE BOSS CLUB");
    }
    const orderId = String(row.order_id);
    const invoiceId = String(row.invoice_id);
    const prepaid = row.method === "MEMBER_CARD";
    if (prepaid && lines.length !== 1) throw new AppError("Prepaid card settlements cannot be split");
    const replacementNumber = lines[0].cardNumber;
    const sameCard = prepaid && lines[0].method === "MEMBER_CARD" && (
      replacementNumber === row.card_number ||
      Boolean(replacementNumber && cards.findCardByScan(ctx, replacementNumber)?.id === row.member_card_id)
    );
    if (!club && prepaid && !sameCard) {
      const purchase = ctx.db.prepare(
        `SELECT debit.paid_amount - COALESCE(SUM(credit.paid_amount), 0) AS paid,
                debit.bonus_amount - COALESCE(SUM(credit.bonus_amount), 0) AS bonus
         FROM card_ledger debit
         LEFT JOIN card_ledger credit ON credit.related_ledger_id = debit.id AND credit.type = 'REFUND'
         WHERE debit.id = ? AND debit.card_id = ? AND debit.type = 'PURCHASE'
           AND debit.direction = 'DEBIT' AND debit.reference_number IS NULL
         GROUP BY debit.id`,
      ).get(row.ledger_id, row.member_card_id) as { paid: number; bonus: number } | undefined;
      if (!purchase || purchase.paid < 0 || purchase.bonus < 0 || purchase.paid + purchase.bonus !== row.amount) {
        throw new AppError("The original prepaid charge cannot be reversed from this settlement");
      }
      cards.writeLedger(ctx, {
        cardId: String(row.member_card_id),
        type: "REFUND",
        direction: "CREDIT",
        paidAmount: purchase.paid,
        bonusAmount: purchase.bonus,
        paymentMode: "MEMBER_CARD",
        relatedLedgerId: String(row.ledger_id),
        relatedInvoiceId: String(row.invoice_id),
        reason: "Settlement payment changed",
        idempotencyKey: `settlement-reversal:${row.ledger_id}`,
      });
    }

    const posted = lines.map(({ cardNumber, ...line }) => {
      if (line.method !== "MEMBER_CARD") return { ...line, cardId: null, ledgerId: null };
      if (club) {
        if (!row.invoice_card_id) throw new AppError("The bill has no prepaid card");
        return { ...line, account: "", cardId: String(row.invoice_card_id), ledgerId: null };
      }
      if (sameCard) return {
        ...line,
        account: cleanPaymentReference(line.method, String(row.account)) ?? "",
        cardId: row.member_card_id,
        ledgerId: row.ledger_id,
      };
      if (!cardNumber) throw new AppError("Enter card number");
      const { card } = cards.checkBalance(ctx, cardNumber, true);
      try {
        const { txn } = cards.purchaseOnCard(ctx, { cardId: card.id, amount: line.amount, invoiceId: String(row.invoice_id) });
        return { ...line, account: "", cardId: card.id, ledgerId: (txn as { id: string }).id };
      } catch (error) {
        if (!(error instanceof InsufficientBalanceError)) throw error;
        const { available } = error.details as { available: number };
        throw new AppError(`Insufficient amount. Card balance: ${(available / 100).toFixed(2)}`, 409, error.code, error.details);
      }
    });
    const [first, ...remaining] = posted;
    ctx.db.prepare("UPDATE payments SET method = ?, amount = ?, reference = ?, remark = ?, member_card_id = ?, ledger_id = ? WHERE id = ?")
      .run(first.method, first.amount, first.account, first.remark, first.cardId, first.ledgerId, paymentId);
    const insert = ctx.db.prepare(
      `INSERT INTO payments (id, invoice_id, method, amount, reference, remark, member_card_id, ledger_id, receipt_no, voucher_no, created_at, cashier_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT cashier_id FROM payments WHERE id = ?))`,
    );
    const addedPayments = remaining.map((line) => {
      const id = uuid();
      insert.run(id, row.invoice_id, line.method, line.amount, line.account, line.remark, line.cardId, line.ledgerId,
        nextSequence(ctx.db, "settlement_receipt", 32901),
        nextSequence(ctx.db, "settlement_voucher", 47201),
        row.voucher_date, paymentId);
      return { id, ...line };
    });
    if (club) {
      syncClubCardCharge(ctx, orderId, true, invoiceId);
      const replaced = [{ ...first, id: paymentId }, ...addedPayments];
      for (const line of replaced) {
        if (line.method !== "MEMBER_CARD" || !line.cardId) continue;
        const ledgerId = clubCardChargeLedgerId(ctx, orderId, String(line.cardId));
        if (!ledgerId) throw new AppError("The bill's prepaid charge is missing");
        ctx.db.prepare("UPDATE payments SET ledger_id = ? WHERE id = ?").run(ledgerId, line.id);
      }
    }
    audit(ctx, "SETTLEMENT_UPDATE", "payment", paymentId, null, original, { ...first, addedPayments });
    return settlementRow(ctx, paymentId);
  }).immediate();
}

export function deleteSettlement(ctx: AppContext, paymentId: string) {
  assertPermission(ctx.actor.role, "SETTLE_BILL");
  return ctx.db.transaction(() => {
    const row = settlementRow(ctx, paymentId);
    if (!row) throw new AppError("Settlement not found", 404);
    if (String(row.method) === "MEMBER_CARD" && row.ledger_id) {
      throw new AppError("Prepaid card settlement cannot be deleted here");
    }
    ctx.db.prepare("DELETE FROM payments WHERE id = ?").run(paymentId);
    const paid = Number(row.paid) - Number(row.amount);
    applyPaidStatus(ctx, String(row.invoice_id), String(row.order_id), Number(row.bill_amount), paid);
    if (row.outlet_name === "THE BOSS CLUB") syncClubCardCharge(ctx, String(row.order_id), true, String(row.invoice_id));
    audit(ctx, "SETTLEMENT_DELETE", "payment", paymentId, null, row.amount, row.bill_no);
    return { ok: true };
  })();
}

function stampKotDate(iso?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${String(d.getDate()).padStart(2, "0")} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function stampKotTime(iso?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  let h = d.getHours();
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${String(h).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")} ${ap}`;
}

export function kotCancellationReport(ctx: AppContext, filters: {
  from: string; to: string; username: string; tableNo: string; page: number;
}) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const from = new Date(filters.from);
  const to = new Date(filters.to);
  if (!Number.isFinite(+from) || !Number.isFinite(+to) || from > to) {
    throw new AppError("Enter a valid cancellation date and time range");
  }
  const pageSize = 100;
  const page = filters.page;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger((page - 1) * pageSize)) {
    throw new AppError("Invalid report page");
  }
  const rows = ctx.db.prepare(`
    WITH cancellations AS (
      SELECT a.id, a.created_at, k.kot_number, k.table_id, a.reason AS remark,
             a.user_id, a.user_name, a.new_value AS snapshot
        FROM audit_log a
        JOIN kots k ON k.id = a.entity_id
       WHERE a.action = 'KOT_CANCEL' AND a.entity_type = 'kot'
         AND a.created_at BETWEEN @from AND @to
         -- Older full-void calls wrote a generic entry immediately before the actual reason.
         AND NOT EXISTS (
           SELECT 1 FROM audit_log next
            WHERE next.rowid = a.rowid + 1 AND next.action = 'KOT_CANCEL'
              AND next.entity_id = a.entity_id AND next.old_value IS NULL
              AND a.reason = 'void' AND a.new_value = '"VOID"'
         )
      UNION ALL
      SELECT k.id, k.created_at, k.kot_number, k.table_id,
             COALESCE(a.reason, k.notes, legacy.reason),
             COALESCE(a.user_id, legacy.user_id), COALESCE(a.user_name, legacy.user_name),
             a.new_value
        FROM kots k
        LEFT JOIN audit_log a ON a.entity_id = k.id AND a.action = 'KOT_CANCEL_SLIP'
        LEFT JOIN audit_log legacy ON legacy.rowid = CASE WHEN a.id IS NULL THEN COALESCE(
          (SELECT item_audit.rowid
             FROM kot_items ki
             JOIN audit_log item_audit ON item_audit.entity_id = ki.order_item_id
                                      AND item_audit.action = 'ITEM_CANCEL'
            WHERE ki.kot_id = k.id AND ki.product_id = ''
            ORDER BY item_audit.created_at DESC LIMIT 1),
          (SELECT sent.rowid FROM audit_log sent
            WHERE sent.entity_id = k.order_id AND sent.action = 'KOT_SEND'
              AND sent.created_at >= k.created_at
              AND EXISTS (SELECT 1 FROM json_each(sent.new_value) WHERE value = k.kot_number)
            ORDER BY sent.created_at LIMIT 1)
        ) END
       WHERE k.type = 'CANCEL' AND k.created_at BETWEEN @from AND @to
    ), details AS (
      SELECT c.id, c.created_at, c.kot_number, c.remark,
             COALESCE(json_extract(c.snapshot, '$.username'), s.username, c.user_name) AS username,
             COALESCE(json_extract(c.snapshot, '$.tableNo'), t.code) AS table_no,
             COALESCE(json_extract(c.snapshot, '$.tableName'), t.name) AS table_name
        FROM cancellations c
        LEFT JOIN staff s ON s.id = c.user_id
        LEFT JOIN dining_tables t ON t.id = c.table_id
    )
    SELECT * FROM details
     WHERE (@username = '' OR username = @username COLLATE NOCASE)
       AND (@tableNo = '' OR table_no = @tableNo COLLATE NOCASE)
     ORDER BY created_at DESC, id DESC
     LIMIT @limit OFFSET @offset
  `).all({
    from: from.toISOString(), to: to.toISOString(),
    username: filters.username.trim(), tableNo: filters.tableNo.trim(),
    limit: pageSize + 1, offset: (page - 1) * pageSize,
  });
  return { rows: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
}

export function kotReport(
  ctx: AppContext,
  from?: string,
  to?: string,
  station?: string,
  filters?: {
    outlet?: string;
    kotNo?: string;
    tableNo?: string;
    billNo?: string;
    complementary?: string;
  },
) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  const where = ["k.created_at BETWEEN ? AND ?"];
  const args: string[] = [range.from, range.to];
  if (station) {
    where.push("k.station = ?");
    args.push(station);
  }
  const outlet = String(filters?.outlet || "").trim();
  if (outlet && outlet !== "Select") {
    where.push("COALESCE(NULLIF(t.outlet, ''), 'BAR') = ?");
    args.push(outlet);
  }
  if (filters?.kotNo?.trim()) {
    const kot = filters.kotNo.trim().replace(/\D/g, "") || filters.kotNo.trim();
    where.push("(REPLACE(k.kot_number, 'KOT-', '') LIKE ? OR k.kot_number LIKE ?)");
    args.push(`%${kot}%`, `%${kot}%`);
  }
  if (filters?.tableNo?.trim()) {
    const q = `%${filters.tableNo.trim()}%`;
    where.push(`(t.code LIKE ? OR t.name LIKE ? OR ${KOT_ORDER_CARD} LIKE ? OR (${KOT_ORDER_CARD} || '/' || t.code) LIKE ?)`);
    args.push(q, q, q, q);
  }
  if (filters?.billNo?.trim()) {
    const bill = filters.billNo.trim().replace(/^.*\//, "");
    where.push(
      `EXISTS (
         SELECT 1 FROM invoices i
          WHERE i.order_id = k.order_id
            AND (i.invoice_number = ? OR i.invoice_number LIKE ? OR i.invoice_number LIKE ?)
       )`,
    );
    args.push(bill, `%/${bill}`, `%${bill}`);
  }
  const comp = String(filters?.complementary || "Select").trim();
  const complimentaryInvoice = `EXISTS (
    SELECT 1 FROM invoices ci
     WHERE ci.order_id = k.order_id
       AND ci.complimentary_account_id IS NOT NULL
       AND ci.status NOT IN ('CANCELLED','VOID')
  )`;
  if (comp === "Yes") {
    where.push(`(IFNULL(k.notes,'') LIKE '%COMPLIM%' OR IFNULL(k.notes,'') LIKE '%complementary%' OR ${complimentaryInvoice})`);
  } else if (comp === "No") {
    where.push(`(IFNULL(k.notes,'') NOT LIKE '%COMPLIM%' AND IFNULL(k.notes,'') NOT LIKE '%complementary%' AND NOT ${complimentaryInvoice})`);
  }

  const sql = `SELECT k.id, k.kot_number, '' AS manual_kot,
                      COALESCE(NULLIF(t.name, ''), t.code) AS table_no,
                      t.code AS table_code,
                      ${KOT_ORDER_CARD} AS order_card,
                      k.created_at, k.notes AS kot_remark, k.station, k.status, k.type,
                      COALESCE(s.name, '') AS steward,
                      COALESCE(punch.user_name, operator.name, '') AS operator_name,
                      COALESCE(operator.username, punch.user_name, '') AS user_id,
                      COALESCE(NULLIF(t.outlet, ''), 'BAR') AS outlet_name,
                      (SELECT i.invoice_number FROM invoices i WHERE i.order_id = k.order_id ORDER BY i.created_at DESC LIMIT 1) AS bill_no,
                      (SELECT COALESCE(SUM(oi.unit_price * ki2.qty), 0)
                         FROM kot_items ki2
                         LEFT JOIN order_items oi ON oi.id = ki2.order_item_id
                        WHERE ki2.kot_id = k.id) AS net_amount
               FROM kots k
               JOIN dining_tables t ON t.id = k.table_id
               LEFT JOIN staff s ON s.id = k.waiter_id
               LEFT JOIN audit_log punch ON punch.rowid = COALESCE(
                 (SELECT sent.rowid FROM audit_log sent
                   WHERE sent.action = 'KOT_SEND' AND sent.entity_type = 'order'
                     AND sent.entity_id = k.order_id AND sent.created_at >= k.created_at
                     AND EXISTS (
                       SELECT 1 FROM json_each(CASE WHEN json_valid(sent.new_value) THEN sent.new_value END)
                        WHERE value = k.kot_number
                     )
                   ORDER BY sent.created_at, sent.rowid LIMIT 1),
                 (SELECT cancelled.rowid FROM audit_log cancelled
                   WHERE cancelled.action = 'KOT_CANCEL_SLIP' AND cancelled.entity_type = 'kot'
                     AND cancelled.entity_id = k.id
                   ORDER BY cancelled.created_at, cancelled.rowid LIMIT 1)
               )
               LEFT JOIN staff operator ON operator.id = punch.user_id
               WHERE ${where.join(" AND ")}
               ORDER BY k.created_at`;
  const rows = (ctx.db.prepare(sql).all(...args) as Array<Record<string, unknown>>).map((r) => {
    const created = String(r.created_at || "");
    const kotRaw = String(r.kot_number || "");
    const billRaw = String(r.bill_no || "");
    return stampClubTable({
      ...r,
      kot_number: kotRaw.replace(/\D/g, "") || kotRaw,
      bill_no: billRaw.includes("/") ? billRaw.slice(billRaw.lastIndexOf("/") + 1).replace(/\D/g, "") || billRaw : billRaw.replace(/\D/g, "") || billRaw || "0",
      kot_date: stampKotDate(created),
      kot_time: stampKotTime(created),
    });
  });
  return { from: range.start, to: range.end, outlet: outlet || "", rows };
}

export function kotDetail(ctx: AppContext, kotKey: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const key = String(kotKey || "").trim();
  const kot = ctx.db
    .prepare(
      `SELECT k.id, k.kot_number, k.notes, k.station, k.status, k.type, k.created_at, k.order_id, k.table_id,
              COALESCE(NULLIF(t.name, ''), t.code) AS table_no,
              t.code AS table_code,
              COALESCE(NULLIF(t.outlet, ''), 'BAR') AS outlet_name,
              ${KOT_ORDER_CARD} AS order_card,
              COALESCE(s.name, '') AS waiter,
              (SELECT i.invoice_number FROM invoices i WHERE i.order_id = k.order_id ORDER BY i.created_at DESC LIMIT 1) AS bill_no
       FROM kots k
       JOIN dining_tables t ON t.id = k.table_id
       LEFT JOIN staff s ON s.id = k.waiter_id
       WHERE k.id = ? OR k.kot_number = ?`,
    )
    .get(key, key) as Record<string, unknown> | undefined;
  if (!kot) throw new AppError("KOT not found", 404);

  const items = ctx.db
    .prepare(
      `SELECT ki.id, ki.name, ki.qty, COALESCE(ki.notes, '') AS remark,
              COALESCE(oi.unit_price, 0) AS rate,
              COALESCE(p.sku, '') AS code
       FROM kot_items ki
       LEFT JOIN order_items oi ON oi.id = ki.order_item_id
       LEFT JOIN products p ON p.id = ki.product_id
       WHERE ki.kot_id = ?
       ORDER BY ki.rowid`,
    )
    .all(String(kot.id)) as Array<{ id: string; name: string; qty: number; remark: string; rate: number; code: string }>;

  const tableItems = ctx.db
    .prepare(
      `SELECT COALESCE(p.sku, '') AS code, oi.name, SUM(oi.qty) AS qty,
              SUM(oi.qty * oi.unit_price) AS amount
       FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = ? AND oi.voided = 0
       GROUP BY oi.product_id, oi.name, p.sku
       ORDER BY MIN(oi.rowid)`,
    )
    .all(String(kot.order_id)) as Array<{ code: string; name: string; qty: number; amount: number }>;

  const netAmount = items.reduce((s, i) => s + i.rate * i.qty, 0);
  const totalAmount = tableItems.reduce((s, i) => s + Number(i.amount || 0), 0);

  return stampClubTable({
    ...kot,
    date_label: (() => {
      const iso = String(kot.created_at || "");
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      let h = d.getHours();
      const ap = h >= 12 ? "PM" : "AM";
      h = h % 12 || 12;
      return `${String(d.getDate()).padStart(2, "0")}-${months[d.getMonth()]}-${d.getFullYear()} ${String(h).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")} ${ap}`;
    })(),
    items,
    table_items: tableItems,
    net_amount: netAmount,
    total_amount: totalAmount,
  });
}

export function billReport(
  ctx: AppContext,
  from?: string,
  to?: string,
  filters?: {
    outlet?: string;
    billNo?: string;
    tableNo?: string;
    status?: "all" | "active" | "cancelled";
    discountedOnly?: boolean;
    complimentaryOnly?: boolean;
    complimentaryAccountId?: string;
    complimentaryAccount?: string;
  },
) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const range = dateRange(from, to);
  const where = ["i.created_at BETWEEN ? AND ?"];
  const args: Array<string | number> = [range.from, range.to];
  const outlet = String(filters?.outlet || "").trim();
  if (outlet && outlet !== "Select") {
    where.push("COALESCE(NULLIF(t.outlet, ''), 'BAR') = ?");
    args.push(outlet);
  }
  if (filters?.billNo?.trim()) {
    // Match short bill id (10023) or full (26-27/10023)
    const bill = filters.billNo.trim().replace(/^.*\//, "");
    where.push("(i.invoice_number = ? OR i.invoice_number LIKE ? OR i.invoice_number LIKE ?)");
    args.push(bill, `%/${bill}`, `%${bill}`);
  }
  if (filters?.tableNo?.trim()) {
    const q = `%${filters.tableNo.trim()}%`;
    where.push(`(t.code LIKE ? OR t.name LIKE ? OR ${INVOICE_ORDER_CARD} LIKE ? OR (${INVOICE_ORDER_CARD} || '/' || t.code) LIKE ?)`);
    args.push(q, q, q, q);
  }
  const status = filters?.status || "all";
  if (status === "active") where.push("i.status IN ('UNPAID','PARTIAL')");
  else if (status === "cancelled") where.push("i.status IN ('VOID','CANCELLED')");
  else where.push("i.status IN ('UNPAID','PARTIAL','PAID','VOID','CANCELLED')");
  if (filters?.discountedOnly) where.push("COALESCE(i.discount, 0) > 0");
  const isComplimentary = `(COALESCE(i.complimentary_account_id, '') <> ''
    OR COALESCE(i.complimentary_name, '') <> '' OR t.outlet = 'NC')`;
  if (filters?.complimentaryOnly) where.push(isComplimentary);
  const accountId = filters?.complimentaryAccountId?.trim();
  if (accountId) {
    where.push("i.complimentary_account_id = ?");
    args.push(accountId);
  }
  const account = filters?.complimentaryAccount?.trim();
  if (account) {
    where.push(`(INSTR(UPPER(COALESCE(i.complimentary_name, '')), UPPER(?)) > 0
      OR INSTR(UPPER(COALESCE(ca.name, '')), UPPER(?)) > 0
      OR CAST(ca.code AS TEXT) = ?)`);
    args.push(account, account, account.replace(/^0+(?=\d)/, ""));
  }

  const invoices = ctx.db
    .prepare(
      `SELECT i.id AS invoice_id, i.order_id, i.invoice_number, i.table_id,
              COALESCE(NULLIF(t.name, ''), t.code) AS table_no,
              t.code AS table_code,
              ${INVOICE_ORDER_CARD} AS order_card,
              i.grand_total, i.status, i.created_at, i.discount, i.service_charge,
              i.food_total, i.drinks_total, cu.name AS guest, cu.mobile AS mobile,
              COALESCE(NULLIF(t.outlet, ''), 'BAR') AS outlet_name,
              s.name AS username,
              ${isComplimentary} AS is_complimentary,
              COALESCE(NULLIF(i.complimentary_name, ''), ca.name, '') AS complimentary_account,
              (SELECT p.id FROM payments p WHERE p.invoice_id = i.id ORDER BY p.created_at DESC LIMIT 1) AS payment_id,
              COALESCE(
                NULLIF((SELECT COALESCE(p.remark, '') FROM payments p WHERE p.invoice_id = i.id ORDER BY p.created_at DESC LIMIT 1), ''),
                COALESCE(i.complimentary_name, '')
              ) AS remark
       FROM invoices i
       JOIN dining_tables t ON t.id = i.table_id
       LEFT JOIN customers cu ON cu.id = i.customer_id
       LEFT JOIN staff s ON s.id = i.cashier_id
       LEFT JOIN complimentary_accounts ca ON ca.id = i.complimentary_account_id
       WHERE ${where.join(" AND ")}
       ORDER BY i.created_at, i.invoice_number`,
    )
    .all(...args) as Array<Record<string, unknown>>;

  const payStmt = ctx.db.prepare(
    `SELECT method, COALESCE(SUM(amount), 0) AS amount
       FROM payments WHERE invoice_id = ? GROUP BY method`,
  );

  const rows = invoices.map((row) => {
    const pays = payStmt.all(String(row.invoice_id)) as Array<{ method: string; amount: number }>;
    let cash = 0;
    let card = 0;
    let other = 0;
    for (const p of pays) {
      const m = String(p.method || "");
      const amt = Number(p.amount) || 0;
      if (m === "CASH" || m === "HO CASH") cash += amt;
      else if (m === "CARD" || m === "UPI") card += amt;
      else other += amt;
    }
    return stampClubTable({
      ...row,
      net_amount: Number(row.grand_total) || 0,
      service_charge: Number(row.service_charge) || 0,
      cash,
      card,
      btc: 0,
      wallet: 0,
      room_transfer: 0,
      other_mod: other,
      allowance: Number(row.discount) || 0,
      remark: String(row.remark || ""),
      username: String(row.username || ""),
    });
  });

  const total = rows.reduce((s, r) => s + (Number(r.net_amount) || 0), 0);
  return {
    from: range.start,
    to: range.end,
    outlet: outlet || "",
    rows,
    total,
  };
}

/** One row per card recharge. Remaining balance is the card balance at the end of that recharge, before the next recharge of the same card. */
export function cardSettlementReport(ctx: AppContext, from?: string, to?: string, cardNo?: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  let start = from || todayDate();
  let end = to || start;
  if (start > end) [start, end] = [end, start];
  const range = dateRange(start, end);
  const card = (cardNo || "").trim();
  const rows = ctx.db
    .prepare(
      `WITH seq AS (
         SELECT id, card_no, guest_name, ${reportedBookingAdvance} AS advance, mop, created_at,
                LEAD(created_at) OVER (PARTITION BY card_no ORDER BY created_at, id) AS next_at
         FROM bookings b
         WHERE card_no != '' AND (? = '' OR card_no = ?)
       )
       SELECT b.id AS booking_id, b.card_no,
              CASE
                WHEN TRIM(COALESCE(b.guest_name, '')) != '' THEN TRIM(b.guest_name)
                ELSE COALESCE(cu.name, '')
              END AS guest_name,
              b.created_at AS booking_date,
              COALESCE(NULLIF(TRIM(b.mop), ''), recharge.payment_mode) AS payment_mode,
              b.advance AS amount_paid,
              mc.paid_balance + mc.bonus_balance AS current_balance,
              b.advance - COALESCE((
                SELECT fee.paid_amount FROM card_ledger fee
                WHERE fee.idempotency_key = 'adv:' || b.id || ':fee'
              ), 0) AS card_balance,
              MAX(0, COALESCE((
                SELECT l.new_paid + l.new_bonus
                FROM card_ledger l
                WHERE l.card_id = mc.id
                  AND l.created_at >= b.created_at
                  AND l.created_at < COALESCE(b.next_at, '9999-12-31T23:59:59.999Z')
                ORDER BY l.created_at DESC, l.rowid DESC
                LIMIT 1
              ), CASE WHEN b.next_at IS NULL
                   THEN COALESCE(mc.paid_balance, 0) + COALESCE(mc.bonus_balance, 0)
                   ELSE 0 END)) AS remaining_balance
       FROM seq b
       LEFT JOIN card_ledger recharge ON recharge.idempotency_key = 'adv:' || b.id
       LEFT JOIN member_cards mc ON mc.card_number = b.card_no
       LEFT JOIN customers cu ON cu.id = mc.customer_id
       WHERE b.created_at BETWEEN ? AND ?
       ORDER BY b.created_at, b.card_no, b.id`,
    )
    .all(card, card, range.from, range.to) as Array<Record<string, unknown>>;
  return { from: range.start, to: range.end, card_no: card, rows };
}

export function cardSettlementBills(ctx: AppContext, bookingId: string) {
  assertPermission(ctx.actor.role, "VIEW_REPORTS");
  const booking = ctx.db
    .prepare(
      `SELECT b.id, b.card_no, b.created_at,
              (SELECT b2.created_at FROM bookings b2
               WHERE b2.card_no = b.card_no AND b2.created_at > b.created_at
               ORDER BY b2.created_at
               LIMIT 1) AS next_at
       FROM bookings b
       WHERE b.id = ?`,
    )
    .get(bookingId) as { id: string; card_no: string; created_at: string; next_at: string | null } | undefined;
  if (!booking) throw new AppError("Booking not found", 404);
  const card = ctx.db
    .prepare("SELECT id FROM member_cards WHERE card_number = ?")
    .get(booking.card_no) as { id: string } | undefined;
  if (!card) {
    return { booking_id: booking.id, card_no: booking.card_no, rows: [] };
  }
  const next = booking.next_at || "9999-12-31T23:59:59.999Z";
  const rows = ctx.db
    .prepare(
      `SELECT i.id AS invoice_id,
              MIN(i.invoice_number) AS invoice_number,
              MIN(COALESCE(NULLIF(t.name, ''), t.code)) AS table_no,
              MIN(t.code) AS table_code,
              MIN(${INVOICE_ORDER_CARD}) AS order_card,
              MIN(COALESCE(NULLIF(t.outlet, ''), 'BAR')) AS outlet,
              SUM(p.amount) AS amount
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       JOIN dining_tables t ON t.id = i.table_id
       WHERE p.method = 'MEMBER_CARD'
         AND p.member_card_id = ?
         AND p.created_at >= ?
         AND p.created_at < ?
       GROUP BY i.id
       ORDER BY MIN(p.created_at), invoice_number`,
    )
    .all(card.id, booking.created_at, next) as Array<Record<string, unknown>>;
  return { booking_id: booking.id, card_no: booking.card_no, rows: rows.map(stampClubTable) };
}

export function listBookings(ctx: AppContext) {
  return ctx.db.prepare("SELECT * FROM bookings ORDER BY created_at DESC").all();
}

export function saveBooking(
  ctx: AppContext,
  body: { mobile?: string; guestName?: string; cardNo?: string; advance?: number; outlet?: string; mop?: string },
) {
  return ctx.db.transaction(() => {
    const max = ctx.db.prepare("SELECT COALESCE(MAX(reservation_no), 429) AS n FROM bookings").get() as { n: number };
    const id = uuid();
    const no = max.n + 1;
    const cardNo = (body.cardNo ?? "").trim();
    const advance = body.advance ?? 0;
    const mop = body.mop?.trim() || "CASH";
    if (mop.toUpperCase() === "HO CASH") throw new AppError("Select a current payment mode");
    const createdAt = nowIso();
    if (!/^\d{4}$/.test(cardNo)) throw new AppError("Card No must be 4 digits");
    if (!Number.isSafeInteger(advance) || advance === 0) throw new AppError("Enter a non-zero advance amount");
    const card = advance < 0
      ? cards.debitCardAdvance(ctx, { cardNumber: cardNo, amount: -advance, paymentMode: mop, idempotencyKey: `adv:${id}` })
      : cards.ensureCardAndCreditAdvance(ctx, {
          cardNumber: cardNo,
          guestName: body.guestName,
          mobile: body.mobile,
          amount: advance,
          paymentMode: mop,
          idempotencyKey: `adv:${id}`,
        });
    ctx.db
      .prepare(
        `INSERT INTO bookings (id, reservation_no, mobile, guest_name, card_no, advance, outlet, mop, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, no, body.mobile ?? "", body.guestName?.trim() || card.customer_name || "", cardNo,
        advance, body.outlet ?? "THE BOSS CLUB", mop, createdAt);
    const booking = ctx.db.prepare("SELECT * FROM bookings WHERE id = ?").get(id) as {
      id: string; reservation_no: number; mobile: string; guest_name: string;
      card_no: string; advance: number; outlet: string; mop: string; created_at: string;
    };
    return { ...booking, card, balances: cards.balancesFromLedger(ctx, card.id) };
  }).immediate();
}

export function salesReport(ctx: AppContext, date = todayDate()) {
  const { from, to } = dayRange(date);
  const invoices = ctx.db
    .prepare("SELECT * FROM invoices WHERE status='PAID' AND created_at BETWEEN ? AND ?")
    .all(from, to);
  const byStation = ctx.db
    .prepare(
      `SELECT ii.station, SUM(ii.amount) AS amount
       FROM invoice_items ii
       JOIN invoices i ON i.id = ii.invoice_id
       WHERE i.status='PAID' AND i.created_at BETWEEN ? AND ?
       GROUP BY ii.station`,
    )
    .all(from, to);
  return { date, invoices, byStation };
}

export function listAudit(ctx: AppContext, limit = 200) {
  return ctx.db.prepare("SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?").all(limit);
}
