import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.js";
import {
  buildDomemaeListQuery,
  getDomemaeItem,
  getDomeggookItem,
  marketItemUrl,
  normalizeDomemaeItem,
  parseSalePrice,
  probeDomemae,
  searchDomemae,
} from "../../src/sourcing.js";
import { buildRegistrationQueue } from "../../src/trending.js";

const env = { DOMEGGOOK_API_KEY: "test-private-key" };
const params = (query) => new URLSearchParams(query);
const request = (path, init, cfg) =>
  worker.fetch(new Request("https://app.example" + path, init), cfg || {});

/** 실제 도매매 목록 응답(2026-12-23 실측 형태)을 축약한 값. */
const supplyListBody = (item) =>
  JSON.stringify({
    domeggook: {
      header: { numberOfItems: 30000, numberOfPages: 10000 },
      list: { item },
    },
  });

const supplyItem = {
  no: "68052934",
  title: "수납바구니 패브릭 뚜껑형 빨래정리 패브릭수납함 의류수납함 패브릭수납박스",
  thumb:
    "https://cdn1.domeggook.com//upload/item/2026/09/18/x_stt_330.png?hash=a7072e54",
  id: "dyno2020",
  price: "2070",
  unitQty: "1",
  comOnly: "true",
  adultOnly: "false",
  lwp: "false",
  deli: { who: "P", fee: "3000", add: "false", fromOversea: "false" },
  url: "http://domeme.domeggook.com/s/68052934",
  market: { domeggook: "true", supply: "true" },
};

/** 실제 도매매 상세 응답(getItemView 4.6, market=supply)의 핵심 필드. */
const supplyDetailBody = (overrides = {}) =>
  JSON.stringify({
    domeggook: {
      basis: {
        no: 68052934,
        status: "판매중",
        title: "수납바구니 패브릭 뚜껑형",
        keywords: { kw: ["수납바구니", "패브릭수납함"] },
      },
      price: { dome: "2070", supply: 2070, labeledPrice: { useLabeledPrice: false } },
      qty: { inventory: "1800", domeMoq: "3", domeUnit: 1, supplyUnit: 1 },
      deli: {
        method: "택배",
        pay: "선결제",
        dome: { type: "고정배송비", fee: "3000" },
        supply: { type: "고정배송비", fee: "3000" },
        sendAvg: "0.7",
        fromOversea: "false",
        feeExtra: { jeju: "3000", islands: "5000" },
      },
      channel: { dome: "true", supply: "true" },
      thumb: {
        original: "https://cdn1.domeggook.com/x_img_760",
        large: "https://cdn1.domeggook.com/x_img_330",
      },
      desc: { license: { msg: "상품설명에 사용된 이미지를 다른 곳에서 사용하는 것을 허용합니다." } },
      selectOpt: JSON.stringify({
        type: "combination",
        set: [{ name: "옵션", opts: ["소", "대"] }],
      }),
      seller: {
        id: "dyno2020",
        nick: "다이노20",
        score: { avg: "89%" },
        company: { name: "다이노" },
      },
      detail: {
        country: "수입산_아시아_중국",
        manufacturer: "상세참조",
        model: "",
        weight: "1000",
        size: "0.2",
      },
      category: {
        parents: { elem: [{ name: "생활용품" }, { name: "세탁용품" }] },
        current: { name: "빨래바구니", code: "12_04_04_00_00" },
      },
      return: {
        addr: { address1: "울산 울주군 범서읍", address2: "301호" },
        deliAmt: 3000,
        deliAmtDouble: "true",
      },
      ...overrides,
    },
  });

