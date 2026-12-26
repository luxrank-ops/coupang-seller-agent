/**
 * 공격적 설득 상세 카피 엔진 (설득 카피 생성기 + 허위·과장 검증기)
 *
 * 목적: "금액이 경쟁사보다 비싸더라도 살 수 있게, 제재 안 당하는 선에서 공격적으로"
 * 상품을 설명한다. 즉 ① 구체적 사용 장면과 사실(스펙)로 설득하되 ② 허위·과장·
 * 타사 상표·KC 위반·금지어·근거 없는 약속은 생성 단계에서 만들지 않고, 마지막에
 * 검증기(verifyCopy)가 한 번 더 차단한다.
 *
 * 브라우저(public)와 Worker(src/copyEngine.js 가 재수출)가 같은 규칙을 쓴다.
 * 순수 함수만 두고 네트워크·DOM 에 의존하지 않는다.
 */

export const CLAIM_RULES_VERSION = "2026-12-26.1";

/* ── 정규화 / 우회 탐지 ───────────────────────────────────────────────── */

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const SCRIPT_STYLE = /<(script|style)[^>]*>[\s\S]*?<\/\1>/gi;

/** 마크다운 펜스나 HTML 를 걷어내고 보이는 글자만 남긴다(엔티티 해석·NFKC). */
export function normalizeClaimText(text) {
  let s = String(text ?? "");
  s = s.replace(SCRIPT_STYLE, " ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|section)>/gi, "\n");
  s = s.replace(/<[^>]*>/g, " ");
  s = s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
  s = s.normalize("NFKC");
  s = s.replace(ZERO_WIDTH, "");
  s = s.replace(/[ \t\u00a0]+/g, " ").replace(/\n\s*\n+/g, "\n");
  return s.trim();
}

/** 공백·구두점·기호를 지운 우회 탐지용 사본(예: "완·치", "부 작 용"). */
export function compactClaimText(text) {
  return normalizeClaimText(text)
    .toLocaleLowerCase("ko-KR")
    .replace(/[\s\-_.,·:;!?'"“”‘’()\[\]{}<>~`|/\\*^%$#@+=]/g, "");
}

/* ── 금칙어 사전 ──────────────────────────────────────────────────────── */

/** 타사 상표·브랜드(한글 + 영문 별칭). 상품명·카피에 있으면 자동 등록 대상에서 차단. */
export const TRADEMARK_WORDS = [
  "나이키", "아디다스", "뉴발란스", "푸마", "반스", "컨버스", "크록스",
  "디즈니", "산리오", "포켓몬", "짱구", "카카오프렌즈", "라인프렌즈", "뽀로로",
  "스투시", "노스페이스", "몽클레어", "구찌", "루이비통", "샤넬", "에르메스",
  "코치", "폴로", "챔피언", "아이폰", "갤럭시", "다이슨", "발뮤다", "르크루제",
  "스타벅스", "코카콜라", "펩시", "맥도날드", "레고", "닌텐도", "플레이스테이션",
];

export const TRADEMARK_ALIASES = [
  "nike", "adidas", "newbalance", "puma", "vans", "converse", "crocs", "disney",
  "sanrio", "pokemon", "stussy", "thenorthface", "northface", "moncler", "gucci",
  "louisvuitton", "chanel", "hermes", "coach", "champion", "iphone", "galaxy",
  "dyson", "balmuda", "lecreuset", "starbucks", "cocacola", "pepsi", "mcdonald",
  "lego", "nintendo", "playstation",
];

/** 판매 금지 품목(강한 차단). */
export const BANNED_GOODS_BLOCK = [
  "성인용품", "성인용", "19금", "주류", "담배", "전자담배", "의약품", "처방",
  "다이어트약", "도검", "칼날", "화약", "총기", "짝퉁", "이미테이션", "정품아님",
];

/** 카테고리 문맥에 따라 정상 사용도 가능한 단어(검토로 보냄). */
export const BANNED_GOODS_REVIEW = [
  "건강기능식품", "화장품", "기능성화장품", "식품", "먹거리", "복제",
];

/* ── 주장(claim) 규칙 ─────────────────────────────────────────────────── */

/**
 * requiredFact 가 있으면 "검증된 사실(facts)"에 같은 근거가 있을 때만 허용한다.
 *   · "key1|key2@토큰" — @ 뒤 토큰이 사실 값에 포함돼야 인정(없으면 매치 속 첫 숫자).
 *   · 토큰이 없는 spec 은 사실 키 존재만 확인.
 */
export const CLAIM_RULES = [
  {
    id: "CURE_CLAIM", severity: "block", category: "medical",
    source: "완\\s*치|치료\\s*(?:효과|제|법|약)|(?:질병|통증|염증|아토피|관절염|불면증|탈모|당뇨|혈압)[^.!?\\n]{0,12}(?:치료|예방|완화|개선|해결)|면역력\\s*(?:강화|증진|상승)|혈액\\s*순환\\s*(?:개선|촉진)|다이어트\\s*(?:효과|약)",
    flags: "giu",
    reason: "질병 치료·예방·효능 단정은 의약품·건강기능식품 오인 표시로 제재 대상",
  },
  {
    id: "ZERO_SIDE_EFFECT", severity: "block", category: "medical",
    source: "부\\s*작\\s*용\\s*(?:이|은|도|가)?\\s*(?:전혀\\s*)?(?:없|제로|0)|무\\s*해|안전\\s*성\\s*100",
    flags: "giu",
    reason: "부작용 없음·무해 단정은 허위·과장 표시",
  },
  {
    id: "EXPERT_ENDORSEMENT", severity: "block", category: "medical",
    source: "(?:의사|약사|한의사|전문의|피부과|병원|임상)[^.!?\\n]{0,12}(?:추천|인정|보증|처방|검증)",
    flags: "giu",
    reason: "의료 전문가 추천·임상 검증 단정은 근거 없는 표시",
  },
  {
    id: "RANK_FIRST", severity: "block", category: "ranking",
    source: "(?<![0-9])(?:1|l|I|일)\\s*위|top\\s*1",
    flags: "giu", requiredFact: "ranking|award",
    reason: "근거 없는 1위·순위 표시는 비교광고·허위 표시",
  },
  {
    id: "ABSOLUTE_GUARANTEE", severity: "block", category: "exaggeration",
    source: "(?:절대|무조건|완벽(?:하게|한)?|영구\\s*적?)\\s*(?:안전|보장|차단|방수|해결|안\\s*깨|안\\s*찢|안\\s*고장|성공)",
    flags: "giu",
    reason: "절대·완벽·무조건 보증 표현은 과장 광고",
  },
  {
    id: "SUPERLATIVE", severity: "review", category: "exaggeration",
    source: "(?:세계|국내|업계|국민)\\s*(?:최초|유일|최고|최대)|최강|최고급|최상급|독보적|유일무이|압도적|국민템|베스트셀러|(?:가장|제일)\\s*(?:좋은|강력|뛰어난|인기)",
    flags: "giu", requiredFact: "award|ranking|test.result",
    reason: "최상급 표현은 조사·시험 근거가 있어야 사용 가능",
  },
  {
    id: "PERCENT_100", severity: "block", category: "exaggeration",
    source: "(?:100|백)\\s*(?:%|퍼센트|프로)",
    flags: "giu",
    requiredFact: "material|ingredient|composition|spec|specs|소재|재질@100%",
    reason: "100% 단정은 검증된 소재·성분 혼용률(예: 면 100%) 외에는 과장",
  },
  {
    id: "ANTIMICROBIAL_RATE", severity: "block", category: "performance",
    source: "(?:항균|살균|탈취|제균|유해\\s*균)[^.!?\\n]{0,10}\\d{1,3}(?:\\.\\d+)?\\s*(?:%|배)",
    flags: "giu", requiredFact: "cert.kc|test.antimicrobial|test.report",
    reason: "항균·탈취 수치는 시험성적서 근거가 필요",
  },
  {
    id: "KC_CERT", severity: "block", category: "certification",
    source: "(?:KC|케이\\s*씨|국가\\s*통합)\\s*(?:안전\\s*)?(?:인증|마크|획득|완료|통과)|안전\\s*확인\\s*(?:신고|완료|필)",
    flags: "giu", requiredFact: "cert.kc|kc",
    reason: "KC 인증 표시는 인증번호·모델 일치 근거가 필요",
  },
  {
    id: "PATENT", severity: "block", category: "certification",
    source: "특\\s*허\\s*(?:받은|등록|기술|제품|출원|획득)",
    flags: "giu", requiredFact: "cert.patent|patent",
    reason: "특허 표시는 특허번호 등록 근거가 필요(출원≠등록)",
  },
  {
    id: "FDA_MFDS", severity: "block", category: "certification",
    source: "FDA|임상\\s*(?:시험|검증)|식약처\\s*(?:인증|승인|허가)",
    flags: "giu", requiredFact: "cert.fda|cert.mfds",
    reason: "FDA·식약처 인증·임상 표시는 증빙이 필요",
  },
  {
    id: "FREE_SHIPPING", severity: "block", category: "shipping",
    source: "무\\s*료\\s*배\\s*송|배송비\\s*(?:무료|0\\s*원|없음)|공짜\\s*배송",
    flags: "giu", requiredFact: "shipping.free",
    reason: "무료배송 약속은 실제 배송 정책이 확인돼야 함",
  },
  {
    id: "SAME_DAY_SHIPPING", severity: "block", category: "shipping",
    source: "(?:당일|오늘)\\s*(?:출고|발송|도착)|(?:내일|익일)\\s*도착|24\\s*시간\\s*내\\s*(?:출고|발송)",
    flags: "giu", requiredFact: "shipping.leadTime",
    reason: "당일·내일 출고/도착 약속은 공급사 출고 조건이 확인돼야 함",
  },
  {
    id: "FREE_RETURN", severity: "review", category: "shipping",
    source: "무\\s*료\\s*(?:반품|교환|환불)|평생\\s*A\\s*/?\\s*S|언제든\\s*(?:반품|환불)",
    flags: "giu", requiredFact: "return.policy",
    reason: "무료 반품·평생 A/S 약속은 판매자 정책으로 확인돼야 함",
  },
  {
    id: "BUNDLE_PROMO", severity: "block", category: "promotion",
    source: "(?<![0-9])(?:\\d{1,2}\\s*\\+\\s*\\d{1,2})(?!\\d)|사은\\s*품|덤\\s*증정",
    flags: "giu", requiredFact: "promotion.bundle",
    reason: "1+1·사은품·증정은 실제 구성과 행사 근거가 필요",
  },
  {
    id: "FAKE_URGENCY", severity: "review", category: "promotion",
    source: "마감\\s*임박|오늘\\s*만|한정\\s*(?:수량|특가)|품절\\s*임박|조기\\s*소진|선착순|마지막\\s*\\d*\\s*개",
    flags: "giu", requiredFact: "promotion.period|stock.quantity",
    reason: "긴박감 표현은 실제 기간·재고 근거가 필요",
  },
  {
    id: "DISCOUNT_CLAIM", severity: "review", category: "promotion",
    source: "\\d{1,3}\\s*%\\s*할인|정가\\s*\\d|소비자가|기존가|할인\\s*전\\s*가",
    flags: "giu", requiredFact: "pricing.reference",
    reason: "할인율·정가 표시는 실제 판매 이력·기준가 근거가 필요",
  },
  {
    id: "LOWEST_PRICE", severity: "block", category: "exaggeration",
    source: "최저가\\s*(?:보장|도전)?|(?:가장|제일)\\s*(?:싼|저렴)|업계\\s*최저|역대\\s*최저",
    flags: "giu",
    reason: "최저가·최저가 보장 표현은 가격 비교 근거 없이 사용 금지(자동 카피 차단)",
  },
  {
    id: "COMPETITOR_COMPARE", severity: "review", category: "comparison",
    source: "타사|경쟁사|다른\\s*제품보다|타\\s*브랜드|비교\\s*불가|국산보다",
    flags: "giu",
    reason: "경쟁사·타사 비교는 실명·근거 없는 비교광고 위험(자기 옵션 비교로 대체)",
  },
  {
    id: "REVIEW_SOCIAL_PROOF", severity: "review", category: "proof",
    source: "(?:써\\s*본|사용해\\s*본)\\s*분들|입소문|후기\\s*폭주|재구매율|만족도\\s*\\d|판매\\s*량\\s*\\d|누적\\s*판매|구매\\s*후기\\s*\\d",
    flags: "giu", requiredFact: "stats|review.aggregate|stats.sales",
    reason: "후기·판매량·재구매율 수치는 집계 근거가 필요",
  },
  {
    id: "NATURAL_CERT", severity: "review", category: "performance",
    source: "무\\s*독\\s*성|무\\s*향\\s*료|무\\s*화\\s*학|천연\\s*100|유기\\s*농|저\\s*자\\s*극\\s*보장|비건\\s*인증",
    flags: "giu", requiredFact: "material.cert|cert.organic",
    reason: "무독성·천연·유기농 주장은 인증·시험 근거가 필요",
  },
];

const TRADEMARK_KO = new RegExp(TRADEMARK_WORDS.join("|"), "giu");
const TRADEMARK_EN = new RegExp(
  TRADEMARK_ALIASES.map((a) => `(?<![a-z])${a}(?![a-z])`).join("|"),
  "giu",
);
const BANNED_BLOCK_RE = new RegExp(BANNED_GOODS_BLOCK.join("|"), "giu");
const BANNED_REVIEW_RE = new RegExp(BANNED_GOODS_REVIEW.join("|"), "giu");

/** 한 문장(또는 본문)에서 주장 위반 후보를 찾는다. facts 대조는 verifyCopy 가 한다. */
export function analyzeClaim(text, options = {}) {
  const field = options.field || null;
  const plain = normalizeClaimText(text);
  if (!plain) return [];
  const compact = compactClaimText(plain);
  const violations = [];
  const seen = new Set();

  const push = (rule, matched, index, evasion) => {
    const key = rule.id + "|" + index;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({
      ruleId: rule.id,
      severity: rule.severity,
      category: rule.category,
      field,
      matched: String(matched).replace(/\s+/g, " ").trim().slice(0, 120),
      index: index ?? null,
      reason: rule.reason,
      requiredFact: rule.requiredFact || null,
      evasion: Boolean(evasion),
    });
  };

  for (const rule of CLAIM_RULES) {
    const plainRe = new RegExp(rule.source, rule.flags);
    const hits = [...plain.matchAll(plainRe)];
    if (hits.length) {
      hits.slice(0, 3).forEach((hit, i) => push(rule, hit[0], hit.index ?? i, false));
      continue;
    }
    // 우회(공백·구두점·제로폭 제거) 사본에서만 잡히면 evasion 표시.
    const compactRe = new RegExp(rule.source, rule.flags);
    const compactHits = [...compact.matchAll(compactRe)];
    if (compactHits.length) {
      compactHits.slice(0, 2).forEach((hit, i) => push(rule, hit[0], hit.index ?? i, true));
    }
  }
  for (const [re, id, severity, reason] of [
    [TRADEMARK_KO, "TRADEMARK", "block", "타사 상표·브랜드 표시는 상표권 침해·지재권 제재 위험"],
    [TRADEMARK_EN, "TRADEMARK_EN", "block", "타사 브랜드 영문 표시는 상표권 침해 위험"],
    [BANNED_BLOCK_RE, "BANNED_GOODS", "block", "쿠팡 판매 금지·인허가 품목 키워드"],
    [BANNED_REVIEW_RE, "BANNED_GOODS_REVIEW", "review", "별도 자격·허가 검토가 필요한 카테고리 키워드"],
  ]) {
    const hits = [...plain.matchAll(new RegExp(re.source, re.flags))];
    if (hits.length) {
      hits.slice(0, 2).forEach((hit, i) => push({ id, severity, category: "trademark", reason }, hit[0], hit.index ?? i, false));
    } else {
      const compactHits = [...compact.matchAll(new RegExp(re.source, re.flags))];
      if (compactHits.length && id !== "BANNED_GOODS_REVIEW") {
        compactHits.slice(0, 1).forEach((hit, i) => push({ id, severity, category: "trademark", reason }, hit[0], hit.index ?? i, true));
      }
    }
  }
  return violations;
}

/* ── 사실(facts) 대조 ─────────────────────────────────────────────────── */

/** facts(배열 {key,value} | 중첩 객체)를 소문자 키 → 값 목록 맵으로 펼친다. */
export function flattenFacts(facts) {
  const map = new Map();
  const add = (key, value) => {
    const k = String(key || "").trim().toLowerCase();
    if (!k || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((item) => add(k, item));
      return;
    }
    if (typeof value === "object") {
      for (const [childKey, childValue] of Object.entries(value)) {
        add(k + "." + childKey, childValue);
      }
      return;
    }
    const s = typeof value === "boolean" ? (value ? "true" : "false") : String(value).trim();
    if (!s) return;
    map.set(k, [...(map.get(k) || []), s]);
  };
  if (Array.isArray(facts)) {
    for (const entry of facts) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.key !== undefined) {
        add(entry.key, entry.value);
        if (entry.unit && entry.value !== undefined && entry.value !== null)
          add(entry.key, `${entry.value}${entry.unit}`);
      } else {
        for (const [k, v] of Object.entries(entry)) add(k, v);
      }
    }
  } else if (facts && typeof facts === "object") {
    for (const [k, v] of Object.entries(facts)) add(k, v);
  }
  return map;
}

function factValues(map, keySpec) {
  const keys = String(keySpec).split("|").map((k) => k.trim().toLowerCase()).filter(Boolean);
  const values = [];
  for (const key of keys) {
    if (map.has(key)) values.push(...map.get(key));
    // "specs" 같은 상위 키를 요청하면 specs.* 도 인정
    for (const [k, v] of map.entries()) {
      if (k.startsWith(key + ".")) values.push(...v);
    }
  }
  return values;
}

/**
 * requiredFact("key@token" 또는 "key")를 사실 맵과 대조한다.
 * 토큰이 없으면 매치 문구의 첫 숫자를 토큰으로 쓴다(항균 99.9% → "99.9").
 * 불리언 사실은 "true" 문자열로 들어오므로 존재 여부만 본다.
 */
export function findFact(map, requiredFact, matchedText = "") {
  if (!requiredFact) return null;
  const [keysPart, tokenPart] = String(requiredFact).split("@");
  let tokens = [];
  if (tokenPart !== undefined && tokenPart !== "") {
    tokens = [tokenPart];
  } else {
    const m = String(matchedText).match(/\d+(?:\.\d+)?/);
    if (m) tokens = [m[0]];
  }
  const values = factValues(map, keysPart).filter((v) => v && v !== "false");
  if (!values.length) return null;
  if (!tokens.length) return { key: keysPart.split("|")[0], value: values[0] };
  for (const token of tokens) {
    const tokNorm = String(token).replace(/\s+/g, "").toLowerCase();
    for (const value of values) {
      const valNorm = String(value).replace(/\s+/g, "").toLowerCase();
      if (valNorm.includes(tokNorm)) return { key: keysPart.split("|")[0], value };
      if (
        tokNorm.endsWith("%") &&
        (valNorm.includes(tokNorm.slice(0, -1)) && /%|퍼센트/.test(valNorm))
      )
        return { key: keysPart.split("|")[0], value };
    }
  }
  return null;
}

/* ── 필수 고지(위탁판매 상세) ─────────────────────────────────────────── */

export const REQUIRED_DISCLOSURES = [
  { id: "DISCLOSURE_ORIGIN", label: "원산지(제조국)", pattern: /원산지|제조국/ },
  { id: "DISCLOSURE_MAKER", label: "제조자/수입자", pattern: /제조(?:자|사|원)|수입자|수입원/ },
  { id: "DISCLOSURE_AS", label: "A/S 책임자·연락처", pattern: /A\/S|에이\s*\/?\s*에스|소비자\s*상담|고객\s*(?:센터|상담)|연락처/ },
  { id: "DISCLOSURE_SHIPPING", label: "배송 안내", pattern: /배송/ },
  { id: "DISCLOSURE_RETURN", label: "교환·반품 안내", pattern: /반품|교환/ },
];

/** 라벨은 있지만 값이 '확인 필요'·'상세 참조' 같은 자리표시자인 고지는 누락으로 본다. */
const DISCLOSURE_PLACEHOLDER =
  /(?:확인\s*필요|미확인|미정|상세\s*(?:페이지\s*)?참조|판매자\s*문의|추후\s*안내|검토\s*필요)/;

function isDisclosureSatisfied(item, text) {
  const re = new RegExp(item.pattern.source, "g");
  let match;
  while ((match = re.exec(text))) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const tail = text.slice(match.index + match[0].length, match.index + match[0].length + 18);
    if (!DISCLOSURE_PLACEHOLDER.test(tail)) return true;
  }
  return false;
}

