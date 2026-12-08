import { afterEach, expect, it, vi } from "vitest";
import { syncErpPayments } from "../src/server/services/erpPaymentSync.js";
import { balancesFromLedger, issueCard, writeLedger } from "../src/server/services/cardService.js";
import { cardSettlementReport, gstTaxSummary } from "../src/server/services/reportService.js";
import { createTestApp, provisionTestCard } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

it("sets card 5001 from pending rupee amounts and clears a cover charge on zero", async () => {
  const { db, ctx } = createTestApp();
  const local = ctx();
  const card = issueCard(local, {
    cardNumber: "5001", cardTypeCode: "REGULAR",
    customer: { name: "Cardholder", mobile: "card-5001" }, openingBalance: 2_000,
  });
  writeLedger(local, {
    cardId: card.id, type: "ADJUSTMENT", direction: "CREDIT",
    paidAmount: 0, bonusAmount: 3_000, idempotencyKey: "opening-bonus",
  });
  let entries: object[] = [];
  let payments: object[] = [];
  const acks: object[] = [];
  const sync = () => syncErpPayments(local, new URL("https://erp.invalid/api"), "mock", 25, 500);
  const cached = () => db.prepare("SELECT paid_balance, bonus_balance FROM member_cards WHERE id = ?").get(card.id);
  const covers = () => db.prepare(
    "SELECT idempotency_key, type, direction, paid_amount FROM card_ledger WHERE idempotency_key LIKE 'cover:%'",
  ).all();
  const request = vi.fn(async (url: URL, options: RequestInit) => {
    switch (url.searchParams.get("route")) {
      case "erp-sync-updates-pending":
        return Response.json({ ok: true, entries });
      case "erp-sync-update-ack":
        acks.push(JSON.parse(String(options.body)));
        return Response.json({ ok: true });
      case "erp-sync-pending":
        return Response.json({ ok: true, entries: payments });
      default:
        return Response.json({ ok: true, entries: [] });
    }
  });
  vi.stubGlobal("fetch", request);

  try {
    await sync();
    expect(cached()).toEqual({ paid_balance: 2_000, bonus_balance: 3_000 });
    expect(acks).toEqual([]);

    payments = [{ id: 50, card_no: 5001, amount: 200, payment_mode: "CASH" }];
    await sync();
    payments = [];
    const advance = () => db.prepare("SELECT advance FROM bookings WHERE id = 'erp-sync:50'").pluck().get();
    expect(advance()).toBe(10_000);

    entries = [{ id: 51, card_no: 5001, amount: "150.00", local_erp_amount: 200 }];
    await sync();
    await sync();
    expect(cached()).toEqual({ paid_balance: 5_000, bonus_balance: 0 });
    expect(balancesFromLedger(local, card.id).usable).toBe(5_000);
    expect(advance()).toBe(10_000);
    expect(covers()).toEqual([
      { idempotency_key: "cover:51", type: "ADJUSTMENT", direction: "DEBIT", paid_amount: 10_000 },
    ]);

    writeLedger(local, {
      cardId: card.id, type: "ADJUSTMENT", direction: "CREDIT",
      paidAmount: 0, bonusAmount: 500, idempotencyKey: "extra-bonus",
    });
    entries = [{ id: 51, card_no: "5001", amount: 0, local_erp_amount: 200 }];
    await sync();
    entries = [{ id: 52, card_no: "5001", amount: "0.00" }];
    await sync();
    expect(cached()).toEqual({ paid_balance: 0, bonus_balance: 0 });
    expect(balancesFromLedger(local, card.id)).toEqual({ paid: 0, bonus: 0, usable: 0 });
    expect(covers()).toEqual([]);
    expect(advance()).toBe(0);
    expect(acks).toEqual([51, 51, 51, 52].map((id) => ({ id, success: true })));
    expect(gstTaxSummary(local).particulars.find((row) => row.label === "Advance :CASH")).toBeUndefined();

    entries = [{ id: 50, card_no: "5001", amount: 200 }];
    await sync();
    await sync();
    expect(cached()).toEqual({ paid_balance: 10_000, bonus_balance: 0 });
    expect(advance()).toBe(10_000);
    expect(gstTaxSummary(local).particulars.find((row) => row.label === "Advance :CASH")?.amount).toBe(10_000);
    expect(covers()).toEqual([
      { idempotency_key: "cover:50", type: "ADJUSTMENT", direction: "DEBIT", paid_amount: 10_000 },
    ]);
    entries = [{ id: 50, card_no: "5001", amount: 175 }];
    await sync();
    expect(advance()).toBe(7_500);
    expect(gstTaxSummary(local).particulars.find((row) => row.label === "Advance :CASH")?.amount).toBe(7_500);
    expect(cardSettlementReport(local, undefined, undefined, "5001").rows[0]).toMatchObject({
      amount_paid: 7_500, card_balance: 7_500, current_balance: 7_500,
    });
    for (const [url, options] of request.mock.calls) {
      expect(new Headers(options.headers).get("X-ERP-SYNC-KEY")).toBe("mock");
      expect(url.pathname).toBe("/api");
    }
  } finally {
    db.close();
  }
});