function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("도매매 검색은 같은 키로 market=supply 를 호출하고 supplyId·라벨·URL 을 도매매로 만든다", async () => {
  const calls = [];
  const data = await searchDomemae(env, params({ q: "수납", page: "2" }), async (url) => {
    calls.push(new URL(String(url)));
    return new Response(supplyListBody(supplyItem), { status: 200 });
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].searchParams.get("market"), "supply");
  assert.equal(calls[0].searchParams.get("mode"), "getItemList");
  assert.equal(calls[0].searchParams.get("ver"), "4.1");
  assert.equal(calls[0].searchParams.get("aid"), env.DOMEGGOOK_API_KEY);
  assert.equal(calls[0].searchParams.get("kw"), "수납");
  assert.equal(calls[0].searchParams.get("pg"), "2");
  assert.equal(calls[0].searchParams.get("so"), "se");

  assert.equal(data.ok, true);
  assert.equal(data.source, "domemae");
  assert.equal(data.sourceName, "도매매");
  assert.equal(data.market, "supply");
  const product = data.products[0];
  assert.equal(product.id, "live-domemae-68052934");
  assert.equal(product.sourceId, "domemae");
  assert.equal(product.sourceName, "도매매");
  assert.equal(product.wholesalePrice, 2070);
  assert.equal(product.shippingFee, 3000);
  assert.equal(product.minOrder, 1);
  assert.equal(product.fulfillment, "consignment");
  assert.equal(product.sku, "68052934");
  // 응답 url(http://domeme...)을 https 로 올려 그대로 쓴다.
  assert.equal(product.url, "https://domeme.domeggook.com/s/68052934");
  assert.equal(product.imageUrl.startsWith("https://cdn1.domeggook.com/"), true);
  assert.ok(product.tags.includes("무료배송") === false);
  assert.ok(product.tags.includes("도매매 판매중"));
  assert.equal(product.dataKind, "live");
  assert.ok(!JSON.stringify(data).includes(env.DOMEGGOOK_API_KEY));
  assert.match(data.note, /도매매 Open API 4\.1/);
});

test("도매매 검색은 응답 url 이 판매처 호스트가 아니거나 없으면 기본 도매매 주소를 쓴다", async () => {
  assert.equal(
    marketItemUrl({ no: "68052934" }, "supply"),
    "https://domeme.domeggook.com/s/68052934",
  );
  assert.equal(
    marketItemUrl({ no: "68052934", url: "https://evil.example/s/68052934" }, "supply"),
    "https://domeme.domeggook.com/s/68052934",
  );
  assert.equal(
    marketItemUrl({ no: "68052934", url: "http://domeme.domeggook.com/s/68052934" }, "supply"),
    "https://domeme.domeggook.com/s/68052934",
  );
  // 도매꾹(dome)은 기존 주소 규칙을 유지한다.
  assert.equal(marketItemUrl({ no: "7385374" }, "dome"), "https://domeggook.com/7385374");
  const data = await searchDomemae(env, params({ q: "수납" }), async () =>
    new Response(supplyListBody({ ...supplyItem, url: undefined }), { status: 200 }),
  );
  assert.equal(data.products[0].url, "https://domeme.domeggook.com/s/68052934");
});

test("도매매 검색 필터는 market=supply 로 전달하고 무료배송·1개 주문 조건을 그대로 쓴다", () => {
  const query = buildDomemaeListQuery(
    params({
      q: "수납",
      minPrice: "1000",
      maxPrice: "50000",
      singleOrder: "true",
      freeShipping: "true",
      page: "3",
      sort: "popular",
    }),
    24,
  );
  assert.equal(query.market, "supply");
  assert.equal(query.so, "ha");
  assert.equal(query.mnq, "1");
  assert.equal(query.mxq, "1");
  assert.equal(query.who, "S");
  assert.equal(query.sz, "24");
  assert.equal(query.pg, "3");
  assert.equal(query.ver, "4.1");
  assert.equal(query.mode, "getItemList");
});

test("도매매 상세는 price.supply·deli.supply·supplyUnit 기준으로 읽는다", async () => {
  const detail = await getDomemaeItem(env, "68052934", async () => {
    return new Response(supplyDetailBody(), { status: 200 });
  });
  assert.equal(detail.ok, true);
  assert.equal(detail.source, "domemae");
  assert.equal(detail.sourceName, "도매매");
  assert.equal(detail.market, "supply");
  assert.equal(detail.no, "68052934");
  assert.equal(detail.price, 2070);
  assert.equal(detail.supplyPrice, 2070);
  assert.equal(detail.domePrice, 2070);
  assert.equal(detail.inventory, 1800);
  // 도매매에는 supplyMoq 가 없고 supplyUnit 이 최소 구매 수량이다(도매꾹 domeMoq=3 과 다름).
  assert.equal(detail.moq, 1);
  assert.equal(detail.unit, 1);
  assert.equal(detail.delivery.method, "택배");
  assert.equal(detail.delivery.pay, "선결제");
  assert.equal(detail.delivery.fee, 3000);
  assert.equal(detail.delivery.jejuExtra, 3000);
  assert.equal(detail.delivery.islandExtra, 5000);
  assert.deepEqual(detail.channels, { dome: true, supply: true });
  assert.equal(detail.category.name, "빨래바구니");
  assert.equal(detail.category.code, "12_04_04_00_00");
  assert.deepEqual(detail.options, [{ name: "옵션", values: ["소", "대"] }]);
  assert.equal(detail.seller.nick, "다이노20");
  assert.equal(detail.seller.company, "다이노");
  assert.equal(detail.returnInfo.fee, 3000);
  assert.equal(detail.returnInfo.feeDouble, true);
  assert.equal(detail.returnInfo.address, "울산 울주군 범서읍 301호");
  assert.equal(detail.image, "https://cdn1.domeggook.com/x_img_760");
  assert.match(detail.imageLicence, /허용/);
  assert.equal(detail.url, "https://domeme.domeggook.com/s/68052934");
});

