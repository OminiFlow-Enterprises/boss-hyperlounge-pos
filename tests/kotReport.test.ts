import { expect, it } from "vitest";
import { addItem, createOrder, sendKot } from "../src/server/services/orderService.js";
import { kotReport } from "../src/server/services/reportService.js";
import { getTableByCode, openTable } from "../src/server/services/tableService.js";
import { createTestApp } from "./helpers.js";

it("attributes each KOT on the same order to the operator who sent it", async () => {
  const { ctx, seeded } = createTestApp();
  const cashier = ctx("cashier");
  const owner = ctx("owner");
  const table = getTableByCode(cashier, "01");
  openTable(cashier, { tableId: table.id });
  const order = createOrder(cashier, table.id) as { id: string };
  const item = { orderId: order.id, productId: seeded.products["FOOD-PZ"], qty: 1 };

  addItem(cashier, item);
  const [first] = await sendKot(cashier, order.id, { queuePrinting: true });
  addItem(owner, item);
  const [second] = await sendKot(owner, order.id, { queuePrinting: true });

  const { rows } = kotReport(owner, "2000-01-01", "2100-01-01");
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.id === first.id)).toMatchObject({
    operator_name: cashier.actor.staffName,
    user_id: "cashier",
  });
  expect(rows.find((row) => row.id === second.id)).toMatchObject({
    operator_name: owner.actor.staffName,
    user_id: "owner",
    steward: cashier.actor.staffName,
  });
});
