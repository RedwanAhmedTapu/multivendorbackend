// tests/campaign-checkout-quote.test.ts
//
// DB-free tests for campaign price precedence inside buildCheckoutQuote:
//   - APPROVED registration in a live window prices below the selling price
//   - admin programme priority breaks ties between competing registrations
//   - committedStock - soldQuantity must cover the whole line, else the
//     registration is skipped (oversell prevention at quote level)
//   - campaign price never raises the price; hash stays deterministic
//
// Run: npx tsx --test tests/campaign-checkout-quote.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import courierService from "../src/services/courier.service.ts";
import { buildCheckoutQuote } from "../src/services/order.service.ts";

type Row = Record<string, any>;

const VARIANT = {
  id: "VAR1",
  price: 100,
  specialPrice: null,
  taxRate: 0,
  avgCost: 40,
  product: {
    id: "PROD1",
    vendorId: "V1",
    warranty: { packageWeightValue: 1, packageWeightUnit: "KG" },
    vendor: { storeName: "Test Store" },
  },
};

function reg(over: Row = {}): Row {
  return {
    id: "REG1",
    variantId: "VAR1",
    campaignPrice: 80,
    committedStock: 10,
    soldQuantity: 0,
    campaign: { priority: 0 },
    ...over,
  };
}

/** Minimal `db` for buildCheckoutQuote: variants, registrations, stock, warehouses. */
function quoteDb(opts: { regs?: Row[]; quantity?: number; sellable?: number } = {}) {
  const regs = opts.regs ?? [];
  const quantity = opts.quantity ?? 1;
  const sellable = opts.sellable ?? 50;
  return {
    productVariant: { findMany: async () => [VARIANT] },
    campaignRegistration: {
      findMany: async ({ where }: Row) => {
        const ids: string[] = where?.variantId?.in ?? [];
        const status = where?.status;
        return regs.filter((r) => ids.includes(r.variantId) && (!status || r.status === undefined || r.status === status));
      },
    },
    warehouseStock: {
      findMany: async () => [
        {
          id: "WS1", warehouseId: "WH1", rackId: null, rowNumber: null, shelfNumber: null,
          quantity: sellable, reservedQty: 0, damagedQty: 0,
          warehouse: { id: "WH1", isDefault: true },
        },
      ],
    },
    vendorWarehouse: {
      findMany: async () => [{ id: "WH1", locationId: "LOC1", name: "Main", location: { name: "Dhaka" } }],
    },
  };
}

const QUOTE_INPUT = {
  userAddressId: "ADDR1",
  userLocationId: "LOC-CUST",
  lines: [{ cartItemId: "CI1", variantId: "VAR1", quantity: 1, cartPrice: 100 }],
};

async function withCourier<T>(fn: () => Promise<T>): Promise<T> {
  const orig = (courierService as any).getLowestDeliveryQuote;
  (courierService as any).getLowestDeliveryQuote = async () => ({
    charge: 60, courierProviderId: "CP1", courierName: "Pathao",
  });
  try {
    return await fn();
  } finally {
    (courierService as any).getLowestDeliveryQuote = orig;
  }
}

test("campaign price applies below selling price and is flagged CAMPAIGN", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(quoteDb({ regs: [reg()] }) as any, QUOTE_INPUT);
    const line = quote.lines[0];
    assert.equal(line.price, 80);
    assert.equal(line.priceSource, "CAMPAIGN");
    assert.equal(line.listPrice, 100);
    assert.equal(line.campaignRegistrationId, "REG1");
    assert.equal(line.lineTotal, 80);
  });
});

test("no registration → regular selling price, no campaign fields", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(quoteDb({ regs: [] }) as any, QUOTE_INPUT);
    const line = quote.lines[0];
    assert.equal(line.price, 100);
    assert.equal(line.priceSource, undefined);
    assert.equal(line.campaignRegistrationId, undefined);
  });
});

test("campaign price at/above selling price is never applied", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(quoteDb({ regs: [reg({ campaignPrice: 100 }), reg({ id: "REG2", campaignPrice: 120 })] }) as any, QUOTE_INPUT);
    // REG1 price == selling → skipped; REG2 higher → skipped.
    assert.equal(quote.lines[0].price, 100);
    assert.equal(quote.lines[0].priceSource, undefined);
  });
});

test("higher-priority programme wins over a cheaper lower-priority one", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(
      quoteDb({
        regs: [
          reg({ id: "REG-LOW", campaignPrice: 70, campaign: { priority: 1 } }),
          reg({ id: "REG-HIGH", campaignPrice: 90, campaign: { priority: 5 } }),
        ],
      }) as any,
      QUOTE_INPUT,
    );
    assert.equal(quote.lines[0].price, 90, "priority decides which programme prices the line");
    assert.equal(quote.lines[0].campaignRegistrationId, "REG-HIGH");
  });
});

test("same priority → lowest campaign price wins", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(
      quoteDb({
        regs: [
          reg({ id: "REG-A", campaignPrice: 90, campaign: { priority: 2 } }),
          reg({ id: "REG-B", campaignPrice: 75, campaign: { priority: 2 } }),
        ],
      }) as any,
      QUOTE_INPUT,
    );
    assert.equal(quote.lines[0].price, 75);
    assert.equal(quote.lines[0].campaignRegistrationId, "REG-B");
  });
});

test("registration without enough remaining committed stock is skipped", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(
      quoteDb({
        regs: [reg({ committedStock: 5, soldQuantity: 4 })], // remaining 1
      }) as any,
      { ...QUOTE_INPUT, lines: [{ ...QUOTE_INPUT.lines[0], quantity: 2 }] },
    );
    assert.equal(quote.lines[0].price, 100, "qty 2 > remaining 1 → campaign not applied");
    assert.equal(quote.lines[0].priceSource, undefined);
  });
});

test("remaining stock exactly covering the line still applies", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(
      quoteDb({
        regs: [reg({ committedStock: 5, soldQuantity: 3 })], // remaining 2
      }) as any,
      { ...QUOTE_INPUT, lines: [{ ...QUOTE_INPUT.lines[0], quantity: 2 }] },
    );
    assert.equal(quote.lines[0].price, 80);
    assert.equal(quote.lines[0].campaignRegistrationId, "REG1");
  });
});

test("fully sold-out registration is skipped", async () => {
  await withCourier(async () => {
    const { quote } = await buildCheckoutQuote(
      quoteDb({ regs: [reg({ committedStock: 5, soldQuantity: 5 })] }) as any,
      QUOTE_INPUT,
    );
    assert.equal(quote.lines[0].price, 100);
  });
});

test("quoteHash is deterministic for identical inputs", async () => {
  await withCourier(async () => {
    const db = quoteDb({ regs: [reg()] });
    const a = await buildCheckoutQuote(db as any, QUOTE_INPUT);
    const b = await buildCheckoutQuote(db as any, QUOTE_INPUT);
    assert.equal(a.quote.quoteHash, b.quote.quoteHash);
  });
});

test("vendor specialPrice is the baseline the campaign must beat", async () => {
  await withCourier(async () => {
    const variant = { ...VARIANT, specialPrice: 90 };
    const db = {
      ...quoteDb({ regs: [reg({ campaignPrice: 95 })] }),
      productVariant: { findMany: async () => [variant] },
    };
    const { quote } = await buildCheckoutQuote(db as any, QUOTE_INPUT);
    // selling = 90 (special); campaign 95 > 90 → not applied.
    assert.equal(quote.lines[0].price, 90);
    assert.equal(quote.lines[0].priceSource, undefined);
  });
});
