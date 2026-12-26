import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeClaim,
  buildPersuasiveDetail,
  CLAIM_RULES_VERSION,
  compactClaimText,
  flattenFacts,
  guardGeneratedCopy,
  normalizeClaimText,
  verifyCopy,
  verifyPersuasiveDetail,
} from "../../public/lib/copyEngine.js";

const ruleIds = (text) => analyzeClaim(text).map((v) => v.ruleId);

test("normalizeClaimText strips tags, entities and zero-width characters", () => {
  assert.equal(normalizeClaimText("<b>완</b>치\u200B효과"), "완 치효과");
  assert.equal(normalizeClaimText("A&amp;B&nbsp;100％"), "A&B 100%");
  assert.equal(compactClaimText("부 작 용 - 없음"), "부작용없음");
});

test("허위·과장·의료·인증·금지 표현을 주장별로 분류한다", () => {
  assert.ok(ruleIds("이 약은 완치 효과가 있습니다").includes("CURE_CLAIM"));
  assert.ok(ruleIds("부작용 없음 안심하고 드세요").includes("ZERO_SIDE_EFFECT"));
  assert.ok(ruleIds("의사 추천 제품").includes("EXPERT_ENDORSEMENT"));
  assert.ok(ruleIds("판매 1위 상품").includes("RANK_FIRST"));
  assert.ok(ruleIds("완벽 방수 커버").includes("ABSOLUTE_GUARANTEE"));
  assert.ok(ruleIds("KC 인증 획득").includes("KC_CERT"));
  assert.ok(ruleIds("특허 받은 구조").includes("PATENT"));
  assert.ok(ruleIds("무료배송 상품").includes("FREE_SHIPPING"));
  assert.ok(ruleIds("당일 출고 보장").includes("SAME_DAY_SHIPPING"));
  assert.ok(ruleIds("1+1 행사").includes("BUNDLE_PROMO"));
  assert.ok(ruleIds("업계 최저가").includes("LOWEST_PRICE"));
  assert.ok(ruleIds("항균 99.9% 세정제").includes("ANTIMICROBIAL_RATE"));
  assert.ok(ruleIds("식약처 승인 제품").includes("FDA_MFDS"));
});

test("타사 상표(한글·영문·제로폭 우회)와 금지 품목을 차단한다", () => {
  assert.ok(ruleIds("나이키 스타일 운동화").includes("TRADEMARK"));
  assert.ok(ruleIds("NIKE 호환 깔창").includes("TRADEMARK_EN"));
  assert.ok(ruleIds("나이\u200B키 운동화").some((id) => id === "TRADEMARK"));
  assert.ok(ruleIds("전자담배 액상").includes("BANNED_GOODS"));
  // "식품 보관용기"처럼 카테고리 문맥 단어는 차단이 아닌 검토(review)로 보낸다.
  const review = analyzeClaim("식품 보관용기로 쓰세요");
  assert.equal(review.find((v) => v.ruleId === "BANNED_GOODS_REVIEW")?.severity, "review");
});

test("공백·기호 우회 표기도 잡는다(evasion 표시)", () => {
  const spaced = analyzeClaim("완·치 기대하세요");
  const hit = spaced.find((v) => v.ruleId === "CURE_CLAIM");
  assert.ok(hit, "완·치 가 CURE_CLAIM 으로 잡혀야 한다");
  assert.equal(hit.evasion, true);
  assert.ok(ruleIds("부 작 용 제로").includes("ZERO_SIDE_EFFECT"));
  assert.ok(ruleIds("100프로 만족").includes("PERCENT_100"));
});

test("검증된 사실(facts)이 있으면 100%·무료배송·KC 표시를 허용한다", () => {
  const ok = verifyCopy(
    { productName: "면 100% 타월", sellingPoints: ["면 100%", "무료배송"], facts: { material: "면 100%", shipping: { free: true } } },
    { checkDisclosures: false },
  );
  assert.equal(ok.decision, "pass");
  assert.deepEqual(ok.violations, []);

  const noFact = verifyCopy(
    { productName: "면 100% 타월", sellingPoints: ["무료배송"] },
    { checkDisclosures: false },
  );
  assert.equal(noFact.decision, "block");
  assert.deepEqual(
    noFact.violations.map((v) => v.ruleId).sort(),
    ["FREE_SHIPPING", "PERCENT_100"],
  );
  // 숫자가 달라도 사실이 다르면(99.9% vs 99%) 근거가 아니다.
  const wrongNumber = verifyCopy(
    { sellingPoints: ["항균 99.9%"], facts: [{ key: "test.antimicrobial", value: "99%" }] },
    { checkDisclosures: false },
  );
  assert.ok(wrongNumber.violations.some((v) => v.ruleId === "ANTIMICROBIAL_RATE"));
});

test("verifyCopy: block 이 하나라도 있으면 점수와 무관하게 통과하지 않는다", () => {
  const result = verifyCopy(
    {
      productName: "완벽 방수 보온 텀블러",
      sellingPoints: ["보온 12시간", "부작용 없음", "가벼운 무게"],
      detailHtml: "<div>원산지 대한민국 · 제조자 A · A/S 010-0000-0000 · 배송 · 반품</div>",
    },
    { checkDisclosures: true },
  );
  assert.equal(result.decision, "block");
  assert.equal(result.passed, false);
  assert.ok(result.score < 100);
  assert.equal(result.rulesVersion, CLAIM_RULES_VERSION);
});

