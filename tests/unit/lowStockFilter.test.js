import test from "node:test";
import assert from "node:assert/strict";
import {
  BLOCK_WORDS,
  HIGHTICKET_MIN_NET_MARGIN,
  HIGHTICKET_PRICE_CAP,
  HIGHTICKET_RETURN_COST,
  LOW_STOCK_THRESHOLD,
  REVIEW_WORDS,
  STANDARD_PRICE_CAP,
  buildRegistrationQueue,
  getStockQuantity,
} from "../../src/trending.js";

const make = (overrides = {}) => ({
  id: "p",
  name: "수납정리함 대형",
  sourceId: "domeggook",
  sourceName: "도매꾹",
  sku: "p",
  wholesalePrice: 15000,
  shippingFee: 3000,
  minOrder: 1,
  inStock: true,
  rank: 1,
  ...overrides,
});

const runQueue = (products, marketPrices, options = {}) =>
  buildRegistrationQueue(products, {
    limit: "5",
    registeredToday: "0",
    ...(marketPrices ? { marketPrices } : {}),
    ...options,
  });

const candidate = (queue, id) => queue.candidates.find((item) => item.id === id);
const check = (item, key) => item.checks.find((entry) => entry.key === key);

test("소량 재고 기준 15개와 기존 4대 방어선 상수는 유지된다", () => {
  assert.equal(LOW_STOCK_THRESHOLD, 15);
  assert.equal(BLOCK_WORDS.length, 58);
  assert.equal(REVIEW_WORDS.length, 31);
  assert.equal(STANDARD_PRICE_CAP, 100000);
  assert.equal(HIGHTICKET_PRICE_CAP, 250000);
  assert.equal(HIGHTICKET_RETURN_COST, 20000);
  assert.equal(HIGHTICKET_MIN_NET_MARGIN, 20000);
});

test("재고 14개는 review로 보류하고 15개는 ready로 통과한다", () => {
  const queue = runQueue([
    make({ id: "s14", sku: "s14", stock: 14 }),
    make({ id: "s15", sku: "s15", stock: 15 }),
  ]);
  const s14 = candidate(queue, "s14");
  assert.equal(s14.verdict, "review");
  assert.equal(s14.stockQuantity, 14);
  assert.equal(s14.lowStock, true);
  assert.equal(check(s14, "stock").ok, true);
  assert.equal(check(s14, "stock_level").ok, false);
  assert.match(check(s14, "stock_level").note, /소량 재고 품절 위험: 재고 15개 미만/);
  assert.ok(s14.reasons.some((reason) => reason.includes("소량 재고 품절 위험: 재고 15개 미만")));

  const s15 = candidate(queue, "s15");
  assert.equal(s15.verdict, "ready");
  assert.equal(s15.stockQuantity, 15);
  assert.equal(s15.lowStock, false);
  assert.equal(check(s15, "stock_level").ok, true);
  assert.equal(queue.lowStockCount, 1);
  assert.ok(queue.rules.some((rule) => rule.includes("소량 재고 사전 차단")));
});

test("inventory·qty·quantity 등 재고 별칭과 숫자 문자열도 같은 기준을 적용한다", () => {
  const queue = runQueue([
    make({ id: "inv", sku: "inv", inventory: 14 }),
    make({ id: "qty", sku: "qty", qty: 1 }),
    make({ id: "quantity", sku: "quantity", quantity: "10" }),
    make({ id: "stockQty15", sku: "stockQty15", stockQty: "15" }),
    make({ id: "stockQuantity20", sku: "stockQuantity20", stockQuantity: 20 }),
  ]);
  assert.equal(candidate(queue, "inv").verdict, "review");
  assert.equal(candidate(queue, "qty").verdict, "review");
  assert.equal(candidate(queue, "quantity").verdict, "review");
  assert.equal(candidate(queue, "stockQty15").verdict, "ready");
  assert.equal(candidate(queue, "stockQuantity20").verdict, "ready");
  assert.equal(queue.lowStockCount, 3);

  assert.equal(getStockQuantity({ inventory: 14, stock: 99 }), 14);
  assert.equal(getStockQuantity({ stock: null, qty: "7" }), 7);
  assert.equal(getStockQuantity({ stock: null }), null);
  assert.equal(getStockQuantity({ stock: "품절" }), 0);
  assert.equal(getStockQuantity({ stock: "unknown" }), null);
});

test("재고 0·품절은 기존 review 규칙을 유지하고 지재권 차단은 block 그대로다", () => {
  const queue = runQueue([
    make({ id: "zero", sku: "zero", stock: 0 }),
    make({ id: "soldout", sku: "soldout", inStock: false, stock: 100 }),
    make({ id: "brand", sku: "brand", name: "나이키 수납함", stock: 0 }),
  ]);
  const zero = candidate(queue, "zero");
  assert.equal(zero.verdict, "review");
  assert.equal(zero.lowStock, false);
  assert.equal(check(zero, "stock").ok, false);
  assert.equal(check(zero, "stock_level").ok, false);
  assert.match(check(zero, "stock").note, /재고 0개\(품절\)/);

  const soldout = candidate(queue, "soldout");
  assert.equal(soldout.verdict, "review");
  assert.equal(check(soldout, "stock").ok, false);
  assert.equal(check(soldout, "stock_level").ok, true);

  const brand = candidate(queue, "brand");
  assert.equal(brand.verdict, "block");
  assert.deepEqual(brand.blockWords, ["나이키"]);
});

test("재고 미확인 상품은 기존 실재고 확인 기준과 충돌하지 않는다", () => {
  const queue = runQueue([
    make({ id: "unknownReady", sku: "unknownReady", stock: null }),
    make({ id: "unknownInStock", sku: "unknownInStock", stock: "unknown" }),
    make({ id: "unverified", sku: "unverified", inStock: null, stock: null }),
  ]);
  const unknownReady = candidate(queue, "unknownReady");
  assert.equal(unknownReady.verdict, "ready");
  assert.equal(unknownReady.stockQuantity, null);
  assert.equal(unknownReady.lowStock, false);
  assert.equal(check(unknownReady, "stock_level").ok, true);
  assert.match(check(unknownReady, "stock_level").note, /재고 수량 미확인/);

  assert.equal(candidate(queue, "unknownInStock").verdict, "ready");

  const unverified = candidate(queue, "unverified");
  assert.equal(unverified.verdict, "review");
  assert.equal(check(unverified, "stock").ok, false);
  assert.equal(check(unverified, "stock_level").ok, true);
  assert.equal(queue.lowStockCount, 0);
});

test("하이티켓 트랙도 재고 14개면 review, 15개면 하이티켓 ready다", () => {
  const queue = runQueue(
    [
      make({ id: "ht14", sku: "ht14", wholesalePrice: 150000, shippingFee: 0, stock: 14 }),
      make({ id: "ht15", sku: "ht15", wholesalePrice: 150000, shippingFee: 0, stock: 15 }),
    ],
    { ht14: 213110, ht15: 213110 },
  );
  const ht14 = candidate(queue, "ht14");
  assert.equal(ht14.verdict, "review");
  assert.equal(ht14.track, "standard");
  assert.equal(ht14.highticket.passed, true);
  assert.equal(check(ht14, "stock_level").ok, false);
  assert.match(check(ht14, "stock_level").note, /소량 재고 품절 위험: 재고 15개 미만/);

  const ht15 = candidate(queue, "ht15");
  assert.equal(ht15.verdict, "ready");
  assert.equal(ht15.track, "highticket");
  assert.equal(ht15.highticket.passed, true);
  assert.equal(queue.highticketReadyCount, 1);
});
