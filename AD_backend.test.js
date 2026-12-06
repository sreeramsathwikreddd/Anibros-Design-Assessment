"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  PLANS,
  DEMO,
  parseRange,
  sellerVisibleFilter,
  shapeProduct,
  orderStatusFromItems,
  fulfilmentPct,
  publicUser,
  planOf,
  validEmail,
  fillSeries,
  dayBuckets,
} = require("./AD_backend");

test("demo accounts cover all required roles", () => {
  assert.equal(DEMO.customer.email, "customer@anibros.demo");
  assert.equal(DEMO.seller.email, "seller@anibros.demo");
  assert.equal(DEMO.admin.email, "admin@anibros.demo");
  assert.equal(DEMO.sellerHeld.status, undefined); // status is applied during seed
  assert.ok(DEMO.sellerFree.email.includes("seller-free"));
});

test("plans enforce real limits", () => {
  assert.equal(PLANS.FREE.maxProducts, 6);
  assert.equal(PLANS.GROWTH.maxProducts, 40);
  assert.ok(PLANS.GROWTH.maxProducts > PLANS.FREE.maxProducts);
  assert.ok(PLANS.GROWTH.analyticsDays > PLANS.FREE.analyticsDays);
  assert.equal(PLANS.FREE.canCompareTrends, false);
  assert.equal(PLANS.GROWTH.canCompareTrends, true);
});

test("parseRange clamps to maxDays", () => {
  const { from, to } = parseRange({ from: "2020-01-01", to: "2020-02-01" }, 7);
  const days = (to - from) / 86400000;
  assert.ok(days <= 8); // 7-day window + exclusive end
  assert.ok(days >= 7);
});

test("sellerVisibleFilter hides held seller/products", () => {
  assert.deepEqual(sellerVisibleFilter(), { onHold: false, sellerStatus: "ACTIVE" });
});

test("shapeProduct hides held product from public view", () => {
  const hidden = shapeProduct({ onHold: true, sellerStatus: "ACTIVE", variants: [] });
  assert.equal(hidden, null);
  const heldSeller = shapeProduct({ onHold: false, sellerStatus: "HELD", variants: [] });
  assert.equal(heldSeller, null);
});

test("shapeProduct computes stock and price range", () => {
  const p = {
    _id: "p1",
    name: "X",
    description: "d",
    category: "Home",
    images: [],
    specs: {},
    variants: [
      { _id: "v1", sku: "S1", name: "A", price: 100, stock: 2, attributes: {} },
      { _id: "v2", sku: "S2", name: "B", price: 150, stock: 0, attributes: {} },
    ],
    sellerId: "s1",
    storeId: "st1",
    sellerName: "Store",
    storeName: "Store",
    onHold: false,
    sellerStatus: "ACTIVE",
    active: true,
  };
  const shaped = shapeProduct(p);
  assert.equal(shaped.stock, 2);
  assert.equal(shaped.inStock, true);
  assert.equal(shaped.minPrice, 100);
  assert.equal(shaped.maxPrice, 150);
});

test("order status and fulfilment progress are derived from items", () => {
  assert.equal(orderStatusFromItems([{ fulfilment: "DELIVERED" }, { fulfilment: "DELIVERED" }]), "DELIVERED");
  assert.equal(orderStatusFromItems([{ fulfilment: "SHIPPED" }, { fulfilment: "PACKED" }]), "SHIPPED");
  assert.equal(orderStatusFromItems([{ fulfilment: "CANCELLED" }, { fulfilment: "CANCELLED" }]), "CANCELLED");
  assert.equal(fulfilmentPct([{ fulfilment: "DELIVERED" }, { fulfilment: "DELIVERED" }]), 100);
  assert.equal(fulfilmentPct([{ fulfilment: "PLACED" }, { fulfilment: "PLACED" }]), 0);
});

test("publicUser strips sensitive fields and includes role/plan", () => {
  const u = {
    _id: "u1",
    email: "a@b.com",
    name: "A",
    role: "SELLER",
    status: "ACTIVE",
    holdReason: "",
    phone: "",
    address: "",
    sellerPlan: "GROWTH",
    storeId: "s1",
    createdAt: new Date("2026-01-01"),
    passwordHash: "secret",
  };
  const p = publicUser(u);
  assert.equal(p.passwordHash, undefined);
  assert.equal(p.role, "SELLER");
  assert.equal(p.plan.id, "GROWTH");
  assert.equal(planOf(u).id, "GROWTH");
});

test("validEmail accepts normal emails and rejects bad ones", () => {
  assert.equal(validEmail("ok@example.com"), true);
  assert.equal(validEmail("bad"), false);
  assert.equal(validEmail("bad@"), false);
});

test("fillSeries/dayBuckets produce continuous series", () => {
  const days = dayBuckets(new Date("2026-01-01T00:00:00Z"), new Date("2026-01-04T00:00:00Z"));
  assert.deepEqual(days, ["2026-01-01", "2026-01-02", "2026-01-03"]);
  const series = fillSeries(days, [{ _id: "2026-01-02", value: 5 }]);
  assert.deepEqual(series, [
    { date: "2026-01-01", value: 0 },
    { date: "2026-01-02", value: 5 },
    { date: "2026-01-03", value: 0 },
  ]);
});
