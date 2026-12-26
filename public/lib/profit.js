/* ── 단위 손익(Unit Economics) 엔진 ─────────────────────────────────────
 * 쿠팡 판매가 1건에서 실제로 남는 돈을 계산한다.
 *  - 쿠팡 판매수수료(카테고리별, 기본 10.8%)
 *  - 광고비(매출 대비 %), 기대 반품 손실(반품률 × 반품 1건 비용)
 *  - 부가세(일반과세자: (매출 - 세금계산서 받은 매입·수수료·광고비) / 11)
 *  - 포장·기타 고정비
 * 브라우저·Worker·테스트가 같은 함수를 쓴다. 입력이 비거나 이상하면 null(추정하지 않음).
 */
import { DEFAULT_COUPANG_FEE_RATE } from "./margin.js";

const MAX_MONEY = 100000000;
/** 쿠팡 판매수수료 참고값(부가세 별도, 카테고리 평균). 실제는 WING 카테고리 수수료를 확인한다. */
export const CATEGORY_FEE_RATES = Object.freeze({
  // 출처: 쿠팡 마켓플레이스 카테고리별 판매 수수료표(cloud.mkt.coupang.com/Fee-Table, 2019-11-25 기준, 2026-12 재확인 보도).
  // 부가세 별도 요율. 세부 품목마다 다르므로 등록 전 WING 수수료 화면에서 재확인한다.
  default: 0.108, // 가구·주방·완구·스포츠·반려 등(보수적 기본값)
  health: 0.076, // 식품>영양제
  food: 0.106,
  car: 0.10, // 자동차용품 기본
  carElectronics: 0.078, // 차량용 전자기기·방향제·세정제
  living: 0.078, // 생활용품 기본(공구·수납·청소 등 세부는 10.8%)
  beauty: 0.096,
  digital: 0.078,
});