/* ── 검증기 ───────────────────────────────────────────────────────────── */

/**
 * 카피 묶음 전체를 검증한다.
 * snapshot: { productName?, sellingPoints?: [], detailHtml?, searchTags?: [],
 *             optionNames?: [], description?, facts? }
 * 반환: { passed, decision: "pass"|"review"|"block", violations[], missingFacts[],
 *         warnings[], score, rulesVersion }
 * 점수는 문안 품질 참고용이며, block 이 1건이라도 있으면 통과하지 않는다.
 */
export function verifyCopy(snapshot = {}, options = {}) {
  const facts = snapshot?.facts;
  const factMap = flattenFacts(facts);
  const texts = [];
  if (snapshot?.productName) texts.push({ field: "productName", text: snapshot.productName });
  (Array.isArray(snapshot?.sellingPoints) ? snapshot.sellingPoints : []).forEach((p, i) =>
    texts.push({ field: "sellingPoints", index: i, text: String(p ?? "") }),
  );
  (Array.isArray(snapshot?.searchTags) ? snapshot.searchTags : []).forEach((t, i) =>
    texts.push({ field: "searchTags", index: i, text: String(t ?? "") }),
  );
  (Array.isArray(snapshot?.optionNames) ? snapshot.optionNames : []).forEach((t, i) =>
    texts.push({ field: "optionNames", index: i, text: String(t ?? "") }),
  );
  if (snapshot?.description) texts.push({ field: "description", text: snapshot.description });
  if (snapshot?.detailHtml) texts.push({ field: "detailHtml", text: snapshot.detailHtml });

  const violations = [];
  for (const entry of texts) {
    for (const v of analyzeClaim(entry.text, { field: entry.field })) {
      // 검증된 사실이 같은 주장을 뒷받침하면 위반에서 제외한다.
      if (v.requiredFact && findFact(factMap, v.requiredFact, v.matched)) continue;
      violations.push({ ...v, index: entry.index ?? null });
    }
  }

  const missingFacts = [];
  const detailText = snapshot?.detailHtml ? normalizeClaimText(snapshot.detailHtml) : "";
  const checkDisclosures =
    options.checkDisclosures ?? Boolean(snapshot?.detailHtml);
  if (checkDisclosures) {
    for (const item of REQUIRED_DISCLOSURES) {
      if (!isDisclosureSatisfied(item, detailText)) {
        missingFacts.push(item.label);
        violations.push({
          ruleId: item.id,
          severity: "review",
          category: "disclosure",
          field: "detailHtml",
          matched: null,
          index: null,
          reason: `필수 고지 누락: ${item.label}`,
          requiredFact: null,
          evasion: false,
        });
      }
    }
  }

  const blocks = violations.filter((v) => v.severity === "block").length;
  const reviews = violations.filter((v) => v.severity === "review").length;
  const decision = blocks > 0 ? "block" : reviews > 0 ? "review" : "pass";
  const score = Math.max(0, 100 - blocks * 35 - reviews * 8);
  const warnings = [];
  if (violations.some((v) => v.evasion))
    warnings.push("공백·기호를 지운 우회 표기에서 차단 표현이 감지됐습니다.");
  return {
    passed: decision === "pass",
    decision,
    violations,
    missingFacts,
    warnings,
    score,
    rulesVersion: CLAIM_RULES_VERSION,
  };
}

