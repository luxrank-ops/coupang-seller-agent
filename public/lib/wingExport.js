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
    const originalPrice = baseSalePrice
      ? Math.round(Number(baseSalePrice) * 1.15 / 100) * 100
      : "";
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
              stock: item.stock ?? 999,
            },
          ];

    for (const opt of options) {
      const optSale =
        Number(opt.salePrice) > 0 ? Math.round(Number(opt.salePrice)) : baseSalePrice;
      const optOrig = optSale
        ? Math.round((Number(optSale) * 1.15) / 100) * 100
        : originalPrice;
      const row = [
        item.displayCategoryCode || "",
        item.name,
        opt.name || "단일상품",
        optSale,
        optOrig,
        opt.wholesalePrice ?? item.wholesalePrice ?? "",
        item.shippingFee ?? 3000,
        item.outboundShippingTimeDay ?? 2,
        item.returnCharge ?? 5000,
        opt.stock ?? item.stock ?? 999,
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
