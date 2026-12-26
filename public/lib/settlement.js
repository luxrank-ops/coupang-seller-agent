/* ── WING 판매·정산 CSV → SKU별 실이익·ABC 분류 ─────────────────────────
 * 셀러가 WING에서 내려받은 CSV를 브라우저에서만 읽는다(서버 전송·저장 없음, 개인정보 보호).
 * 컬럼 이름이 버전마다 달라 별칭으로 찾는다. 원가는 사용자가 입력한 SKU별 공급가 표로 붙인다.
 * 정산금액에 이미 수수료·할인이 반영돼 있으므로 다시 빼지 않는다.
 */
import { parseCsv } from "./csv.js";

export const COLUMN_ALIASES = {
  sku: ["판매자상품코드", "업체상품코드", "옵션ID", "옵션 ID", "노출상품ID", "등록상품ID", "상품ID", "sku", "SKU"],
  name: ["등록상품명", "노출상품명", "상품명", "옵션명", "name"],
  quantity: ["판매수량", "구매수량", "수량", "주문수량", "quantity"],
  sales: ["판매금액", "판매액", "결제금액", "매출금액", "sales"],
  settlement: ["정산금액", "정산예정금액", "지급예정금액", "정산액", "settlement"],
  fee: ["판매수수료", "수수료", "fee"],
  returnQty: ["반품수량", "취소수량", "returns"],
  orderId: ["주문번호", "주문ID", "orderId"],
};

function findColumn(headers, aliases) {
  const normalized = headers.map((h) => String(h || "").replace(/\s+/g, "").toLowerCase());
  for (const alias of aliases) {
    const index = normalized.indexOf(alias.replace(/\s+/g, "").toLowerCase());
    if (index >= 0) return index;
  }
  return -1;
}

