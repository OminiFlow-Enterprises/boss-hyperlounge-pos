import fs from "node:fs";
import type { Actor, PaymentMode } from "../../shared/types.js";
import { BANK_PAYMENT_ACCOUNTS } from "../../shared/paymentAccounts.js";
import { audit } from "../lib/audit.js";
import type { AppContext } from "../lib/context.js";
import { businessDayStart, idempotencyKey } from "../lib/ids.js";
import * as cards from "./cardService.js";

const prefix = "erp-sync:";

type Entry = {
  id?: string | number;
  card_no?: string | number;
  erp_reference?: string;
  customer_name?: string;
  amount?: string | number;
  local_erp_amount?: string | number;
  amount_deduction_applied?: boolean;
  skip_amount_deduction?: boolean;
  erp_payment_mode?: string;
  payment_mode?: string;
  erp_booking_no?: string | number;
  booking_no?: string | number;
  save_booking?: {
    OtherRefrence?: string;
    GuestName?: string;
    NetAmount?: string | number;
    AdvanceAmount?: string | number;
    PaymentMode?: string;
  };
};

type Booking = { id: string; reservation_no: number; advance: number; mop: string; created_at: string };

function money(value: unknown) {
  const raw = String(value ?? "").trim().replace(/,/g, "");
  const paise = Math.round(Number(raw) * 100);
  if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isSafeInteger(paise)) {
    throw new Error("Invalid payment amount");
  }
  return paise;
}

function creditAmount(entry: Entry, fallbackDeduction: number, updating: boolean) {
  const net = entry.local_erp_amount == null ? undefined : money(entry.local_erp_amount);
  if (net !== undefined && (net > 0 || updating)) return net;

  const gross = money(entry.amount ?? entry.save_booking?.NetAmount ?? entry.save_booking?.AdvanceAmount);
  const skip = entry.amount_deduction_applied === false || entry.skip_amount_deduction === true;
  const deduction = skip ? 0 : entry.amount_deduction_applied === true || updating ? 10_000 : fallbackDeduction;
  return Math.max(0, gross - deduction);
}

function modeKey(value: string) {
  return value.trim().toUpperCase().replace(/^\d+\s+/, "").replace(/[^A-Z0-9]/g, "");
}

function suppliedPaymentMode(entry: Entry) {
  return entry.payment_mode?.trim() || entry.erp_payment_mode?.trim() || entry.save_booking?.PaymentMode?.trim();
}

function paymentMode(entry: Entry, fallback = "CASH"): { mop: string; mode: PaymentMode } {
  const source = suppliedPaymentMode(entry) || fallback;
  const accountName = source.replace(/^\s*(?:bank\s*transfer|card|upi)\s*\/\s*/i, "");
  const key = modeKey(accountName);
  if (key === "CASH") return { mop: "CASH", mode: "CASH" };
  if (key === "HOCASH") return { mop: "HO CASH", mode: "HO CASH" };
  if (["BANKTRANSFER", "CARD", "UPI", "ONLINE"].includes(key)) {
    return { mop: "BANK TRANSFER / Bank payment", mode: "CARD" };
  }
  const accountKey = key === "EAZYDINER" ? "EAZYDINNER" : key;
  const account = BANK_PAYMENT_ACCOUNTS.find((name) => modeKey(name) === accountKey);
  if (!account) throw new Error(`Unmapped server payment mode: ${source}`);
  return { mop: `BANK TRANSFER / ${account}`, mode: "CARD" };
}