/**
 * AI 생성 카피를 안전하게 다듬는다. 차단(block) 위반 문장을 제거하고,
 * 상품명은 안전한 원본(fallbackName)으로 되돌린다. 검토(review) 위반은 남겨
 * 사람이 보게 violations 로 돌려준다.
 */
export function guardGeneratedCopy(copy = {}, facts = [], fallbackName = "") {
  const productNameFlagged = verifyCopy({ productName: copy.productName || "", facts }).violations
    .some((v) => v.field === "productName" && v.severity === "block");
  const productName = productNameFlagged && fallbackName ? fallbackName : copy.productName || "";
  const keptPoints = [];
  const dropped = [];
  for (const point of Array.isArray(copy.sellingPoints) ? copy.sellingPoints : []) {
    const flagged = verifyCopy({ sellingPoints: [point], facts }).violations
      .some((v) => v.severity === "block");
    if (flagged) dropped.push(point);
    else keptPoints.push(point);
  }
  const verification = verifyCopy(
    {
      productName,
      sellingPoints: keptPoints,
      searchTags: copy.searchTags || [],
      facts,
    },
    { checkDisclosures: false },
  );
  return {
    ...copy,
    productName,
    sellingPoints: keptPoints,
    claims: {
      decision: verification.decision,
      violations: verification.violations,
      dropped,
      productNameReverted: productNameFlagged && Boolean(fallbackName),
      rulesVersion: CLAIM_RULES_VERSION,
    },
  };
}