const num = (value, fallback = null) => {
  if (value === null || value === undefined || String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const rate = (value, fallback = 0) => {
  const n = num(value, fallback);
  if (n === null) return null;
  const r = n > 1 ? n / 100 : n;
  return r >= 0 && r < 1 ? r : null;
};
const money = (value, fallback = null) => {
  const n = num(value, fallback);
  if (n === null || n < 0 || n > MAX_MONEY) return null;
  return n;
};

/** 카테고리 키(한글 경로 포함)로 수수료율을 고른다. */
export function feeRateForCategory(category = "") {
  const text = String(category || "").toLowerCase();
  if (/건강기능|영양제|비타민|유산균|루테인|밀크씨슬|오메가|프로폴리스|health/.test(text))
    return CATEGORY_FEE_RATES.health;
  if (/(차량|자동차).*(방향제|세정제|충전기|거치대|전자)|방향제|세정제/.test(text))
    return CATEGORY_FEE_RATES.carElectronics;
  if (/자동차|차량|카매트|블랙박스|세차|car/.test(text)) return CATEGORY_FEE_RATES.car;
  if (/식품|간식|음료|커피|food/.test(text)) return CATEGORY_FEE_RATES.food;
  if (/화장품|뷰티|스킨|beauty/.test(text)) return CATEGORY_FEE_RATES.beauty;
  if (/가전|디지털|컴퓨터|digital/.test(text)) return CATEGORY_FEE_RATES.digital;
  if (/공구|수납|청소|세탁|욕실|조명|안전용품/.test(text)) return CATEGORY_FEE_RATES.default;
  if (/생활용품|living/.test(text)) return CATEGORY_FEE_RATES.living;
  return CATEGORY_FEE_RATES.default;
}

/**
 * 판매가 1건의 손익.
 * @returns {null | {salePrice, coupangFee, adCost, returnLoss, vat, totalCost, netProfit, marginRate, breakEvenAdRate, breakEvenRoas, verdict}}
 */
export function calculateUnitEconomics(input = {}) {
  const salePrice = money(input.salePrice);
  const wholesale = money(input.wholesalePrice);
  const shipping = money(input.shippingFee, 0);
  const packaging = money(input.packagingCost, 0);
  const feeRate = rate(input.coupangFeeRate, DEFAULT_COUPANG_FEE_RATE);
  const adRate = rate(input.adRate, 0);
  const returnRate = rate(input.returnRate, 0);
  const returnCost = money(input.returnCost, 0);
  const vatMode = input.vatMode === "none" ? "none" : "general";
  const purchaseHasInvoice = input.purchaseHasInvoice !== false;
  if ([salePrice, wholesale, shipping, packaging, feeRate, adRate, returnRate, returnCost].some((v) => v === null))
    return null;
  if (salePrice <= 0) return null;

  const coupangFee = Math.round(salePrice * feeRate * 1.1); // 수수료 부가세 포함 청구
  const adCost = Math.round(salePrice * adRate);
  const returnLoss = Math.round(returnRate * returnCost);
  const goodsCost = wholesale + shipping + packaging;
  let vat = 0;
  if (vatMode === "general") {
    const creditable = (purchaseHasInvoice ? wholesale + shipping : 0) + coupangFee + adCost;
    vat = Math.max(0, Math.round((salePrice - creditable) / 11));
  }
  const totalCost = goodsCost + coupangFee + adCost + returnLoss + vat;
  const netProfit = salePrice - totalCost;
  const marginRate = Number(((netProfit / salePrice) * 100).toFixed(1));
  // 광고비를 0으로 둔 이익이 매출의 몇 %인지 = 손익분기 광고비율(부가세 효과 근사 포함)
  const profitBeforeAds = netProfit + adCost - (vatMode === "general" ? Math.round(adCost / 11) : 0);
  const breakEvenAdRate = profitBeforeAds > 0 ? Number(((profitBeforeAds / salePrice) * (vatMode === "general" ? 1.1 : 1) * 100).toFixed(1)) : 0;
  const breakEvenRoas = breakEvenAdRate > 0 ? Math.round(10000 / breakEvenAdRate) : null; // %
  return {
    salePrice,
    coupangFeeRate: feeRate,
    coupangFee,
    adCost,
    returnLoss,
    vat,
    goodsCost,
    totalCost,
    netProfit,
    marginRate,
    breakEvenAdRate,
    breakEvenRoas,
    verdict: netProfit <= 0 ? "loss" : marginRate < 5 ? "thin" : marginRate < 15 ? "ok" : "good",
  };
}

/** 판매가를 쿠팡식 가격 끝자리로 올림(100원 단위, charm=true면 끝자리 900원). */
export function roundPrice(value, { charm = false } = {}) {
  const v = Math.max(100, Math.ceil(Number(value) / 100) * 100);
  if (!charm) return v;
  const thousand = Math.ceil(v / 1000) * 1000;
  return thousand - 100 >= v ? thousand - 100 : thousand + 900;
}

/** 모든 비용 반영 후 목표 순마진율(%)을 만족하는 최소 판매가(100원 단위). 불가능하면 null. */
export function solvePriceForMargin(input = {}, targetMarginRate = 15) {
  const target = num(targetMarginRate, 15);
  if (target === null || target >= 90) return null;
  let lo = 100;
  let hi = MAX_MONEY;
  const ok = (p) => {
    const r = calculateUnitEconomics({ ...input, salePrice: p });
    return r && r.marginRate >= target;
  };
  if (!ok(hi)) return null;
  while (hi - lo > 100) {
    const mid = Math.floor((lo + hi) / 2 / 100) * 100;
    if (mid <= lo) break;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  return roundPrice(hi);
}

/**
 * 경쟁 최저가 기준 가격 전략 추천.
 * - undercut: 최저가-undercut에서도 최소 마진 이상 → 그 가격
 * - hold: 최저가 아래로는 최소 마진 미달이지만 최저가+10% 이내에서 최소 마진 가능 → 최소 마진 가격
 * - skip: 경쟁 불가
 */
export function recommendPrice(input = {}) {
  const lowest = money(input.competitorPrice);
  const minMargin = num(input.minMarginRate, 8);
  const undercut = money(input.undercut, 100);
  const floorPrice = solvePriceForMargin(input, minMargin);
  const targetPrice = solvePriceForMargin(input, num(input.targetMarginRate, 20));
  if (!lowest) {
    return {
      strategy: floorPrice ? "no_competitor" : "skip",
      price: targetPrice ?? floorPrice,
      floorPrice,
      targetPrice,
      economics: targetPrice ? calculateUnitEconomics({ ...input, salePrice: targetPrice }) : null,
      reason: "쿠팡 경쟁 최저가가 없어 목표 마진 가격을 제안합니다(최저가 확인 권장).",
    };
  }
  const undercutPrice = Math.max(100, lowest - undercut);
  const atUndercut = calculateUnitEconomics({ ...input, salePrice: undercutPrice });
  if (atUndercut && atUndercut.marginRate >= minMargin)
    return {
      strategy: "undercut",
      price: undercutPrice,
      floorPrice,
      targetPrice,
      economics: atUndercut,
      reason: `최저가 ${lowest.toLocaleString("ko-KR")}원보다 ${undercut}원 낮춰도 순마진 ${atUndercut.marginRate}%입니다.`,
    };
  if (floorPrice && floorPrice <= Math.round(lowest * 1.1))
    return {
      strategy: "hold",
      price: floorPrice,
      floorPrice,
      targetPrice,
      economics: calculateUnitEconomics({ ...input, salePrice: floorPrice }),
      reason: `최저가 경쟁 시 마진 ${minMargin}% 미달. ${floorPrice.toLocaleString("ko-KR")}원(최저가+${Math.round((floorPrice / lowest - 1) * 100)}%)으로 리뷰·묶음 차별화 필요.`,
    };
  return {
    strategy: "skip",
    price: null,
    floorPrice,
    targetPrice,
    economics: atUndercut,
    reason: "최저가 대비 원가가 높아 최소 마진을 낼 수 없습니다. 소싱처 변경이나 묶음 구성을 검토하세요.",
  };
}

/**
 * 묶음(1개·2개·3개 세트) 구성별 가격·마진. 배송비가 주문당 1회면 묶음일수록 개당 원가가 낮아진다.
 */
export function suggestBundles(input = {}, quantities = [1, 2, 3, 5]) {
  const wholesale = money(input.wholesalePrice);
  const shipping = money(input.shippingFee, 0);
  if (wholesale === null || shipping === null || wholesale <= 0) return [];
  const perOrderShipping = input.shippingPerUnit !== true;
  const target = num(input.targetMarginRate, 20);
  return quantities
    .filter((q) => Number.isInteger(q) && q >= 1 && q <= 50)
    .map((q) => {
      const bundleInput = {
        ...input,
        wholesalePrice: wholesale * q,
        shippingFee: perOrderShipping ? shipping : shipping * q,
      };
      const price = solvePriceForMargin(bundleInput, target);
      const economics = price ? calculateUnitEconomics({ ...bundleInput, salePrice: price }) : null;
      return {
        quantity: q,
        price,
        unitPrice: price ? Math.round(price / q) : null,
        netProfit: economics?.netProfit ?? null,
        marginRate: economics?.marginRate ?? null,
        profitPerUnit: economics ? Math.round(economics.netProfit / q) : null,
      };
    });
}

/** 월 목표 순이익을 내려면 하루 몇 개를 팔아야 하는지. */
export function salesNeededForGoal(netProfitPerSale, monthlyGoal) {
  const unit = num(netProfitPerSale);
  const goal = num(monthlyGoal);
  if (!unit || unit <= 0 || !goal || goal <= 0) return null;
  const monthly = Math.ceil(goal / unit);
  return { monthly, daily: Math.ceil(monthly / 30) };
}