function createBooking(ctx: AppContext, entry: Entry, entryId: string) {
  const id = prefix + entryId;
  const existing = ctx.db.prepare("SELECT reservation_no FROM bookings WHERE id = ?").get(id) as Booking | undefined;
  if (existing) return `POS-${existing.reservation_no}`;

  const cardNo = String(entry.save_booking?.OtherRefrence || entry.card_no || entry.erp_reference || "")
    .replace(/\s+/g, "").replace(/^\d{4}-\d{2}-\d{2}-/, "").padStart(4, "0");
  if (!/^\d{4}$/.test(cardNo) || cardNo === "0000") throw new Error("Invalid payment card number");
  const guestName = String(entry.save_booking?.GuestName || entry.customer_name || "").trim();
  const { mop, mode } = paymentMode(entry);
  const card = cards.findCardByScan(ctx, cardNo) ?? cards.issueCard(ctx, {
    cardNumber: cardNo,
    cardTypeCode: "REGULAR",
    customer: { name: guestName || "Guest", mobile: `card-${cardNo}` },
  });
  cards.assertUsable(card);
  const now = new Date();
  const fee = cards.cardRechargeFee(ctx, card.id, now);
  const gross = entry.amount == null ? undefined : money(entry.amount);
  const amount = gross == null ? creditAmount(entry, fee, false) : gross - fee;
  if (amount < 0 || (gross ?? amount) <= 0) throw new Error("Payment does not cover the recharge fee");
  cards.expireOvernightBalance(ctx, card.id, now);
  const row = ctx.db.prepare("SELECT COALESCE(MAX(reservation_no), 429) + 1 AS number FROM bookings")
    .get() as { number: number };
  ctx.db.prepare(
    "INSERT INTO bookings (id, reservation_no, guest_name, card_no, advance, mop, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, row.number, guestName, cardNo, amount, mop, now.toISOString());
  cards.writeLedger(ctx, {
    cardId: card.id, type: "RECHARGE", direction: "CREDIT", paidAmount: amount, bonusAmount: 0,
    paymentMode: mode, referenceNumber: mop.split(" / ")[1] ?? entryId,
    reason: "Server payment", idempotencyKey: `adv:${id}`,
  });
  audit(ctx, "ERP_PAYMENT_SYNC", "booking", id, "Server payment", null, { amount, mop });
  return `POS-${row.number}`;
}

function updateCardBalance(ctx: AppContext, cardReference: string | number, amount: number, entryId: string, entry: Entry) {
  const reference = String(cardReference).trim();
  const cardNo = reference.replace(/^\d{4}-\d{2}-\d{2}-/, "").padStart(4, "0");
  const card = cards.findCardByScan(ctx, reference) ?? cards.findCardByScan(ctx, cardNo);
  if (!card) throw new Error("Server payment card not found");
  cards.assertUsable(card);

  const coverKey = `cover:${entryId}`;
  const cover = ctx.db.prepare("SELECT id, card_id FROM card_ledger WHERE idempotency_key = ?")
    .get(coverKey) as { id: string; card_id: string } | undefined;
  if (cover && cover.card_id !== card.id) throw new Error("Server cover charge belongs to a different card");

  if (amount === 0 && cover) {
    ctx.db.prepare("DELETE FROM sync_queue WHERE entity_type = 'card_ledger' AND entity_id = ?").run(cover.id);
    ctx.db.prepare("DELETE FROM card_ledger WHERE id = ?").run(cover.id);
  }
  if (amount > 0) cards.expireOvernightBalance(ctx, card.id);

  const fee = cards.CARD_RECHARGE_FEE;
  const needsCover = amount > 0 && !cover;
  const netAmount = Math.max(0, amount - fee);
  const targetPaid = netAmount + (needsCover ? fee : 0);
  const balance = cards.balancesFromLedger(ctx, card.id);
  const paidDelta = targetPaid - balance.paid;
  const bonusDelta = -balance.bonus;
  for (const [direction, sign] of [["CREDIT", 1], ["DEBIT", -1]] as const) {
    const paidAmount = Math.max(0, paidDelta * sign);
    const bonusAmount = Math.max(0, bonusDelta * sign);
    if (!paidAmount && !bonusAmount) continue;
    cards.writeLedger(ctx, {
      cardId: card.id, type: "ADJUSTMENT", direction, paidAmount, bonusAmount,
      referenceNumber: entryId, reason: "Server card balance update", idempotencyKey: idempotencyKey("erp-balance"),
    });
  }
  if (needsCover) {
    cards.writeLedger(ctx, {
      cardId: card.id, type: "ADJUSTMENT", direction: "DEBIT", paidAmount: fee, bonusAmount: 0,
      referenceNumber: entryId, reason: "Server card cover charge", idempotencyKey: coverKey,
    });
  } else if (!paidDelta && !bonusDelta) {
    ctx.db.prepare("UPDATE member_cards SET paid_balance = ?, bonus_balance = 0 WHERE id = ?")
      .run(targetPaid, card.id);
  }

  syncBookingAdvance(ctx, card, entryId, entry, amount, netAmount);
}

function syncBookingAdvance(
  ctx: AppContext, card: cards.CardRow, entryId: string, entry: Entry,
  amount: number, netAmount: number,
) {
  const reference = String(entry.erp_booking_no ?? entry.booking_no ?? "").trim();
  const reservation = /^POS-(\d+)$/.exec(reference);
  const bookings = ctx.db.prepare(
    `SELECT b.id, b.reservation_no, b.advance, b.mop, b.created_at
     FROM bookings b JOIN card_ledger l ON l.idempotency_key = 'adv:' || b.id
     WHERE l.card_id = ? AND b.id LIKE 'erp-sync:%'
       AND (b.reservation_no = ? OR (? = '' AND (b.id = ? OR b.created_at >= ?)))
     ORDER BY (b.id = ?) DESC
     LIMIT 2`,
  ).all(card.id, reservation ? Number(reservation[1]) : null, reference, prefix + entryId,
    businessDayStart().toISOString(), prefix + entryId) as Booking[];
  const booking = bookings[0];
  if (!booking) return;
  if (!reference && booking.id !== prefix + entryId && bookings.length > 1) return;
  if (suppliedPaymentMode(entry)) {
    const updatedMode = paymentMode(entry);
    if (updatedMode.mop !== booking.mop) {
      updateBookingPaymentMode(ctx, booking, updatedMode);
      audit(ctx, "ERP_PAYMENT_UPDATE", "booking", booking.id, "Server payment mode corrected",
        { amount: booking.advance, mop: booking.mop }, { amount: booking.advance, mop: updatedMode.mop });
      booking.mop = updatedMode.mop;
    }
  }
  if (booking.advance === netAmount) return;

  let reason = "Server card balance cleared";
  if (amount > 0 && booking.advance !== 0) {
    if (!reference && booking.id !== prefix + entryId) return;
    reason = "Server card advance corrected";
  } else if (amount > 0) {
    const lastUpdate = ctx.db.prepare(
      `SELECT reason FROM audit_log WHERE entity_type = 'booking' AND entity_id = ?
       AND action = 'ERP_PAYMENT_UPDATE' AND reason <> 'Server payment mode corrected'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(booking.id) as { reason: string } | undefined;
    if (lastUpdate?.reason !== "Server card balance cleared") return;
    reason = "Server card advance restored";
  }
  ctx.db.prepare("UPDATE bookings SET advance = ? WHERE id = ?").run(netAmount, booking.id);
  audit(ctx, "ERP_PAYMENT_UPDATE", "booking", booking.id, reason,
    { amount: booking.advance, mop: booking.mop }, { amount: netAmount, mop: booking.mop });
}

function updateBookingPaymentMode(ctx: AppContext, booking: Booking, payment: ReturnType<typeof paymentMode>) {
  ctx.db.prepare("UPDATE bookings SET mop = ? WHERE id = ?").run(payment.mop, booking.id);
  ctx.db.prepare(
    `UPDATE card_ledger SET payment_mode = ?, reference_number = ?
     WHERE idempotency_key = ? OR (related_ledger_id = (
       SELECT id FROM card_ledger WHERE idempotency_key = ?
     ) AND reason = 'Server payment correction')`,
  ).run(payment.mode, payment.mop.split(" / ")[1] ?? booking.id.slice(prefix.length),
    `adv:${booking.id}`, `adv:${booking.id}`);
}

function updateBooking(ctx: AppContext, entry: Entry) {
  const match = /^POS-(\d+)$/.exec(String(entry.erp_booking_no ?? entry.booking_no ?? "").trim());
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error("Payment was not booked by this POS");
  const booking = ctx.db.prepare("SELECT * FROM bookings WHERE reservation_no = ? AND id LIKE 'erp-sync:%'")
    .get(Number(match[1])) as Booking | undefined;
  if (!booking) throw new Error("Server payment booking not found");
  const suppliedAmount = entry.local_erp_amount ?? entry.amount ?? entry.save_booking?.NetAmount ?? entry.save_booking?.AdvanceAmount;
  const amount = suppliedAmount == null ? booking.advance : creditAmount(entry, 0, true);
  const { mop, mode } = paymentMode(entry, booking.mop);
  const delta = amount - booking.advance;
  if (!delta && mop === booking.mop) return;

  const credit = ctx.db.prepare("SELECT id, card_id FROM card_ledger WHERE idempotency_key = ?")
    .get(`adv:${booking.id}`) as { id: string; card_id: string } | undefined;
  if (!credit) throw new Error("Original card credit not found");
  if (delta) {
    if (booking.created_at < businessDayStart().toISOString()) {
      throw new Error("Amount correction requires reconciliation after business-day close");
    }
    cards.assertUsable(cards.getCard(ctx, credit.card_id));
    cards.expireOvernightBalance(ctx, credit.card_id);
    cards.writeLedger(ctx, {
      cardId: credit.card_id, type: "ADJUSTMENT", direction: delta > 0 ? "CREDIT" : "DEBIT",
      paidAmount: Math.abs(delta), bonusAmount: 0, paymentMode: mode, relatedLedgerId: credit.id,
      reason: "Server payment correction", idempotencyKey: idempotencyKey("erp-edit"),
    });
  }
  if (mop !== booking.mop) updateBookingPaymentMode(ctx, booking, { mop, mode });
  if (delta) ctx.db.prepare("UPDATE bookings SET advance = ? WHERE id = ?").run(amount, booking.id);
  audit(ctx, "ERP_PAYMENT_UPDATE", "booking", booking.id, "Server payment correction",
    { amount: booking.advance, mop: booking.mop }, { amount, mop });
}

type Config = {
  cloud_api_base: string;
  api_key: string;
  poll_interval_seconds?: number;
  batch_size?: number;
  fetch_timeout_ms?: number;
  pos_staff_username?: string;
  pos_terminal_name?: string;
};

export function startErpPaymentSync(ctx: Omit<AppContext, "actor">, configPath: string) {
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8")) as Config;
  const endpoint = new URL(cfg.cloud_api_base);
  if (endpoint.protocol !== "https:" || !cfg.api_key?.trim()) {
    throw new Error("ERP sync requires an HTTPS cloud URL and API key");
  }
  const staff = ctx.db.prepare(
    "SELECT id, name, role FROM staff WHERE username = ? AND active = 1 AND role IN ('OWNER', 'MANAGER', 'CASHIER')",
  ).get(cfg.pos_staff_username ?? "cashier") as { id: string; name: string; role: Actor["role"] } | undefined;
  const terminal = ctx.db.prepare("SELECT id, name FROM terminals WHERE name = ? ORDER BY id LIMIT 1")
    .get(cfg.pos_terminal_name ?? "POS-01") as { id: string; name: string } | undefined;
  if (!staff || !terminal) throw new Error("ERP sync staff username or terminal name is missing from the POS");
  const paymentCtx: AppContext = {
    ...ctx,
    actor: { staffId: staff.id, staffName: staff.name, role: staff.role, terminalId: terminal.id, terminalName: terminal.name },
  };

  const interval = (cfg.poll_interval_seconds ?? 10) * 1000;
  const timeout = cfg.fetch_timeout_ms ?? 15_000;
  const batch = cfg.batch_size ?? 25;
  if (![interval, timeout, batch].every((value) => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647)) {
    throw new Error("Invalid ERP sync polling settings");
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      await syncErpPayments(paymentCtx, endpoint, cfg.api_key, batch, timeout);
    } catch (error) {
      console.error("ERP payment sync:", error instanceof Error ? error.message : "Polling failed");
    } finally {
      if (!stopped) timer = setTimeout(() => void run(), interval).unref();
    }
  };
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export async function syncErpPayments(ctx: AppContext, endpoint: URL, key: string, batch: number, timeout: number) {
  async function request(route: string, body?: object, optional = false): Promise<Entry[]> {
    const url = new URL(endpoint);
    url.searchParams.set("route", route);
    const headers = new Headers({ Accept: "application/json", "X-ERP-SYNC-KEY": key });
    if (route === "erp-sync-pending" || route === "erp-sync-ack") url.searchParams.set("key", key);
    if (body) headers.set("Content-Type", "application/json");
    if (!body) url.searchParams.set("limit", String(batch));
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
      redirect: "error",
    });
    if (optional && response.status === 404) return [];
    if (!response.ok) throw new Error(`${route} failed (HTTP ${response.status})`);
    const data = await response.json() as { ok?: boolean; entries?: Entry[] };
    if (!data?.ok || (data.entries !== undefined && !Array.isArray(data.entries))) {
      throw new Error(`${route} returned an invalid response`);
    }
    return data.entries ?? [];
  }

  for (const updating of [false, true]) {
    const pending = updating ? "erp-sync-updates-pending" : "erp-sync-pending";
    const ack = updating ? "erp-sync-update-ack" : "erp-sync-ack";
    for (const entry of await request(pending, undefined, updating)) {
      const id = entry?.id;
      if ((typeof id !== "string" && typeof id !== "number") || !String(id).trim()) {
        console.error("ERP payment sync: Missing entry ID");
        continue;
      }

      let bookingNo: string | undefined;
      try {
        bookingNo = ctx.db.transaction(() => {
          if (updating) {
            const cardReference = entry.card_no ?? entry.save_booking?.OtherRefrence ?? entry.erp_reference;
            const bookingReference = entry.erp_booking_no ?? entry.booking_no;
            const isBookingModeUpdate = /^POS-\d+$/.test(String(bookingReference ?? "").trim()) &&
              suppliedPaymentMode(entry);
            if (cardReference != null && entry.amount != null && !isBookingModeUpdate) {
              updateCardBalance(ctx, cardReference, money(entry.amount), String(id).trim(), entry);
            } else {
              updateBooking(ctx, entry);
            }
            return undefined;
          }
          return createBooking(ctx, entry, String(id).trim());
        }).immediate();
      } catch (error) {
        const message = error instanceof Error ? error.message : "Local payment sync failed";
        console.error("ERP payment sync rejected entry", id, message);
        await request(ack, { id, success: false, error: message }).catch(() => {
          console.error("ERP payment sync could not report failure for entry", id);
        });
        continue;
      }
      await request(ack, { id, success: true, ...(bookingNo ? { booking_no: bookingNo } : {}) }).catch(() => {
        console.error("ERP payment sync could not acknowledge committed entry", id);
      });
    }
  }
}
