import { DEFAULT_COUPANG_FEE_RATE } from "../public/lib/margin.js";
import { SourcingError } from "./sourcing.js";
import { analyzeProductUrl } from "./urlAnalyzer.js";

const MAX_MONITOR_ITEMS = 15;

/**
 * 등록·판매 준비 중인 상품 목록의 공급사 URL을 다시 점검해
 * 품절(out_of_stock), 공급가 인상(price_up), 역마진 위험(margin_danger)을 감지한다.
 */
export async function checkMonitoredProducts(env = {}, items = [], options = {}) {
  if (!Array.isArray(items) || items.length === 0)
    throw new SourcingError("점검할 상품을 1개 이상 전달해주세요.", 400);

  const targets = items.slice(0, MAX_MONITOR_ITEMS);
  const results = [];

  for (const item of targets) {
    const id = String(item?.id || item?.url || "");
    const name = String(item?.name || "").trim();
    const url = String(item?.url || "").trim();
    const prevWholesale =
      item?.wholesalePrice !== null && item?.wholesalePrice !== undefined
        ? Number(item.wholesalePrice)
        : null;
    const salePrice =
      item?.salePrice !== null && item?.salePrice !== undefined
        ? Number(item.salePrice)
        : null;
    const shippingFee =
      item?.shippingFee !== null &&
      item?.shippingFee !== undefined &&
      String(item.shippingFee).trim() !== "" &&
      Number.isFinite(Number(item.shippingFee))
        ? Number(item.shippingFee)
        : null;
    const feeRate =
      Number.isFinite(Number(item?.coupangFeeRate)) && Number(item.coupangFeeRate) > 0
        ? Number(item.coupangFeeRate) > 1
          ? Number(item.coupangFeeRate) / 100
          : Number(item.coupangFeeRate)
        : DEFAULT_COUPANG_FEE_RATE;

    if (!url) {
      results.push({
        id,
        name,
        url: "",
        status: "unknown",
        alerts: ["소싱처 URL이 없어 자동 점검할 수 없습니다."],
        checkedAt: new Date().toISOString(),
      });
      continue;
    }

    try {
      const fresh = await analyzeProductUrl(env, { url }, options);
      const currentWholesale = fresh.product?.wholesalePrice ?? null;
      const inStock = fresh.product?.inStock;
      const stock = fresh.product?.stock;
      const currentShippingFee =
        fresh.product?.shippingFee !== null &&
        fresh.product?.shippingFee !== undefined
          ? Number(fresh.product.shippingFee)
          : null;
      const alerts = [];
      // 상태 우선순위: 품절 > 역마진 > 공급가·배송비 인상 > 미확인 > 정상
      // (품절이 역마진으로 덮어써져 품절을 놓치는 일을 막는다.)
      const RANK = { ok: 0, unknown: 1, price_up: 2, margin_danger: 3, out_of_stock: 4 };
      let status = "ok";
      const raise = (next) => {
        if (RANK[next] > RANK[status]) status = next;
      };

      if (inStock === false || stock === 0) {
        raise("out_of_stock");
        alerts.push("공급사 품절 감지 — 쿠팡 일시품절 처리를 권장합니다.");
      }

      const priceDiff =
        currentWholesale !== null &&
        prevWholesale !== null &&
        Number.isFinite(prevWholesale)
          ? currentWholesale - prevWholesale
          : null;

      if (priceDiff !== null && priceDiff > 0) {
        raise("price_up");
        alerts.push(
          `공급가가 ${prevWholesale.toLocaleString("ko-KR")}원 → ${currentWholesale.toLocaleString("ko-KR")}원 (+${priceDiff.toLocaleString("ko-KR")}원) 인상되었습니다.`,
        );
      }

      // 배송비 인상 감지(도매 배송비가 오르면 순마진도 바로 줄어든다)
      const shippingDiff =
        currentShippingFee !== null && shippingFee !== null
          ? currentShippingFee - shippingFee
          : null;
      if (shippingDiff !== null && shippingDiff > 0) {
        raise("price_up");
        alerts.push(
          `공급사 배송비가 ${shippingFee.toLocaleString("ko-KR")}원 → ${currentShippingFee.toLocaleString("ko-KR")}원 (+${shippingDiff.toLocaleString("ko-KR")}원) 인상되었습니다.`,
        );
      }

      // 현재 쿠팡 판매가 기준 순마진 재계산 (배송비 미확인이면 계산하지 않음)
      let currentNetProfit = null;
      if (
        salePrice !== null &&
        Number.isFinite(salePrice) &&
        salePrice > 0 &&
        currentWholesale !== null
      ) {
        if (shippingFee === null) {
          alerts.push("배송비가 미확인이라 순마진을 계산하지 않았습니다. 배송비를 확인해주세요.");
        } else {
          const fee = Math.round(salePrice * feeRate);
          currentNetProfit = salePrice - fee - currentWholesale - shippingFee;
          if (currentNetProfit <= 0) {
            raise("margin_danger");
            alerts.push(
              `현재 판매가(${salePrice.toLocaleString("ko-KR")}원) 기준 역마진(${currentNetProfit.toLocaleString("ko-KR")}원) 위험입니다.`,
            );
          }
        }
      }

      // 가격·재고·판매상태를 하나도 읽지 못했으면 정상(ok)으로 보지 않는다.
      if (
        status === "ok" &&
        currentWholesale === null &&
        inStock === null &&
        inStock === undefined &&
        stock === null &&
        stock === undefined
      ) {
        raise("unknown");
        alerts.push(
          fresh.fetchWarning || "공급가·재고를 읽지 못해 상태를 판정할 수 없습니다.",
        );
      }

      if (alerts.length === 0 && fresh.fetchWarning) {
        raise("unknown");
        alerts.push(fresh.fetchWarning);
      }

      results.push({
        id,
        name: name || fresh.product?.name || url,
        url,
        status,
        prevWholesale,
        currentWholesale,
        priceDiff,
        shippingFee,
        currentShippingFee,
        salePrice,
        currentNetProfit,
        inStock,
        stock,
        alerts,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      results.push({
        id,
        name,
        url,
        status: "unknown",
        alerts: [err?.message || "점검 중 오류가 발생했습니다."],
        checkedAt: new Date().toISOString(),
      });
    }
  }

  const summary = {
    total: results.length,
    ok: results.filter((r) => r.status === "ok").length,
    outOfStock: results.filter((r) => r.status === "out_of_stock").length,
    priceUp: results.filter((r) => r.status === "price_up").length,
    marginDanger: results.filter((r) => r.status === "margin_danger").length,
    unknown: results.filter((r) => r.status === "unknown").length,
  };

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    summary,
    results,
  };
}
