import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.js";
import {
  assessIslandShipping,
  ISLAND_SURCHARGE_CAP,
  readIslandSurcharge,
} from "../../public/lib/margin.js";
import { buildRegistrationQueue } from "../../src/trending.js";
import { analyzeProductUrl } from "../../src/urlAnalyzer.js";
import { checkMonitoredProducts } from "../../src/monitor.js";
import { buildWingBulkCsv } from "../../public/lib/wingExport.js";
import { clearMemoryRegisterQueue } from "../../src/registerQueue.js";

const post = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/* ── 1. 제주·도서 추가 배송비 상한 가드 ──────────────────────────────── */

test("제주·도서 추가 배송비: 미확인은 pending, 상한 초과는 review, 도서 적자는 block", () => {
  const unknown = assessIslandShipping({ jejuExtra: null, islandExtra: null, netProfit: 5000 });
  assert.equal(unknown.verdict, "unknown");
  assert.equal(unknown.pending, true);
  assert.equal(unknown.ok, true);

  const within = assessIslandShipping({ jejuExtra: 3000, islandExtra: 5000, netProfit: 8000 });
  assert.equal(within.verdict, "ok");
  assert.equal(within.surcharge, 5000);
  assert.equal(within.netProfitAfterSurcharge, 3000);
  assert.equal(within.ok, true);

  const overCap = assessIslandShipping({ jejuExtra: 8000, islandExtra: null, netProfit: 20000 });
  assert.equal(overCap.verdict, "review");
  assert.equal(overCap.overCap, true);
  assert.equal(overCap.ok, false);

  const loss = assessIslandShipping({ jejuExtra: 5000, netProfit: 3000 });
  assert.equal(loss.verdict, "block");
  assert.equal(loss.lossOnIsland, true);
  assert.equal(loss.netProfitAfterSurcharge, -2000);

  const noMarket = assessIslandShipping({ islandExtra: 3000, netProfit: null });
  assert.equal(noMarket.verdict, "review");
  assert.equal(ISLAND_SURCHARGE_CAP, 5000);
  assert.deepEqual(readIslandSurcharge({ delivery: { jejuExtra: 3000, islandExtra: 5000 } }), {
    jejuExtra: 3000,
    islandExtra: 5000,
  });
  assert.equal(readIslandSurcharge({}), null);
});