const toNumber = (value) => {
  const n = Number(String(value ?? "").replace(/[,원\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

/** CSV 텍스트를 SKU별 합계로 묶는다. 같은 행이 두 번 들어오면 한 번만 센다. */
export function aggregateSettlement(text) {
  const rows = parseCsv(String(text || ""));
  if (!rows.length) return { ok: false, error: "CSV가 비어 있습니다.", skus: [] };
  const headers = rows[0];
  const cols = Object.fromEntries(
    Object.entries(COLUMN_ALIASES).map(([key, aliases]) => [key, findColumn(headers, aliases)]),
  );
  if (cols.sku < 0 && cols.name < 0)
    return { ok: false, error: "상품코드/상품명 열을 찾지 못했습니다.", skus: [], columns: cols };
  if (cols.settlement < 0 && cols.sales < 0)
    return { ok: false, error: "정산금액/판매금액 열을 찾지 못했습니다.", skus: [], columns: cols };
  const seen = new Set();
  const groups = new Map();
  for (const row of rows.slice(1)) {
    if (!row || row.every((cell) => !String(cell || "").trim())) continue;
    const signature = row.join("\u0001");
    if (seen.has(signature)) continue;
    seen.add(signature);
    const key = String(row[cols.sku] ?? row[cols.name] ?? "").trim() || String(row[cols.name] || "").trim();
    if (!key) continue;
    const g = groups.get(key) || { sku: key, name: "", quantity: 0, returns: 0, sales: 0, settlement: 0, fee: 0, rows: 0 };
    g.name = g.name || String(row[cols.name] ?? "").trim();
    g.quantity += cols.quantity >= 0 ? toNumber(row[cols.quantity]) : 1;
    g.returns += cols.returnQty >= 0 ? toNumber(row[cols.returnQty]) : 0;
    g.sales += cols.sales >= 0 ? toNumber(row[cols.sales]) : 0;
    // 정산금액 칸이 비어 있는 행은 판매금액-수수료로 대신한다(0원 처리 방지).
    const rowSales = cols.sales >= 0 ? toNumber(row[cols.sales]) : 0;
    const rowFee = cols.fee >= 0 ? toNumber(row[cols.fee]) : 0;
    const rawSettlement = cols.settlement >= 0 ? String(row[cols.settlement] ?? "").trim() : "";
    g.settlement += rawSettlement ? toNumber(rawSettlement) : rowSales - rowFee;
    if (cols.orderId >= 0) {
      const orderId = String(row[cols.orderId] ?? "").trim();
      if (orderId) (g.orderIds ||= new Set()).add(orderId);
    }
    g.fee += cols.fee >= 0 ? toNumber(row[cols.fee]) : 0;
    g.rows += 1;
    groups.set(key, g);
  }
  const skus = [...groups.values()].map(({ orderIds, ...g }) => ({ ...g, orderCount: orderIds ? orderIds.size : null }));
  return { ok: true, skus, columns: cols, hasSettlement: cols.settlement >= 0 };
}

/**
 * SKU별 실이익 = 정산금액(없으면 판매금액-수수료) - 원가×순판매수량 - 기타비용.
 * costs: { [sku 또는 상품명]: { unitCost, shippingPerOrder?, extra? } }
 * 원가가 없으면 status "REVIEW"(추정하지 않음).
 */
export function reconcileSettlement(aggregate, costs = {}) {
  const list = (aggregate?.skus || []).map((g) => {
    const cost = costs[g.sku] || costs[g.name];
    const netQty = Math.max(0, g.quantity - g.returns);
    const payout = aggregate.hasSettlement ? g.settlement : g.sales - g.fee;
    if (!cost || !Number.isFinite(Number(cost.unitCost)))
      return { ...g, netQty, payout, profit: null, status: "REVIEW" };
    // 배송비는 '주문당' 비용이므로 주문번호 수(없으면 순판매수량)에 곱한다.
    const orders = g.orderCount || netQty;
    const purchase = Number(cost.unitCost) * netQty + (Number(cost.shippingPerOrder) || 0) * orders;
    const profit = Math.round(payout - purchase - (Number(cost.extra) || 0));
    return { ...g, netQty, payout, profit, status: profit > 0 ? "PROFIT" : "LOSS" };
  });
  return classifySkus(list);
}

/** 이익 누적 80%까지 A, 95%까지 B, 나머지·적자 C. 등급별 다음 행동을 붙인다. */
export function classifySkus(list = []) {
  const sorted = [...list].sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity));
  const total = sorted.reduce((sum, s) => sum + Math.max(0, s.profit ?? 0), 0);
  let cumulative = 0;
  return sorted.map((s) => {
    if (s.profit === null || s.profit === undefined)
      return { ...s, grade: "?", action: "원가 입력 필요" };
    const before = total ? cumulative / total : 1;
    cumulative += Math.max(0, s.profit);
    const grade = s.profit <= 0 ? "C" : before < 0.8 ? "A" : before < 0.95 ? "B" : "C";
    const returnRate = s.quantity ? s.returns / s.quantity : 0;
    let action;
    if (s.profit < 0) action = "가격 인상 또는 판매 중지";
    else if (returnRate >= 0.1) action = "반품 원인 점검(상세페이지·옵션 설명)";
    else if (grade === "A") action = "재고 확보·묶음/연관 상품 확장·광고 집중";
    else if (grade === "B") action = "유지, 상품명·대표이미지 개선 실험";
    else action = "정리 후보(노출만 차지)";
    return { ...s, grade, returnRate: Number((returnRate * 100).toFixed(1)), action };
  });
}

/**
 * 원가표 텍스트 → { [SKU]: { unitCost, shippingPerOrder } }.
 * 탭 구분이면 숫자 안의 천단위 쉼표를 허용하고, 쉼표 구분이면 "SKU,원가,배송비"만 받는다.
 * 원가가 비었거나 숫자가 아니면 넣지 않는다(→ REVIEW, 0원으로 추정하지 않음).
 */
export function parseCostTable(text) {
  const costs = {};
  const money = (v) => {
    const s = String(v ?? "").replace(/[,\s원]/g, "");
    return s && Number.isFinite(Number(s)) ? Number(s) : null;
  };
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.includes("\t") ? line.split("\t") : line.split(",");
    if (!line.includes("\t") && parts.length > 3) continue; // 1,200 같은 모호한 쉼표 입력은 건너뜀
    const [key, cost, ship] = parts.map((s) => s.trim());
    const unitCost = money(cost);
    if (key && unitCost !== null && unitCost >= 0) costs[key] = { unitCost, shippingPerOrder: money(ship) ?? 0 };
  }
  return costs;
}