test("도매매 상세는 수량별 차등할인 가격 문자열을 첫 구간 단가로 해석한다", async () => {
  const detail = await getDomemaeItem(env, "54469964", async () =>
    new Response(
      supplyDetailBody({
        basis: { no: 54469964, status: "판매중", title: "계단 할인 상품" },
        price: { dome: "3+1900|50+1890", supply: "1+1900|50+1890" },
      }),
      { status: 200 },
    ),
  );
  assert.equal(detail.price, 1900);
  assert.equal(detail.supplyPrice, 1900);
  assert.deepEqual(detail.priceTiers, [
    { from: 1, price: 1900 },
    { from: 50, price: 1890 },
  ]);
  // 도매꾹 상세의 같은 문자열도 첫 구간 단가로 읽는다(기존 숫자 파싱 깨짐 방지).
  const dome = await getDomeggookItem(env, "54469964", async () =>
    new Response(
      supplyDetailBody({
        basis: { no: 54469964, status: "판매중", title: "계단 할인 상품" },
        price: { dome: "3+1900|50+1890", supply: "1+1900|50+1890" },
      }),
      { status: 200 },
    ),
  );
  assert.equal(dome.price, 1900);
  assert.deepEqual(dome.priceTiers, [
    { from: 3, price: 1900 },
    { from: 50, price: 1890 },
  ]);
  assert.deepEqual(parseSalePrice("3,500"), { price: 3500, tiers: [] });
  assert.deepEqual(parseSalePrice(""), { price: null, tiers: [] });
});

test("도매매 상세는 deli.supply 가 없으면 도매 배송 조건을, 무료배송이면 배송비 0원을 쓴다", async () => {
  const fallback = await getDomemaeItem(env, "68052934", async () =>
    new Response(
      supplyDetailBody({
        deli: {
          method: "택배",
          pay: "선결제",
          dome: { type: "고정배송비", fee: "2500" },
        },
        qty: { inventory: "20", domeMoq: "2", supplyUnit: 5 },
        channel: undefined,
      }),
      { status: 200 },
    ),
  );
  assert.equal(fallback.delivery.fee, 2500);
  assert.equal(fallback.moq, 5);
  assert.equal(fallback.channels, null);

  const free = await getDomemaeItem(env, "68052934", async () =>
    new Response(
      supplyDetailBody({
        deli: {
          method: "택배",
          pay: "무료배송",
          supply: { type: "고정배송비", fee: "0" },
        },
        qty: { inventory: "20", supplyMoq: "2", supplyUnit: "4" },
      }),
      { status: 200 },
    ),
  );
  assert.equal(free.delivery.fee, 0);
  // supplyMoq 가 있으면 그것을 우선한다.
  assert.equal(free.moq, 2);
});

test("도매매 목록 정규화는 도매꾹과 같은 검증·빈 값 규칙을 따른다", () => {
  assert.equal(normalizeDomemaeItem({ no: "abc", title: "번호 오류" }), null);
  assert.equal(normalizeDomemaeItem({ no: "11", title: "  " }), null);
  const unknown = normalizeDomemaeItem({ no: "9", title: "가격 미상", price: "", deli: { who: "P", fee: "" } });
  assert.equal(unknown.wholesalePrice, null);
  assert.equal(unknown.shippingFee, null);
  const free = normalizeDomemaeItem({ no: "10", title: "무료배송", price: "1000", deli: { who: "S", fee: "0" } });
  assert.equal(free.shippingFee, 0);
  assert.ok(free.tags.includes("무료배송"));
  assert.equal(
    normalizeDomemaeItem({ no: "12", title: "이미지", thumb: "javascript:alert(1)" }).imageUrl,
    "",
  );
});