test("필수 고지(원산지·제조자·A/S·배송·반품)가 비면 review 와 missingFacts 로 남는다", () => {
  const result = verifyCopy({
    productName: "수납정리함",
    sellingPoints: ["정리함"],
    detailHtml: "<div><h2>수납정리함</h2><p>주방에서 쓰기 좋아요.</p></div>",
  });
  assert.equal(result.decision, "review");
  assert.ok(result.missingFacts.includes("원산지(제조국)"));
  assert.ok(result.missingFacts.includes("제조자/수입자"));
  assert.ok(result.missingFacts.includes("A/S 책임자·연락처"));
  assert.ok(result.missingFacts.includes("배송 안내"));
  assert.ok(result.missingFacts.includes("교환·반품 안내"));
});

test("guardGeneratedCopy 는 차단 문장을 제거하고 상품명을 안전한 원본으로 되돌린다", () => {
  const guarded = guardGeneratedCopy(
    {
      productName: "1위 보온 텀블러",
      sellingPoints: ["보온 12시간", "100% 만족 보장", "KC 인증 완료"],
      searchTags: ["텀블러"],
    },
    [],
    "스테인리스 보온 텀블러",
  );
  assert.equal(guarded.productName, "스테인리스 보온 텀블러");
  assert.deepEqual(guarded.sellingPoints, ["보온 12시간"]);
  assert.equal(guarded.claims.productNameReverted, true);
  assert.equal(guarded.claims.dropped.length, 2);
  assert.equal(guarded.claims.decision, "pass");
});

test("flattenFacts 는 배열·중첩 객체를 같은 키 맵으로 다룬다", () => {
  const map = flattenFacts({ shipping: { free: true }, specs: ["32cm"] });
  assert.deepEqual(map.get("shipping.free"), ["true"]);
  assert.deepEqual(map.get("specs"), ["32cm"]);
  const fromArray = flattenFacts([{ key: "origin", value: "대한민국" }]);
  assert.deepEqual(fromArray.get("origin"), ["대한민국"]);
});

test("buildPersuasiveDetail: 확인된 사실만으로 조립하고 자동 검수(pass)를 통과한다", () => {
  const facts = {
    useCase: "좁은 싱크대 아래",
    space: "주방",
    material: "ABS 수지",
    size: "32 x 20 x 12 cm",
    origin: "대한민국",
    manufacturer: "(주)한빛",
    contact: "아모가 010-2846-8906",
    highlights: ["미끄럼 방지 패드 부착"],
    options: [
      { name: "2단", note: "높이 24cm" },
      { name: "3단", note: "높이 36cm" },
    ],
    shipping: {
      fee: 0,
      free: true,
      leadTime: "평일 오후 2시 이전 주문 시 익영업일 출고",
      returnFee: 5000,
      returnNote: "수령 후 7일 이내 신청",
    },
  };
  const result = buildPersuasiveDetail({
    productName: "ABS 싱크대 수납정리대",
    facts,
    audience: "home",
  });
  assert.equal(result.verification.decision, "pass");
  assert.deepEqual(result.missingFacts, []);
  assert.ok(result.detailHtml.includes("원산지"));
  assert.ok(result.detailHtml.includes("A/S"));
  assert.ok(result.detailHtml.includes("이렇게 사용해 보세요"));
  assert.ok(result.detailHtml.includes("옵션별 차이"));
  assert.ok(result.sellingPoints.some((p) => p.includes("좁은 싱크대 아래")));
  // 같은 결과를 다시 검증해도 통과한다.
  assert.equal(verifyPersuasiveDetail(result, facts).decision, "pass");
});

test("buildPersuasiveDetail: 사실이 없으면 주장을 지어내지 않고 누락 고지를 남긴다", () => {
  const result = buildPersuasiveDetail({ productName: "수납정리함", facts: {} });
  assert.equal(result.verification.decision, "review");
  assert.ok(result.missingFacts.includes("원산지(제조국)"));
  assert.ok(result.missingFacts.includes("제조자/수입자"));
  const joined = result.sellingPoints.join(" ") + result.detailHtml;
  for (const banned of ["무료배송", "1+1", "KC 인증", "당일출고", "최고", "최저가"]) {
    assert.ok(!joined.includes(banned), `사실 없는 "${banned}" 주장이 들어가면 안 된다`);
  }
});

test("buildPersuasiveDetail: 사실 값에 섞인 허위·과장 주장은 거부하고 문구에 쓰지 않는다", () => {
  const result = buildPersuasiveDetail({
    productName: "보온 텀블러",
    facts: {
      material: "완벽 방수 특수 소재",
      origin: "대한민국",
      manufacturer: "A사",
      contact: "010-0000-0000",
      highlights: ["100% 효과 보장", "보온 12시간"],
      shipping: { fee: 3000, leadTime: "익영업일 출고", returnNote: "7일 이내" },
    },
  });
  assert.ok(result.rejectedFacts.some((f) => f.path === "material"));
  assert.ok(!result.detailHtml.includes("완벽 방수"));
  assert.ok(!result.sellingPoints.some((p) => p.includes("보온 12시간") === false && p.includes("효과")));
  assert.ok(result.sellingPoints.includes("보온 12시간"));
  assert.equal(result.verification.decision, "pass");
});