const queueProduct = (overrides = {}) => ({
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

test("자동 등록 큐: 제주·도서 추가비가 순마진을 넘으면 block, 상한 초과는 review, 미확인은 ready 유지", () => {
  const queue = buildRegistrationQueue(
    [
      queueProduct({ id: "unknown", sku: "unknown" }),
      queueProduct({ id: "loss", sku: "loss", jejuExtra: 5000 }),
      queueProduct({ id: "overcap", sku: "overcap", islandExtra: 8000 }),
      queueProduct({ id: "ok", sku: "ok", jejuExtra: 3000 }),
    ],
    {
      limit: "5",
      registeredToday: "0",
      marketPrices: JSON.stringify({ loss: 24000, overcap: 30000, ok: 30000 }),
    },
  );
  const byId = (id) => queue.candidates.find((item) => item.id === id);
  const check = (item) => item.checks.find((entry) => entry.key === "island_shipping");

  assert.equal(byId("unknown").verdict, "ready");
  assert.equal(check(byId("unknown")).pending, true);
  assert.match(check(byId("unknown")).note, /제주·도서 추가 배송비 미확인/);

  assert.equal(byId("loss").verdict, "block");
  assert.equal(byId("loss").island.lossOnIsland, true);
  assert.ok(byId("loss").reasons.some((reason) => reason.includes("도서산간 주문마다 역마진")));

  assert.equal(byId("overcap").verdict, "review");
  assert.equal(check(byId("overcap")).ok, false);

  assert.equal(byId("ok").verdict, "ready");
  assert.equal(check(byId("ok")).ok, true);

  assert.equal(queue.islandBlockedCount, 1);
  assert.equal(queue.islandReviewCount, 1);
  assert.ok(queue.rules.some((rule) => rule.includes("제주·도서 추가 배송비 상한")));
});

/* ── 2. URL 분석: 옵션 공급가 null/공백 → 0원 원가 버그 ──────────────── */

test("옵션 공급가가 null·공백이면 0원이 아니라 기본 공급가로 계산한다", async () => {
  const html = `<meta property="og:title" content="수납 트레이" /><meta property="product:price:amount" content="8000" />`;
  const fetcher = async () => new Response(html, { status: 200 });
  const result = await analyzeProductUrl(
    {},
    {
      url: "https://shop.example.com/tray",
      shippingFee: 3000,
      options: [
        { name: "블랙", wholesalePrice: null },
        { name: "화이트", wholesalePrice: "" },
        { name: "그레이", wholesalePrice: 0 },
        { name: "민트", wholesalePrice: 9000 },
      ],
    },
    { fetcher },
  );
  const [black, white, gray, mint] = result.product.options;
  assert.equal(black.wholesalePrice, 8000);
  assert.equal(white.wholesalePrice, 8000);
  assert.equal(gray.wholesalePrice, 8000);
  assert.equal(mint.wholesalePrice, 9000);
  assert.ok(black.salePrice > 8000, "옵션 판매가가 5,100원 같은 헐값이면 안 된다");
  assert.equal(black.inStock, null, "재고 미확인 옵션을 판매중(true)으로 단정하지 않는다");
});

/* ── 3. URL 분석: 도매꾹·도매매 상세 API 경로 복구 + 제주·도서 반영 ── */

const domeDetailBody = () =>
  JSON.stringify({
    domeggook: {
      basis: { no: 7385374, status: "판매중", title: "수납장" },
      price: { dome: "30200", supply: "30200" },
      qty: { inventory: "30", domeMoq: "1", supplyUnit: "1" },
      deli: {
        method: "택배",
        pay: "선결제",
        dome: { fee: "3000" },
        supply: { fee: "3000" },
        feeExtra: { jeju: "3000", islands: "6000" },
      },
      category: { current: { name: "수납장", code: "01_16_08_00_00" } },
      thumb: { original: "https://cdn1.domeggook.com/x.jpg" },
      return: { deliAmt: 3500 },
    },
  });

test("도매꾹/도매매 상세 API 응답(평탄한 4.6 구조)을 URL 분석이 실제로 읽는다", async () => {
  const fetcher = async () => new Response(domeDetailBody(), { status: 200 });
  const dome = await analyzeProductUrl(
    { DOMEGGOOK_API_KEY: "key" },
    { url: "https://domeggook.com/7385374" },
    { fetcher },
  );
  assert.equal(dome.extractionMethod, "domeggook_api");
  assert.equal(dome.product.name, "수납장");
  assert.equal(dome.product.wholesalePrice, 30200);
  assert.equal(dome.product.shippingFee, 3000);
  assert.equal(dome.product.minOrder, 1);
  assert.equal(dome.product.stock, 30);
  assert.equal(dome.product.inStock, true);
  assert.equal(dome.product.jejuExtra, 3000);
  assert.equal(dome.product.islandExtra, 6000);
  assert.equal(dome.island.verdict, "review");
  assert.ok(dome.analysis.checks.some((c) => c.key === "island_shipping"));

  const domemae = await analyzeProductUrl(
    { DOMEGGOOK_API_KEY: "key" },
    { url: "https://domeme.domeggook.com/s/7385374" },
    { fetcher },
  );
  assert.equal(domemae.sourceId, "domemae");
  assert.equal(domemae.extractionMethod, "domeggook_api");
  assert.equal(domemae.product.wholesalePrice, 30200);
});

/* ── 4. WING CSV: 가공 기본값(999개·3,000원·1.15배 기준가) 제거 ──────── */

test("WING CSV는 미확인 재고·배송비·반품비와 가공 할인율기준가를 만들지 않는다", () => {
  const csv = buildWingBulkCsv([
    {
      name: "수납정리함",
      salePrice: 20000,
      wholesalePrice: 12000,
      options: [
        { name: "기본", wholesalePrice: 12000, salePrice: 20000 },
        { name: "대형", wholesalePrice: 15000 },
      ],
    },
  ]);
  const lines = csv.slice(1).split("\r\n");
  const header = lines[0].split(",");
  const col = (name) => header.indexOf(name);
  const basic = lines[1].split(",");
  const large = lines[2].split(",");
  // 미확인 값은 비워 둔다(999·3,000·5,000·2일로 만들지 않는다)
  assert.equal(basic[col("재고수량")], "");
  assert.equal(basic[col("배송비")], "");
  assert.equal(basic[col("반품배송비")], "");
  assert.equal(basic[col("출고소요일")], "");
  // 할인율기준가: 입력이 없으면 빈 값
  assert.equal(basic[col("할인율기준가")], "");
  // 옵션 공급가가 기본 상품보다 비싸고 옵션 판매가가 없으면 기본 판매가를 그대로 쓰지 않는다
  assert.equal(large[col("판매가")], "");
  assert.equal(large[col("옵션명")], "대형");

  // 입력값은 그대로 보존한다
  const withValues = buildWingBulkCsv([
    { name: "텀블러", salePrice: 19000, originalPrice: 25000, shippingFee: 0, returnCharge: 10000, stock: 40, outboundShippingTimeDay: 1 },
  ]);
  const row = withValues.slice(1).split("\r\n")[1].split(",");
  assert.equal(row[col("할인율기준가")], "25000");
  assert.equal(row[col("재고수량")], "40");
  assert.equal(row[col("배송비")], "0");
  assert.equal(row[col("반품배송비")], "10000");
});

/* ── 5. 모니터링: 상태 우선순위·배송비 인상·미확인 처리 ──────────────── */

const domesinItem = (overrides = {}) => ({
  icode: "TS15123796",
  iname: "문콕방지 문손잡이 보호커버",
  cid: "1886",
  pa: "32050200",
  delivery_type: "0",
  delivery_amount: "3000",
  r_delivery_amount: "3000",
  delivery_qty: "0",
  keyword: "문콕방지",
  price: "180",
  status: "0",
  tax: "0",
  isreturn: "1",
  is_overseas: "0",
  img: ["https://img.domesin.com/a.jpg"],
  select_option: "",
  ...overrides,
});
const domesinFetcher = (raw) => async () =>
  new Response(JSON.stringify({ code: "0000", items: [raw] }), { status: 200 });

test("모니터링: 품절이 역마진으로 덮어써지지 않고, 배송비 인상·미확인을 잡는다", async () => {
  const env = { DOMESIN_API_KEY: "k" };
  // 품절 + 역마진 동시 → 품절(out_of_stock)이 우선
  const soldOut = await checkMonitoredProducts(
    env,
    [
      {
        id: "t1",
        name: "보호커버",
        url: "https://www.domesin.com/shop.html?p=view.html&icode=TS15123796",
        wholesalePrice: 180,
        shippingFee: 3000,
        salePrice: 1000,
      },
    ],
    { fetcher: domesinFetcher(domesinItem({ status: "1" })) },
  );
  assert.equal(soldOut.results[0].status, "out_of_stock");
  assert.ok(soldOut.results[0].alerts.some((a) => a.includes("품절")));
  assert.ok(soldOut.results[0].alerts.some((a) => a.includes("역마진")));

  // 배송비 인상 감지
  const shipUp = await checkMonitoredProducts(
    env,
    [
      {
        id: "t2",
        name: "보호커버",
        url: "https://www.domesin.com/shop.html?p=view.html&icode=TS15123796",
        wholesalePrice: 180,
        shippingFee: 3000,
        salePrice: 50000,
      },
    ],
    { fetcher: domesinFetcher(domesinItem({ delivery_amount: "6000" })) },
  );
  assert.equal(shipUp.results[0].currentShippingFee, 6000);
  assert.equal(shipUp.results[0].status, "price_up");
  assert.ok(shipUp.results[0].alerts.some((a) => a.includes("공급사 배송비")));

  // 배송비 미확인 → 순마진을 계산하지 않고 알린다
  const shipUnknown = await checkMonitoredProducts(
    env,
    [
      {
        id: "t3",
        name: "보호커버",
        url: "https://www.domesin.com/shop.html?p=view.html&icode=TS15123796",
        wholesalePrice: 180,
        shippingFee: null,
        salePrice: 50000,
      },
    ],
    { fetcher: domesinFetcher(domesinItem({ delivery_type: "2", delivery_amount: "0" })) },
  );
  assert.equal(shipUnknown.results[0].currentNetProfit, null);
  assert.ok(shipUnknown.results[0].alerts.some((a) => a.includes("배송비가 미확인")));
});

/* ── 6. 등록 대기열: 키워드 차단·소량 재고 보류·최소주문 보류·역마진 저장 차단 ── */

const queueBase = (overrides = {}) => ({
  source: "domemae",
  itemNo: "68052934",
  title: "수납바구니 패브릭 뚜껑형 빨래정리함",
  wholesalePrice: 2070,
  shippingFee: 3000,
  minOrder: 1,
  stock: 1800,
  sourceUrl: "https://domeme.domeggook.com/s/68052934",
  ...overrides,
});
const call = (path, init) => worker.fetch(new Request("https://app.example" + path, init), {});

test("등록 대기열: 지재권·금지어 제목 차단, 소량 재고·2개 이상 MOQ 보류, 역마진 판매가 차단", async () => {
  clearMemoryRegisterQueue();

  const blocked = await call(
    "/api/register-queue",
    post(queueBase({ itemNo: "B1", title: "나이키 스타일 운동화" })),
  );
  assert.equal(blocked.status, 400);
  assert.equal((await blocked.json()).code, "BLOCKED_KEYWORD");

  const lowStock = await call(
    "/api/register-queue",
    post(queueBase({ itemNo: "L1", stock: 10 })),
  );
  assert.equal(lowStock.status, 201);
  const lowItem = (await lowStock.json()).item;
  assert.equal(lowItem.status, "hold");
  assert.ok(lowItem.warnings.includes("소량 재고(10개)"));

  const moq = await call(
    "/api/register-queue",
    post(queueBase({ itemNo: "M1", minOrder: 3 })),
  );
  const moqItem = (await moq.json()).item;
  assert.equal(moqItem.status, "hold");
  assert.ok(moqItem.warnings.includes("최소주문 3개(1개 주문 불가)"));

  // 권장 판매가가 원가·수수료 아래(역마진)면 담지 않는다
  const loss = await call(
    "/api/register-queue",
    post(queueBase({ itemNo: "X1", recommendedPrice: 5000 })),
  );
  assert.equal(loss.status, 400);
  assert.equal((await loss.json()).code, "LOSS_BLOCKED");

  // KC 검토 키워드가 제목에 있으면 hold + 경고
  const review = await call(
    "/api/register-queue",
    post(queueBase({ itemNo: "K1", title: "전기 온열 찜질기" })),
  );
  const reviewItem = (await review.json()).item;
  assert.equal(reviewItem.status, "hold");
  assert.ok(reviewItem.warnings.includes("KC 인증 확인 필요"));

  // PATCH 로 권장 판매가를 역마진으로 바꾸는 것도 막는다
  const created = (await (await call("/api/register-queue", post(queueBase({ itemNo: "P1" })))).json()).item;
  const patch = await call(
    `/api/register-queue/${created.id}`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recommendedPrice: 4000 }) },
  );
  assert.equal(patch.status, 400);
  assert.equal((await patch.json()).code, "LOSS_BLOCKED");
  clearMemoryRegisterQueue();
});

