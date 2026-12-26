/* ── 수익성 기반 소싱 점수·공급사 비교·오늘 할 일 ─────────────────────────
 * 인기 순위가 아니라 '실제로 등록할 가치'로 정렬하기 위한 순수 함수 모음.
 * 브라우저·Worker·테스트가 같은 함수를 쓴다.
 */
import { calculateUnitEconomics, solvePriceForMargin } from "./profit.js";
import { distance as levenshtein } from "./vendor/fastest-levenshtein.js";

const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/**
 * 0~100 점수. 필수 데이터(공급가·배송비)가 없으면 null(추정하지 않음).
 * 역마진·품절·규정 차단은 0점.
 */
export function scoreOpportunity(p = {}) {
  const wholesale = Number(p.wholesalePrice);
  const shipping = p.shippingFee === null || p.shippingFee === undefined || p.shippingFee === "" ? NaN : Number(p.shippingFee);
  if (!Number.isFinite(wholesale) || wholesale <= 0 || !Number.isFinite(shipping)) return null;
  if (p.inStock === false || p.stock === 0 || p.complianceBlocked === true) return { score: 0, grade: "보류", reasons: ["품절 또는 규정 차단"] };
  const input = { wholesalePrice: wholesale, shippingFee: shipping, coupangFeeRate: p.coupangFeeRate, adRate: p.adRate ?? 0.1 };
  const salePrice = Number(p.marketPrice) > 0 ? Number(p.marketPrice) - 100 : solvePriceForMargin(input, 20);
  const econ = salePrice ? calculateUnitEconomics({ ...input, salePrice }) : null;
  if (!econ || econ.netProfit <= 0) return { score: 0, grade: "보류", reasons: ["광고비 10% 가정 시 역마진"], economics: econ };
  const reasons = [];
  const marginPart = clamp01(econ.marginRate / 30); // 30%면 만점
  const profitPart = clamp01(econ.netProfit / 8000); // 건당 8천원이면 만점
  const rank = Number(p.trendRank);
  const trendPart = Number.isFinite(rank) && rank > 0 ? clamp01(1 - (rank - 1) / 100) : 0.3;
  const stock = Number(p.stock);
  const stockPart = Number.isFinite(stock) ? clamp01(stock / 100) : 0.5;
  const moq = Number(p.minOrder);
  const moqPart = !Number.isFinite(moq) || moq <= 1 ? 1 : clamp01(1 - (moq - 1) / 10);
  const snsPart = p.snsMatched ? 1 : 0;
  const score = Math.round(100 * (0.32 * marginPart + 0.22 * profitPart + 0.2 * trendPart + 0.1 * stockPart + 0.08 * moqPart + 0.08 * snsPart));
  if (marginPart >= 0.66) reasons.push(`순마진 ${econ.marginRate}%`);
  if (Number.isFinite(rank) && rank <= 20) reasons.push(`급등 ${rank}위`);
  if (snsPart) reasons.push("SNS 키워드 일치");
  if (stockPart < 0.2) reasons.push("재고 적음");
  if (moqPart < 1) reasons.push(`최소주문 ${moq}개`);
  const grade = score >= 80 ? "최우선" : score >= 65 ? "등록 후보" : score >= 45 ? "추가 조사" : "보류";
  return { score, grade, reasons, economics: econ };
}

/** 규격 토큰(30정·60캡슐·500ml·2개입 등)을 뽑아 동일 상품 판정에 쓴다. */
export function variantTokens(name = "") {
  const text = String(name).toLowerCase().replace(/\s+/g, "");
  const matches = text.match(/\d+(?:\.\d+)?(정|캡슐|포|개입|개|매|ml|l|g|kg|mg|병|박스|팩|세트|롤|p)/g) || [];
  return [...new Set(matches)].sort();
}

