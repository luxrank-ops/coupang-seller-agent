/* ── 등록 문구 규정 검사(상품명·태그·상세) ───────────────────────────────
 * 쿠팡 등록 반려·판매 정지·과태료로 이어지는 표현을 등록 전에 잡는다.
 *  1) 건강기능식품: 질병 예방·치료 표현, 의약품 오인, 체험기·전문가 추천 등
 *     (건강기능식품법 제8조·표시광고 심의 기준 취지). 위반 시 영업정지·과태료 위험.
 *  2) 일반 과장·부당 광고: 최상급·보장·근거 없는 1위 등(표시광고법 취지).
 *  3) 쿠팡 상품명 작성 규칙: 특수문자 장식, 홍보 문구(무료배송·특가 등), 길이, 반복.
 * 법률 판단이 아니라 '등록 전 1차 필터'다. 결과는 사람이 최종 확인한다.
 */

const rule = (id, pattern, severity, message, suggestion = "") => ({
  id,
  pattern,
  severity,
  message,
  suggestion,
});

/** 건강기능식품·식품에 적용하는 규칙. block = 등록 차단 권장. */
export const HEALTH_RULES = [
  rule("disease-cure", /(치료|완치|치유|낫는|고친다|고쳐)/, "block", "질병 치료 효능 표현은 건강기능식품에 쓸 수 없습니다.", "인정된 기능성 문구(예: '눈 건강에 도움을 줄 수 있음')로 바꾸세요."),
  rule("disease-prevent", /(암|당뇨|고혈압|치매|관절염|간경화|비만치료|탈모치료|불면증|우울증)\s*(예방|개선|치료|억제|효과)/, "block", "특정 질병의 예방·개선 표현은 금지 표현입니다.", "식약처 인정 기능성 문구만 사용하세요."),
  rule("drug-confusion", /(의약품|약효|처방|복용\s*즉시|특효약|명약|신약)/, "block", "의약품으로 오인할 수 있는 표현입니다.", "'건강기능식품' 표기와 기능성 문구를 쓰세요."),
  rule("anti-cancer", /(항암|암\s*세포|면역\s*치료)/, "block", "항암·면역치료 표현은 사용할 수 없습니다."),
  rule("cure-all", /(만병통치|모든\s*질병|만능)/, "block", "만병통치 표현은 금지입니다."),
  rule("no-side-effect", /(부작용\s*(이\s*)?없|무부작용|100%\s*안전)/, "block", "부작용이 없다는 단정 표현은 금지입니다."),
  rule("expert-endorse", /(의사|약사|한의사|교수|전문의)\s*(가\s*)?(추천|강력\s*추천|인증|보증)/, "block", "의사·약사 등 전문가 추천 표현은 금지입니다."),
  rule("testimonial", /(체험\s*후기|복용\s*후기|먹고\s*나서|효과\s*봤)/, "warn", "체험기를 이용한 기능성 광고는 금지될 수 있습니다."),
  rule("weight-loss", /(살\s*빠지|체중\s*감량\s*보장|요요\s*없|지방\s*분해|단기간\s*감량)/, "block", "체중 감량 보장·지방 분해 표현은 금지입니다.", "'체지방 감소에 도움을 줄 수 있음'(인정 원료일 때만)"),
  rule("guarantee", /(효과\s*보장|100%\s*효과|즉효|즉각\s*효과|확실한\s*효과)/, "block", "효과 보장 표현은 금지입니다."),
  rule("not-certified", /(식약처\s*(인증|허가)(?!.*건강기능식품))/, "warn", "'식약처 인증/허가' 대신 '건강기능식품' 인정 표시와 기능성 문구로 쓰세요."),
];

/** 모든 카테고리에 적용하는 과장·부당광고 규칙. */
export const GENERAL_RULES = [
  rule("superlative", /(세계\s*최초|국내\s*최초|업계\s*최고|최고급|최상의|No\.?\s*1|넘버원)/i, "warn", "최상급·최초 표현은 객관적 근거가 없으면 부당광고입니다."),
  rule("rank-claim", /(판매\s*1위|랭킹\s*1위|1위\s*상품|베스트\s*1위)/, "warn", "순위 주장은 출처·기간 근거가 필요합니다."),
  rule("price-guarantee", /(최저가\s*보장|무조건\s*최저가|역대\s*최저가)/, "warn", "가격 보장 표현은 쿠팡 정책상 문제될 수 있습니다."),
  rule("fake-cert", /(KC\s*인증|특허|FDA\s*승인|HACCP)/i, "warn", "인증·특허 표기는 공급사 증빙을 확인한 경우에만 쓰세요."),
  rule("brand-infringe", /(정품\s*(급|스타일)|미러\s*(급|제품|버전)|레플(리카)?|(?<![A-Za-z0-9])st\.?(?![A-Za-z])|스타일\s*(샤넬|구찌|나이키))/i, "block", "타 브랜드 모방·가품 의심 표현은 지재권 침해 위험이 큽니다."),
];

