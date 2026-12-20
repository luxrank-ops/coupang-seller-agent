import test from "node:test";
import assert from "node:assert/strict";
import {
  BLOCK_WORDS,
  HIGHTICKET_MIN_NET_MARGIN,
  HIGHTICKET_PRICE_CAP,
  HIGHTICKET_RETURN_COST,
  REVIEW_WORDS,
  STANDARD_PRICE_CAP,
  assessHighticketTrack,
  buildRegistrationQueue,
} from "../../src/trending.js";

const make = (overrides = {}) => ({
  id: "p",
  name: "수납정리함 대형",
  sourceId: "domeggook",
  sourceName: "도매꾹",
  sku: "p",
  wholesalePrice: 150000,
  shippingFee: 0,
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

test("하이티켓 트랙 상수와 차단 목록(58종·31종)은 축소되지 않는다", () => {
  assert.equal(STANDARD_PRICE_CAP, 100000);
  assert.equal(HIGHTICKET_PRICE_CAP, 250000);
  assert.equal(HIGHTICKET_RETURN_COST, 20000);
  assert.equal(HIGHTICKET_MIN_NET_MARGIN, 20000);
  assert.equal(BLOCK_WORDS.length, 58);
  assert.equal(REVIEW_WORDS.length, 31);
  for (const word of ["나이키", "이미테이션", "성인용품", "화장품"])
    assert.ok(BLOCK_WORDS.includes(word), word);
  for (const word of ["유아", "전기", "의료", "1위보장"])
    assert.ok(REVIEW_WORDS.includes(word), word);
});

test("assessHighticketTrack 경계: 반품비 반영 순마진 2만 원 이상만 통과한다", () => {
  const at = assessHighticketTrack(150000, { netProfit: 40000 });
  assert.equal(at.inRange, true);
  assert.equal(at.netProfitAfterReturn, 20000);
  assert.equal(at.passed, true);

  const below = assessHighticketTrack(150000, { netProfit: 39999 });
  assert.equal(below.netProfitAfterReturn, 19999);
  assert.equal(below.passed, false);
  assert.match(below.note, /미충족/);

  // 공급가 구간 경계
  assert.equal(assessHighticketTrack(100000, { netProfit: 90000 }).passed, false);
  assert.equal(assessHighticketTrack(100001, { netProfit: 90000 }).inRange, true);
  assert.equal(assessHighticketTrack(250000, { netProfit: 90000 }).passed, true);
  const over = assessHighticketTrack(250001, { netProfit: 90000 });
  assert.equal(over.overCap, true);
  assert.equal(over.passed, false);
  assert.match(over.note, /상한/);

  // 최저가 미확인·공급가 미확인
  assert.equal(assessHighticketTrack(150000, null).passed, false);
  assert.equal(assessHighticketTrack(150000, null).netProfitAfterReturn, null);
  assert.equal(assessHighticketTrack(null, null).passed, false);
  assert.equal(assessHighticketTrack(null, null).note, "공급가 미확인");
});

test("일반 트랙(공급가 10만 원 이하)은 기존 규칙 그대로 ready", () => {
  const queue = runQueue([make({ id: "std", wholesalePrice: 100000 })]);
  const item = candidate(queue, "std");
  assert.equal(item.verdict, "ready");
  assert.equal(item.track, "standard");
  assert.equal(item.highticket.passed, false);
  assert.equal(check(item, "price_cap").ok, true);
  assert.match(check(item, "price_cap").note, /일반 트랙/);
});

test("하이티켓 트랙: 공급가 100,001~250,000원 + 반품비 반영 순마진 2만 원 이상이면 ready", () => {
  // 판매가 213,010원(최저가 213,110원 - 100원) − 수수료 23,005원 − 원가 100,001원 = 90,004원
  // 왕복 반품비 20,000원 반영 순마진 70,004원 ≥ 20,000원
  const queue = runQueue(
    [make({ id: "low", wholesalePrice: 100001, sku: "low" })],
    { low: 213110 },
  );
  const item = candidate(queue, "low");
  assert.equal(item.verdict, "ready");
  assert.equal(item.track, "highticket");
  assert.equal(item.highticket.passed, true);
  assert.equal(item.highticket.netProfitAfterReturn, 70004);
  assert.equal(check(item, "price_cap").ok, true);
  assert.match(check(item, "price_cap").note, /하이티켓 트랙 통과/);
  assert.equal(queue.highticketCount, 1);
  assert.equal(queue.highticketReadyCount, 1);
  assert.deepEqual(queue.highticketRules, {
    standardPriceCap: 100000,
    priceCap: 250000,
    returnCost: 20000,
    minNetMargin: 20000,
  });
  assert.ok(queue.rules.some((rule) => rule.includes("하이티켓 트랙")));
});

test("하이티켓 트랙 상한: 공급가 250,000원은 ready, 250,001원은 기존처럼 review", () => {
  const queue = runQueue(
    [
      make({ id: "edge", wholesalePrice: 250000, sku: "edge" }),
      make({ id: "over", wholesalePrice: 250001, sku: "over" }),
    ],
    { edge: 400000, over: 400000 },
  );
  const edge = candidate(queue, "edge");
  assert.equal(edge.verdict, "ready");
  assert.equal(edge.track, "highticket");
  assert.equal(edge.highticket.netProfitAfterReturn, 86711);

  const over = candidate(queue, "over");
  assert.equal(over.verdict, "review");
  assert.equal(over.track, "standard");
  assert.equal(over.highticket.overCap, true);
  assert.equal(check(over, "price_cap").ok, false);
  assert.match(check(over, "price_cap").note, /상한.*초과/);
  assert.ok(over.reasons.some((reason) => reason.includes("하이티켓 트랙 상한")));
});

test("하이티켓 마진 경계: 반품비 반영 순마진 20,000원(통과) vs 19,996원(미충족)", () => {
  // 최저가 213,110원 → 판매가 213,010원 − 수수료 23,005원 − 원가 150,000원 = 40,005원 → 반품비 차감 후 20,005원
  // 최저가 213,100원 → 판매가 213,000원 − 수수료 23,004원 − 원가 150,000원 = 39,996원 → 반품비 차감 후 19,996원
  const queue = runQueue(
    [
      make({ id: "pass", sku: "pass" }),
      make({ id: "fail", sku: "fail" }),
    ],
    { pass: 213110, fail: 213100 },
  );
  const pass = candidate(queue, "pass");
  assert.equal(pass.verdict, "ready");
  assert.equal(pass.track, "highticket");
  assert.equal(pass.highticket.netProfitAfterReturn, 20005);
  assert.equal(check(pass, "price_cap").ok, true);

  const fail = candidate(queue, "fail");
  assert.equal(fail.verdict, "review");
  assert.equal(fail.track, "standard");
  assert.equal(fail.highticket.passed, false);
  assert.equal(fail.highticket.netProfitAfterReturn, 19996);
  assert.equal(check(fail, "price_cap").ok, false);
  assert.match(check(fail, "price_cap").note, /미충족.*19,996원/);
  assert.equal(queue.highticketCount, 1);
  assert.equal(queue.highticketReadyCount, 1);
});

test("하이티켓 트랙도 최저가 미확인이면 순마진을 확인할 수 없어 review", () => {
  const queue = runQueue([make({ id: "nomarket", wholesalePrice: 150000 })]);
  const item = candidate(queue, "nomarket");
  assert.equal(item.verdict, "review");
  assert.equal(item.track, "standard");
  assert.equal(item.highticket.eligible, true);
  assert.equal(item.highticket.passed, false);
  assert.equal(check(item, "price_cap").ok, false);
  assert.match(check(item, "price_cap").note, /최저가를 입력/);
});

test("하이티켓 트랙도 MOQ>1·실재고 미확인이면 review", () => {
  const queue = runQueue(
    [
      make({ id: "moq", sku: "moq", minOrder: 2 }),
      make({ id: "stock", sku: "stock", inStock: null }),
      make({ id: "nostock", sku: "nostock", inStock: false }),
    ],
    { moq: 213110, stock: 213110, nostock: 213110 },
  );
  const moq = candidate(queue, "moq");
  assert.equal(moq.verdict, "review");
  assert.equal(moq.track, "standard");
  assert.equal(check(moq, "moq").ok, false);
  assert.equal(check(moq, "price_cap").ok, true);

  assert.equal(candidate(queue, "stock").verdict, "review");
  assert.equal(candidate(queue, "stock").track, "standard");
  assert.equal(candidate(queue, "nostock").verdict, "review");
  assert.equal(check(candidate(queue, "nostock"), "stock").ok, false);
  assert.equal(queue.highticketCount, 0);
});

test("하이티켓 트랙도 지재권·금지어는 block, KC 검토 키워드는 review", () => {
  const queue = runQueue(
    [
      make({ id: "brand", sku: "brand", name: "나이키 골프 가방" }),
      make({ id: "banned", sku: "banned", name: "주방 칼날 교체 세트" }),
      make({ id: "kc", sku: "kc", name: "충전식 전동 공구함" }),
    ],
    { brand: 213110, banned: 213110, kc: 213110 },
  );
  const brand = candidate(queue, "brand");
  assert.equal(brand.verdict, "block");
  assert.equal(brand.track, "standard");
  assert.deepEqual(brand.blockWords, ["나이키"]);

  const banned = candidate(queue, "banned");
  assert.equal(banned.verdict, "block");
  assert.ok(banned.blockWords.includes("칼날"));

  const kc = candidate(queue, "kc");
  assert.equal(kc.verdict, "review");
  assert.equal(kc.track, "standard");
  assert.equal(check(kc, "kc").ok, false);
  assert.ok(kc.reviewWords.includes("충전"));
  assert.equal(check(kc, "price_cap").ok, true);
  assert.equal(queue.highticketCount, 0);
});
