import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCoupangMarketSearchUrl,
  buildMarketSearchQuery,
  COUPANG_SEARCH_BASE,
} from "../../public/lib/marketSearch.js";

test("시장 최저가 검색어는 대괄호 브랜드·홍보 문구·구분자를 덜어낸다", () => {
  assert.equal(
    buildMarketSearchQuery(
      "[노네타] KC인증 120X9cm 아동 유아 니트 쁘띠목도리 도매꾹 최저가 크리스마스 선물 구성",
    ),
    "120X9cm 아동 유아 니트 쁘띠목도리 크리스마스 선물",
  );
  assert.equal(
    buildMarketSearchQuery("(이거찜) 에센셜 스카프 울 베이직 목도리 롱 180 소프트 머플러"),
    "에센셜 스카프 울 베이직 목도리 롱 180",
  );
  assert.equal(
    buildMarketSearchQuery("난연소재 현관문 고무패킹 6.3M/도어패킹 문풍지 방풍"),
    "난연소재 현관문 고무패킹 6.3M 도어패킹 문풍지 방풍",
  );
});

test("시장 최저가 검색 URL은 쿠팡 검색 주소와 인코딩된 검색어로 만든다", () => {
  const url = buildCoupangMarketSearchUrl("외풍차단 프리미엄 U자 문풍지 틈새막이 10M");
  assert.ok(url.startsWith(COUPANG_SEARCH_BASE));
  assert.equal(
    decodeURIComponent(url.slice(COUPANG_SEARCH_BASE.length)),
    "외풍차단 프리미엄 U자 문풍지 틈새막이 10M",
  );
});

test("검색어는 최대 7단어·60자로 줄이고 빈 이름은 빈 URL을 돌려준다", () => {
  assert.equal(
    buildMarketSearchQuery("하나 둘 셋 넷 다섯 여섯 일곱 여덟 아홉"),
    "하나 둘 셋 넷 다섯 여섯 일곱",
  );
  assert.ok(buildMarketSearchQuery("가".repeat(100)).length <= 60);
  assert.equal(buildMarketSearchQuery("   "), "");
  assert.equal(buildCoupangMarketSearchUrl(""), "");
  assert.equal(buildCoupangMarketSearchUrl(null), "");
});

test("정리 후 검색어가 비면 원문 상품명을 그대로 쓴다", () => {
  assert.equal(buildMarketSearchQuery("[무료배송] 도매꾹 최저가"), "[무료배송] 도매꾹 최저가");
  assert.ok(buildCoupangMarketSearchUrl("최저가").length > COUPANG_SEARCH_BASE.length);
});

test("마진·금지어·KC 목록은 이 기능으로 바뀌지 않는다", async () => {
  const trending = await import("../../src/trending.js");
  assert.ok(trending.BRAND_WORDS.length + trending.BANNED_WORDS.length >= 58);
  assert.ok(trending.REVIEW_WORDS.length >= 31);
});