/** 쿠팡 상품명(노출명)에 쓰면 반려·검색 불이익이 생기는 요소. */
export const TITLE_RULES = [
  rule("promo-words", /(무료\s*배송|무배|특가|할인|세일|SALE|사은품|증정|당일\s*발송|오늘\s*출발|이벤트|쿠폰|핫딜)/i, "warn", "상품명에는 홍보·배송 문구를 넣지 않습니다(쿠팡 상품명 가이드)."),
  rule("decor-symbols", /[★☆♥♡◆◇■□▶▷●○◎※【】『』「」〔〕♬♪❤✔✨🔥]/u, "warn", "장식용 특수문자·이모지는 상품명에 쓰지 않습니다."),
  rule("all-caps-shout", /!{2,}|\?{2,}/, "warn", "느낌표·물음표 반복은 피하세요."),
];

const HEALTH_CATEGORY = /(건강기능|영양제|비타민|유산균|프로바이오|루테인|밀크씨슬|오메가|프로폴리스|홍삼|콜라겐|아연|마그네슘|칼슘|건강식품)/;

export function isHealthCategory(category = "", name = "") {
  return HEALTH_CATEGORY.test(String(category) + " " + String(name));
}

function scan(text, rules, field) {
  const findings = [];
  for (const r of rules) {
    const match = String(text || "").match(r.pattern);
    if (match)
      findings.push({
        id: r.id,
        field,
        severity: r.severity,
        match: match[0],
        message: r.message,
        suggestion: r.suggestion || undefined,
      });
  }
  return findings;
}

/** 상품명 구조 점검: 길이·반복 단어. */
export function lintTitle(title = "") {
  const text = String(title || "").trim();
  const findings = scan(text, TITLE_RULES, "title");
  if (text.length > 100)
    findings.push({ id: "title-length", field: "title", severity: "warn", match: String(text.length), message: "상품명이 100자를 넘습니다. 브랜드+제품명+핵심 속성+수량 순으로 줄이세요." });
  if (text && text.length < 8)
    findings.push({ id: "title-short", field: "title", severity: "warn", match: text, message: "상품명이 너무 짧아 검색 노출이 약합니다(핵심 속성·수량을 넣으세요)." });
  const words = text.split(/\s+/).filter((w) => w.length >= 2);
  const counts = new Map();
  for (const w of words) counts.set(w, (counts.get(w) || 0) + 1);
  const repeated = [...counts.entries()].filter(([, c]) => c >= 3).map(([w]) => w);
  if (repeated.length)
    findings.push({ id: "keyword-stuffing", field: "title", severity: "warn", match: repeated.join(","), message: "같은 단어를 3번 이상 반복하면 어뷰징으로 보일 수 있습니다." });
  return findings;
}

/**
 * 상품명·태그·설명을 한꺼번에 점검한다.
 * @returns {{ok:boolean, blocked:boolean, health:boolean, score:number, findings:Array}}
 */
export function checkListingCompliance({ title = "", tags = [], description = "", category = "" } = {}) {
  const health = isHealthCategory(category, title);
  const tagText = (Array.isArray(tags) ? tags : []).join(" ");
  const fields = [
    ["title", title],
    ["tags", tagText],
    ["description", description],
  ];
  const findings = [...lintTitle(title)];
  for (const [field, text] of fields) {
    findings.push(...scan(text, GENERAL_RULES, field));
    if (health) findings.push(...scan(text, HEALTH_RULES, field));
  }
  const blocked = findings.some((f) => f.severity === "block");
  const score = Math.max(0, 100 - findings.reduce((s, f) => s + (f.severity === "block" ? 40 : 10), 0));
  return { ok: findings.length === 0, blocked, health, score, findings };
}

/** 상품명에서 홍보 문구·장식 기호를 걷어낸 안전한 버전. 사실은 바꾸지 않는다. */
export function sanitizeTitle(title = "") {
  return String(title || "")
    .replace(/[★☆♥♡◆◇■□▶▷●○◎※❤✔✨🔥♬♪]/gu, " ")
    .replace(/[【】『』「」〔〕]/g, " ")
    .replace(/(무료\s*배송|무배|특가|핫딜|당일\s*발송|오늘\s*출발|사은품\s*증정|이벤트)/gi, " ")
    .replace(/!{2,}|\?{2,}/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 100);
}