/* ── 공격적 설득 카피 생성기 ──────────────────────────────────────────── */

export const COPY_TONES = ["friendly", "concise", "premium"];
export const COPY_AUDIENCES = ["home", "office", "outdoor", "gift", "general"];

const AUDIENCE_PLACE = {
  home: "집 안",
  office: "사무실·업무 공간",
  outdoor: "차량·야외",
  gift: "선물",
  general: "일상",
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function readFactPath(facts, path) {
  if (Array.isArray(facts)) {
    const hit = facts.find(
      (entry) => entry && String(entry.key || "").toLowerCase() === path.toLowerCase(),
    );
    return hit ? hit.value : undefined;
  }
  if (facts && typeof facts === "object") {
    let cur = facts;
    for (const part of path.split(".")) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[part];
    }
    return cur;
  }
  return undefined;
}

function factText(value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.filter(Boolean).map((v) => String(v).trim()).filter(Boolean).join(", ");
  return String(value).trim();
}

function safeImageUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
  } catch {
    /* ignore */
  }
  return "";
}

/**
 * 사실(facts)만으로 "공감 → 사용 장면 → 사양 사실 → 자기 옵션 비교 → 구매 불안 제거"
 * 구조의 상세 카피를 조립한다. facts 밖의 수치·인증·약속은 만들지 않으며,
 * 결과는 verifyCopy 로 자동 검수한다.
 *
 * facts 예시:
 * {
 *   useCase: "좁은 싱크대 아래", space: "주방",
 *   highlights: ["미끄럼 방지 패드 부착", "..."],   // 검증된 특징
 *   material: "ABS 수지", size: "32 x 20 x 12 cm", weight: "420 g", color: "화이트",
 *   package: ["본체 1개", "패드 2개"], model: "ST-320",
 *   origin: "대한민국", manufacturer: "(주)한빛", contact: "아모가 010-2846-8906",
 *   options: [{ name: "2단", note: "높이 24cm" }, { name: "3단", note: "높이 36cm" }],
 *   shipping: { fee: 0, free: true, leadTime: "평일 오후 2시 이전 주문 시 당일 또는 익영업일 출고", returnFee: 5000, returnNote: "수령 후 7일 이내" },
 * }
 */
