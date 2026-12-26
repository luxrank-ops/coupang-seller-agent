import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.js";
import {
  calculateUnitEconomics,
  feeRateForCategory,
  recommendPrice,
  roundPrice,
  salesNeededForGoal,
  solvePriceForMargin,
  suggestBundles,
} from "../../public/lib/profit.js";
import { checkListingCompliance, lintTitle, sanitizeTitle } from "../../public/lib/compliance.js";
import {
  buildDailyActions,
  rankSuppliers,
  sameProductLikelihood,
  scoreOpportunity,
} from "../../public/lib/opportunity.js";
import { aggregateSettlement, reconcileSettlement } from "../../public/lib/settlement.js";
import { rateLimit, resetRateLimits, safeEqual } from "../../src/auth.js";
import { extractJson, generateListingPack, normalizeListingPack } from "../../src/ai.js";
import { fetchWithSafeRedirects, validateProductUrl } from "../../src/urlAnalyzer.js";
import { clearMemoryRegisterQueue, enqueueRegisterItem, patchRegisterItem } from "../../src/registerQueue.js";
import { pickMonitorTargets, runAutopilot, getDailyActions } from "../../src/autopilot.js";

const call = (path, init, env = {}) =>
  worker.fetch(new Request("https://app.example" + path, init), env);
const post = (body, headers = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => (globalThis.fetch = original) };
}

beforeEach(() => {
  resetRateLimits();
  clearMemoryRegisterQueue();
});

/* ── profit ── */
test("실질 손익: 수수료 부가세·광고비·부가세까지 빼고 손익분기 광고비율을 낸다", () => {
  const e = calculateUnitEconomics({ salePrice: 19900, wholesalePrice: 8000, shippingFee: 3000, coupangFeeRate: 0.076, adRate: 0.1 });
  assert.equal(e.coupangFee, 1664); // 19900*7.6%*1.1
  assert.equal(e.adCost, 1990);
  assert.equal(e.vat, 477); // (19900-11000-1664-1990)/11
  assert.equal(e.netProfit, 4769);
  assert.equal(e.marginRate, 24);
  assert.equal(e.breakEvenAdRate, 36.4);
  assert.equal(calculateUnitEconomics({ salePrice: 0, wholesalePrice: 1 }), null);
  assert.equal(calculateUnitEconomics({ salePrice: 1000 }), null, "공급가 없으면 추정하지 않음");
  const noVat = calculateUnitEconomics({ salePrice: 10000, wholesalePrice: 5000, vatMode: "none", coupangFeeRate: 0.1 });
  assert.equal(noVat.vat, 0);
  assert.equal(noVat.netProfit, 10000 - 1100 - 5000);
});

test("목표 마진 가격·가격 전략·묶음·월 목표", () => {
  const base = { wholesalePrice: 8000, shippingFee: 3000, coupangFeeRate: 0.076, adRate: 0.1 };
  const p = solvePriceForMargin(base, 15);
  assert.ok(calculateUnitEconomics({ ...base, salePrice: p }).marginRate >= 15);
  assert.ok(calculateUnitEconomics({ ...base, salePrice: p - 100 }).marginRate < 15);
  assert.equal(recommendPrice({ ...base, competitorPrice: 21000 }).strategy, "undercut");
  assert.equal(recommendPrice({ ...base, competitorPrice: 16000, minMarginRate: 15 }).strategy, "hold");
  assert.equal(recommendPrice({ ...base, competitorPrice: 9000 }).strategy, "skip");
  const bundles = suggestBundles(base, [1, 2, 3]);
  assert.equal(bundles.length, 3);
  assert.ok(bundles[1].unitPrice < bundles[0].unitPrice, "배송비가 주문당 1회면 묶음 개당가가 낮다");
  assert.deepEqual(salesNeededForGoal(5000, 3000000), { monthly: 600, daily: 20 });
  assert.equal(roundPrice(15420, { charm: true }), 15900);
  assert.equal(feeRateForCategory("식품>건강식품>루테인"), 0.076);
  assert.equal(feeRateForCategory("자동차용품>차량용 방향제"), 0.078);
  assert.equal(feeRateForCategory("가구"), 0.108);
});

