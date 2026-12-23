import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.js";
import {
  DOMESIN_ENDPOINT,
  domesinItemUrl,
  getDomesinItem,
  getDomesinTrending,
  normalizeDomesinItem,
  parseDomesinOptions,
  probeDomesin,
  resetDomesinCache,
  searchDomesin,
} from "../../src/domesin.js";
import { collectTrending, buildRegistrationQueue } from "../../src/trending.js";
import { analyzeProductUrl, detectSourceFromUrl } from "../../src/urlAnalyzer.js";
import { API_SOURCES, SOURCES, getSource } from "../../public/lib/sources.js";

const env = { DOMESIN_API_KEY: "test-domesin-key" };
const params = (query) => new URLSearchParams(query);
const request = (path, init, cfg) =>
  worker.fetch(new Request("https://app.example" + path, init), cfg || {});

/** 실제 도매의신 item_list 응답(2026-12-23 실측 형태)을 축약한 상품. */
const item = (overrides = {}) => ({
  icode: "TS15123796",
  iname: "문콕방지 문손잡이 보호커버 충돌방지 투명 링",
  iname_del: "",
  cid: "1886",
  pa: "32050200",
  pa_auction: "생활용품>생활안전용품>디지털도어락",
  pa_gmarket: "생활용품>생활안전용품>디지털도어락",
  icountry: "해외|아시아|중국",
  maker: "whynot",
  brand: "",
  model: "",
  tax: "0",
  vender_code: "TV102675",
  delivery_type: "0",
  delivery_amount: "3000",
  r_delivery_amount: "3000",
  delivery_qty: "0",
  keyword: "문콕방지,문손잡이보호커버,수납,문손잡이충격방지",
  price: "180",
  price_basic: "180",
  price_consumer: "1180",
  islimit: "0",
  limit_price: "0",
  content: "<div>상세</div>",
  img: [
    "https://img.domesin.com/data/shop/513/15123796_0jIgG.jpg",
    "https://img.domesin.com/data/shop/513/15123796_akh2L.jpg",
  ],
  select_option: "[색상]\n투명(KD901)==180=0=0=0\n",
  text_option: "",
  notice: "",
  itype: "0",
  status: "0",
  adult: "0",
  reg_datetime: "2026-12-15 23:51:55",
  up_datetime: "2026-12-16 00:00:01",
  isreturn: "1",
  is_overseas: "0",
  cert_type: "0",
  gosi_code: "35",
  item_sale_type: "0",
  ...overrides,
});

const listBody = (items, total = items.length, page = 1) =>
  JSON.stringify({
    code: "0000",
    message: null,
    total_count: total,
    total_page: Math.max(1, Math.ceil(total / 500)),
    current_page: String(page),
    items,
  });

const monthlyBody = (items, total = items.length, page = 1) =>
  JSON.stringify({
    code: "0000",
    message: "SUCCESS",
    total_count: total,
    total_page: Math.max(1, Math.ceil(total / 100)),
    current_page: page,
    rows: "100",
    items,
  });

const infoBody = (raw) =>
  JSON.stringify({ code: "0000", message: "정상적으로 조회 되었습니다", mb_point: 0, items: [raw] });

/**
 * 도매의신 API 호출을 가로채는 fetcher.
 * - item_list.php rows=1 → total_count 안내용
 * - item_list.php page=마지막 페이지 → 최신 상품
 * - item_last_month_hit.php page=N → 월간 인기
 */
