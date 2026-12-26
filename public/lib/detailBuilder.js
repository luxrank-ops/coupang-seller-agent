function escHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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
 * 쿠팡 상품 등록용 상세페이지 HTML을 자동 조립한다.
 * 대표/상세 이미지, 셀링 포인트, 배송·교환/반품·KC인증 안내 블록을 조합한다.
 */
export function buildDetailHtml(options = {}) {
  const {
    name = "",
    description = "",
    imageUrls = [],
    sellingPoints = [],
    includeShippingNotice = true,
    includeReturnNotice = true,
    includeKcNotice = false,
    shippingNote = "주문 전 상품 상세의 배송·출고 안내를 확인해 주세요. 공급사 재고 상황에 따라 출고가 1~2일 지연될 수 있습니다.",
    returnNote = "상품 수령 후 7일 이내 미개봉·미사용 상태에 한해 단순 변심 교환·반품이 가능하며, 단순 변심 시 왕복 배송비가 발생합니다. 상품 하자·오배송의 경우 판매자가 반품비를 부담해 교환·반품을 도와드립니다.",
    kcNote = "본 상품은 관련 법령에 따른 안전 기준 및 인증 대상 여부를 상품 상세 또는 라벨에서 확인하실 수 있습니다. 구매 전 인증 정보를 꼭 확인해 주세요.",
  } = options || {};

  const safeImages = (Array.isArray(imageUrls) ? imageUrls : [])
    .map(safeImageUrl)
    .filter(Boolean);
  const points = (Array.isArray(sellingPoints) ? sellingPoints : [])
    .map((p) => String(p || "").trim())
    .filter(Boolean);

  const sections = [];

  sections.push(`
  <div style="text-align:center;padding:28px 16px;background:#f8f9fc;border-radius:12px;margin-bottom:24px;">
    <h1 style="margin:0 0 12px;font-size:24px;line-height:1.4;color:#17243b;">${escHtml(name || "상품 상세 안내")}</h1>
    ${description ? `<p style="margin:0 auto;max-width:640px;font-size:15px;line-height:1.7;color:#34445c;">${escHtml(description)}</p>` : ""}
  </div>`);

  if (points.length) {
    sections.push(`
  <div style="padding:20px 24px;border:1px solid #d6deeb;border-radius:12px;margin-bottom:24px;background:#ffffff;">
    <h2 style="margin:0 0 12px;font-size:18px;color:#4338ca;">핵심 포인트</h2>
    <ul style="margin:0;padding-left:20px;line-height:1.8;color:#17243b;font-size:15px;">
      ${points.map((pt) => `<li>${escHtml(pt)}</li>`).join("\n      ")}
    </ul>
  </div>`);
  }

  if (safeImages.length) {
    sections.push(`
  <div style="margin-bottom:24px;text-align:center;">
    ${safeImages
      .map(
        (img, idx) =>
          `<img src="${escHtml(img)}" alt="${escHtml(name)} 상세 이미지 ${idx + 1}" style="max-width:100%;height:auto;display:block;margin:0 auto 16px;border-radius:8px;" />`,
      )
      .join("\n    ")}
  </div>`);
  }

  const notices = [];
  if (includeShippingNotice) {
    notices.push(
      `<div style="margin-bottom:12px;"><strong>[배송 안내]</strong><br/>${escHtml(shippingNote)}</div>`,
    );
  }
  if (includeReturnNotice) {
    notices.push(
      `<div style="margin-bottom:12px;"><strong>[교환 및 반품 안내]</strong><br/>${escHtml(returnNote)}</div>`,
    );
  }
  if (includeKcNotice) {
    notices.push(
      `<div><strong>[안전·인증 안내]</strong><br/>${escHtml(kcNote)}</div>`,
    );
  }

  if (notices.length) {
    sections.push(`
  <div style="padding:20px 24px;background:#f3f5fa;border-radius:12px;font-size:13px;line-height:1.7;color:#34445c;">
    <h3 style="margin:0 0 12px;font-size:15px;color:#17243b;">구매 전 확인사항</h3>
    ${notices.join("\n    ")}
  </div>`);
  }

  return `<div style="max-width:860px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Noto Sans KR',sans-serif;color:#17243b;">${sections.join("\n")}
</div>`;
}
