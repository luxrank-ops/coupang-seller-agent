const WING_HEADERS = [
  "카테고리코드",
  "등록상품명",
  "옵션명",
  "판매가",
  "할인율기준가",
  "공급가(원가)",
  "배송비",
  "출고소요일",
  "반품배송비",
  "재고수량",
  "대표이미지URL",
  "상세설명HTML",
  "검색어",
  "업체상품코드(SKU)",
  "소싱처URL",
];

function csvCell(value) {
  let str = String(value ?? "");
  // 스프레드시트 수식 인젝션 방지
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  if (/[",\r\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}

/**
 * 분석/준비된 상품 목록을 쿠팡 WING 대량등록 양식 호환 CSV(UTF-8 BOM)로 변환한다.
 * 옵션이 있는 상품은 옵션별로 행을 펼쳐 내보낸다.
 */
export function buildWingBulkCsv(items = []) {
  const rows = [WING_HEADERS.map(csvCell).join(",")];
  const list = Array.isArray(items) ? items : [];

  for (const item of list) {
    if (!item || !item.name) continue;
    const baseSalePrice =
      Number(item.salePrice) > 0
        ? Math.round(Number(item.salePrice))
        : Number(item.margin?.salePrice) || "";
    // 할인율기준가: 실제로 입력된 기준가가 있을 때만 채운다. 판매가×1.15 같은
    // 가공 기준가를 넣으면 근거 없는 할인율 표시가 되어 표시광고 제재 위험이 있다.
    const originalPrice =
      Number(item.originalPrice) > 0
        ? Math.round(Number(item.originalPrice))
        : "";
    const baseWholesale =
      Number(item.wholesalePrice) > 0 ? Number(item.wholesalePrice) : null;
    const tags = Array.isArray(item.searchTags)
      ? item.searchTags.slice(0, 20).join(",")
      : "";
    const options =
      Array.isArray(item.options) && item.options.length > 0
        ? item.options
        : [
            {
              name: "단일상품",
              wholesalePrice: item.wholesalePrice ?? "",
              salePrice: baseSalePrice,
              stock: item.stock ?? "",
            },
          ];

    for (const opt of options) {
      const optWholesale = Number(opt.wholesalePrice);
      const explicitOptSale =
        Number(opt.salePrice) > 0 ? Math.round(Number(opt.salePrice)) : null;
      // 옵션 공급가가 기본 상품보다 비싼데 옵션 판매가가 없으면, 기본 판매가를 그대로
      // 쓰지 않고 비워 둔다(옵션 원가가 더 높은데 헐값으로 내보내는 것을 막는다).
      const optSale =
        explicitOptSale !== null
          ? explicitOptSale
          : baseSalePrice &&
              !(Number.isFinite(optWholesale) && baseWholesale !== null && optWholesale > baseWholesale)
            ? baseSalePrice
            : "";
      const optOrig =
        optSale && Number(item.originalPrice) > 0
          ? Math.round(Number(item.originalPrice))
          : originalPrice;
      const row = [
        item.displayCategoryCode || "",
        item.name,
        opt.name || "단일상품",
        optSale,
        optOrig,
        opt.wholesalePrice ?? item.wholesalePrice ?? "",
        // 미확인 배송비·반품비·출고일·재고를 3,000원·5,000원·2일·999개로 만들지 않는다.
        item.shippingFee ?? "",
        item.outboundShippingTimeDay ?? "",
        item.returnCharge ?? "",
        opt.stock ?? item.stock ?? "",
        item.imageUrl || "",
        item.detailHtml || item.description || item.name,
        tags,
        item.sku || "",
        item.url || "",
      ];
      rows.push(row.map(csvCell).join(","));
    }
  }

  return "\uFEFF" + rows.join("\r\n");
}