/* ── 7. 프롬프트 가드 + 카피 엔진 API ────────────────────────────────── */

test("템플릿 SEO 는 공급사 설명의 허위·과장 문구를 소구점으로 복사하지 않는다", async () => {
  const response = await call(
    "/api/generate-seo",
    post({
      name: "수납함",
      description: "완벽 방수 100% 보장, 부작용 없음",
      category: "생활·수납",
    }),
  );
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.mode, "template");
  assert.equal(data.result.productName, "수납함");
  const joined = data.result.sellingPoints.join(" ");
  assert.ok(!joined.includes("완벽"));
  assert.ok(!joined.includes("100%"));
  assert.equal(data.result.claims.decision, "pass");
  assert.deepEqual(data.result.claims.flaggedSource, ["description"]);
});

test("POST /api/copy/verify 와 /api/copy/persuasive 가 동작한다", async () => {
  const verify = await call(
    "/api/copy/verify",
    post({
      productName: "완벽 방수 텀블러",
      sellingPoints: ["무료배송", "KC 인증"],
      detailHtml: "<div>원산지 대한민국 · 제조자 A · A/S 010 · 배송 · 반품</div>",
    }),
  );
  assert.equal(verify.status, 200);
  const v = await verify.json();
  assert.equal(v.ok, true);
  assert.equal(v.decision, "block");
  assert.ok(v.violations.some((x) => x.ruleId === "ABSOLUTE_GUARANTEE"));

  const persuasive = await call(
    "/api/copy/persuasive",
    post({
      productName: "ABS 싱크대 수납정리대",
      audience: "home",
      facts: {
        material: "ABS 수지",
        origin: "대한민국",
        manufacturer: "(주)한빛",
        contact: "아모가 010-2846-8906",
        shipping: { fee: 3000, leadTime: "익영업일 출고", returnNote: "7일 이내" },
      },
    }),
  );
  assert.equal(persuasive.status, 200);
  const p = await persuasive.json();
  assert.equal(p.ok, true);
  assert.ok(p.detailHtml.includes("ABS 수지"));
  assert.equal(p.verification.decision, "pass");
  assert.ok(p.rulesVersion);

  const missingName = await call("/api/copy/persuasive", post({ facts: {} }));
  assert.equal(missingName.status, 400);
});