function domesinFetcher({ recent = [], recentTotal = 1000, monthly = [], monthlyTotal = 500, detail = null, onCall } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    const parsed = new URL(String(url));
    const form = new URLSearchParams(init?.body || "");
    const file = parsed.pathname.split("/").pop();
    calls.push({ file, url: parsed.toString(), form });
    if (onCall) onCall(file, form, parsed);
    if (file === "item_list.php") {
      if (form.get("rows") === "1")
        return new Response(listBody(recent.slice(0, 1), recentTotal, 1), { status: 200 });
      // 최신 상품은 마지막 페이지부터 넘어온다(실제 API는 등록일 오름차순).
      if (form.get("page") === String(Math.max(1, Math.ceil(recentTotal / 500))))
        return new Response(listBody(recent.slice(-1), recentTotal, Number(form.get("page"))), { status: 200 });
      return new Response(listBody(recent, recentTotal, Number(form.get("page"))), { status: 200 });
    }
    if (file === "item_last_month_hit.php") {
      const page = Number(form.get("page") || "1");
      return new Response(
        monthlyBody(page === 1 ? monthly : [], monthlyTotal, page),
        { status: 200 },
      );
    }
    if (file === "item_info.php") {
      return new Response(detail ? infoBody(detail) : JSON.stringify({ code: "0015", message: "존재하지 않는 상품코드입니다" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetcher, calls };
}

function stubGlobalFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => handler(String(url), init);
  return {
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("도매의신 검색은 최근 2일 최신 500건과 월간인기 500건을 캐시해 키워드로 필터링한다", async () => {
  resetDomesinCache();
  const hitItem = item({
    icode: "TS14656965",
    iname: "이동형소변기 휴대용 자바라타입 접이식 소변통 캠핑 낚시 차량 수납주머니",
    delivery_type: "3",
    delivery_amount: "3000",
    delivery_qty: "30",
    keyword: "휴대용소변기,간이변기",
  });
  const hitOther = item({
    icode: "TS14269499",
    iname: "예쁜 심플 무지 넥워머 목도리",
    delivery_type: "1",
    delivery_amount: "0",
    keyword: "넥워머",
  });
  const recentNew = item({
    icode: "TS15131357",
    iname: "세모네모 스티커이야기-곤충이야기",
    keyword: "스티커,문구",
  });
  const recentOld = item({
    icode: "TS15113898",
    iname: "수납 정리함 대용량",
    delivery_type: "2",
    delivery_amount: "0",
    keyword: "수납정리함",
  });
  const soldOut = item({
    icode: "TS15130001",
    iname: "수납 품절 상품",
    status: "1",
  });
  const { fetcher, calls } = domesinFetcher({
    recent: [recentOld, soldOut, recentNew],
    recentTotal: 1000,
    monthly: [hitItem, hitOther],
    monthlyTotal: 4348,
  });

  const data = await searchDomesin(env, params({ q: "수납", pageSize: "10" }), fetcher);

  // 실호출: item_list rows=1 안내 + 마지막 페이지/직전 페이지 + 월간 5페이지
  const listCalls = calls.filter((call) => call.file === "item_list.php");
  assert.ok(listCalls.some((call) => call.form.get("rows") === "1"));
  const lastPageCall = listCalls.find((call) => call.form.get("rows") === "500");
  assert.equal(lastPageCall.form.get("page"), "2");
  assert.match(lastPageCall.form.get("start_date"), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(lastPageCall.form.get("api_key"), env.DOMESIN_API_KEY);
  assert.equal(lastPageCall.form.get("m_id"), "hakdory75");
  const monthlyCalls = calls.filter((call) => call.file === "item_last_month_hit.php");
  assert.equal(monthlyCalls.length, 5);
  assert.ok(monthlyCalls.every((call) => call.form.get("rows") === "100"));
  assert.equal(calls.some((call) => call.url.includes(env.DOMESIN_API_KEY)), false);

  assert.equal(data.ok, true);
  assert.equal(data.mode, "live");
  assert.equal(data.source, "domesin");
  assert.equal(data.sourceName, "도매의신");
  assert.equal(data.products.length, 2);
  // 월간 인기 상품이 최신 상품보다 먼저(인기순위 우선)
  assert.equal(data.products[0].id, "live-domesin-TS14656965");
  assert.equal(data.products[1].id, "live-domesin-TS15113898");
  const first = data.products[0];
  assert.equal(first.sourceId, "domesin");
  assert.equal(first.sourceName, "도매의신");
  assert.equal(first.sku, "TS14656965");
  assert.equal(first.wholesalePrice, 180);
  assert.equal(first.shippingFee, 3000);
  assert.equal(first.minOrder, null);
  assert.equal(first.stock, null);
  assert.equal(first.inStock, true);
  assert.equal(first.url, "https://www.domesin.com/shop.html?p=view.html&icode=TS14656965");
  assert.equal(first.imageUrl, "https://img.domesin.com/data/shop/513/15123796_0jIgG.jpg");
  assert.ok(first.tags.includes("도매의신 판매중"));
  assert.ok(first.tags.includes("수량별배송(30개 묶음)"));
  assert.match(first.description, /재고 수량·최소주문수량은 도매의신 API가 제공하지 않아 미제공/);
  // 품절(1)은 제외
  assert.equal(data.products.some((product) => product.sku === "TS15130001"), false);
  assert.equal(data.coverage.excludedSoldOut, 1);
  assert.equal(data.coverage.monthlyItems, 2);
  // 직전 페이지(3건) + 마지막 페이지(1건)를 합쳐 최신 500건 범위를 채운 뒤 품절 1건 제외·중복 제거
  assert.equal(data.coverage.recentItems, 4);
  assert.equal(data.coverage.poolSize, 4);
  assert.equal(data.coverage.cached, false);
  assert.match(data.note, /도매의신 판매회원 Open API v13/);
  assert.match(data.note, /키워드 검색 파라미터가 없어/);

  // 같은 풀은 다시 부르지 않는다(캐시). 다른 검색어도 캐시에서 필터만 한다.
  const callsBefore = calls.length;
  const second = await searchDomesin(env, params({ q: "문구" }), fetcher);
  assert.equal(calls.length, callsBefore);
  assert.equal(second.coverage.cached, true);
  assert.equal(second.products.length, 1);
  assert.equal(second.products[0].sku, "TS15131357");
  resetDomesinCache();
});

test("도매의신 검색 필터: 가격 범위·무료배송·정렬과 응답 커버리지를 정직하게 표시한다", async () => {
  resetDomesinCache();
  const freeHit = item({ icode: "TS10000001", iname: "무료배송 수납박스", delivery_type: "1", delivery_amount: "0", price: "5000", keyword: "수납" });
  const paidHit = item({ icode: "TS10000002", iname: "유료배송 수납바구니", delivery_type: "0", delivery_amount: "3000", price: "1500", keyword: "수납" });
  const { fetcher } = domesinFetcher({ monthly: [freeHit, paidHit], monthlyTotal: 200, recent: [], recentTotal: 0 });

  const freeOnly = await searchDomesin(
    env,
    params({ q: "수납", freeShipping: "true", singleOrder: "true" }),
    fetcher,
  );
  assert.equal(freeOnly.products.length, 1);
  assert.equal(freeOnly.products[0].sku, "TS10000001");
  assert.equal(freeOnly.products[0].shippingFee, 0);
  assert.ok(freeOnly.products[0].tags.includes("무료배송"));
  assert.equal(freeOnly.coverage.singleOrderApplied, false);
  assert.match(freeOnly.note, /1개부터 주문/);

  const price = await searchDomesin(env, params({ q: "수납", minPrice: "1000", maxPrice: "2000" }), fetcher);
  assert.equal(price.products.length, 1);
  assert.equal(price.products[0].sku, "TS10000002");

  const paged = await searchDomesin(env, params({ q: "수납", pageSize: "1", page: "2" }), fetcher);
  assert.equal(paged.total, 2);
  assert.equal(paged.products.length, 1);
  assert.equal(paged.products[0].sku, "TS10000002");
  assert.equal(paged.hasMore, false);

  await assert.rejects(
    () => searchDomesin(env, params({ q: "수납", minPrice: "5000", maxPrice: "1000" }), fetcher),
    /최소 가격은 최대 가격 이하여야 합니다/,
  );
  resetDomesinCache();
});

test("도매의신 상품 정규화는 배송구분·태그·금지 입력을 규칙대로 처리한다", () => {
  assert.equal(normalizeDomesinItem({ icode: "bad id", iname: "이름" }), null);
  assert.equal(normalizeDomesinItem({ icode: "TS15123796", iname: "   " }), null);

  const basic = normalizeDomesinItem(item());
  assert.equal(basic.shippingFee, 3000);
  assert.equal(basic.minOrder, null);
  assert.equal(basic.stock, null);
  assert.equal(basic.fulfillment, "consignment");
  assert.equal(basic.categoryId, "other");
  assert.equal(basic.inStock, true);

  const free = normalizeDomesinItem(item({ delivery_type: "1", delivery_amount: "3000" }));
  assert.equal(free.shippingFee, 0);
  assert.ok(free.tags.includes("무료배송"));

  const collect = normalizeDomesinItem(item({ delivery_type: "2", delivery_amount: "0" }));
  assert.equal(collect.shippingFee, null);
  assert.ok(collect.tags.includes("착불"));

  const bundle = normalizeDomesinItem(item({ delivery_type: "3", delivery_qty: "30" }));
  assert.equal(bundle.bundleQty, 30);
  assert.ok(bundle.tags.includes("수량별배송(30개 묶음)"));

  const overseas = normalizeDomesinItem(item({ is_overseas: "1", tax: "1", adult: "1", isreturn: "0", islimit: "1" }));
  assert.ok(overseas.tags.includes("해외직구"));
  assert.ok(overseas.tags.includes("면세"));
  assert.ok(overseas.tags.includes("성인전용"));
  assert.ok(overseas.tags.includes("반품불가"));
  assert.ok(overseas.tags.includes("가격준수"));

  const soldout = normalizeDomesinItem(item({ status: "1" }));
  assert.equal(soldout.inStock, false);
  assert.ok(soldout.tags.includes("도매의신 품절"));

  const unsafe = normalizeDomesinItem(item({ img: ["javascript:alert(1)", "http://img.domesin.com/a.jpg"] }));
  assert.equal(unsafe.imageUrl, "https://img.domesin.com/a.jpg");
  assert.equal(normalizeDomesinItem(item({ price: "", img: [] })).wholesalePrice, null);
});

test("도매의신 select_option 옵션 문자열을 파싱한다(단일·복합 옵션·품절 표시)", () => {
  assert.deepEqual(
    parseDomesinOptions("[색상]\n투명(KD901)==180=0=0=0\n"),
    [{ name: "색상", values: ["투명(KD901) 180원"] }],
  );
  assert.deepEqual(
    parseDomesinOptions("[색상=사이즈]\n레드=S=10000=0=0=0\n블루=M=12000=0=0=1\n"),
    [{ name: "색상 / 사이즈", values: ["레드 / S 10,000원", "블루 / M 12,000원 (품절)"] }],
  );
  assert.deepEqual(parseDomesinOptions(""), []);
  assert.deepEqual(parseDomesinOptions("이상한값"), []);
  const many = Array.from({ length: 120 }, (_, i) => `값${i}==100=0=0=0`).join("\n");
  const parsed = parseDomesinOptions("[옵션]\n" + many);
  assert.equal(parsed[0].values.length, 101);
  assert.equal(parsed[0].values[100], "외 20개");
});

test("도매의신 상세는 item_info.php를 호출하고 재고·MOQ를 미제공(null)으로 정직하게 표시한다", async () => {
  const { fetcher, calls } = domesinFetcher({ detail: item() });
  const detail = await getDomesinItem(env, "TS15123796", fetcher);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "item_info.php");
  assert.equal(calls[0].form.get("icode"), "TS15123796");
  assert.equal(calls[0].form.get("api_key"), env.DOMESIN_API_KEY);

  assert.equal(detail.ok, true);
  assert.equal(detail.source, "domesin");
  assert.equal(detail.sourceName, "도매의신");
  assert.equal(detail.no, "TS15123796");
  assert.equal(detail.title, "문콕방지 문손잡이 보호커버 충돌방지 투명 링");
  assert.equal(detail.status, "판매중");
  assert.equal(detail.price, 180);
  assert.equal(detail.tax, "과세");
  assert.equal(detail.inventory, null);
  assert.equal(detail.moq, null);
  assert.match(detail.inventoryNote, /재고 수량은 도매의신 API가 제공하지 않습니다/);
  assert.deepEqual(detail.options, [{ name: "색상", values: ["투명(KD901) 180원"] }]);
  assert.equal(detail.delivery.method, "택배");
  assert.equal(detail.delivery.pay, "선결제");
  assert.equal(detail.delivery.fee, 3000);
  assert.equal(detail.delivery.typeLabel, "기본배송");
  assert.equal(detail.category.name, "디지털도어락");
  assert.deepEqual(detail.category.parents, ["생활용품", "생활안전용품"]);
  assert.equal(detail.category.code, "1886");
  assert.equal(detail.detail.origin, "해외|아시아|중국");
  assert.equal(detail.detail.manufacturer, "whynot");
  assert.equal(detail.returnInfo.fee, 3000);
  assert.equal(detail.returnInfo.available, true);
  assert.equal(detail.image, "https://img.domesin.com/data/shop/513/15123796_0jIgG.jpg");
  assert.equal(detail.url, domesinItemUrl("TS15123796"));
  assert.ok(detail.keywords.includes("문콕방지"));
  assert.ok(!JSON.stringify(detail).includes(env.DOMESIN_API_KEY));

  await assert.rejects(() => getDomesinItem(env, "bad code!", fetcher), /상품코드가 올바르지 않습니다/);
  const missing = async () => new Response(JSON.stringify({ code: "0015", message: "존재하지 않는 상품코드입니다" }), { status: 200 });
  await assert.rejects(() => getDomesinItem(env, "TS99999999", missing), (error) => {
    assert.equal(error.status, 404);
    return /없습니다/.test(error.message);
  });
  resetDomesinCache();
});

test("도매의신 오류 코드(20 요청과다·0010 키 오류)를 상태 코드와 함께 돌려주고 키를 노출하지 않는다", async () => {
  resetDomesinCache();
  const tooMany = async () => new Response(JSON.stringify({ code: "20", message: "요청이 너무 많습니다 api_key=secret" }), { status: 200 });
  await assert.rejects(() => searchDomesin(env, params({ q: "수납" }), tooMany), (error) => {
    assert.equal(error.status, 503);
    assert.match(error.message, /잠시 제한/);
    assert.equal(error.message.includes("secret"), false);
    return true;
  });
  const badKey = async () => new Response(JSON.stringify({ code: "0010", message: "API키 에러" }), { status: 200 });
  await assert.rejects(() => getDomesinItem(env, "TS15123796", badKey), (error) => {
    assert.equal(error.status, 503);
    assert.match(error.message, /인증에 실패/);
    return true;
  });
  await assert.rejects(() => searchDomesin({}, params({ q: "수납" })), /도매의신 API 키가 서버에 설정되지 않았습니다/);
  resetDomesinCache();
});

test("probeDomesin 은 키가 없으면 configured=false, 있으면 item_list 실조회 샘플 1건을 돌려준다", async () => {
  assert.equal((await probeDomesin({})).configured, false);
  resetDomesinCache();
  const { fetcher } = domesinFetcher({ recent: [item()], recentTotal: 100 });
  const probe = await probeDomesin(env, fetcher);
  assert.equal(probe.configured, true);
  assert.equal(probe.endpoints.length, 1);
  assert.equal(probe.endpoints[0].ok, true);
  assert.equal(probe.endpoints[0].items, 1);
  assert.equal(probe.endpoints[0].sample.id, "live-domesin-TS15123796");
  assert.equal(probe.endpoints[0].sample.wholesalePrice, 180);
  assert.equal(probe.endpoints[0].sample.minOrder, null);
  assert.equal(probe.endpoints[0].sample.url, "https://www.domesin.com/shop.html?p=view.html&icode=TS15123796");

  const failing = await probeDomesin(env, async () => new Response(JSON.stringify({ code: "20", message: "과다" }), { status: 200 }));
  assert.equal(failing.configured, true);
  assert.equal(failing.endpoints[0].ok, false);
  assert.match(failing.endpoints[0].error, /잠시 제한/);
  resetDomesinCache();
});

test("worker API: /api/products?source=domesin·/api/item-detail?source=domesin·/api/catalog·/api/health 가 도매의신을 지원한다", async () => {
  resetDomesinCache();
  const stub = stubGlobalFetch(async (url, init) => {
    const parsed = new URL(url);
    const form = new URLSearchParams(init?.body || "");
    const file = parsed.pathname.split("/").pop();
    if (file === "item_info.php") return new Response(infoBody(item()), { status: 200 });
    if (file === "item_list.php") {
      if (form.get("rows") === "1") return new Response(listBody([item()], 1, 1), { status: 200 });
      return new Response(listBody([item()], 1, 1), { status: 200 });
    }
    if (file === "item_last_month_hit.php")
      return new Response(monthlyBody(Number(form.get("page")) === 1 ? [item()] : [], 1, Number(form.get("page"))), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  try {
    const list = await request(
      "/api/products?mode=live&source=domesin&q=수납",
      undefined,
      { DOMESIN_API_KEY: "test-server-key" },
    );
    assert.equal(list.status, 200);
    const listData = await list.json();
    assert.equal(listData.ok, true);
    assert.equal(listData.source, "domesin");
    assert.equal(listData.sourceName, "도매의신");
    assert.equal(listData.products[0].sourceId, "domesin");
    assert.equal(listData.products[0].url, "https://www.domesin.com/shop.html?p=view.html&icode=TS15123796");
    assert.ok(!JSON.stringify(listData).includes("test-server-key"));

    const detail = await request(
      "/api/item-detail?source=domesin&no=TS15123796",
      undefined,
      { DOMESIN_API_KEY: "test-server-key" },
    );
    assert.equal(detail.status, 200);
    const detailData = await detail.json();
    assert.equal(detailData.source, "domesin");
    assert.equal(detailData.sourceName, "도매의신");
    assert.equal(detailData.price, 180);
    assert.equal(detailData.inventory, null);
    assert.equal(detailData.moq, null);

    const bad = await request(
      "/api/item-detail?source=domesin&no=abc def",
      undefined,
      { DOMESIN_API_KEY: "test-server-key" },
    );
    assert.equal(bad.status, 400);

    const unsupported = await request("/api/item-detail?source=unknown&no=1");
    assert.equal(unsupported.status, 400);
    assert.match((await unsupported.json()).error, /도매꾹·도매매·도매의신/);

    const catalog = await request("/api/catalog", undefined, { DOMESIN_API_KEY: "test-server-key" });
    const catalogData = await catalog.json();
    assert.equal(catalogData.integrations.domesin, true);
    assert.ok(catalogData.sources.some((source) => source.id === "domesin" && source.name === "도매의신"));

    resetDomesinCache();
    const response = await request("/api/health", undefined, { DOMESIN_API_KEY: "test-server-key" });
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.integrations.domesin, true);
    assert.equal(health.domesin.configured, true);
    assert.equal(health.domesin.endpoints[0].ok, true);
    assert.equal(health.domesin.endpoints[0].sample.id, "live-domesin-TS15123796");
    assert.equal(health.domesin.endpoints[0].sample.wholesalePrice, 180);
    assert.ok(!JSON.stringify(health).includes("test-server-key"));

    const offline = await request("/api/health", undefined, {});
    const offlineData = await offline.json();
    assert.equal(offlineData.integrations.domesin, false);
    assert.equal(offlineData.domesin.configured, false);
  } finally {
    stub.restore();
    resetDomesinCache();
  }
});

test("도매의신 상품도 역마진 차단 규칙으로 똑같이 막히고, MOQ 미제공은 review로 보류된다", () => {
  const base = normalizeDomesinItem(
    item({ icode: "TS15123796", price: "15000", delivery_amount: "3000", iname: "수납 정리함 테스트" }),
  );

  const lossQueue = buildRegistrationQueue([base], {
    limit: "3",
    registeredToday: "0",
    marketPrices: { [base.id]: 12900 },
  });
  const loss = lossQueue.candidates[0];
  assert.equal(loss.verdict, "block");
  assert.equal(loss.marginAtLowest.isLoss, true);
  assert.ok(loss.reasons.some((reason) => reason.includes("역마진 자동 차단")));

  const queue = buildRegistrationQueue([base], { limit: "3", registeredToday: "0" });
  const candidate = queue.candidates[0];
  assert.equal(candidate.sourceId, "domesin");
  assert.equal(candidate.verdict, "review");
  const moqCheck = candidate.checks.find((check) => check.key === "moq");
  assert.equal(moqCheck.ok, false);
  assert.match(moqCheck.note, /최소 주문 수량 미확인/);
  assert.equal(candidate.checks.find((check) => check.key === "stock").ok, true);
});

test("급등 수집은 source=domesin 일 때 월간인기상품을 조회하고 '전체'에는 섞지 않는다", async () => {
  resetDomesinCache();
  const hits = [
    item({ icode: "TS14656965", iname: "이동형소변기 캠핑 수납" }),
    item({ icode: "TS14269499", iname: "넥워머 목도리" }),
  ];
  const domesinCalls = [];
  const fetcher = async (url, init) => {
    const parsed = new URL(String(url));
    const form = new URLSearchParams(init?.body || "");
    if (parsed.hostname === "data.domesin.com") {
      domesinCalls.push(parsed);
      return new Response(
        monthlyBody(Number(form.get("page")) === 1 ? hits : [], 4348, Number(form.get("page"))),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const result = await collectTrending(
    { DOMESIN_API_KEY: "test-key" },
    new URLSearchParams({ source: "domesin", limit: "10" }),
    { fetcher, ctx: {}, origin: "https://app.example" },
  );
  assert.equal(result.ok, true);
  assert.equal(result.source, "domesin");
  assert.equal(result.products.length, 2);
  assert.ok(result.products.every((product) => product.sourceId === "domesin"));
  assert.equal(result.products[0].rank, 1);
  assert.equal(result.products[0].rankScope, "도매의신 월간인기");
  assert.equal(result.products[0].sku, "TS14656965");
  assert.equal(result.products[0].minOrder, null);
  assert.equal(result.products[0].stock, null);
  assert.ok(result.products[0].tags.includes("도매의신 월간인기"));
  assert.equal(result.sources.domesin.ok, true);
  assert.equal(result.sources.domesin.requested, true);
  assert.equal(result.sources.domesin.items, 2);
  assert.ok(domesinCalls.some((call) => call.pathname.endsWith("/item_last_month_hit.php")));
  assert.ok(result.notes.some((note) => note.includes("도매의신 순위")));

  // 검색어 필터
  const filtered = await collectTrending(
    { DOMESIN_API_KEY: "test-key" },
    new URLSearchParams({ source: "domesin", q: "캠핑", limit: "10" }),
    { fetcher, ctx: {}, origin: "https://app.example" },
  );
  assert.equal(filtered.products.length, 1);
  assert.equal(filtered.products[0].sku, "TS14656965");

  // '전체' 보기에서는 도매의신을 부르지 않는다.
  domesinCalls.length = 0;
  const all = await collectTrending(
    { DOMESIN_API_KEY: "test-key" },
    new URLSearchParams({ source: "all", limit: "10" }),
    { fetcher, ctx: {}, origin: "https://app.example" },
  );
  assert.equal(domesinCalls.length, 0);
  assert.equal(all.sources.domesin.ok, false);
  assert.equal(all.sources.domesin.requested, false);
  assert.ok(all.products.every((product) => product.sourceId !== "domesin"));
  resetDomesinCache();
});

test("도매의신 URL 인식과 URL 분석(상세 API)이 동작한다", async () => {
  assert.deepEqual(
    detectSourceFromUrl("https://www.domesin.com/shop.html?p=view.html&icode=TS15123796"),
    { sourceId: "domesin", sourceName: "도매의신", sku: "TS15123796" },
  );
  assert.equal(
    detectSourceFromUrl("https://domesin.com/shop.html?p=view.html&icode=bad code").sku,
    "",
  );

  const fetcher = async (url) => {
    assert.ok(String(url).startsWith(DOMESIN_ENDPOINT));
    return new Response(infoBody(item()), { status: 200 });
  };
  const result = await analyzeProductUrl(
    { DOMESIN_API_KEY: "test-key" },
    { url: "https://www.domesin.com/shop.html?p=view.html&icode=TS15123796" },
    { fetcher },
  );
  assert.equal(result.ok, true);
  assert.equal(result.sourceId, "domesin");
  assert.equal(result.sourceName, "도매의신");
  assert.equal(result.extractionMethod, "domesin_api");
  assert.equal(result.product.name, "문콕방지 문손잡이 보호커버 충돌방지 투명 링");
  assert.equal(result.product.wholesalePrice, 180);
  assert.equal(result.product.shippingFee, 3000);
  assert.equal(result.product.minOrder, null);
  assert.equal(result.product.stock, null);
  assert.equal(result.product.inStock, true);
  assert.equal(result.product.sku, "TS15123796");
  assert.equal(result.product.imageUrl, "https://img.domesin.com/data/shop/513/15123796_0jIgG.jpg");
});

test("소싱처 목록에 도매의신이 실시간 API 소싱처로 등록된다", () => {
  const source = SOURCES.find((entry) => entry.id === "domesin");
  assert.ok(source);
  assert.equal(source.name, "도매의신");
  assert.equal(source.tone, "teal");
  assert.equal(source.home, "https://www.domesin.com/");
  assert.ok(source.search.startsWith("https://www.domesin.com/shop.html"));
  assert.ok(API_SOURCES.includes("domesin"));
  assert.equal(getSource({ sourceId: "domesin" }).name, "도매의신");
});