export function buildPersuasiveDetail(input = {}) {
  const productName = String(input.productName || "").trim().slice(0, 160);
  const facts = input.facts || {};
  const factMap = flattenFacts(facts);
  const audience = COPY_AUDIENCES.includes(input.audience) ? input.audience : "general";
  const tone = COPY_TONES.includes(input.tone) ? input.tone : "friendly";
  const place = AUDIENCE_PLACE[audience];
  const rejectedFacts = [];
  const missingFacts = [];

  const fact = (path) => {
    const raw = readFactPath(facts, path);
    const text = factText(raw);
    if (!text) return "";
    const flagged = analyzeClaim(text).some(
      (v) => v.severity === "block" && !(v.requiredFact && findFact(factMap, v.requiredFact, v.matched)),
    );
    if (flagged) {
      rejectedFacts.push({ path, value: text });
      return "";
    }
    return text;
  };

  const useCase = fact("useCase");
  const space = fact("space");
  const highlights = (Array.isArray(facts.highlights) ? facts.highlights : facts.highlights ? [facts.highlights] : [])
    .map((h) => factText(h))
    .filter((h) => h && !rejectedFacts.some((r) => r.value === h))
    .filter((h) => !analyzeClaim(h).some((v) => v.severity === "block" && !(v.requiredFact && findFact(factMap, v.requiredFact, v.matched))));
  const material = fact("material");
  const size = fact("size");
  const weight = fact("weight");
  const color = fact("color");
  const packageText = factText(facts.package);
  const model = fact("model");
  const origin = fact("origin");
  const manufacturer = fact("manufacturer");
  const contact = fact("contact");
  const options = Array.isArray(facts.options) ? facts.options.filter(Boolean) : [];
  const shipping = facts.shipping && typeof facts.shipping === "object" ? facts.shipping : {};
  const shipFee = shipping.fee !== undefined && shipping.fee !== null ? Number(shipping.fee) : null;
  const shipFree = shipping.free === true || shipFee === 0;
  const leadTime = factText(shipping.leadTime);
  const returnFee = shipping.returnFee !== undefined && shipping.returnFee !== null ? Number(shipping.returnFee) : null;
  const returnNote = factText(shipping.returnNote);

  const where = space || place;
  const target = useCase || "생활용품";

  // ① 공감 훅 (사실 주장 없음)
  const hook =
    `${where}에서 ${target} 쓰실 자리가 마땅치 않아 번거로우셨나요? ` +
    `놓을 공간과 크기부터 비교해 고르실 수 있게, 확인된 사양만 담았습니다.`;

  // ② 사용 장면
  const scene = useCase
    ? `${where}에 두고 ${useCase}에 사용해 보세요.${size ? ` 크기는 ${size}이니 놓으실 자리와 먼저 비교해 주세요.` : ""}`
    : "";

  // ③ 사양 사실
  const specParts = [];
  if (material) specParts.push(`소재는 ${material}`);
  if (size) specParts.push(`크기는 ${size}`);
  if (weight) specParts.push(`무게는 ${weight}`);
  if (color) specParts.push(`색상은 ${color}`);
  if (packageText) specParts.push(`구성품은 ${packageText}`);
  if (model) specParts.push(`모델명은 ${model}`);
  const specSentence = specParts.length ? specParts.join(", ") + "입니다." : "";

  // ④ 자기 옵션 비교 우위 (경쟁사 실명·비교 금지 → 자기 상품 옵션만 비교)
  const optionLine = options.length
    ? "옵션별 차이: " +
      options
        .map((opt) => `${factText(opt?.name)}${factText(opt?.note) ? `(${factText(opt.note)})` : ""}`)
        .filter((s) => s && s !== "()")
        .join(" / ")
    : "";

  // ⑤ 구매 불안 제거 (확인된 정책만)
  const reassuranceParts = [];
  if (shipFree) reassuranceParts.push("배송비 무료");
  else if (shipFee !== null && Number.isFinite(shipFee)) reassuranceParts.push(`배송비 ${shipFee.toLocaleString("ko-KR")}원`);
  if (leadTime) reassuranceParts.push(`출고: ${leadTime}`);
  if (returnNote) reassuranceParts.push(`교환·반품: ${returnNote}`);
  if (returnFee !== null && Number.isFinite(returnFee)) reassuranceParts.push(`반품비 ${returnFee.toLocaleString("ko-KR")}원`);
  if (contact) reassuranceParts.push(`문의(A/S): ${contact}`);
  const reassurance = reassuranceParts.length ? reassuranceParts.join(" · ") : "";

  const sellingPoints = [];
  highlights.slice(0, 3).forEach((h) => sellingPoints.push(h));
  if (scene && sellingPoints.length < 4) sellingPoints.push(scene);
  if (specSentence && sellingPoints.length < 4) sellingPoints.push(specSentence);
  if (reassurance && sellingPoints.length < 4) sellingPoints.push(reassurance);
  if (!sellingPoints.length)
    sellingPoints.push("공급사 상세에서 확인된 소재·규격·구성을 입력하면 핵심 포인트를 만들어 드립니다.");

  // 상품 정보 고시(위탁판매 필수 고지)
  const disclosureRows = [
    ["품명 및 모델명", [productName, model].filter(Boolean).join(" / ")],
    ["제조자/수입자", manufacturer || "확인 필요"],
    ["제조국(원산지)", origin || "확인 필요"],
    ["A/S 책임자와 연락처", contact || "확인 필요"],
  ];
  if (!manufacturer) missingFacts.push("제조자/수입자");
  if (!origin) missingFacts.push("원산지(제조국)");
  if (!contact) missingFacts.push("A/S 책임자·연락처");

  const shippingNoticeParts = [];
  if (shipFree) shippingNoticeParts.push("배송비: 무료");
  else if (shipFee !== null && Number.isFinite(shipFee)) shippingNoticeParts.push(`배송비: ${shipFee.toLocaleString("ko-KR")}원`);
  if (leadTime) shippingNoticeParts.push(`출고: ${leadTime}`);
  if (!shippingNoticeParts.length)
    shippingNoticeParts.push("배송비와 출고 일정은 상품 상세의 배송 안내를 확인해 주세요.");

  const returnNoticeParts = [];
  if (returnNote) returnNoticeParts.push(returnNote);
  if (returnFee !== null && Number.isFinite(returnFee)) returnNoticeParts.push(`반품비 ${returnFee.toLocaleString("ko-KR")}원`);
  returnNoticeParts.push("상품 하자·오배송은 판매자 부담으로 교환·반품을 도와드립니다.");
  if (!returnNote) returnNoticeParts.unshift("단순 변심 시 수령 후 7일 이내 신청할 수 있습니다.");

  const sections = [];
  sections.push(`<section style="padding:28px 16px;background:#f8f9fc;border-radius:12px;margin-bottom:20px;text-align:center;">
    <h1 style="margin:0 0 10px;font-size:24px;line-height:1.4;color:#17243b;">${escapeHtml(productName || "상품 상세 안내")}</h1>
    <p style="margin:0 auto;max-width:640px;font-size:15px;line-height:1.7;color:#34445c;">${escapeHtml(hook)}</p>
  </section>`);

  if (scene) {
    sections.push(`<section style="padding:18px 22px;border:1px solid #d6deeb;border-radius:12px;margin-bottom:16px;">
    <h2 style="margin:0 0 8px;font-size:18px;color:#4338ca;">이렇게 사용해 보세요</h2>
    <p style="margin:0;font-size:15px;line-height:1.7;color:#17243b;">${escapeHtml(scene)}</p>
  </section>`);
  }

  const specRows = [];
  if (material) specRows.push(["소재", material]);
  if (size) specRows.push(["크기", size]);
  if (weight) specRows.push(["무게", weight]);
  if (color) specRows.push(["색상", color]);
  if (packageText) specRows.push(["구성품", packageText]);
  if (model) specRows.push(["모델명", model]);
  if (specRows.length) {
    sections.push(`<section style="padding:18px 22px;border:1px solid #d6deeb;border-radius:12px;margin-bottom:16px;">
    <h2 style="margin:0 0 10px;font-size:18px;color:#4338ca;">확인된 사양</h2>
    <table style="width:100%;border-collapse:collapse;font-size:14px;color:#17243b;">
      ${specRows.map(([k, v]) => `<tr><th style="text-align:left;width:110px;padding:6px 8px;background:#f3f5fa;border:1px solid #d6deeb;">${escapeHtml(k)}</th><td style="padding:6px 8px;border:1px solid #d6deeb;">${escapeHtml(v)}</td></tr>`).join("\n      ")}
    </table>
  </section>`);
  }

  if (optionLine) {
    sections.push(`<section style="padding:18px 22px;border:1px solid #d6deeb;border-radius:12px;margin-bottom:16px;">
    <h2 style="margin:0 0 8px;font-size:18px;color:#4338ca;">옵션별 차이</h2>
    <p style="margin:0;font-size:15px;line-height:1.7;color:#17243b;">${escapeHtml(optionLine)}</p>
  </section>`);
  }

  sections.push(`<section style="padding:18px 22px;border:1px solid #d6deeb;border-radius:12px;margin-bottom:16px;">
    <h2 style="margin:0 0 10px;font-size:18px;color:#4338ca;">상품 정보 고시</h2>
    <table style="width:100%;border-collapse:collapse;font-size:14px;color:#17243b;">
      ${disclosureRows.map(([k, v]) => `<tr><th style="text-align:left;width:160px;padding:6px 8px;background:#f3f5fa;border:1px solid #d6deeb;">${escapeHtml(k)}</th><td style="padding:6px 8px;border:1px solid #d6deeb;">${escapeHtml(v)}</td></tr>`).join("\n      ")}
    </table>
  </section>`);

  sections.push(`<section style="padding:18px 22px;background:#f3f5fa;border-radius:12px;font-size:13px;line-height:1.7;color:#34445c;">
    <h2 style="margin:0 0 10px;font-size:16px;color:#17243b;">구매 전 확인사항</h2>
    <div style="margin-bottom:8px;"><strong>[배송 안내]</strong><br/>${escapeHtml(shippingNoticeParts.join(" · "))}</div>
    <div><strong>[교환 및 반품 안내]</strong><br/>${escapeHtml(returnNoticeParts.join(" · "))}</div>
  </section>`);

  const detailHtml = `<div style="max-width:860px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Noto Sans KR',sans-serif;color:#17243b;">${sections.join("\n")}</div>`;

  const tagSource = [productName, useCase, space, material, ...(Array.isArray(input.tags) ? input.tags : [])]
    .filter(Boolean)
    .join(" ");
  const searchTags = [
    ...new Set(
      tagSource
        .split(/[\s,>/·()]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && t.length <= 20),
    ),
  ].slice(0, 20);

  const snapshot = { productName, sellingPoints, detailHtml, searchTags, facts };
  const verification = verifyCopy(snapshot);
  const allMissing = [...new Set([...missingFacts, ...verification.missingFacts])];
  return {
    productName,
    searchTags,
    sellingPoints,
    detailHtml,
    tone,
    audience,
    rejectedFacts,
    missingFacts: allMissing,
    verification,
    guidance:
      "확인된 사실(facts)만으로 조립했습니다. facts 에 없는 수치·인증·배송 약속은 추가하지 마세요.",
  };
}

/** 생성된 설득 카피를 다른 사실(facts)로 다시 검증할 때 쓰는 헬퍼. */
export function verifyPersuasiveDetail(copy = {}, facts = []) {
  return verifyCopy(
    {
      productName: copy.productName || "",
      sellingPoints: copy.sellingPoints || [],
      detailHtml: copy.detailHtml || "",
      searchTags: copy.searchTags || [],
      facts,
    },
  );
}
