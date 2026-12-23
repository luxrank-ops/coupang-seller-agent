import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.js";
import {
  buildSnsTrendItems,
  categorizeKeyword,
  extractWholesaleKeywords,
  getSnsMatch,
  getSnsTrends,
  isSellableKeyword,
  isShoppingTrendKeyword,
  parseGoogleTrendsRss,
  parseNaverKeywordRank,
  resetSnsTrendsCaches,
  variantKey,
  verifyWholesaleKeyword,
} from "../../src/snsTrends.js";
import {
  clearMemoryRegisterQueue,
  enqueueRegisterItem,
} from "../../src/registerQueue.js";

const GOOGLE_RSS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rss xmlns:atom="http://www.w3.org/2005/Atom" xmlns:ht="https://trends.google.com/trending/rss" version="2.0">
<channel><title>Daily Search Trends</title>
<item>
  <title>가습기 추천</title>
  <ht:approx_traffic>500+</ht:approx_traffic>
  <pubDate>Tue, 22 Dec 2026 19:40:00 -0800</pubDate>
  <ht:news_item>
    <ht:news_item_title>겨울철 가습기 추천 &amp; 관리법</ht:news_item_title>
    <ht:news_item_url>https://example.com/news/1</ht:news_item_url>
    <ht:news_item_source>예시일보</ht:news_item_source>
  </ht:news_item>
</item>
<item>
  <title>토트넘 홋스퍼 fc</title>
  <ht:approx_traffic>1000+</ht:approx_traffic>
  <ht:news_item>
    <ht:news_item_title>토트넘 감독 교체설</ht:news_item_title>
    <ht:news_item_url>https://example.com/news/2</ht:news_item_url>
  </ht:news_item>
</item>
<item>
  <title>에르노패딩</title>
  <ht:approx_traffic>200+</ht:approx_traffic>
  <ht:news_item><ht:news_item_title>명품 패딩 인기</ht:news_item_title></ht:news_item>
</item>
<item>
  <title>문재인</title>
  <ht:approx_traffic>200+</ht:approx_traffic>