test("worker API: /api/products?source=domemae 와 /api/item-detail?source=domemae 가 도매매를 돌려준다", async () => {
  const stub = stubFetch(async (url) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get("mode") === "getItemView")
      return new Response(supplyDetailBody(), { status: 200 });
    assert.equal(parsed.searchParams.get("market"), "supply");
    return new Response(supplyListBody(supplyItem), { status: 200 });
  });
  try {
    const list = await request(
      "/api/products?mode=live&source=domemae&q=수납",
      undefined,
      { DOMEGGOOK_API_KEY: "test-server-key" },
    );
    assert.equal(list.status, 200);
    const listData = await list.json();
    assert.equal(listData.ok, true);
    assert.equal(listData.source, "domemae");
    assert.equal(listData.sourceName, "도매매");
    assert.equal(listData.products[0].sourceId, "domemae");
    assert.equal(listData.products[0].url, "https://domeme.domeggook.com/s/68052934");
    assert.ok(!JSON.stringify(listData).includes("test-server-key"));

    const detail = await request(
      "/api/item-detail?source=domemae&no=68052934",
      undefined,
      { DOMEGGOOK_API_KEY: "test-server-key" },
    );
    assert.equal(detail.status, 200);
    const detailData = await detail.json();
    assert.equal(detailData.source, "domemae");
    assert.equal(detailData.sourceName, "도매매");
    assert.equal(detailData.price, 2070);
    assert.equal(detailData.inventory, 1800);

    const bad = await request(
      "/api/item-detail?source=domemae&no=abc",
      undefined,
      { DOMEGGOOK_API_KEY: "test-server-key" },
    );
    assert.equal(bad.status, 400);

    const unsupported = await request("/api/item-detail?source=unknown&no=1");
    assert.equal(unsupported.status, 400);
    assert.match((await unsupported.json()).error, /도매꾹·도매매/);
  } finally {
    stub.restore();
  }
});

test("worker API: /api/catalog 와 /api/health 가 도매매 연동 상태와 실조회 샘플 1건을 정직하게 표시한다", async () => {
  const catalog = await request("/api/catalog", undefined, {
    DOMEGGOOK_API_KEY: "test-server-key",
  });
  const catalogData = await catalog.json();
  assert.equal(catalogData.integrations.domemae, true);
  assert.ok(catalogData.sources.some((source) => source.id === "domemae" && source.name === "도매매"));
  assert.ok(!catalogData.sources.some((source) => source.id === "domeme"));

  const stub = stubFetch(async (url) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get("market") === "supply")
      return new Response(supplyListBody(supplyItem), { status: 200 });
    return new Response(
      supplyListBody({ ...supplyItem, no: "7385374", title: "주방수납장", url: "http://domeggook.com/7385374" }),
      { status: 200 },
    );
  });
  try {
    const response = await request("/api/health", undefined, {
      DOMEGGOOK_API_KEY: "test-server-key",
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.integrations.domeggook, true);
    assert.equal(data.integrations.domemae, true);
    assert.equal(data.domemae.configured, true);
    assert.equal(data.domemae.endpoints[0].ok, true);
    assert.equal(data.domemae.endpoints[0].items, 1);
    assert.equal(data.domemae.endpoints[0].sample.id, "live-domemae-68052934");
    assert.equal(data.domemae.endpoints[0].sample.wholesalePrice, 2070);
    assert.equal(
      data.domemae.endpoints[0].sample.url,
      "https://domeme.domeggook.com/s/68052934",
    );
    assert.ok(!JSON.stringify(data).includes("test-server-key"));
  } finally {
    stub.restore();
  }
  const offline = await request("/api/health", undefined, {});
  const offlineData = await offline.json();
  assert.equal(offlineData.integrations.domemae, false);
  assert.equal(offlineData.domemae.configured, false);
});

test("probeDomemae 는 키가 없으면 configured=false, 있으면 market=supply 로 1건 조회한다", async () => {
  assert.equal((await probeDomemae({})).configured, false);
  const probe = await probeDomemae(env, async (url) => {
    assert.equal(new URL(String(url)).searchParams.get("market"), "supply");
    return new Response(supplyListBody(supplyItem), { status: 200 });
  });
  assert.equal(probe.configured, true);
  assert.equal(probe.endpoints.length, 2);
  assert.equal(probe.endpoints[0].ok, true);
  assert.equal(probe.endpoints[0].sample.id, "live-domemae-68052934");
});