/* ── compliance ── */
test("건강기능식품 금지 표현은 차단, 차량용품에는 건기식 규칙을 적용하지 않는다", () => {
  const bad = checkListingCompliance({ title: "밀크씨슬 간 치료 효과 보장 영양제", category: "영양제" });
  assert.equal(bad.health, true);
  assert.equal(bad.blocked, true);
  assert.ok(bad.findings.some((f) => f.id === "disease-cure"));
  const ok = checkListingCompliance({ title: "루테인 지아잔틴 30캡슐 눈 건강에 도움을 줄 수 있음", category: "영양제" });
  assert.equal(ok.blocked, false);
  const car = checkListingCompliance({ title: "차량용 흠집 치료 광택제 500ml", category: "자동차용품" });
  assert.equal(car.health, false);
  assert.equal(car.blocked, false);
  assert.ok(lintTitle("★특가★ 무료배송 방향제!!").length >= 2);
  assert.equal(sanitizeTitle("★특가★ 무료배송 차량 방향제 [1+1]"), "차량 방향제 [1+1]");
});

/* ── opportunity ── */
test("소싱 점수·동일 상품 판정·공급사 순위·오늘 할 일", () => {
  assert.equal(scoreOpportunity({ wholesalePrice: 1000 }), null, "배송비 미확인이면 점수 없음");
  assert.equal(scoreOpportunity({ wholesalePrice: 8000, shippingFee: 3000, marketPrice: 9000 }).score, 0);
  const good = scoreOpportunity({ wholesalePrice: 8000, shippingFee: 3000, trendRank: 3, stock: 300, snsMatched: true });
  assert.ok(good.score >= 65 && good.score <= 100);
  assert.equal(sameProductLikelihood("루테인 30캡슐", "루테인 60캡슐"), 0);
  assert.ok(sameProductLikelihood("루테인 지아잔틴 30캡슐 1박스", "루테인 지아잔틴 30캡슐") > 0.5);
  const ranked = rankSuppliers({ name: "차량용 방향제 200ml", wholesalePrice: 5000, shippingFee: 3000 }, [
    { name: "차량용 방향제 200ml", wholesalePrice: 4000, shippingFee: 3500 },
    { name: "차량용 방향제 200ml", wholesalePrice: 3000, shippingFee: 6000 },
    { name: "차량용 방향제 500ml", wholesalePrice: 1000, shippingFee: 0 },
    { name: "차량용 방향제 200ml", wholesalePrice: 2000, shippingFee: 0, minOrder: 10 },
  ]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].landedCost, 7500);
  assert.equal(ranked[0].savingVsReference, 500);
  const actions = buildDailyActions({
    queue: [{ id: "a", status: "approved", title: "A" }, { id: "b", status: "hold", title: "B", warnings: ["재고 미확인"] }],
    monitor: [{ id: "m", status: "out_of_stock", name: "M" }, { id: "m", status: "out_of_stock", name: "M" }],
  });
  assert.deepEqual(actions.map((a) => a.kind), ["out_of_stock", "register", "review"]);
});

/* ── settlement ── */
test("정산 CSV는 중복 행을 한 번만 세고 원가 없는 상품은 추정하지 않는다", () => {
  const csv = "판매자상품코드,상품명,판매수량,정산금액,반품수량\nA1,루테인,10,150000,0\nA1,루테인,10,150000,0\nB2,방향제,5,40000,1\nC3,기타,2,10000,0\n";
  const agg = aggregateSettlement(csv);
  assert.equal(agg.ok, true);
  const list = reconcileSettlement(agg, { A1: { unitCost: 8000 }, B2: { unitCost: 9000 } });
  const a1 = list.find((s) => s.sku === "A1");
  assert.equal(a1.profit, 70000);
  assert.equal(a1.grade, "A");
  assert.equal(list.find((s) => s.sku === "C3").profit, null);
  assert.equal(aggregateSettlement("x,y\n1,2").ok, false);
});

/* ── auth / rate limit ── */
test("토큰 비교·호출량 제한", async () => {
  assert.equal(await safeEqual("abc", "abc"), true);
  assert.equal(await safeEqual("abc", "abd"), false);
  assert.equal(await safeEqual("", ""), false);
  for (let i = 0; i < 3; i += 1) assert.equal(rateLimit("k", 3, 60000, 1000).ok, true);
  assert.equal(rateLimit("k", 3, 60000, 1000).ok, false);
  assert.equal(rateLimit("k", 3, 60000, 62000).ok, true);
});