it("credits cloud payments once across lost acknowledgements and applies corrections atomically", async () => {
  const { db, ctx } = createTestApp();
  const acknowledgements: Record<string, unknown>[] = [];
  let updates: object[] = [];
  let failedAck = false;
  vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
    switch (url.searchParams.get("route")) {
      case "erp-sync-pending":
        return Response.json({
          ok: true,
          entries: [
            { id: 1, card_no: "2026-11-24-42", amount: "1,000.00", local_erp_amount: "900.00", payment_mode: "PAYTM" },
            { id: 2, card_no: 42, amount: 100, local_erp_amount: 0, payment_mode: "HO CASH" },
            { id: 3, card_no: "invalid", amount: 500 },
          ],
        });
      case "erp-sync-updates-pending":
        return Response.json({ ok: true, entries: updates });
      default: {
        const body = JSON.parse(String(options.body));
        acknowledgements.push(body);
        if (body.id === 1 && !failedAck) {
          failedAck = true;
          return new Response(null, { status: 503 });
        }
        return Response.json({ ok: true });
      }
    }
  });
  const sync = () => syncErpPayments(ctx(), new URL("https://erp.invalid/api"), "mock", 25, 500);
  const balance = () => db.prepare("SELECT paid_balance FROM member_cards WHERE card_number = '0042'").pluck().get();

  try {
    await sync();
    const bookingNo = acknowledgements.find(({ id }) => id === 1)!.booking_no;
    expect(balance()).toBe(100_000);
    expect(db.prepare("SELECT mop FROM bookings WHERE id = 'erp-sync:1'").pluck().get())
      .toBe("BANK TRANSFER / PAYTM");
    expect(acknowledgements).toContainEqual(expect.objectContaining({ id: 3, success: false }));

    updates = [{ id: 4, erp_booking_no: bookingNo, local_erp_amount: 800, payment_mode: "HDFC" }];
    await sync();
    await sync();
    expect(balance()).toBe(90_000);
    expect(acknowledgements.filter(({ id }) => id === 1)).toEqual([
      { id: 1, success: true, booking_no: bookingNo },
      { id: 1, success: true, booking_no: bookingNo },
      { id: 1, success: true, booking_no: bookingNo },
    ]);
    expect(db.prepare("SELECT advance, mop FROM bookings ORDER BY reservation_no").all()).toEqual([
      { advance: 80_000, mop: "BANK TRANSFER / HDFC" },
      { advance: 10_000, mop: "HO CASH" },
    ]);
    expect(db.prepare("SELECT type, direction, paid_amount FROM card_ledger ORDER BY rowid").all()).toEqual([
      { type: "RECHARGE", direction: "CREDIT", paid_amount: 90_000 },
      { type: "RECHARGE", direction: "CREDIT", paid_amount: 10_000 },
      { type: "ADJUSTMENT", direction: "DEBIT", paid_amount: 10_000 },
    ]);

    updates = [{ id: 5, erp_booking_no: bookingNo, card_no: "0042", amount: 900, payment_mode: "HO CASH" }];
    await sync();
    await sync();
    expect(balance()).toBe(90_000);
    expect(db.prepare("SELECT advance, mop FROM bookings WHERE id = 'erp-sync:1'").get())
      .toEqual({ advance: 80_000, mop: "HO CASH" });
    expect(db.prepare("SELECT payment_mode, reference_number FROM card_ledger WHERE idempotency_key = ?")
      .get("adv:erp-sync:1")).toEqual({ payment_mode: "HO CASH", reference_number: "1" });
    expect(db.prepare("SELECT COUNT(*) FROM card_ledger").pluck().get()).toBe(3);
  } finally {
    db.close();
  }
});

it("uses POS account names for live aliases and rejects an unmapped mode", async () => {
  const { db, ctx } = createTestApp();
  const acknowledgements: Array<{ id: number; success: boolean }> = [];
  provisionTestCard(ctx(), "0042");
  const modes = ["BOOKMYSHOW", "EAZYDINER", "SWIGGY", "MOBIKWIK", "HO_CASH", "HOOP", "UNKNOWN"];
  vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
    if (url.searchParams.get("route") === "erp-sync-pending") {
      return Response.json({
        ok: true,
        entries: modes.map((payment_mode, id) => ({
          id, payment_mode, card_no: "0042", amount: 500,
          save_booking: { PaymentMode: payment_mode === "MOBIKWIK" ? "CASH" : payment_mode },
        })),
      });
    }
    if (options.body) acknowledgements.push(JSON.parse(String(options.body)));
    return Response.json({ ok: true });
  });
  try {
    await syncErpPayments(ctx(), new URL("https://erp.invalid/api"), "mock", 25, 500);
    expect(db.prepare("SELECT mop FROM bookings ORDER BY reservation_no").pluck().all()).toEqual([
      "BANK TRANSFER / BOOK MY SHOW", "BANK TRANSFER / EAZYDINNER", "BANK TRANSFER / SWIGGY",
      "BANK TRANSFER / MOBIKWIK", "HO CASH", "BANK TRANSFER / HOOP",
    ]);
    expect(acknowledgements.at(-1)).toMatchObject({ id: 6, success: false });
  } finally {
    db.close();
  }
});