const words = (name) =>
  new Set(
    String(name || "")
      .toLowerCase()
      .replace(/[^0-9a-z가-힣\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2),
  );

function unitMap(tokens) {
  const map = new Map();
  for (const t of tokens) {
    const m = t.match(/^(\d+(?:\.\d+)?)(.+)$/);
    if (!m || (m[1] === "1" && /개|박스|세트|팩|병|개입/.test(m[2]))) continue;
    const unit = m[2] === "개입" ? "개" : m[2];
    if (!map.has(unit)) map.set(unit, new Set());
    map.get(unit).add(m[1]);
  }
  return map;
}

/** 이름 유사도(Jaccard). 같은 단위의 규격(30정 vs 60정)이 다르면 다른 상품(0)으로 본다. */
export function sameProductLikelihood(a = "", b = "") {
  const ma = unitMap(variantTokens(a));
  const mb = unitMap(variantTokens(b));
  for (const [unit, values] of ma) {
    const other = mb.get(unit);
    if (other && [...values].sort().join("|") !== [...other].sort().join("|")) return 0;
  }
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  // 띄어쓰기만 다른 같은 이름(캠핑의자 / 캠핑 의자)은 동일 상품으로 본다.
  const compact = (set) => [...set].join("");
  if (compact(wa) === compact(wb)) return 1;
  // 단어 일치: 완전 일치 + 한글 자모 단위 편집거리로 오탈자·붙여쓰기 흡수(접이식의자 ↔ 접이식 의자, 텀블러 ↔ 텀블러컵 X).
  let inter = 0;
  const used = new Set();
  for (const w of wa) {
    if (wb.has(w)) {
      inter += 1;
      used.add(w);
      continue;
    }
    const match = [...wb].find((o) => !used.has(o) && !wa.has(o) && fuzzyWordMatch(w, o));
    if (match) {
      inter += 1;
      used.add(match);
    }
  }
  return Number((inter / (wa.size + wb.size - inter)).toFixed(2));
}

/** 한글 음절을 초·중·종성 자모로 풀어 편집거리를 더 정밀하게 잰다(유니코드 산술, 외부 사전 없음). */
export function toJamo(text = "") {
  let out = "";
  for (const ch of String(text)) {
    const code = ch.charCodeAt(0) - 0xac00;
    if (code < 0 || code > 11171) {
      out += ch;
      continue;
    }
    out += String.fromCharCode(0x1100 + Math.floor(code / 588));
    out += String.fromCharCode(0x1161 + Math.floor((code % 588) / 28));
    if (code % 28) out += String.fromCharCode(0x11a7 + (code % 28));
  }
  return out;
}

/** 두 단어가 사실상 같은지: 3글자 이상이고 자모 편집거리 비율 ≥ 0.85(숫자가 다르면 불일치). */
export function fuzzyWordMatch(a = "", b = "") {
  if (a.length < 3 || b.length < 3) return false;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  const ja = toJamo(a);
  const jb = toJamo(b);
  const ratio = 1 - levenshtein(ja, jb) / Math.max(ja.length, jb.length);
  return ratio >= 0.85;
}

/**
 * 후보 공급사 상품을 배송비 포함 원가(landed cost) 순으로 정렬한다.
 * minSimilarity 미만·배송비 미확인·최소주문 2개 이상은 제외(위탁 1개 발송 기준).
 */
export function rankSuppliers(reference = {}, candidates = [], { minSimilarity = 0.35 } = {}) {
  const refCost =
    Number(reference.wholesalePrice) + (Number(reference.shippingFee) || 0) || null;
  return (Array.isArray(candidates) ? candidates : [])
    .map((c) => {
      const similarity = reference.name ? sameProductLikelihood(reference.name, c.name) : 1;
      const wholesale =
        c.wholesalePrice === null || c.wholesalePrice === undefined || String(c.wholesalePrice).trim() === ""
          ? NaN
          : Number(c.wholesalePrice);
      const shipping = c.shippingFee === null || c.shippingFee === undefined ? NaN : Number(c.shippingFee);
      return { ...c, similarity, landedCost: Number.isFinite(wholesale) && Number.isFinite(shipping) ? wholesale + shipping : null };
    })
    .filter((c) => c.similarity >= minSimilarity && c.landedCost !== null && c.landedCost > 0)
    .filter((c) => !(Number(c.minOrder) > 1))
    .sort((a, b) => a.landedCost - b.landedCost || b.similarity - a.similarity)
    .map((c) => ({ ...c, savingVsReference: refCost ? refCost - c.landedCost : null }));
}

/**
 * 등록 대기열·감시 결과로 '오늘 할 일'을 우선순위대로 만든다(최대 limit개).
 * priority: 100 긴급(품절·역마진) → 80 공급가 인상 → 60 승인 대기 → 40 보류 검토 → 30 등록 후보.
 */
export function buildDailyActions({ queue = [], monitor = [] } = {}, limit = 12) {
  const actions = [];
  for (const m of Array.isArray(monitor) ? monitor : []) {
    if (m.status === "out_of_stock")
      actions.push({ priority: 100, kind: "out_of_stock", title: `품절: ${m.name}`, detail: "쿠팡 일시품절 처리 또는 대체 공급사 찾기", ref: m.id });
    else if (m.status === "margin_danger")
      actions.push({ priority: 95, kind: "margin_danger", title: `역마진: ${m.name}`, detail: (m.alerts || [])[0] || "판매가 인상 또는 판매 중지", ref: m.id });
    else if (m.status === "price_up")
      actions.push({ priority: 80, kind: "price_up", title: `공급가 인상: ${m.name}`, detail: (m.alerts || [])[0] || "판매가 재계산", ref: m.id });
  }
  for (const q of Array.isArray(queue) ? queue : []) {
    if (q.status === "approved")
      actions.push({ priority: 60, kind: "register", title: `등록 실행: ${q.displayTitle || q.title}`, detail: "승인됨 — WING 등록 후 '등록완료' 처리", ref: q.id });
    else if (q.status === "hold")
      actions.push({ priority: 40, kind: "review", title: `보류 검토: ${q.displayTitle || q.title}`, detail: (q.warnings || []).join(", ") || "경고 확인", ref: q.id });
    else if (q.status === "queued") {
      const s = scoreOpportunity(q);
      if (s && s.score >= 65)
        actions.push({ priority: 30 + Math.round(s.score / 10), kind: "candidate", title: `등록 후보(${s.score}점): ${q.displayTitle || q.title}`, detail: s.reasons.join(" · ") || s.grade, ref: q.id });
    }
  }
  const seen = new Set();
  return actions
    .filter((a) => (seen.has(a.kind + a.ref) ? false : seen.add(a.kind + a.ref)))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, limit);
}