test("APP_ADMIN_TOKEN 설정 시 비용 API는 토큰 필요, 실제 등록·브리지는 항상 토큰 필요", async () => {
  const env = { APP_ADMIN_TOKEN: "t0k" };
  const denied = await call("/api/compliance/check", post({ title: "x" }), env);
  assert.equal(denied.status, 200, "규정 검사는 비용이 없어 공개");
  const pack = await call("/api/ai/listing-pack", post({ name: "루테인" }), env);
  assert.equal(pack.status, 401);
  const packOk = await call("/api/ai/listing-pack", post({ name: "루테인" }, { "X-App-Token": "t0k" }), env);
  assert.equal(packOk.status, 200);
  assert.equal((await packOk.json()).mode, "unavailable");
  const bridge = await call("/api/wing-bridge/jobs", { method: "GET" }, {});
  assert.equal(bridge.status, 403, "토큰 미설정이면 브리지는 거부");
  const register = await call("/api/register-product", post({ name: "a", salePrice: 10000 }), {});
  assert.equal(register.status, 403);
  const health = await (await call("/api/health", { method: "GET" }, {})).json();
  assert.equal(health.integrations.auth, "open");
  assert.ok(health.warnings.length >= 1);
});

test("실제 판매가 기준 역마진·공급가 미확인 등록은 쿠팡 호출 없이 차단", async () => {
  const env = { APP_ADMIN_TOKEN: "t", WING_ACCESS_KEY: "a", WING_SECRET_KEY: "b" };
  const h = { "X-App-Token": "t" };
  const stub = stubFetch(async () => {
    throw new Error("호출 금지");
  });
  try {
    const unknown = await call("/api/register-product", post({ name: "a", salePrice: 10000 }, h), env);
    assert.equal((await unknown.json()).code, "MARGIN_UNKNOWN");
    const loss = await call("/api/register-product", post({ name: "a", salePrice: 10000, wholesalePrice: 9000, shippingFee: 0 }, h), env);
    assert.equal(loss.status, 422);
    assert.equal((await loss.json()).code, "LOSS_BLOCKED");
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test("/api/profit/simulate GET·POST", async () => {
  const res = await call("/api/profit/simulate?wholesalePrice=8000&shippingFee=3000&category=영양제&competitorPrice=21000&adRate=0.1", { method: "GET" });
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.input.coupangFeeRate, 0.076);
  assert.equal(data.recommendation.strategy, "undercut");
  assert.ok(data.bundles.length >= 3);
  const posted = await (await call("/api/profit/simulate", post({ wholesalePrice: 8000, shippingFee: 3000, salePrice: 19900, monthlyGoal: 1000000 }))).json();
  assert.ok(posted.economics.netProfit > 0);
  assert.ok(posted.goal.monthly > 0);
});

test("호출량 제한: AI 패키지는 분당 6회", async () => {
  let last;
  for (let i = 0; i < 7; i += 1) last = await call("/api/ai/listing-pack", post({ name: "루테인" }), {});
  assert.equal(last.status, 429);
});

/* ── AI ── */
test("Arena 등록 패키지: JSON 추출·정리·규정 검사 적용", async () => {
  assert.deepEqual(extractJson('설명\n```json\n{"a":1}\n```'), { a: 1 });
  const pack = normalizeListingPack(
    {
      titles: ["★특가★ 밀크씨슬 간 치료 영양제", "밀크씨슬 실리마린 130mg 60정"],
      searchTags: ["밀크씨슬", "밀크씨슬", "간 영양제"],
      sellingPoints: ["실리마린 함유"],
      faq: [{ q: "하루 몇 정?", a: "판매자 확인 필요" }],
    },
    { category: "영양제" },
  );
  assert.equal(pack.titles.length, 2);
  assert.equal(pack.titles[0].blocked, true);
  assert.equal(pack.recommendedTitle, "밀크씨슬 실리마린 130mg 60정");
  assert.deepEqual(pack.searchTags, ["밀크씨슬", "간 영양제"]);

  const stub = stubFetch(async (url, init) => {
    assert.equal(url, "https://api.arena.ai/v1/chat/completions");
    assert.match(init.headers.Authorization, /^Bearer k$/);
    assert.equal(JSON.parse(init.body).model, "claude-opus-5-6");
    return new Response(JSON.stringify({ model: "claude-opus-5-6", usage: { cost: 0.01 }, choices: [{ message: { content: '{"titles":["루테인 지아잔틴 30캡슐"],"searchTags":["루테인"],"sellingPoints":["x"]}' } }] }), { status: 200 });
  });
  try {
    const out = await generateListingPack({ name: "루테인", category: "영양제" }, { ARENA_API_KEY: "k" });
    assert.equal(out.mode, "ai");
    assert.equal(out.provider, "arena");
    assert.equal(out.pack.recommendedTitle, "루테인 지아잔틴 30캡슐");
  } finally {
    stub.restore();
  }
});

test("Arena 실패 시 Gemini로 넘어간다", async () => {
  const stub = stubFetch(async (url) =>
    url.includes("arena")
      ? new Response("busy", { status: 503 })
      : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"titles":["방향제 200ml"]}' }] } }] }), { status: 200 }),
  );
  try {
    const out = await generateListingPack({ name: "방향제" }, { ARENA_API_KEY: "k", GEMINI_API_KEY: "g" });
    assert.equal(out.provider, "gemini");
  } finally {
    stub.restore();
  }
});

/* ── SSRF ── */
test("URL 분석: 숫자 IP·계정 포함 URL 차단, 리다이렉트도 매 단계 재검증", async () => {
  assert.throws(() => validateProductUrl("http://2130706433/"), /내부/);
  assert.throws(() => validateProductUrl("http://0x7f000001/"), /내부/);
  assert.throws(() => validateProductUrl("https://user:pw@domeggook.com/1"), /계정/);
  const fetcher = async (url) =>
    url.includes("domeggook")
      ? new Response("", { status: 302, headers: { Location: "http://127.0.0.1/admin" } })
      : new Response("ok");
  await assert.rejects(() => fetchWithSafeRedirects(fetcher, "https://domeggook.com/1"), /내부/);
  const fine = await fetchWithSafeRedirects(
    async (url) => (url.endsWith("/1") ? new Response("", { status: 301, headers: { Location: "/2" } }) : new Response("done")),
    "https://domeggook.com/1",
  );
  assert.equal(await fine.text(), "done");
});

/* ── autopilot / bridge ── */
async function seed(env, overrides = {}) {
  const res = await enqueueRegisterItem(env, {
    source: "domeggook",
    itemNo: String(Math.floor(Math.random() * 1e9)),
    title: "차량용 방향제 200ml",
    wholesalePrice: 5000,
    shippingFee: 3000,
    stock: 300,
    minOrder: 1,
    sourceUrl: "https://domeggook.com/12345",
    ...overrides,
  });
  return res.item;
}

test("규정 위반 상품명은 대기열에 '보류'로 담긴다", async () => {
  const item = await seed({}, { title: "밀크씨슬 간 치료 영양제 60정", category: "영양제" });
  assert.equal(item.status, "hold");
  assert.ok(item.warnings.some((w) => w.includes("규정 위반")));
});

test("오토파일럿은 등록완료·승인 건부터 점검하고 결과를 '오늘 할 일'에 반영한다", async () => {
  const env = {};
  const a = await seed(env);
  await patchRegisterItem(env, a.id, { status: "approved" });
  const b = await seed(env, { title: "차량용 핸드폰 거치대" });
  const targets = pickMonitorTargets([
    { ...b, status: "queued" },
    { ...a, status: "approved" },
  ]);
  assert.equal(targets[0].id, a.id);
  const stub = stubFetch(async () =>
    new Response("<html><head><meta property=\"og:title\" content=\"x\"></head><body>품절</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  );
  try {
    const result = await runAutopilot(env);
    assert.equal(result.ok, true);
    assert.equal(result.checked, 2);
  } finally {
    stub.restore();
  }
  const daily = await getDailyActions(env);
  assert.equal(daily.ok, true);
  assert.ok(daily.lastAutopilotAt);
  assert.ok(daily.actions.some((x) => x.kind === "register"));
});

test("WING 브리지: 승인 건 목록과 결과 보고(등록완료/보류)", async () => {
  const env = { APP_ADMIN_TOKEN: "t" };
  const h = { "X-App-Token": "t" };
  const a = await seed(env);
  await patchRegisterItem(env, a.id, { status: "approved", recommendedPrice: 19900 });
  const jobs = await (await call("/api/wing-bridge/jobs", { method: "GET", headers: h }, env)).json();
  assert.equal(jobs.count, 1);
  assert.ok(jobs.jobs[0].netProfit > 0);
  const done = await (await call("/api/wing-bridge/report", post({ id: a.id, ok: true, wingProductId: "999" }, h), env)).json();
  assert.equal(done.item.status, "registered");
  assert.equal(done.item.wingProductId, "999");
});