test("도매매 상품도 역마진·소량 재고(15개 미만) 규칙으로 똑같이 차단된다", () => {
  const base = {
    id: "live-domemae-68052934",
    name: "수납바구니 패브릭 뚜껑형",
    sourceId: "domemae",
    sourceName: "도매매",
    sku: "68052934",
    wholesalePrice: 15000,
    shippingFee: 3000,
    minOrder: 1,
    inStock: true,
    rank: 1,
  };

  // 역마진: 쿠팡 최저가 12,900원 - 100원에서 순마진 0원 이하 → block
  const lossQueue = buildRegistrationQueue([base], {
    limit: "3",
    registeredToday: "0",
    marketPrices: { [base.id]: 12900 },
  });
  const loss = lossQueue.candidates[0];
  assert.equal(loss.verdict, "block");
  assert.equal(loss.marginAtLowest.isLoss, true);
  assert.equal(loss.marginAtLowest.netProfit, -6582);
  assert.ok(loss.reasons.some((reason) => reason.includes("역마진 자동 차단")));
  assert.equal(lossQueue.marginBlockedCount, 1);

  // 소량 재고: 14개 → review, 15개 → ready
  const stockQueue = buildRegistrationQueue(
    [
      { ...base, id: "live-domemae-14", sku: "14", stock: 14 },
      { ...base, id: "live-domemae-15", sku: "15", stock: 15 },
    ],
    {
      limit: "5",
      registeredToday: "0",
      marketPrices: { "live-domemae-14": 60000, "live-domemae-15": 60000 },
    },
  );
  const s14 = stockQueue.candidates.find((item) => item.id === "live-domemae-14");
  const s15 = stockQueue.candidates.find((item) => item.id === "live-domemae-15");
  assert.equal(s14.verdict, "review");
  assert.equal(s14.lowStock, true);
  assert.equal(s14.stockQuantity, 14);
  assert.equal(s14.sourceId, "domemae");
  assert.equal(s15.verdict, "ready");
  assert.equal(s15.lowStock, false);
  assert.equal(stockQueue.lowStockCount, 1);
});

test("급등 수집은 source=domemae 일 때 market=supply 를 조회하고 '전체'에는 도매매를 섞지 않는다", async () => {
  const { collectTrending } = await import("../../src/trending.js");
  const supplyCalls = [];
  const fetcher = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === "www.domeggook.com" || parsed.hostname === "domeggook.com") {
      const market = parsed.searchParams.get("market");
      if (market === "supply") supplyCalls.push(parsed);
      assert.equal(parsed.searchParams.get("mode"), "getItemList");
      assert.equal(parsed.searchParams.get("so"), "ha");
      return new Response(
        supplyListBody({
          ...supplyItem,
          no: market === "supply" ? "68052934" : "7385374",
          title: (parsed.searchParams.get("kw") || "인기") + " 수납 상품",
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };
  // 전역 캐시/스냅샷이 없는 node 환경에서 collectTrending 의 caches 참조를 피하기 위해 최소 스텁만 둔다.
  const result = await collectTrending(
    { DOMEGGOOK_API_KEY: "test-key" },
    new URLSearchParams({ source: "domemae", limit: "10" }),
    { fetcher, ctx: {}, origin: "https://app.example" },
  );
  assert.equal(result.ok, true);
  assert.equal(result.source, "domemae");
  assert.ok(result.products.length > 0);
  assert.ok(result.products.every((product) => product.sourceId === "domemae"));
  assert.ok(result.products.some((product) => product.rankScope === "도매매 인기상품순"));
  assert.equal(result.sources.domemae.ok, true);
  assert.equal(result.sources.domemae.requested, true);
  assert.ok(supplyCalls.length >= 1);
  assert.ok(result.notes.some((note) => note.includes("도매매 순위")));

  // source=all 이면 market=supply 를 호출하지 않는다(도매꾹과 상품번호 중복 방지).
  supplyCalls.length = 0;
  const all = await collectTrending(
    { DOMEGGOOK_API_KEY: "test-key" },
    new URLSearchParams({ source: "all", limit: "10" }),
    { fetcher, ctx: {}, origin: "https://app.example" },
  );
  assert.equal(all.sources.domemae.ok, false);
  assert.equal(all.sources.domemae.requested, false);
  assert.equal(supplyCalls.length, 0);
  assert.ok(all.products.every((product) => product.sourceId !== "domemae"));
});