</item>
</channel></rss>`;

const NAVER_RANKS = {
  "50000000": [["경량패딩", 1], ["에르노패딩", 2], ["원피스", 3], ["무스탕", 4], ["몽클레어패딩", 5]],
  "50000001": [["나이키운동화", 1], ["백팩", 2], ["캐리어", 3], ["14k귀걸이", 4], ["방한화", 5]],
  "50000002": [["핸드크림", 1], ["마스크팩", 2], ["샴푸", 3]],
  "50000003": [["가습기", 1], ["노트북", 2], ["삼성ai안경", 3], ["무전기", 4]],
  "50000004": [["행거", 1], ["화장대", 2], ["수납장", 3], ["식탁", 4]],
  "50000005": [["레고", 1], ["키즈패딩", 2]],
  "50000006": [["사과", 1], ["오메가3", 2]],
  "50000007": [["노스페이스패딩", 1], ["핫팩", 2], ["등산화", 3]],
  "50000008": [["텀블러", 1], ["빨래건조대", 2], ["가습기", 3], ["다이어리", 4], ["크리스마스트리", 5], ["전자담배", 6]],
  "50000009": [["일본여행", 1], ["신세계상품권", 2]],
};

function naverResponse(cid) {
  const ranks = (NAVER_RANKS[cid] || []).map(([keyword, rank]) => ({
    rank,
    keyword,
    linkId: keyword,
  }));
  return new Response(
    JSON.stringify({
      statusCode: 200,
      returnCode: 0,
      range: "2026.12.17. ~ 2026.12.23.",
      ranks,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

/** 네이버 데이터랩·Google 트렌드 RSS만 응답하는 최소 stub. 나머지는 404(교차 시그널 없음). */
function trendFetchStub({ domeggook = false } = {}) {
  const counts = { naver: 0, google: 0, domeggook: 0, other: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const target = String(input);
    if (target.includes("datalab.naver.com/shoppingInsight/getCategoryKeywordRank.naver")) {
      counts.naver += 1;
      const body = new URLSearchParams(String(init?.body || ""));
      return naverResponse(body.get("cid"));
    }
    if (target.startsWith("https://trends.google.com/trending/rss")) {
      counts.google += 1;
      return new Response(GOOGLE_RSS, { status: 200, headers: { "Content-Type": "text/xml" } });
    }
    if (domeggook && target.includes("domeggook.com")) {
      counts.domeggook += 1;
      const parsed = new URL(target);
      const kw = parsed.searchParams.get("kw") || "인기";
      return new Response(
        JSON.stringify({
          domeggook: {
            header: { numberOfItems: 10, currentPage: 1, itemsPerPage: "2", numberOfPages: 5, sort: "ha" },
            list: {
              item: [
                {
                  no: "1000" + counts.domeggook,
                  title: kw + " 수납 파우치 세트",
                  price: "12000",
                  unitQty: "1",
                  thumb: "//cdn1.domeggook.com/a_330",
                  deli: { who: "P", fee: "3000", add: "false", fromOversea: "false" },
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }
    counts.other += 1;
    return new Response("not found", { status: 404 });
  };
  return {
    counts,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const request = (path, init, env) =>
  worker.fetch(new Request("https://app.example" + path, init), env || {});

test("Google 트렌드 KR RSS를 파싱해 제목·검색량·관련 기사를 읽는다", () => {
  const items = parseGoogleTrendsRss(GOOGLE_RSS);
  assert.equal(items.length, 4);
  assert.equal(items[0].title, "가습기 추천");
  assert.equal(items[0].approxTraffic, "500+");
  assert.equal(items[0].newsTitle, "겨울철 가습기 추천 & 관리법");
  assert.equal(items[0].newsUrl, "https://example.com/news/1");
});

test("Google 급상승 검색어 중 판매 가능한 상품 키워드만 통과시킨다", () => {
  assert.equal(isShoppingTrendKeyword("가습기 추천"), true);
  assert.equal(isShoppingTrendKeyword("토트넘 홋스퍼 fc"), false);
  assert.equal(isShoppingTrendKeyword("문재인"), false);
  // 브랜드(지재권) 키워드는 상품 단어가 들어 있어도 제외한다.
  assert.equal(isShoppingTrendKeyword("에르노패딩"), false);
});

test("판매 불가 키워드(뉴스·여행·브랜드·금지 품목)를 거른다", () => {
  assert.equal(isSellableKeyword("텀블러"), true);
  assert.equal(isSellableKeyword("가습기"), true);
  assert.equal(isSellableKeyword("일본여행"), false);
  assert.equal(isSellableKeyword("신세계상품권"), false);
  assert.equal(isSellableKeyword("전자담배"), false);
  assert.equal(isSellableKeyword("에르노패딩"), false);
  assert.equal(isSellableKeyword("12345"), false);
});

test("키워드를 6개 카테고리 칩으로 분류한다", () => {
  assert.equal(categorizeKeyword("경량패딩"), "winter");
  assert.equal(categorizeKeyword("핫팩"), "winter");
  assert.equal(categorizeKeyword("스노우체인"), "camping");
  assert.equal(categorizeKeyword("등산화"), "camping");
  assert.equal(categorizeKeyword("행거"), "living");
  assert.equal(categorizeKeyword("수납장"), "living");
  assert.equal(categorizeKeyword("텀블러"), "kitchen");
  assert.equal(categorizeKeyword("가습기"), "kitchen");
  assert.equal(categorizeKeyword("핸드크림"), "petbeauty");
  assert.equal(categorizeKeyword("강아지패딩"), "petbeauty");
  assert.equal(categorizeKeyword("노트북"), "digital");
  assert.equal(categorizeKeyword("다이어리"), "digital");
  // 규칙에 없으면 네이버 분야로 보정한다.
  assert.equal(categorizeKeyword("미확인키워드", "스포츠/레저"), "camping");
});

test("수식어만 다른 검색어를 같은 변형 묶음으로 본다", () => {
  assert.equal(variantKey("여성패딩"), "패딩");
  assert.equal(variantKey("여자롱패딩"), "패딩");
  assert.equal(variantKey("경량패딩"), "패딩");
  assert.equal(variantKey("가열식가습기"), "가습기");
  assert.equal(variantKey("2027탁상달력"), "탁상달력");
  assert.notEqual(variantKey("핫팩"), variantKey("패딩"));
});

test("네이버 데이터랩 인기 검색어 응답을 순위대로 파싱한다", () => {
  const parsed = parseNaverKeywordRank({
    range: "2026.12.17. ~ 2026.12.23.",
    ranks: [
      { rank: 2, keyword: "빨래건조대", linkId: "빨래건조대" },
      { rank: 1, keyword: "텀블러", linkId: "텀블러" },
      { rank: 3, keyword: "  ", linkId: "" },
    ],
  });
  assert.equal(parsed.range, "2026.12.17. ~ 2026.12.23.");
  assert.deepEqual(parsed.items.map((item) => item.keyword), ["텀블러", "빨래건조대"]);
  assert.equal(parsed.items[0].rank, 1);
});

test("도매 인기 상품명에서 반복 핵심 구매 키워드를 뽑는다", () => {
  const tokens = extractWholesaleKeywords([
    "겨울 방한 패딩 조끼 남녀공용",
    "방한 패딩 조끼 세트",
    "가습기 대용량 미니가습기",
    "가습기 무드등",
    "무료배송 특가 세트",
  ]);
  const map = Object.fromEntries(tokens.map((entry) => [entry.keyword, entry.count]));
  assert.equal(map["가습기"], 2);
  assert.equal(map["패딩"], 2);
  assert.equal(map["조끼"], 2);
  assert.equal(map["세트"], undefined); // 불용어
  assert.equal(map["무료배송"], undefined);
});

test("도매 검증은 실제 상품명·인기 키워드와 교차 확인한다", () => {
  const wholesale = {
    ok: true,
    products: [
      { name: "볼케이노 불멍 가습기 대용량", nameLower: "볼케이노 불멍 가습기 대용량", sourceName: "도매꾹" },
      { name: "방한 패딩 조끼", nameLower: "방한 패딩 조끼", sourceName: "오너클랜" },
    ],
    topics: ["핫팩", "텀블러"],
  };
  const hit = verifyWholesaleKeyword("가습기", wholesale);
  assert.equal(hit.count, 1);
  assert.deepEqual(hit.sources, ["도매꾹"]);
  const topicHit = verifyWholesaleKeyword("텀블러", wholesale);
  assert.equal(topicHit.count, 1);
  assert.deepEqual(topicHit.sources, ["인기 키워드"]);
  assert.equal(verifyWholesaleKeyword("무전기", wholesale).count, 0);
});

test("목록 조립: 브랜드·금지 품목 제외, 변형 묶음, 순위·필수 필드·도매 검증 배지", () => {
  const naver = {
    ok: true,
    categories: [
      {
        cid: "50000008",
        name: "생활/건강",
        ok: true,
        items: [
          { rank: 1, keyword: "텀블러" },
          { rank: 2, keyword: "가습기" },
          { rank: 3, keyword: "전자담배" },
          { rank: 4, keyword: "여성패딩" },
        ],
      },
      {
        cid: "50000000",
        name: "패션의류",
        ok: true,
        items: [
          { rank: 1, keyword: "경량패딩" },
          { rank: 2, keyword: "에르노패딩" },
          { rank: 3, keyword: "원피스" },
        ],
      },
    ],
  };
  const google = { ok: true, shoppingItems: [{ keyword: "가습기 추천", approxTraffic: "500+", newsTitle: "가습기 추천 기사" }] };
  const wholesale = {
    ok: true,
    products: [{ name: "볼케이노 가습기", nameLower: "볼케이노 가습기", sourceName: "도매꾹" }],
    topics: ["텀블러"],
  };
  const items = buildSnsTrendItems({
    naver,
    google,
    wholesale,
    rangeText: "2026.12.17 ~ 2026.12.23",
    observedAt: "2026-12-23T04:00:00.000Z",
  });
  const keywords = items.map((item) => item.keyword);
  assert.ok(!keywords.includes("전자담배"));
  assert.ok(!keywords.includes("에르노패딩"));
  // 여성패딩·경량패딩은 같은 변형 묶음이라 대표 1개만 남는다.
  const padding = items.find((item) => item.keyword === "경량패딩" || item.keyword === "여성패딩");
  assert.ok(padding);
  assert.equal(keywords.filter((keyword) => keyword.includes("패딩")).length, 1);
  assert.ok(padding.variants.length >= 1);
  const tumbler = items.find((item) => item.keyword === "텀블러");
  assert.equal(tumbler.rank, 1);
  assert.equal(tumbler.windowDays, 7);
  assert.equal(tumbler.isShoppingKeyword, true);
  assert.equal(tumbler.wholesaleVerified, true);
  assert.ok(tumbler.sources.some((source) => source.id === "wholesale-cross"));
  assert.match(tumbler.signalSummary, /네이버 데이터랩/);
  assert.match(tumbler.sourceUrl, /^https:\/\/datalab\.naver\.com\//);
  assert.equal(tumbler.observedAt, "2026-12-23T04:00:00.000Z");
  const humidifier = items.find((item) => item.keyword === "가습기");
  assert.equal(humidifier.wholesaleVerified, true);
  const googleOnly = items.find((item) => item.keyword === "가습기 추천");
  assert.ok(googleOnly);
  assert.equal(googleOnly.source, "google-trends");
});

test("GET /api/sns-trends 는 실제 소스 상태와 최대 30개 키워드를 반환한다", async () => {
  resetSnsTrendsCaches();
  const stub = trendFetchStub();
  try {
    const response = await request("/api/sns-trends", undefined, {});
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.windowDays, 7);
    assert.ok(data.items.length > 0 && data.items.length <= 30);
    for (const field of ["keyword", "rank", "category", "source", "sourceLabel", "signalSummary", "sourceUrl", "observedAt", "windowDays", "isShoppingKeyword"]) {
      assert.ok(Object.hasOwn(data.items[0], field), field + " 필드 누락");
    }
    assert.equal(data.sources.naverShopping.ok, true);
    assert.equal(data.sources.naverShopping.categoriesOk, 7);
    // 제외 분야는 이유와 함께 included:false 로 표시한다.
    const excluded = data.sources.naverShopping.categories.filter((category) => !category.included);
    assert.equal(excluded.length, 3);
    assert.ok(excluded.every((category) => typeof category.reason === "string" && category.reason));
    assert.equal(data.sources.googleTrends.ok, true);
    assert.equal(data.sources.googleTrends.items, 4);
    assert.equal(data.sources.googleTrends.shoppingMatched, 1);
    // 공개 SNS 피드는 연결하지 못했음을 그대로 표시한다.
    assert.equal(data.sources.snsPublic.ok, false);
    assert.ok(data.sources.snsPublic.error);
    // 브랜드·금지 품목은 목록에 없다.
    const keywords = data.items.map((item) => item.keyword);
    assert.ok(!keywords.includes("전자담배"));
    assert.ok(!keywords.includes("에르노패딩"));
    assert.ok(!keywords.includes("노스페이스패딩"));
    // 카테고리 필터용 카운트 합이 전체와 같다.
    assert.equal(data.categoryCounts.all, data.items.length);
  } finally {
    stub.restore();
  }
});

test("category·q 필터는 캐시된 목록에 적용되고 순위를 다시 매긴다", async () => {
  resetSnsTrendsCaches();
  const stub = trendFetchStub();
  try {
    const all = await (await request("/api/sns-trends", undefined, {})).json();
    const winter = await (await request("/api/sns-trends?category=winter", undefined, {})).json();
    assert.ok(winter.items.length > 0);
    assert.ok(winter.items.every((item) => item.category === "winter"));
    assert.equal(winter.items[0].rank, 1);
    assert.ok(winter.items[0].overallRank >= 1);
    assert.ok(winter.total < all.total);

    const search = await (await request("/api/sns-trends?q=" + encodeURIComponent("가습"), undefined, {})).json();
    assert.ok(search.items.length > 0);
    assert.ok(search.items.every((item) => item.keyword.includes("가습") || item.signalSummary.includes("가습")));
  } finally {
    stub.restore();
  }
});

test("6시간 캐시: 같은 날 두 번째 호출은 재수집하지 않고 refresh=1이면 다시 수집한다", async () => {
  resetSnsTrendsCaches();
  const stub = trendFetchStub();
  const env = {};
  const url = new URL("https://app.example/api/sns-trends");
  const ctx = { waitUntil: (promise) => promise };
  try {
    const first = await getSnsTrends(env, url, { fetcher: globalThis.fetch, ctx, origin: "https://app.example" });
    assert.equal(first.cache.hit, "miss");
    const naverCalls = stub.counts.naver;
    assert.equal(naverCalls, 7);
    const second = await getSnsTrends(env, url, { fetcher: globalThis.fetch, ctx, origin: "https://app.example" });
    assert.equal(second.cache.hit, "memory");
    assert.equal(stub.counts.naver, naverCalls);
    assert.deepEqual(second.items.map((item) => item.keyword), first.items.map((item) => item.keyword));

    const refreshed = await getSnsTrends(
      env,
      new URL("https://app.example/api/sns-trends?refresh=1"),
      { fetcher: globalThis.fetch, ctx, origin: "https://app.example" },
    );
    assert.equal(refreshed.cache.hit, "refresh");
    assert.equal(stub.counts.naver, naverCalls + 7);
  } finally {
    stub.restore();
  }
});

test("도매 교차 시그널: 인기 상품명에 키워드가 있으면 wholesaleVerified 가 붙는다", async () => {
  resetSnsTrendsCaches();
  const stub = trendFetchStub({ domeggook: true });
  try {
    const data = await (
      await request("/api/sns-trends", undefined, { DOMEGGOOK_API_KEY: "test" })
    ).json();
    // 스텁 상품명은 "{인기 키워드} 수납 파우치 세트" 라서 수납·텀블러 등이 교차 확인된다.
    assert.equal(data.sources.wholesaleCross.ok, true);
    assert.ok(data.sources.wholesaleCross.productsScanned > 0);
    assert.ok(data.items.some((item) => item.wholesaleVerified && item.wholesaleSources.length));
  } finally {
    stub.restore();
  }
});

test("GET /api/sns-trends/match 는 4대 소싱처 매칭 요약을 반환하고 5분 캐시한다", async () => {
  resetSnsTrendsCaches();
  const original = globalThis.fetch;
  let domeggookCalls = 0;
  globalThis.fetch = async (input, init) => {
    const target = String(input);
    if (target.includes("domeggook.com")) {
      domeggookCalls += 1;
      const parsed = new URL(target);
      const keyword = parsed.searchParams.get("kw") || "";
      return new Response(
        JSON.stringify({
          domeggook: {
            header: { numberOfItems: 23, currentPage: 1, itemsPerPage: "2", numberOfPages: 12, sort: "a" },
            list: {
              item: [
                {
                  no: "10001",
                  title: keyword + " 무선 가습기",
                  price: "15000",
                  unitQty: "1",
                  thumb: "//cdn1.domeggook.com/a_330",
                  deli: { who: "P", fee: "3000", add: "false", fromOversea: "false" },
                },
                {
                  no: "10002",
                  title: keyword + " 미니 가습기",
                  price: "9900",
                  unitQty: "1",
                  thumb: "//cdn1.domeggook.com/b_330",
                  deli: { who: "P", fee: "2500", add: "false", fromOversea: "false" },
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const response = await request(
      "/api/sns-trends/match?keyword=" + encodeURIComponent("가습기"),
      undefined,
      { DOMEGGOOK_API_KEY: "test" },
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.keyword, "가습기");
    assert.equal(Object.keys(data.sources).length, 4);
    assert.equal(data.sources.domeggook.ok, true);
    assert.equal(data.sources.domeggook.total, 23);
    assert.equal(data.sources.domeggook.minPrice, 9900);
    assert.equal(data.sources.domeggook.maxPrice, 15000);
    assert.equal(data.sources.domemae.ok, true);
    assert.equal(data.sources.ownerclan.ok, false); // 인증 미설정을 정직하게 표시
    assert.equal(data.sources.domesin.ok, false);
    assert.equal(data.summary.okCount, 2);
    assert.equal(data.summary.minPrice, 9900);
    assert.equal(data.cache.hit, "miss");

    const callsAfterFirst = domeggookCalls;
    const second = await (
      await request(
        "/api/sns-trends/match?keyword=" + encodeURIComponent("가습기"),
        undefined,
        { DOMEGGOOK_API_KEY: "test" },
      )
    ).json();
    assert.equal(second.cache.hit, "memory");
    assert.equal(domeggookCalls, callsAfterFirst);
  } finally {
    globalThis.fetch = original;
  }
});

test("match API는 keyword가 없으면 400, POST는 405를 반환한다", async () => {
  const empty = await request("/api/sns-trends/match", undefined, {});
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).ok, false);

  const post = await request("/api/sns-trends/match?keyword=가습기", { method: "POST" }, {});
  assert.equal(post.status, 405);
  assert.equal((await request("/api/sns-trends", { method: "POST" }, {})).status, 405);
});

test("등록 대기열: originTag sns 저장·counts.sns·origin=sns 필터·기본 정렬", async () => {
  clearMemoryRegisterQueue();
  const env = {};
  const base = {
    source: "domeggook",
    wholesalePrice: 12000,
    shippingFee: 3000,
    minOrder: 1,
    stock: 100,
    sourceUrl: "https://domeggook.com/10001",
  };
  const now = (seconds) => new Date(Date.UTC(2026, 11, 23, 0, 0, seconds));
  const normal = await enqueueRegisterItem(env, { ...base, itemNo: "N1", title: "일반 상품" }, now(1));
  const sns = await enqueueRegisterItem(
    env,
    {
      ...base,
      itemNo: "SNS1",
      title: "SNS 인기 상품",
      originTag: "sns",
      trendScope: "최근 7일 SNS 인기 · 가습기",
      trendRank: 2,
    },
    now(2),
  );
  const trending = await enqueueRegisterItem(
    env,
    { ...base, itemNo: "TR1", title: "급등 상품", originTag: "trending", trendScope: "도매꾹 인기상품순", trendRank: 1 },
    now(3),
  );
  assert.equal(sns.item.originTag, "sns");
  assert.equal(sns.item.trendScope, "최근 7일 SNS 인기 · 가습기");
  assert.equal(sns.item.trendRank, 2);

  const filtered = await (await request("/api/register-queue?origin=sns", undefined, env)).json();
  assert.equal(filtered.ok, true);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].id, sns.item.id);
  assert.equal(filtered.counts.sns, 1);
  assert.equal(filtered.counts.trending, 1);
  assert.equal(filtered.counts.total, 3);

  const sorted = await (await request("/api/register-queue", undefined, env)).json();
  assert.equal(sorted.items[0].id, trending.item.id);
  assert.equal(sorted.items[1].id, sns.item.id);
  assert.equal(sorted.items[2].id, normal.item.id);

  const invalid = await request("/api/register-queue?origin=unknown", undefined, env);
  assert.equal(invalid.status, 400);
});
