import {
  SOURCES,
  CATEGORIES,
  FULFILLMENTS,
  KEYWORDS,
  DEFAULT_QUERY,
  getSource,
  sourceSearchUrl,
  categoryName,
} from "./lib/sources.js";
import {
  escapeHtml as esc,
  filterProducts,
  safeExternalUrl,
  isStoredProduct,
  normalizeImportedProduct,
  MAX_PRODUCTS,
  MAX_FILE_BYTES,
} from "./lib/products.js";
import {
  calculateSafePrice,
  calculateRealNetProfit,
  estimateProduct,
  assessProductMargin,
  assessResaleMargin,
  DEFAULT_COUPANG_FEE_RATE,
} from "./lib/margin.js";
import { recommendCoupangCategory } from "./lib/categories.js";
import { buildDetailHtml } from "./lib/detailBuilder.js";
import { buildWingBulkCsv } from "./lib/wingExport.js";
import { installTokenFetch, showProfitLab } from "./profitLab.js";

installTokenFetch();
import { CSV_TEMPLATE, importCsv, exportProducts } from "./lib/csv.js";
import { icon, hydrateIcons } from "./lib/icons.js";
import { productVisual, illustration } from "./lib/illustrations.js";
import { loadWorkspace, saveWorkspace } from "./lib/storage.js";
import {
  buildCoupangMarketSearchUrl,
  buildMarketSearchQuery,
} from "./lib/marketSearch.js";

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 12;
const QUEUE_SOURCES = ["domeggook", "domemae", "ownerclan", "domesin"];
const QUEUE_SOURCE_NAMES = {
  domeggook: "도매꾹",
  domemae: "도매매",
  ownerclan: "오너클랜",
  domesin: "도매의신",
};
const QUEUE_STATUS_LABELS = {
  queued: "대기",
  hold: "보류",
  approved: "승인됨",
  registered: "등록완료",
  rejected: "반려",
  cancelled: "취소",
};
const QUEUE_FILTERS = [
  { id: "all", label: "전체" },
  { id: "queued", label: "대기" },
  { id: "approved", label: "승인됨" },
  { id: "registered", label: "등록완료" },
  { id: "hold", label: "보류·반려" },
  { id: "trending", label: "🔥 급등" },
  { id: "sns", label: "📣 SNS" },
];
const money = (value) =>
  value === null || value === undefined
    ? "확인 필요"
    : Number(value).toLocaleString("ko-KR") + "원";
const kindLabel = (product) =>
  ({
    demo: "예시",
    imported: product.importMethod === "manual" ? "직접 추가" : "CSV",
    live: "API 조회",
  })[product.dataKind] || "확인 필요";
let browserStorage;
try {
  browserStorage = window.localStorage;
} catch {
  /* Storage may be disabled. */
}
const saved = loadWorkspace(browserStorage);
const urlParams = new URLSearchParams(location.search);
const state = {
  view: ["favorites", "preparation", "agents", "registerqueue", "trending", "sns", "profitlab"].includes(
    location.hash.slice(1),
  )
    ? location.hash.slice(1)
    : "discover",
  mode: saved.mode,
  source: ["ownerclan", "domemae", "domesin"].includes(urlParams.get("source"))
    ? urlParams.get("source")
    : "domeggook",
  query: (urlParams.get("q") || "").slice(0, 100),
  category: CATEGORIES.some(
    (category) => category.id === urlParams.get("category"),
  )
    ? urlParams.get("category")
    : "all",
  imported: saved.imported,
  liveProducts: [],
  favorites: new Map(saved.favorites.map((product) => [product.id, product])),
  selected: new Map(saved.selected.map((product) => [product.id, product])),
  compare: new Map(),
  drafts: new Map(Object.entries(saved.drafts)),
  marketPrices: new Map(
    Object.entries(saved.marketPrices || {}).filter(
      ([id, price]) =>
        typeof id === "string" &&
        Number.isSafeInteger(price) &&
        price > 0 &&
        price <= 100000000,
    ),
  ),
  page: 1,
  loading: true,
  liveError: "",
  liveQuery: "",
  livePage: 0,
  liveHasMore: false,
  liveCursor: null,
  liveTotal: null,
  liveLoading: false,
  integrations: { domeggook: false, domemae: false, domesin: false, ownerclan: false, seo: false, wing: false },
  wing: {},
  keywords: KEYWORDS,
  idea: null,
  detail: null,
  detailError: "",
  detailLoading: false,
  registerResult: null,
  registerLoading: false,
  activeProduct: saved.selected[0]?.id || null,
  pendingImport: null,
  storageFailed: saved.warning,
  trending: {
    items: [],
    loading: false,
    error: "",
    meta: null,
    source: "all",
    query: "",
    stock: false,
    singleOrder: false,
    freeShipping: false,
    queue: null,
    queueOpen: false,
    queueLoading: false,
  },
  // SNS 인기 탭 — 최근 7일 SNS·검색 인기 키워드와 카테고리·검색·4곳 매칭 상태.
  sns: {
    items: [],
    meta: null,
    loading: false,
    loaded: false,
    error: "",
    category: "all",
    query: "",
    match: {},
  },
  // SNS 키워드에서 출발한 검색의 맥락(상품에 붙여 등록 대기열까지 이어준다).
  snsOrigin: null,
  agents: {
    data: null,
    loading: false,
    error: "",
    busy: "",
    queue: null,
    queueOpen: false,
    queueLoading: false,
  },
  queue: {
    items: [],
    counts: {
      queued: 0,
      approved: 0,
      registered: 0,
      hold: 0,
      rejected: 0,
      cancelled: 0,
      trending: 0,
      sns: 0,
      pending: 0,
      total: 0,
    },
    loading: false,
    error: "",
    filter: "all",
    loaded: false,
    adding: new Set(),
  },
};
let toastTimer,
  liveController,
  liveRequestId = 0,
  seoController,
  seoRequestId = 0,
  importRequestId = 0;

hydrateIcons();
$("searchInput").value = state.query;
$("dataMode").value = state.mode;
renderSourceFilter();
if (
  SOURCES.some((source) => source.id === urlParams.get("source")) ||
  urlParams.get("source") === "other"
)
  $("sourceFilter").value = urlParams.get("source");
for (const field of ["minPrice", "maxPrice"])
  if (/^\d{1,9}$/.test(urlParams.get(field) || ""))
    $(field).value = urlParams.get(field);
for (const field of ["singleOrder", "freeShipping", "consignment", "filterMarginSafe"])
  $(field).checked = urlParams.get(field) === "true";
$("storageWarning").hidden = !state.storageFailed;

function persist() {
  const success = saveWorkspace(browserStorage, state);
  state.storageFailed = !success;
  $("storageWarning").hidden = success;
  return success;
}

function toast(message) {
  clearTimeout(toastTimer);
  const parent = document.querySelector("dialog[open]") || document.body;
  parent.appendChild($("toast"));
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => {
    $("toast").hidden = true;
  }, 3800);
}

function openDialog(id) {
  document.querySelectorAll("dialog[open]").forEach((dialog) => {
    if (dialog.id !== id) dialog.close();
  });
  if (!$(id).open) $(id).showModal();
}

function closeSidebar() {
  $("sidebar").classList.remove("open");
  $("sidebarBackdrop").hidden = true;
  $("menuToggle").setAttribute("aria-expanded", "false");
  const mobile = matchMedia("(max-width: 760px)").matches;
  $("sidebar").inert = mobile;
  if (mobile) $("sidebar").setAttribute("aria-hidden", "true");
  else $("sidebar").removeAttribute("aria-hidden");
}

function currentProducts() {
  if (state.view === "favorites") return [...state.favorites.values()];
  return state.mode === "imported" ? state.imported : state.liveProducts;
}

function renderCurrentView() {
  if (state.view === "preparation") renderPreparation();
  else if (state.view === "trending") renderTrending();
  else if (state.view === "sns") renderSns();
  else if (state.view === "agents") renderAgents();
  else if (state.view === "registerqueue") renderRegisterQueue();
  else renderCatalog();
}

function findProduct(id) {
  return (
    [
      ...state.imported,
      ...state.liveProducts,
      ...state.trending.items,
    ].find((product) => product.id === id) ||
    state.trending.queue?.candidates?.find((item) => item.id === id)?.product ||
    state.selected.get(id) ||
    state.favorites.get(id) ||
    state.compare.get(id)
  );
}

function filters() {
  const live = state.mode === "live";
  return {
    // 실시간 모드는 서버가 검색어를 적용했으므로 같은 조건으로 다시 거르지 않는다.
    q: live ? "" : state.query,
    category: live ? "all" : state.category,
    source: live ? "all" : $("sourceFilter").value || "all",
    minPrice: $("minPrice").value,
    maxPrice: $("maxPrice").value,
    freeShipping: $("freeShipping").checked,
    singleOrder: $("singleOrder").checked,
    consignment: live ? false : $("consignment").checked,
    excludeLoss: $("filterMarginSafe").checked,
    filterMarginSafe: $("filterMarginSafe").checked,
    marketPrices: Object.fromEntries(state.marketPrices),
    sort: $("sortOrder").value,
  };
}

/* ── 역마진 자동 필터 ────────────────────────────────────────────────────
 * 쿠팡 동급 최저가를 확인한 상품은 최저가 -100원 판매가에서 순마진을 계산해
 * 0원 이하면 '역마진'으로 표시하고 판매 후보·등록·내보내기에서 차단한다.
 * 최저가를 모르면 판정하지 않고 '확인 필요'로 남긴다.
 */
function marketPriceOf(product) {
  if (!product) return null;
  const stored = state.marketPrices.get(product.id);
  if (Number.isSafeInteger(stored) && stored > 0) return stored;
  return Number.isSafeInteger(product.marketPrice) && product.marketPrice > 0
    ? product.marketPrice
    : null;
}

function marginRisk(product) {
  return assessProductMargin(product, marketPriceOf(product));
}

function marginBadge(product) {
  const risk = marginRisk(product);
  if (!risk) return "";
  if (risk.isLoss)
    return `<span class="product-badge margin-loss" title="쿠팡 최저가 ${money(risk.marketPrice)} - 100원에서 순마진 ${money(risk.netProfit)}">역마진 차단</span>`;
  if (risk.verdict === "thin")
    return `<span class="product-badge margin-thin" title="쿠팡 최저가 기준 순마진율 ${risk.marginRate}%">마진 주의</span>`;
  return "";
}

function marginSummary(product) {
  const risk = marginRisk(product);
  if (!risk) return "";
  return `<p class="margin-guard ${risk.verdict}"><strong>${risk.isLoss ? "역마진 자동 차단" : risk.verdict === "thin" ? "마진 주의" : "최저가 대비 흑자"}</strong> · 쿠팡 최저가 ${money(risk.marketPrice)} − 100원 = 판매가 ${money(risk.salePrice)} · 수수료 ${money(risk.coupangFee)} · 원가 ${money(risk.totalCost)} · 순마진 <b>${risk.netProfit > 0 ? "+" : ""}${money(risk.netProfit)}</b> (${risk.marginRate}%)</p>`;
}

function setMarketPrice(id, value) {
  const price = Number(String(value ?? "").replace(/[^\d]/g, ""));
  if (!Number.isSafeInteger(price) || price <= 0 || price > 100000000) {
    state.marketPrices.delete(id);
    return null;
  }
  state.marketPrices.set(id, price);
  return price;
}

function validatePriceFilters() {
  const min = $("minPrice"),
    max = $("maxPrice");
  let error = "";
  if (!min.validity.valid || !max.validity.valid)
    error = "0~1억 원 사이의 정수를 입력하세요.";
  else if (
    min.value !== "" &&
    max.value !== "" &&
    Number(min.value) > Number(max.value)
  )
    error = "최소 가격은 최대 가격 이하여야 합니다.";
  $("priceError").textContent = error;
  $("priceError").hidden = !error;
  min.setAttribute("aria-invalid", String(Boolean(error)));
  max.setAttribute("aria-invalid", String(Boolean(error)));
  return !error;
}

function syncUrl() {
  const params = new URLSearchParams();
  const active = filters();
  if (active.q) params.set("q", active.q);
  if (active.category !== "all") params.set("category", active.category);
  if (active.source !== "all") params.set("source", active.source);
  for (const key of ["minPrice", "maxPrice"])
    if (active[key] !== "") params.set(key, active[key]);
  for (const key of ["freeShipping", "singleOrder", "consignment", "filterMarginSafe"])
    if (active[key]) params.set(key, "true");
  const hash = state.view === "discover" ? "" : "#" + state.view;
  history.replaceState(
    null,
    "",
    location.pathname + (params.size ? "?" + params.toString() : "") + hash,
  );
}

function renderSources() {
  const query = $("searchInput").value.trim();
  $("sourceLinks").innerHTML = SOURCES.map(
    (source) =>
      `<a class="source-link" href="${esc(sourceSearchUrl(source, query))}" target="_blank" rel="noopener noreferrer" aria-label="${esc(source.name)}에서 ${esc(query || "상품")} 검색, 새 탭"><span class="source-logo tone-${source.tone} ${source.mark.length > 2 ? "small-word" : ""}">${source.mark}</span><span><strong>${source.name}</strong><small>${source.type}</small></span>${icon("arrow-up-right")}</a>`,
  ).join("");
  $("sourceDirectory").innerHTML = SOURCES.map(
    (source) =>
      `<a class="source-directory-card" href="${esc(sourceSearchUrl(source, query))}" target="_blank" rel="noopener noreferrer"><div class="directory-heading"><span class="source-logo tone-${source.tone} ${source.mark.length > 2 ? "small-word" : ""}">${source.mark}</span><span><h3>${source.name}</h3><small>${source.country} · ${source.type} · 외부 검색</small></span>${icon("arrow-up-right")}</div><p>${source.description}</p></a>`,
  ).join("");
}

function renderBadges() {
  $("favoritesCount").textContent = state.favorites.size;
  $("selectedNavCount").textContent = state.selected.size;
  $("compareCount").textContent = state.compare.size;
  $("compareOpen").disabled = state.compare.size < 2;
  $("selectionCount").textContent = state.selected.size;
  $("selectionNames").textContent = [...state.selected.values()]
    .map((product) => product.name)
    .join(", ");
  $("selectionBar").hidden =
    !state.selected.size || state.view === "preparation";
  document.body.classList.toggle(
    "has-selection",
    state.selected.size > 0 && state.view !== "preparation",
  );
  $("exportFavorites").disabled = !state.favorites.size;
  $("exportSelected").disabled = !state.selected.size;
  $("dataMode").querySelector('[value="imported"]').textContent =
    `내가 가져온 상품${state.imported.length ? " · " + state.imported.length : ""}`;
}

function renderNotice() {
  const notice = $("dataNotice");
  notice.className = "data-notice";
  if (state.view === "favorites") {
    notice.innerHTML =
      icon("info") +
      "<p>이 브라우저에 저장한 관심 상품입니다. 실시간 조회·직접 추가·CSV 구분을 확인하세요. 가격·재고는 자동 동기화되지 않습니다.</p>";
  } else if (state.mode === "imported") {
    notice.classList.add("imported");
    notice.innerHTML =
      icon("info") +
      '<p><strong>직접 가져온 상품</strong>입니다. 공급사에서 가격·재고·판매 권한을 확인하세요. 이 브라우저에만 저장됩니다.</p><button data-action="import-open">CSV 추가 ' +
      icon("plus") +
      "</button>" +
      (state.imported.length
        ? '<button data-action="clear-imported">목록 삭제</button>'
        : "");
  } else if (state.idea) {
    notice.classList.add("live");
    notice.innerHTML =
      icon("info") +
      `<p><strong>아이디어 상품 발굴</strong> — 도매꾹에서 ${esc((state.idea.keywords || []).join(", "))} 키워드로 실제 조회한 결과입니다. 1개부터 주문 가능한 상품만 모아 무료배송·낮은 공급가 순으로 정렬했습니다.</p><button data-action="search-mode">일반 검색으로 ` +
      icon("arrow-right") +
      "</button>";
  } else {
    notice.classList.add("live");
    const name = sourceLabel();
    notice.innerHTML =
      icon("info") +
      `<p><strong>${name} 실시간 조회</strong> 결과입니다. 공급가·최소주문·배송비는 API 응답값이며, 옵션별 조건과 재고는 상품 상세에서 확인하세요.</p><button data-action="sources-open">다른 도매몰 바로가기 ` +
      icon("arrow-right") +
      "</button>";
  }
}

function renderCategories(base, active) {
  if (state.mode === "live") {
    $("categoryFilters").innerHTML = state.keywords
      .map(
        (keyword) =>
          `<button type="button" class="category-option ${keyword.q === state.query ? "active" : ""}" data-keyword="${esc(keyword.q)}" aria-pressed="${keyword.q === state.query}">${icon(keyword.icon)}${esc(keyword.name)}</button>`,
      )
      .join("");
    return;
  }
  const products = filterProducts(base, { ...active, category: "all" });
  $("categoryFilters").innerHTML = CATEGORIES.map((category) => {
    const count =
      category.id === "all"
        ? products.length
        : products.filter((product) => product.categoryId === category.id)
            .length;
    return `<button type="button" class="category-option ${category.id === state.category ? "active" : ""}" data-category="${category.id}" aria-pressed="${category.id === state.category}">${icon(category.icon)}${category.name}<span>${count}</span></button>`;
  }).join("");
}

function renderActiveFilters(active) {
  const chips = [];
  const shownQuery = state.mode === "live" ? state.query : active.q;
  if (shownQuery) chips.push(["query", "검색: " + shownQuery]);
  if (active.category !== "all")
    chips.push(["category", categoryName(active.category)]);
  if (active.source !== "all")
    chips.push([
      "sourceFilter",
      SOURCES.find((source) => source.id === active.source)?.name ||
        "기타 공급사",
    ]);
  if (active.minPrice !== "" || active.maxPrice !== "")
    chips.push([
      "price",
      `${active.minPrice === "" ? "0원" : money(Number(active.minPrice))} ~ ${active.maxPrice === "" ? "제한 없음" : money(Number(active.maxPrice))}`,
    ]);
  for (const [key, label] of [
    ["freeShipping", "배송비 0원"],
    ["singleOrder", "1개부터 주문"],
    ["consignment", "위탁배송"],
    ["filterMarginSafe", "역마진 상품 제외"],
  ])
    if (active[key]) chips.push([key, label]);
  $("activeFilters").innerHTML = chips
    .map(
      ([key, label]) =>
        `<button class="filter-chip" data-filter-clear="${key}" aria-label="${esc(label)} 필터 해제">${esc(label)}${icon("x")}</button>`,
    )
    .join("");
}

function renderProductCard(product) {
  const source = getSource(product),
    estimate = estimateProduct(product);
  const selected = state.selected.has(product.id),
    favorite = state.favorites.has(product.id),
    compared = state.compare.has(product.id);
  const id = esc(product.id);
  const queueRow =
    state.view === "trending" &&
    product.dataKind === "live" &&
    QUEUE_SOURCES.includes(product.sourceId)
      ? `<div class="product-queue-row"><button type="button" class="button button-secondary queue-add-button" data-action="enqueue" data-id="${id}" ${state.queue.adding.has(product.id) ? "disabled" : ""}>${icon("flame")}${state.queue.adding.has(product.id) ? "담는 중…" : "등록 대기열 담기"}</button></div>`
      : "";
  const shipping =
    product.shippingFee === null
      ? "배송비 확인 필요"
      : product.shippingFee === 0
        ? "공급사 배송비 0원"
        : "배송 " + money(product.shippingFee);
  return `<article class="product-card ${selected ? "is-selected" : ""}" data-product="${id}">
    <div class="product-image-wrap"><button class="product-art-button" data-action="detail" data-id="${id}" aria-label="${esc(product.name)} 상세 보기">${productVisual(product)}</button><div class="product-badges"><span class="product-badge ${product.dataKind === "live" ? "live" : ""}">${kindLabel(product)}</span><span class="product-badge fulfillment">${FULFILLMENTS[product.fulfillment] || "방식 확인 필요"}</span>${product.rank ? `<span class="product-badge trend">${icon("flame")}${product.rank}위</span>` : ""}${product.rankDelta > 0 ? `<span class="product-badge rising">▲${product.rankDelta}</span>` : product.isNew && product.baselineDay ? '<span class="product-badge fresh">NEW</span>' : ""}${marginBadge(product)}</div><button class="favorite-button" data-action="favorite" data-id="${id}" aria-label="${esc(product.name)} ${favorite ? "관심 상품 해제" : "관심 상품 저장"}" aria-pressed="${favorite}">${icon("heart")}</button></div>
    <div class="product-info"><div class="product-source"><span class="source-mini-dot"></span>${esc(source.name)}${product.dataKind === "demo" ? '<span class="source-inline-note">· 소싱처 예시</span>' : ""}</div>${Array.isArray(product.signals) && product.signals.length ? `<p class="product-signals">${product.signals.slice(0, 3).map((signal) => `<span>${esc(signal)}</span>`).join("")}</p>` : ""}<button class="product-name" data-action="detail" data-id="${id}">${esc(product.name)}</button><div class="product-price-row"><strong class="product-price">${product.wholesalePrice === null ? "확인 필요" : product.wholesalePrice.toLocaleString("ko-KR") + "<small>원</small>"}</strong><span class="price-caption">${product.dataKind === "demo" ? "예시 공급가" : "공급가"}</span></div><div class="product-terms"><span>최소 ${product.minOrder === null ? "수량 확인" : product.minOrder.toLocaleString("ko-KR") + "개"}</span><span class="terms-divider">·</span><span>${shipping}</span></div><div class="product-estimate ${estimate ? "" : "unknown"}">${estimate ? `<span>권장가 <b>${money(estimate.salePrice)}</b></span><span>예상 이익 <strong>+${money(estimate.netProfit)}</strong></span>` : "<span>배송비·공급가 확인 후 이익 계산</span>"}</div>${marginSummary(product)}</div>
    <div class="product-actions"><button class="compare-button" data-action="compare" data-id="${id}" aria-label="${esc(product.name)} 비교 ${compared ? "해제" : "추가"}" aria-pressed="${compared}">${icon("columns")}비교</button><button class="select-button" data-action="select" data-id="${id}" aria-label="${esc(product.name)} 판매 후보 ${selected ? "해제" : "선택"}" aria-pressed="${selected}">${icon(selected ? "check" : "plus")}${selected ? "선택됨" : "선택하기"}</button></div>${queueRow}
  </article>`;
}

function renderEmpty(priceValid) {
  const active = filters();
  if (!priceValid)
    return `${icon("sliders")}<h2>가격 범위를 확인해주세요</h2><p>최소·최대 공급가를 올바르게 입력하면 검색 결과를 볼 수 있어요.</p>`;
  if (state.view === "favorites" && !state.favorites.size)
    return `${icon("heart")}<h2>아직 관심 상품이 없어요</h2><p>상품 카드의 하트를 누르면<br>다시 보고 싶은 상품을 모아둘 수 있어요.</p><button class="button button-primary" data-view="discover">상품 둘러보기 ${icon("arrow-right")}</button>`;
  if (
    state.view === "discover" &&
    state.mode === "imported" &&
    !state.imported.length
  )
    return `${icon("upload")}<h2>나만의 상품 카탈로그를 만들어보세요</h2><p>도매몰이나 공급사에서 받은 상품 CSV를 가져오면<br>직접 검색하고 비교·선택할 수 있어요.</p><button class="button button-primary" data-action="import-open">상품 CSV 가져오기</button>`;
  if (
    state.view === "discover" &&
    state.mode === "live" &&
    !state.liveQuery &&
    !state.liveError
  )
    return `${icon("search")}<h2>${sourceLabel()}에서 어떤 상품을 찾을까요?</h2><p>위 검색창에 키워드를 입력하고 상품 검색을 눌러주세요.<br>배송비·최소 주문 수량은 상품 상세에서 확인할 수 있습니다.</p>`;
  const q = active.q
    ? `“${esc(active.q)}”에 맞는 상품이 없어요`
    : "조건에 맞는 상품이 없어요";
  return `${icon("search")}<h2>${q}</h2><p>다른 키워드로 검색하거나 필터를 줄여보세요.<br>위 도매몰 바로가기에서 더 다양한 실제 상품을 찾을 수 있어요.</p><button class="button button-secondary" data-action="reset-all">검색 조건 초기화</button>${state.mode !== "imported" && state.view !== "favorites" ? '<button class="button button-primary" data-action="import-open">실제 상품 가져오기</button>' : ""}`;
}

function renderCatalog() {
  if (state.view === "preparation") return;
  const liveOption = document.querySelector('#dataMode option[value="live"]');
  if (liveOption)
    liveOption.textContent = state.idea
      ? "아이디어 상품"
      : sourceLabel() + " 실시간 조회";
  const base = currentProducts(),
    active = filters(),
    priceValid = validatePriceFilters();
  const banner = $("snsOriginBanner");
  if (banner) {
    if (state.view === "discover" && state.mode === "live" && state.snsOrigin) {
      banner.hidden = false;
      banner.innerHTML = `<span class="sns-origin-chip">${icon("megaphone")}SNS 인기 출발</span> 최근 7일 SNS 인기 ‘<strong>${esc(state.snsOrigin.keyword)}</strong>’${state.snsOrigin.trendRank ? ` #${state.snsOrigin.trendRank}` : ""} 키워드로 검색 중입니다. 이 결과에서 담은 상품은 등록 큐에 <strong>📣 SNS</strong> 배지로 저장됩니다. <button type="button" class="text-button" data-action="sns-back" data-sns-keyword="${esc(state.snsOrigin.keyword)}">SNS 인기로 돌아가기</button>`;
    } else {
      banner.hidden = true;
      banner.innerHTML = "";
    }
  }
  const products = priceValid ? filterProducts(base, active) : [];
  renderCategories(base, active);
  renderNotice();
  renderActiveFilters(active);
  const sourceName = sourceLabel();
  $("resultsHeading").textContent =
    state.view === "favorites"
      ? "나의 관심 상품"
      : state.mode === "imported"
        ? "가져온 상품"
        : state.idea
          ? "아이디어 상품 발굴"
          : sourceName + " 실시간 조회";
  $("resultsCount").textContent = state.liveLoading
    ? "조회 중…"
    : state.mode === "live" && state.view === "discover"
      ? `${products.length}개 표시 · ${base.length}개 불러옴` +
        (state.liveTotal
          ? ` / 전체 약 ${state.liveTotal.toLocaleString("ko-KR")}건`
          : "")
      : `${products.length}개`;
  const error =
    state.view === "discover" && state.mode === "live" ? state.liveError : "";
  $("catalogError").hidden = !error;
  $("catalogError").innerHTML = error
    ? esc(error) + '<button data-action="retry">다시 시도</button>'
    : "";
  const loading =
    state.liveLoading &&
    !base.length &&
    state.mode === "live" &&
    state.view === "discover";
  if (loading) {
    $("productGrid").innerHTML =
      state.source === "ownerclan"
        ? '<div class="loading-state"><span class="spinner"></span>오너클랜 검색 API는 응답이 느려 최대 1분 이상 걸릴 수 있어요. 창을 닫지 말고 잠시 기다려 주세요</div>'
        : '<div class="loading-state"><span class="spinner"></span>상품을 불러오고 있어요</div>';
    $("pagination").innerHTML = "";
    return;
  }
  const totalPages = Math.max(1, Math.ceil(products.length / PAGE_SIZE));
  state.page = Math.max(1, Math.min(state.page, totalPages));
  $("productGrid").innerHTML = products.length
    ? products
        .slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE)
        .map(renderProductCard)
        .join("")
    : '<div class="empty-state">' + renderEmpty(priceValid) + "</div>";
  let pages = "";
  // 오너클랜은 커서 페이지네이션이라 숫자 페이지 이동이 없고 '더 가져오기'만 쓴다.
  const cursorPaged = state.mode === "live" && state.source === "ownerclan";
  if (totalPages > 1 && !cursorPaged) {
    pages = `<button class="page-button" data-page="${state.page - 1}" aria-label="이전 페이지" ${state.page === 1 ? "disabled" : ""}>${icon("chevron-left")}</button>`;
    const visible = new Set(
      [1, totalPages, state.page - 1, state.page, state.page + 1].filter(
        (page) => page >= 1 && page <= totalPages,
      ),
    );
    let previous = 0;
    for (const page of [...visible].sort((a, b) => a - b)) {
      if (previous && page - previous > 1)
        pages += '<span aria-hidden="true">…</span>';
      pages += `<button class="page-button ${page === state.page ? "active" : ""}" data-page="${page}" ${page === state.page ? 'aria-current="page"' : ""} aria-label="${page}페이지">${page}</button>`;
      previous = page;
    }
    pages += `<button class="page-button" data-page="${state.page + 1}" aria-label="다음 페이지" ${state.page === totalPages ? "disabled" : ""}>${icon("chevron-right")}</button>`;
  }
  if (state.mode === "live" && state.view === "discover" && state.liveHasMore)
    pages += `<button class="button button-secondary" data-action="load-live" ${state.liveLoading ? "disabled" : ""}>${state.liveLoading ? "조회 중…" : sourceLabel() + "에서 더 가져오기 " + icon("plus")}</button>`;
  $("pagination").innerHTML = pages;
}

function resetFilters(includeQuery = false) {
  state.category = "all";
  $("sourceFilter").value = "all";
  $("minPrice").value = "";
  $("maxPrice").value = "";
  for (const key of ["singleOrder", "freeShipping", "consignment", "filterMarginSafe"])
    $(key).checked = false;
  if (includeQuery) {
    state.query = "";
    state.snsOrigin = null;
    $("searchInput").value = "";
  }
  state.page = 1;
}

function setView(view, initial = false) {
  if (
    ![
      "discover",
      "onestop",
      "monitor",
      "trending",
      "sns",
      "registerqueue",
      "favorites",
      "preparation",
      "agents",
      "profitlab",
    ].includes(view)
  )
    return;
  if (!initial && state.view !== view) {
    flushDraft();
    stopSeo();
    cancelLive();
    resetFilters(true);
  }
  state.view = view;
  closeSidebar();
  document.querySelectorAll("[data-view]").forEach((button) => {
    if (!button.classList.contains("nav-item")) return;
    button.classList.toggle("active", button.dataset.view === view);
    if (button.dataset.view === view)
      button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  $("pageLabel").textContent = {
    discover: "상품 소싱",
    onestop: "URL 원스톱",
    monitor: "가격·품절 모니터링",
    trending: "급등 상품",
    sns: "SNS 인기",
    registerqueue: "등록 큐",
    favorites: "관심 상품",
    preparation: "판매 준비",
    agents: "AI 운영팀",
    profitlab: "수익 연구소",
  }[view];
  document.title = $("pageLabel").textContent + " · 쿠팡 셀러 AI 비서";
  $("catalogView").hidden =
    view === "preparation" ||
    view === "trending" ||
    view === "sns" ||
    view === "registerqueue" ||
    view === "agents" ||
    view === "onestop" ||
    view === "monitor" ||
    view === "profitlab";
  $("profitLabView").hidden = view !== "profitlab";
  $("oneStopView").hidden = view !== "onestop";
  $("monitorView").hidden = view !== "monitor";
  $("trendingView").hidden = view !== "trending";
  $("snsView").hidden = view !== "sns";
  $("registerQueueView").hidden = view !== "registerqueue";
  $("agentsView").hidden = view !== "agents";
  $("prepareView").hidden = view !== "preparation";
  $("discoverHero").hidden = view !== "discover";
  $("favoritesHero").hidden = view !== "favorites";
  $("sourceSection").hidden = view !== "discover";
  $("dataMode").hidden =
    view === "favorites" ||
    view === "agents" ||
    view === "registerqueue" ||
    view === "onestop" ||
    view === "monitor" ||
    view === "profitlab";
  renderBadges();
  renderSources();
  if (view === "profitlab") showProfitLab();
  else if (view === "preparation") renderPreparation();
  else if (view === "onestop") {
    /* URL 원스톱 화면은 사용자 입력을 기다린다. */
  } else if (view === "monitor") {
    renderMonitorList();
  } else if (view === "trending") {
    renderTrending();
    if (!state.trending.items.length && !state.trending.loading) loadTrending();
  } else if (view === "sns") {
    renderSns();
    if (!state.sns.loaded && !state.sns.loading) loadSns();
  } else if (view === "registerqueue") {
    renderRegisterQueue();
    loadRegisterQueue();
  } else if (view === "agents") {
    renderAgents();
    if (!state.agents.data && !state.agents.loading) loadAgents();
  } else renderCatalog();
  syncUrl();
  if (!initial) window.scrollTo({ top: 0, behavior: "auto" });
}

// Re-rendering cards must not send keyboard focus back to the document root.
function rememberActionFocus() {
  const focused = document.activeElement;
  const action = focused?.dataset.action,
    id = focused?.dataset.id;
  if (!action || !id) return () => {};
  const root = focused.closest("dialog, #candidateList, #productGrid");
  return () => {
    if (!root) return;
    const selector = `[data-action="${CSS.escape(action)}"][data-id="${CSS.escape(id)}"]`;
    const next =
      root.querySelector(selector) ||
      root.querySelector(`[data-action="${CSS.escape(action)}"]`) ||
      root.querySelector("[data-close]");
    next?.focus({ preventScroll: true });
  };
}

function toggleFavorite(id) {
  const restoreFocus = rememberActionFocus();
  const product = findProduct(id);
  if (!product) return;
  if (state.favorites.has(id)) state.favorites.delete(id);
  else {
    if (state.favorites.size >= MAX_PRODUCTS)
      return toast("관심 상품은 최대 1,000개까지 저장할 수 있어요.");
    state.favorites.set(id, product);
  }
  const success = persist();
  renderBadges();
  renderCurrentView();
  refreshOpenDialogs();
  restoreFocus();
  toast(
    success
      ? state.favorites.has(id)
        ? "관심 상품에 저장했어요. 하트를 다시 누르면 해제됩니다."
        : "관심 상품에서 해제했어요."
      : "저장 공간을 사용할 수 없어 이번 방문 중에만 유지됩니다.",
  );
}

function toggleSelected(id) {
  const restoreFocus = rememberActionFocus();
  const product = findProduct(id);
  if (!product) return;
  flushDraft();
  if (state.selected.has(id)) {
    state.selected.delete(id);
    if (state.activeProduct === id) {
      state.activeProduct = state.selected.keys().next().value || null;
      stopSeo();
    }
  } else {
    if (state.selected.size >= 100)
      return toast("판매 후보는 최대 100개까지 선택할 수 있어요.");
    const risk = marginRisk(product);
    if (risk?.isLoss)
      return toast(
        `역마진 상품이라 판매 후보로 담을 수 없어요. 쿠팡 최저가 ${money(risk.marketPrice)} - 100원에서 ${money(risk.netProfit)} 손해가 납니다.`,
      );
    state.selected.set(id, product);
    if (!state.activeProduct) state.activeProduct = id;
  }
  const success = persist();
  renderBadges();
  renderCurrentView();
  refreshOpenDialogs();
  restoreFocus();
  toast(
    success
      ? state.selected.has(id)
        ? "판매 후보로 선택했어요. 판매 준비에서 이어서 확인하세요."
        : "판매 후보에서 해제했어요."
      : "현재 방문 중에만 선택됩니다. 저장 공간을 확인해주세요.",
  );
}

function toggleCompare(id) {
  const restoreFocus = rememberActionFocus();
  const product = findProduct(id);
  if (!product) return;
  if (state.compare.has(id)) state.compare.delete(id);
  else {
    if (state.compare.size >= 4)
      return toast(
        "비교는 최대 4개까지 가능해요. 먼저 다른 상품을 해제해주세요.",
      );
    state.compare.set(id, product);
  }
  renderBadges();
  renderCurrentView();
  if ($("compareDialog").open) renderComparison();
  else
    toast(
      state.compare.has(id)
        ? `비교 목록 ${state.compare.size}/4 · 위쪽 ‘비교’ 버튼에서 확인하세요.`
        : "비교 목록에서 해제했어요.",
    );
  restoreFocus();
}

function productLink(product) {
  return (
    safeExternalUrl(product.url) ||
    sourceSearchUrl(getSource(product), product.name)
  );
}

/** 쿠팡 동급 최저가를 바로 확인할 수 있도록 검색 링크를 붙인다(가격·마진 계산과는 무관). */
function marketSearchHint(name) {
  const href = buildCoupangMarketSearchUrl(name);
  if (!href) return "";
  const query = buildMarketSearchQuery(name);
  return `<p class="market-search-hint"><a href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="쿠팡에서 '${esc(query)}' 검색">${icon("search")}<span>쿠팡 최저가 검색 · ${esc(query)}</span>${icon("arrow-up-right")}</a></p>`;
}

function showProduct(id, open = true) {
  const product = findProduct(id);
  if (!product) return;
  $("productDialog").dataset.product = id;
  const source = getSource(product),
    estimate = estimateProduct(product),
    selected = state.selected.has(id),
    favorite = state.favorites.has(id);
  const risk = marginRisk(product);
  const queueable =
    product.dataKind === "live" &&
    QUEUE_SOURCES.includes(product.sourceId) &&
    Boolean(safeExternalUrl(product.url));
  const link = productLink(product);
  $("productDialogContent").innerHTML =
    `<div class="product-detail-top"><span>${categoryName(product.categoryId)} · ${kindLabel(product)} 상품</span><button class="icon-button" data-close="productDialog" aria-label="상품 상세 닫기">${icon("x")}</button></div><div class="product-detail-body"><div class="detail-art">${productVisual(product)}</div><div class="detail-data"><div class="product-source"><span class="source-mini-dot"></span>${esc(source.name)}${product.dataKind === "demo" ? " · 소싱처 예시" : ""}</div><h2 id="productDialogTitle">${esc(product.name)}</h2><div class="detail-price">${money(product.wholesalePrice)} <small>${product.dataKind === "demo" ? "예시 공급가" : "공급가"}</small></div><dl class="detail-terms"><dt>공급사 배송비</dt><dd>${money(product.shippingFee)}</dd><dt>최소 주문 수량</dt><dd>${product.minOrder === null ? "확인 필요" : product.minOrder.toLocaleString("ko-KR") + "개"}</dd><dt>판매 방식</dt><dd>${FULFILLMENTS[product.fulfillment] || "확인 필요"}</dd><dt>상품코드</dt><dd>${esc(product.sku || "미입력")}</dd><dt>재고·판매 권한</dt><dd>공급사 확인 필요</dd></dl><p class="detail-description">${esc(product.description || "상품의 구성과 거래 조건은 공급사에서 확인하세요.")}</p></div></div><div class="market-box"><div class="market-box-head"><strong>쿠팡 동급 최저가 대비 역마진 자동 판정</strong><span>최저가 − 100원 기준</span></div><div class="market-box-form"><input id="detailMarketPrice" type="number" min="1" max="100000000" step="1" inputmode="numeric" value="${marketPriceOf(product) ?? ""}" placeholder="쿠팡 최저가(배송비 포함)" aria-label="쿠팡 동급 최저가" /><button class="button button-secondary button-small" data-action="market-save" data-id="${esc(id)}">최저가 저장</button></div>${marketSearchHint(product.name)}<div id="detailMarginGuard">${marginSummary(product) || '<p class="margin-guard hint">쿠팡에서 동일 상품 최저가를 확인해 입력하면, 최저가 − 100원에서도 남는 금액을 자동 계산해 역마진 상품을 차단합니다.</p>'}</div></div><div id="detailLive" class="detail-live"></div><div class="detail-bottom"><div class="detail-estimate"><span>${estimate ? "권장 판매가 " + money(estimate.salePrice) : "공급가·배송비 확인 후 계산 가능"}</span>${estimate ? "<strong>예상 이익 +" + money(estimate.netProfit) + "</strong>" : ""}</div><p class="form-hint">목표마진 30%·수수료 10.8%, 1개 판매 기준 추정. 부가세 정산·광고·반품비 등 제외.</p>${product.dataKind === "demo" ? '<div class="inline-warning">기능 체험용 예시입니다. 해당 도매몰의 실제 취급 상품·가격·재고가 아닙니다. 아래 링크는 실제 상품 원문이 아닌 유사 상품 키워드 검색입니다.</div>' : '<div class="inline-warning">공급가·배송비·MOQ·재고와 이미지 사용 권한, 법정 인증 등 판매 요건을 최종 확인하세요. API·CSV 정보는 자동 동기화되지 않습니다.</div>'}<div class="detail-footer">${link ? `<a class="button button-secondary" href="${esc(link)}" target="_blank" rel="noopener noreferrer">${product.dataKind === "demo" || !product.url ? "도매몰에서 유사 상품 찾기" : "공급사 상품 원문 보기"} ${icon("arrow-up-right")}</a>` : ""}${queueable ? `<button class="button button-primary" data-action="enqueue" data-id="${esc(id)}" ${risk?.isLoss ? "disabled" : ""}>${icon("bag")}${risk?.isLoss ? "역마진 · 담기 차단" : "등록 대기열 담기"}</button>` : ""}<button class="button button-secondary" data-action="favorite" data-id="${esc(id)}" aria-pressed="${favorite}">${icon("heart")}${favorite ? "관심 저장됨" : "관심 상품"}</button><button class="button ${selected ? "button-secondary is-selected" : "button-primary"}" data-action="select" data-id="${esc(id)}" aria-pressed="${selected}">${icon(selected ? "check" : "plus")}${selected ? "선택 해제" : "판매 후보로 선택"}</button></div></div>`;
  if (open) openDialog("productDialog");
  if (
    product.dataKind === "live" &&
    ["domeggook", "domemae", "domesin"].includes(product.sourceId)
  )
    loadDetail(product);
}

function detailRow(label, value) {
  return value === null || value === undefined || value === ""
    ? ""
    : `<span>${esc(label)}</span><strong>${esc(value)}</strong>`;
}

function renderDetail(detail) {
  const box = $("detailLive");
  if (!box) return;
  if (!detail) {
    box.innerHTML = "";
    return;
  }
  const detailLabel =
    detail.sourceName ||
    (detail.source === "domemae"
      ? "도매매"
      : detail.source === "domesin"
        ? "도매의신"
        : "도매꾹");
  const rows = [
    detailRow("판매 상태", detail.status),
    detailRow(
      "재고",
      detail.inventory === null ? null : detail.inventory.toLocaleString("ko-KR") + "개",
    ),
    detailRow(
      "공급가(API)",
      detail.price === null || detail.price === undefined
        ? null
        : detail.price.toLocaleString("ko-KR") + "원",
    ),
    detailRow(
      `${detailLabel} 최소 주문(MOQ)`,
      detail.moq === null ? null : detail.moq.toLocaleString("ko-KR") + "개",
    ),
    detailRow("배송 방식", [detail.delivery?.method, detail.delivery?.typeLabel].filter(Boolean).join(" · ")),
    detailRow("배송비 부담", detail.delivery?.pay),
    detailRow(
      "묶음배송수량",
      detail.delivery?.bundleQty ? `${detail.delivery.bundleQty}개 묶음` : null,
    ),
    detailRow(
      "배송비",
      detail.delivery?.fee === null || detail.delivery?.fee === undefined
        ? null
        : detail.delivery.fee.toLocaleString("ko-KR") + "원",
    ),
    detailRow(
      "제주/도서 추가비",
      detail.delivery?.jejuExtra || detail.delivery?.islandExtra
        ? `${(detail.delivery.jejuExtra || 0).toLocaleString("ko-KR")}원 / ${(detail.delivery.islandExtra || 0).toLocaleString("ko-KR")}원`
        : null,
    ),
    detailRow(
      `${detailLabel} 카테고리`,
      [detail.category?.name, detail.category?.code]
        .filter(Boolean)
        .join(" · "),
    ),
    detailRow("원산지", detail.detail?.origin),
    detailRow("제조사", detail.detail?.manufacturer),
    detailRow("브랜드", detail.detail?.brand),
    detailRow("모델명", detail.detail?.model),
    detailRow("과세 구분", detail.tax),
    detailRow(
      "판매자",
      [...new Set([detail.seller?.nick, detail.seller?.company].filter(Boolean))].join(" · "),
    ),
    detailRow(
      "반품 가능",
      detail.returnInfo?.available === true ? "가능" : detail.returnInfo?.available === false ? "불가" : null,
    ),
    detailRow(
      "반품 배송비",
      detail.returnInfo?.fee === null || detail.returnInfo?.fee === undefined
        ? null
        : detail.returnInfo.fee.toLocaleString("ko-KR") +
          "원" +
          (detail.returnInfo.feeDouble ? " (왕복)" : ""),
    ),
    detailRow("반품지", detail.returnInfo?.address),
  ]
    .filter(Boolean)
    .join("");
  const options = (detail.options || [])
    .map(
      (option) =>
        `<li><span>${esc(option.name || "옵션")}</span>${option.values.map((value) => `<em>${esc(value)}</em>`).join("")}</li>`,
    )
    .join("");
  box.innerHTML =
    '<div class="detail-live-heading"><strong>' +
    esc(detailLabel) +
    " 상세정보 API</strong><small>" +
    (detail.capturedAt ? esc(detail.capturedAt.slice(0, 19).replace("T", " ")) + " 조회" : "") +
    "</small></div>" +
    (rows ? `<div class="detail-live-grid">${rows}</div>` : "") +
    (options
      ? `<div class="detail-live-options"><span>옵션 구성</span><ul>${options}</ul></div>`
      : "") +
    (detail.imageLicence
      ? `<p class="detail-live-note">이미지 사용: ${esc(detail.imageLicence)}</p>`
      : "") +
    (detail.inventoryNote
      ? `<p class="detail-live-note">${esc(detail.inventoryNote)}</p>`
      : "") +
    (detail.keywords?.length
      ? `<p class="detail-live-note">판매자 키워드: ${detail.keywords.slice(0, 10).map(esc).join(", ")}</p>`
      : "");
}

async function loadDetail(product) {
  const box = $("detailLive");
  if (!box) return;
  const source =
    product.sourceId === "domemae"
      ? "domemae"
      : product.sourceId === "domesin"
        ? "domesin"
        : "domeggook";
  const label =
    source === "domemae" ? "도매매" : source === "domesin" ? "도매의신" : "도매꾹";
  box.innerHTML =
    `<div class="detail-live-heading"><span class="spinner"></span>${label} 상세정보를 불러오는 중…</div>`;
  try {
    const no =
      product.sku || String(product.id).replace(/^live-(?:domeggook|domemae|domesin)-/, "");
    const response = await fetch(
      `/api/item-detail?source=${source}&no=` + encodeURIComponent(no),
      { signal: AbortSignal.timeout(15000) },
    );
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || "상세 정보를 불러오지 못했습니다.");
    if ($("productDialog").dataset.product !== product.id) return;
    state.detail = data;
    renderDetail(data);
  } catch (error) {
    if ($("productDialog").dataset.product !== product.id) return;
    box.innerHTML = `<div class="detail-live-heading">상세 정보를 불러오지 못했습니다: ${esc(error.message)}</div>`;
  }
}

function refreshOpenDialogs() {
  if ($("productDialog").open)
    showProduct($("productDialog").dataset.product, false);
  if ($("compareDialog").open) renderComparison();
}

function renderComparison() {
  const products = [...state.compare.values()];
  if (!products.length) {
    $("compareDialog").close();
    return;
  }
  const row = (title, content, cls = "") =>
    `<tr><th scope="row">${title}</th>${products.map((product) => `<td class="${cls}">${content(product)}</td>`).join("")}</tr>`;
  $("compareContent").innerHTML =
    `<table class="compare-table"><thead><tr><th scope="col">비교 항목</th>${products.map((product) => `<th scope="col">${productVisual(product, "compare-art")}${esc(product.name)}<small>${kindLabel(product)} · ${esc(getSource(product).name)}</small><button class="compare-remove" data-action="compare" data-id="${esc(product.id)}">비교에서 제외 ${icon("x")}</button></th>`).join("")}</tr></thead><tbody>${row("도매 공급가", (product) => money(product.wholesalePrice))}${row("공급사 배송비", (product) => money(product.shippingFee))}${row("최소 주문", (product) => (product.minOrder === null ? "확인 필요" : product.minOrder.toLocaleString("ko-KR") + "개"))}${row("판매 방식", (product) => FULFILLMENTS[product.fulfillment] || "확인 필요")}${row("권장 판매가", (product) => money(estimateProduct(product)?.salePrice))}${row(
      "예상 이익",
      (product) => {
        const estimate = estimateProduct(product);
        return estimate ? "+" + money(estimate.netProfit) : "계산 불가";
      },
      "profit-cell",
    )}${row("원문·판매 후보", (product) => `${productLink(product) ? `<a class="button button-secondary" href="${esc(productLink(product))}" target="_blank" rel="noopener noreferrer">${product.dataKind === "demo" ? "유사 상품 찾기" : "공급사 확인"} ${icon("arrow-up-right")}</a><br>` : ""}<button class="button ${state.selected.has(product.id) ? "button-secondary" : "button-primary"}" data-action="select" data-id="${esc(product.id)}" aria-pressed="${state.selected.has(product.id)}">${icon(state.selected.has(product.id) ? "check" : "plus")}${state.selected.has(product.id) ? "선택 해제" : "판매 후보 선택"}</button>`)}</tbody></table>`;
}

async function loadMeta() {
  try {
    const response = await fetch("/api/catalog", {
      signal: AbortSignal.timeout(12000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error("catalog");
    state.integrations = { ...state.integrations, ...(data.integrations || {}) };
    if (Array.isArray(data.keywords) && data.keywords.length)
      state.keywords = data.keywords;
    if (data.wing) state.wing = data.wing;
  } catch {
    state.integrations = state.integrations || {};
  } finally {
    state.loading = false;
    renderSourceFilter();
    renderIntegrationStatus();
    renderCatalog();
    // 판매 준비 화면은 AI·연동 상태 문구를 다시 그려야 정확히 표시된다.
    if (state.view === "preparation") renderPreparation();
  }
}

function renderIntegrationStatus() {
  const chips = [];
  const add = (label, ok, extra) =>
    chips.push(
      `<span class="integration-chip ${ok ? "is-on" : "is-off"}">${icon(ok ? "check" : "x")}${esc(label)}${extra ? `<small>${esc(extra)}</small>` : ""}</span>`,
    );
  add("도매꾹 실시간 조회", state.integrations.domeggook);
  add(
    "도매매 실시간 조회",
    state.integrations.domemae ?? state.integrations.domeggook,
  );
  add("도매의신 실시간 조회", state.integrations.domesin);
  add(
    "오너클랜 판매사 API",
    state.integrations.ownerclan,
    state.integrations.ownerclan ? "" : "인증 정보 필요",
  );
  add(
    "쿠팡 WING 등록",
    state.integrations.wing,
    state.integrations.wing ? "" : "키 미설정",
  );
  add("AI 초안", state.integrations.seo, state.integrations.seo ? "" : "키 미설정");
  const consignmentLabel = $("consignment")?.closest("label");
  if (consignmentLabel)
    consignmentLabel.classList.toggle("is-hidden", state.mode === "live");
  $("apiStatus").innerHTML =
    '<div class="integration-row">' +
    chips.join("") +
    '</div><p class="integration-help">도매꾹·도매매 Open API 4.1/4.6과 도매의신 판매회원 Open API v13으로 상품 목록·상세를 실제 조회합니다(도매매는 market=supply, 도매의신은 판매회원 키). 연결되지 않은 소싱처는 결과에 섞이지 않습니다.</p>';
}

function renderSourceFilter() {
  const select = $("sourceFilter");
  if (state.mode === "live") {
    const domemaeOk = state.integrations.domemae ?? state.integrations.domeggook;
    select.innerHTML =
      '<option value="domeggook">도매꾹 (실시간 API)</option>' +
      `<option value="domemae"${domemaeOk ? "" : " disabled"}>도매매${domemaeOk ? " (실시간 API)" : " · 미연결"}</option>` +
      `<option value="domesin"${state.integrations.domesin ? "" : " disabled"}>도매의신${state.integrations.domesin ? " (실시간 API)" : " · 미연결"}</option>` +
      `<option value="ownerclan"${state.integrations.ownerclan ? "" : " disabled"}>오너클랜${state.integrations.ownerclan ? " (실시간 API)" : " · 미연결"}</option>`;
    select.value = state.source;
    select.closest(".filter-group")?.classList.remove("is-hidden");
    return;
  }
  select.innerHTML =
    '<option value="all">전체 소싱처</option>' +
    SOURCES.map(
      (source) => `<option value="${source.id}">${source.name}</option>`,
    ).join("") +
    '<option value="other">기타 공급사</option>';
  if (!select.value || select.selectedIndex < 0) select.value = "all";
}

function cancelLive() {
  liveRequestId++;
  liveController?.abort();
  state.liveLoading = false;
}

function sourceLabel(source = state.source) {
  if (source === "ownerclan") return "오너클랜";
  if (source === "domemae") return "도매매";
  if (source === "domesin") return "도매의신";
  return "도매꾹";
}

async function searchLive(append = false) {
  const source = state.source;
  const available =
    source === "ownerclan"
      ? state.integrations.ownerclan
      : source === "domemae"
        ? (state.integrations.domemae ?? state.integrations.domeggook)
        : source === "domesin"
          ? state.integrations.domesin
          : state.integrations.domeggook;
  if (!available) {
    state.liveError =
      sourceLabel() + " API가 연결되지 않았습니다. 서버 설정을 확인해주세요.";
    state.liveProducts = [];
    renderCatalog();
    return;
  }
  const query = state.query.trim();
  if (!query) {
    cancelLive();
    state.liveProducts = [];
    state.liveQuery = "";
    state.liveError = "";
    state.liveHasMore = false;
    state.liveTotal = null;
    renderCatalog();
    return;
  }
  cancelLive();
  const requestId = liveRequestId;
  liveController = new AbortController();
  if (!append) {
    state.liveProducts = [];
    state.livePage = 0;
    state.liveQuery = "";
    state.liveHasMore = false;
    state.liveCursor = null;
    state.liveTotal = null;
    state.page = 1;
  }
  state.liveLoading = true;
  state.liveError = "";
  renderCatalog();
  try {
    const active = filters();
    const params = new URLSearchParams({
      mode: "live",
      source,
      q: query,
      pageSize: "40",
      page: String(append ? state.livePage + 1 : 1),
    });
    if (source === "ownerclan") {
      params.delete("page");
      if (append && state.liveCursor) params.set("cursor", state.liveCursor);
    }
    if (/^\d+$/.test(active.minPrice)) params.set("minPrice", active.minPrice);
    if (/^\d+$/.test(active.maxPrice)) params.set("maxPrice", active.maxPrice);
    if (active.singleOrder) params.set("singleOrder", "true");
    if (active.freeShipping) params.set("freeShipping", "true");
    const response = await fetch("/api/products?" + params, {
      signal: AbortSignal.any([
        liveController.signal,
        // 오너클랜 검색 API는 80초, 도매의신은 상품 풀을 받아오는 첫 조회가 느릴 수 있어 서버 타임아웃보다 길게 잡는다.
        AbortSignal.timeout(
          source === "ownerclan" ? 92000 : source === "domesin" ? 45000 : 20000,
        ),
      ]),
    });
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || sourceLabel() + " 상품을 조회하지 못했습니다.");
    if (!Array.isArray(data.products) || !data.products.every(isStoredProduct))
      throw new Error("상품 응답 형식이 올바르지 않습니다.");
    if (
      requestId !== liveRequestId ||
      state.mode !== "live" ||
      state.view !== "discover"
    )
      return;
    const origin = Boolean(
      state.snsOrigin &&
        state.snsOrigin.keyword === query &&
        state.snsOrigin.originTag === "sns",
    )
      ? state.snsOrigin
      : null;
    const incoming = origin
      ? data.products.map((product) => ({ ...product, searchOrigin: origin }))
      : data.products;
    state.liveProducts = [
      ...new Map(
        (append
          ? [...state.liveProducts, ...incoming]
          : incoming
        ).map((product) => [product.id, product]),
      ).values(),
    ];
    state.livePage = data.page || 1;
    state.liveQuery = query;
    state.liveHasMore = Boolean(data.hasMore);
    state.liveCursor = data.nextCursor || null;
    state.liveTotal = Number.isFinite(data.total) ? data.total : null;
    state.liveNote = data.note || "";
  } catch (error) {
    if (requestId === liveRequestId && error.name !== "AbortError")
      state.liveError = error.message || sourceLabel() + "에 연결하지 못했습니다.";
  } finally {
    if (requestId === liveRequestId) {
      state.liveLoading = false;
      renderCatalog();
    }
  }
}

function refreshLive() {
  if (state.mode === "live" && state.view === "discover" && state.query)
    searchLive();
  else renderCatalog();
}

/* ── 급등 상품 ─────────────────────────────────────────────────────── */

const TREND_SOURCES = [
  { id: "all", name: "전체" },
  { id: "domeggook", name: "도매꾹" },
  { id: "domemae", name: "도매매" },
  { id: "domesin", name: "도매의신" },
  { id: "ownerclan", name: "오너클랜" },
  { id: "onchannel", name: "온채널" },
];
const VERDICTS = {
  ready: { label: "자동 등록 가능", tone: "ready" },
  review: { label: "사람 확인 필요", tone: "review" },
  block: { label: "등록 제외", tone: "block" },
};

function kstTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** 실행 로그·스캔 시각 표기(MM-DD HH:MM, KST). */
function kstShort(iso) {
  if (!iso) return "기록 없음";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "기록 없음";
  const kst = new Date(date.getTime() + 9 * 3600 * 1000);
  const pad = (number) => String(number).padStart(2, "0");
  return (
    pad(kst.getUTCMonth() + 1) +
    "-" +
    pad(kst.getUTCDate()) +
    " " +
    pad(kst.getUTCHours()) +
    ":" +
    pad(kst.getUTCMinutes())
  );
}

function trendQueryParams() {
  const trending = state.trending;
  const params = new URLSearchParams({ source: trending.source, limit: "30" });
  if (trending.query) params.set("q", trending.query);
  if (trending.stock) params.set("stock", "verified");
  if (trending.singleOrder) params.set("singleOrder", "true");
  if (trending.freeShipping) params.set("freeShipping", "true");
  return params;
}

function renderTrendSources() {
  $("trendSources").innerHTML = TREND_SOURCES.map(
    (source) =>
      `<button type="button" class="trend-chip ${state.trending.source === source.id ? "active" : ""}" data-trend-source="${source.id}" aria-pressed="${state.trending.source === source.id}">${esc(source.name)}</button>`,
  ).join("");
}

function renderTrendQueue() {
  const trending = state.trending;
  const box = $("trendQueue");
  if (!trending.queueOpen) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  if (trending.queueLoading) {
    box.innerHTML = '<div class="trend-queue-head"><strong>오늘 등록 후보</strong></div><p class="trend-queue-hint"><span class="spinner"></span>안전 기준으로 후보를 고르는 중입니다…</p>';
    return;
  }
  const queue = trending.queue;
  if (!queue) {
    box.innerHTML = '<div class="trend-queue-head"><strong>오늘 등록 후보</strong></div><p class="trend-queue-hint">후보를 불러오지 못했습니다.</p>';
    return;
  }
  const rows = (queue.candidates || [])
    .map((item) => {
      const verdict = VERDICTS[item.verdict] || VERDICTS.review;
      const product = state.trending.items.find((entry) => entry.id === item.id) || item.product;
      const failed = (item.checks || []).filter((check) => !check.ok);
      const risk = item.marginAtLowest;
      const riskLabel = risk
        ? `<span class="verdict ${risk.isLoss ? "block" : risk.verdict === "thin" ? "review" : "ready"}">${risk.isLoss ? "역마진 차단" : risk.verdict === "thin" ? "마진 주의" : "최저가 흑자"}</span>`
        : '<span class="verdict review">최저가 확인 필요</span>';
      const trackLabel =
        item.track === "highticket"
          ? `<span class="verdict highticket" title="공급가 10만 원 초과~25만 원 이하 · 왕복 반품비 2만 원 반영 순마진 2만 원 이상">💎 하이티켓 트랙</span>`
          : "";
      const highticketFigure =
        item.highticket?.passed && Number.isFinite(item.highticket.netProfitAfterReturn)
          ? ` · 하이티켓 순마진(반품비 반영) +${money(item.highticket.netProfitAfterReturn)}`
          : "";
      return `<li class="trend-queue-item"><div class="trend-queue-top"><span class="verdict ${verdict.tone}">${verdict.label}</span>${trackLabel}${riskLabel}<span class="trend-queue-name">${esc(item.name)}</span></div><p class="trend-queue-figures">${esc(item.sourceName || "")} · 공급가 ${money(item.wholesalePrice)} · 권장가 ${money(item.estimate?.salePrice)} · 예상 이익 ${item.estimate ? money(item.estimate.netProfit) : "계산 불가"}${highticketFigure}${risk ? ` · 최저가 ${money(risk.marketPrice)} → 판매가 ${money(risk.salePrice)} · 순마진 ${risk.netProfit > 0 ? "+" : ""}${money(risk.netProfit)}` : ""}${item.rank ? ` · ${esc(item.rankScope || "")} ${item.rank}위` : ""}</p><div class="queue-market"><input type="number" min="1" max="100000000" step="1" inputmode="numeric" data-market-for="${esc(item.id)}" value="${risk?.marketPrice ?? marketPriceOf(item.product || {}) ?? ""}" placeholder="쿠팡 동급 최저가" aria-label="${esc(item.name)} 쿠팡 동급 최저가" /><button class="button button-secondary button-small" data-action="queue-market" data-id="${esc(item.id)}">최저가 저장·판정</button></div>${marketSearchHint(item.name)}<ul class="trend-checks">${failed.map((check) => `<li>${esc(check.pending ? "확인 필요" : "미충족")} · ${esc(check.label)} (${esc(check.note)})</li>`).join("") || "<li>검수 항목을 모두 통과했습니다.</li>"}</ul>${product ? `<button class="text-button" data-action="select" data-id="${esc(item.id)}" ${risk?.isLoss ? "disabled" : ""}>${state.selected.has(item.id) ? "판매 후보에서 빼기" : risk?.isLoss ? "역마진 · 담기 차단" : "판매 후보에 담기"}</button>` : ""}</li>`;
    })
    .join("");
  box.innerHTML = `<div class="trend-queue-head"><strong>오늘 등록 후보</strong><span>하루 안전 수량 ${queue.dailyQuota}건 · 상한 ${queue.hardCap}건 · 오늘 등록 ${queue.registeredToday}건</span></div><p class="trend-queue-hint">${esc(queue.nextStep || "")}</p><div class="queue-margin-summary"><span>최저가 판정 ${queue.marginCheckedCount || 0}건</span><span class="loss">역마진 차단 ${queue.marginBlockedCount || 0}건</span><span class="thin">마진 주의 ${queue.thinMarginCount || 0}건</span><span class="highticket">하이티켓 트랙 ${queue.highticketCount || 0}건</span><span>미확인 ${Math.max(0, (queue.evaluatedTotal || 0) - (queue.marginCheckedCount || 0))}건</span></div><ul class="trend-queue-list">${rows}</ul>`;
}

function renderTrending() {
  renderTrendSources();
  const trending = state.trending;
  const meta = trending.meta;
  if (meta) {
    const sourceBits = [];
    if (meta.sources?.domeggook?.ok) sourceBits.push("도매꾹 인기상품순 " + meta.topics.length + "개 키워드");
    if (meta.sources?.domemae?.ok) sourceBits.push("도매매 인기상품순 " + meta.topics.length + "개 키워드");
    if (meta.sources?.domesin?.ok) sourceBits.push("도매의신 월간인기 " + (meta.sources.domesin.items || 0) + "건");
    if (meta.sources?.ownerclan?.ok) sourceBits.push("오너클랜 100 " + meta.sources.ownerclan.items + "개");
    if (meta.sources?.onchannel?.ok) sourceBits.push("온채널 판매랭킹 " + (meta.sources.onchannel.basisDate || "오늘"));
    const baseline = [
      meta.baselineDays?.domeggook,
      meta.baselineDays?.domemae,
      meta.baselineDays?.domesin,
      meta.baselineDays?.ownerclan,
      meta.baselineDays?.onchannel,
    ].filter(Boolean)[0];
    $("trendingMeta").innerHTML =
      `<span>${icon("flame")}${esc(sourceBits.join(" · ") || "순위 수집 중")}</span>` +
      `<span class="meta-dot">·</span><span>${meta.generatedAt ? "집계 " + kstTime(meta.generatedAt) : ""}</span>` +
      (baseline ? `<span class="meta-dot">·</span><span>비교 기준 ${esc(baseline)}</span>` : '<span class="meta-dot">·</span><span>비교 기준 준비 중</span>');
  }
  $("trendError").hidden = !trending.error;
  $("trendError").innerHTML = trending.error
    ? esc(trending.error) + '<button data-action="trend-refresh">다시 시도</button>'
    : "";
  $("trendStatus").textContent = trending.loading
    ? "도매몰 공개 순위를 모으는 중입니다…"
    : meta
      ? `${trending.items.length}개 표시 · 전체 ${meta.total}개 수집` +
        (trending.query ? ` · ‘${trending.query}’ 검색` : "") +
        (trending.stock ? " · 실재고 확인분만" : "")
      : "";
  $("trendNotes").innerHTML = meta?.notes?.length
    ? `<details><summary>순위 데이터 출처와 한계</summary><ul>${meta.notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul></details>`
    : "";
  renderTrendQueue();
  const grid = $("trendGrid");
  if (trending.loading && !trending.items.length) {
    grid.innerHTML =
      '<div class="loading-state"><span class="spinner"></span>도매몰 판매·인기 순위를 모으고 있어요</div>';
    return;
  }
  if (!trending.items.length)
    grid.innerHTML = `<div class="empty-state">${icon("flame")}<h2>조건에 맞는 급등 상품이 없어요</h2><p>소싱처를 ‘전체’로 두거나, ‘실재고 확인된 상품만’을 끄고 다시 확인해보세요.<br>오너클랜·온채널 공개 순위는 재고를 공개하지 않아 실재고 확인 대상이 아닙니다.</p></div>`;
  else grid.innerHTML = trending.items.map(renderProductCard).join("");
}

async function loadTrending() {
  const trending = state.trending;
  trending.loading = true;
  trending.error = "";
  renderTrending();
  try {
    const response = await fetch("/api/trending?" + trendQueryParams(), {
      signal: AbortSignal.timeout(45000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || "급등 상품을 불러오지 못했습니다.");
    if (!Array.isArray(data.products))
      throw new Error("급등 상품 응답 형식이 올바르지 않습니다.");
    trending.items = data.products.filter(isStoredProduct);
    trending.meta = data;
  } catch (error) {
    if (error.name !== "AbortError")
      trending.error = error.message || "급등 상품을 불러오지 못했습니다.";
  } finally {
    trending.loading = false;
    renderTrending();
  }
}

async function loadTrendQueue() {
  const trending = state.trending;
  trending.queueOpen = true;
  trending.queueLoading = true;
  renderTrendQueue();
  try {
    const params = new URLSearchParams({ limit: "3", registeredToday: "0" });
    if (trending.query) params.set("q", trending.query);
    if (trending.stock) params.set("stock", "verified");
    // 확인한 쿠팡 최저가를 넘기면 서버가 최저가 -100원 역마진을 자동 판정해 차단한다.
    if (state.marketPrices.size)
      params.set(
        "marketPrices",
        JSON.stringify(Object.fromEntries(state.marketPrices)),
      );
    const response = await fetch("/api/trending/queue?" + params, {
      signal: AbortSignal.timeout(45000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || "등록 후보를 불러오지 못했습니다.");
    trending.queue = data;
  } catch (error) {
    trending.queue = null;
    trending.error = error.name === "AbortError" ? "" : error.message || "등록 후보를 불러오지 못했습니다.";
  } finally {
    trending.queueLoading = false;
    renderTrending();
  }
}

/* ── SNS 인기 (최근 7일 SNS·검색 인기 키워드) ────────────────────────────
 * SNS 인기 카드 → 상품 검색(searchOrigin 를 상품에 붙임) → 판매 준비 →
 * 등록 대기열(originTag:"sns", trendScope, trendRank)까지 같은 맥락을 잔달한다.
 */
const SNS_FALLBACK_CATEGORIES = [
  { id: "all", name: "전체" },
  { id: "living", name: "생활·수납" },
  { id: "winter", name: "겨울·방한" },
  { id: "camping", name: "차량·캠핑" },
  { id: "kitchen", name: "주방·살림" },
  { id: "petbeauty", name: "반려·뷰티" },
  { id: "digital", name: "디지털·문구" },
];
const SNS_SOURCE_NAMES = {
  domeggook: "도매꾹",
  domemae: "도매매",
  ownerclan: "오너클랜",
  domesin: "도매의신",
};
const SNS_SOURCE_BADGES = {
  "naver-shopping": { label: "네이버 쇼핑인사이트", tone: "naver" },
  "google-trends": { label: "Google 트렌드", tone: "google" },
  "wholesale-cross": { label: "도매 검증됨", tone: "cross" },
};

function snsVisibleItems() {
  const sns = state.sns;
  const needle = sns.query.trim().toLocaleLowerCase("ko-KR");
  const filtered = sns.items.filter((item) => {
    if (sns.category !== "all" && item.category !== sns.category) return false;
    if (!needle) return true;
    return (
      String(item.keyword || "").toLocaleLowerCase("ko-KR").includes(needle) ||
      String(item.signalSummary || "").toLocaleLowerCase("ko-KR").includes(needle) ||
      String(item.categoryLabel || "").toLocaleLowerCase("ko-KR").includes(needle)
    );
  });
  return filtered.map((item, index) => ({ ...item, rank: index + 1, overallRank: item.rank }));
}

function renderSnsMatch(keyword) {
  const entry = state.sns.match[keyword];
  if (!entry) return "";
  if (entry.loading)
    return `<div class="sns-match-panel"><p class="sns-match-head"><span class="spinner"></span>4대 소싱처에서 ‘${esc(keyword)}’를 검색하는 중입니다…</p></div>`;
  if (entry.error && !entry.data)
    return `<div class="sns-match-panel"><p class="sns-match-head sns-match-error">${esc(entry.error)}</p><button type="button" class="text-button" data-action="sns-match" data-sns-keyword="${esc(keyword)}">다시 시도</button></div>`;
  const data = entry.data;
  if (!data) return "";
  const rows = Object.keys(SNS_SOURCE_NAMES)
    .map((sourceId) => {
      const source = data.sources?.[sourceId];
      if (!source) return "";
      const priceText = source.ok
        ? source.minPrice
          ? money(source.minPrice) +
            (source.maxPrice && source.maxPrice !== source.minPrice
              ? "~" + money(source.maxPrice)
              : "")
          : "가격 미표시"
        : "";
      const canView = source.ok && Number(source.total) > 0;
      return `<li class="sns-match-row ${source.ok ? "ok" : "fail"}"><span class="sns-match-name">${esc(source.name || SNS_SOURCE_NAMES[sourceId])}</span>${
        source.ok
          ? `<span class="sns-match-count"><strong>${Number(source.total || 0).toLocaleString("ko-KR")}건</strong> · 표시 ${source.matched}건</span><span class="sns-match-price">최저 공급가 ${esc(priceText)}</span>`
          : `<span class="sns-match-error">응답 없음 · ${esc(source.error || "조회 실패")}</span>`
      }${canView ? `<button type="button" class="button button-secondary button-small" data-action="sns-source-search" data-sns-source="${sourceId}" data-sns-keyword="${esc(keyword)}">이 소싱처에서 보기</button>` : ""}</li>`;
    })
    .join("");
  const summary = data.summary || {};
  return `<div class="sns-match-panel"><p class="sns-match-head">4대 소싱처 실매칭 · 관측 ${esc(kstTime(data.observedAt))}${entry.error ? " · 재조회 실패로 이전 결과 표시" : ""}</p><ul class="sns-match-list">${rows}</ul><p class="sns-match-summary">응답 ${summary.okCount ?? 0}곳 · 미응답 ${(summary.failed || []).join(", ") || "없음"} · 최저 공급가 ${summary.minPrice ? money(summary.minPrice) : "확인 필요"}</p></div>`;
}

function renderSnsCard(item) {
  const keyword = item.keyword;
  const badges = [];
  const primary = SNS_SOURCE_BADGES[item.source] || {
    label: item.sourceLabel || item.source,
    tone: "naver",
  };
  badges.push(
    `<span class="sns-badge source ${primary.tone}">${esc(item.sourceLabel || primary.label)}</span>`,
  );
  for (const extra of item.sources || []) {
    if (extra.id === item.source) continue;
    const meta = SNS_SOURCE_BADGES[extra.id];
    badges.push(
      `<span class="sns-badge ${extra.id === "wholesale-cross" ? "cross" : "source " + (meta?.tone || "naver")}">${esc(meta?.label || extra.label)}</span>`,
    );
  }
  badges.push(`<span class="sns-badge category">${esc(item.categoryLabel || "")}</span>`);
  const url = safeExternalUrl(item.sourceUrl);
  const detail = [];
  if (item.naverCategory && item.naverRank)
    detail.push(`${item.naverCategory} ${item.naverRank}위`);
  if (item.googleTraffic) detail.push(`Google 검색량 ${item.googleTraffic}`);
  if (item.wholesaleVerified)
    detail.push(`도매 상품 ${item.wholesaleCount}건에서 확인 (${item.wholesaleSources.join("·")})`);
  if (item.variants?.length) detail.push(`유사어: ${item.variants.join(", ")}`);
  const expanded = Boolean(state.sns.match[keyword]);
  return `<article class="sns-card" data-sns-card="${esc(keyword)}">
    <div class="sns-card-head"><span class="sns-rank" aria-label="${item.rank}순위">${item.rank}</span><div class="sns-card-title"><h3>${esc(keyword)}</h3><div class="sns-badges">${badges.join("")}</div></div></div>
    <p class="sns-summary">${esc(item.signalSummary || "")}</p>
    <p class="sns-detail">${esc(detail.join(" · "))} · 관측 ${esc(kstShort(item.observedAt))}</p>
    <div class="sns-actions">
      <button type="button" class="button button-primary button-small" data-action="sns-search" data-sns-keyword="${esc(keyword)}" data-sns-rank="${item.rank}">${icon("search")}상품 검색</button>
      <button type="button" class="button button-secondary button-small" data-action="sns-match" data-sns-keyword="${esc(keyword)}" aria-expanded="${expanded}">${icon("store")}4곳 매칭 보기</button>
      ${url ? `<a class="button button-quiet button-small" href="${esc(url)}" target="_blank" rel="noopener noreferrer">원문 ${icon("arrow-up-right")}</a>` : ""}
    </div>
    ${renderSnsMatch(keyword)}
  </article>`;
}

function renderSns() {
  const sns = state.sns;
  const categories = sns.meta?.categories || SNS_FALLBACK_CATEGORIES;
  const chips = $("snsCategories");
  if (chips)
    chips.innerHTML = categories
      .map((category) => {
        const active = sns.category === category.id;
        const count =
          category.id !== "all" && sns.meta?.categoryCounts
            ? ` <span class="sns-chip-count">${sns.meta.categoryCounts[category.id] ?? 0}</span>`
            : "";
        return `<button type="button" class="trend-chip ${active ? "active" : ""}" data-sns-category="${category.id}" aria-pressed="${active}">${esc(category.name)}${count}</button>`;
      })
      .join("");
  const input = $("snsInput");
  if (input && document.activeElement !== input) input.value = sns.query;
  const meta = sns.meta;
  if (meta) {
    const s = meta.sources || {};
    $("snsMeta").innerHTML =
      `<span>${icon("megaphone")}최근 ${meta.windowDays}일 (${esc(meta.window?.label || "")})</span>` +
      `<span class="meta-dot">·</span><span>수집 ${esc(kstTime(meta.generatedAt))}</span>` +
      `<span class="meta-dot">·</span><span>${s.naverShopping?.ok ? "네이버 " + (s.naverShopping.keywordsCollected ?? 0) + "개 수집" : "네이버 미응답"} · ${s.googleTrends?.ok ? "Google " + (s.googleTrends.items ?? 0) + "건" : "Google 미응답"}</span>`;
  }
  const sourceBox = $("snsSourceStatus");
  if (sourceBox) {
    if (!meta) sourceBox.innerHTML = "";
    else {
      const s = meta.sources || {};
      const cards = [
        {
          ok: Boolean(s.naverShopping?.ok),
          name: "네이버 쇼핑인사이트 인기 검색어",
          detail: s.naverShopping?.ok
            ? `${s.naverShopping.categoriesOk}/${s.naverShopping.categoriesRequested}개 분야 정상 · 원문 ${s.naverShopping.keywordsCollected}개 중 ${s.naverShopping.keywordsKept}개 채택 (최근 7일)`
            : s.naverShopping?.error || "응답 없음",
        },
        {
          ok: Boolean(s.googleTrends?.ok),
          name: "Google 트렌드 KR 급상승 검색어",
          detail: s.googleTrends?.ok
            ? `급상승 ${s.googleTrends.items}건 중 판매 상품 키워드 ${s.googleTrends.shoppingMatched}건`
            : s.googleTrends?.error || "응답 없음",
        },
        {
          ok: Boolean(s.wholesaleCross?.ok),
          name: "4대 소싱처 인기 상품 교차",
          detail: s.wholesaleCross?.ok
            ? `인기 상품 ${s.wholesaleCross.productsScanned}건에서 ${s.wholesaleCross.keywordsExtracted}개 핵심어 추출 · ${s.wholesaleCross.matched}개 키워드 도매 검증됨`
            : s.wholesaleCross?.error || "응답 없음",
        },
        {
          ok: false,
          name: "공개 SNS 실시간 피드",
          detail:
            "미연결 — X·Threads 인증 필요, Reddit·trends24 403, YouTube 인기 급상승 비공개 (지어내지 않음)",
        },
      ];
      sourceBox.innerHTML = cards
        .map(
          (card) =>
            `<div class="sns-source ${card.ok ? "ok" : "fail"}"><span class="sns-source-dot" aria-hidden="true"></span><div><strong>${esc(card.name)}</strong><span>${card.ok ? "정상" : "미응답·미연결"} · ${esc(card.detail)}</span></div></div>`,
        )
        .join("");
    }
  }
  $("snsError").hidden = !sns.error;
  $("snsError").innerHTML = sns.error
    ? esc(sns.error) + '<button data-action="sns-refresh">다시 시도</button>'
    : "";
  const visible = snsVisibleItems();
  $("snsStatus").textContent = sns.loading
    ? "최근 7일 SNS·검색 인기 키워드를 모으는 중입니다…"
    : meta
      ? `${visible.length}개 표시 · 전체 ${sns.items.length}개` +
        (sns.category !== "all"
          ? ` · ${categories.find((category) => category.id === sns.category)?.name || ""}`
          : "") +
        (sns.query ? ` · ‘${sns.query}’ 검색` : "") +
        (meta.cache?.hit === "refresh" ? " · 방금 새로 고침" : "")
      : "";
  $("snsNotes").innerHTML = meta?.notes?.length
    ? `<details><summary>수집 소스와 한계</summary><ul>${meta.notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul></details>`
    : "";
  const grid = $("snsGrid");
  if (sns.loading && !sns.items.length) {
    grid.innerHTML =
      '<div class="loading-state"><span class="spinner"></span>최근 7일 인기 검색어와 도매 상품을 비교하고 있어요</div>';
    return;
  }
  if (!visible.length) {
    grid.innerHTML = `<div class="empty-state">${icon("megaphone")}<h2>조건에 맞는 인기 키워드가 없어요</h2><p>카테고리를 ‘전체’로 바꾸거나 검색어를 비우고 다시 확인해보세요.</p>${sns.query || sns.category !== "all" ? '<button class="button button-secondary" data-action="sns-reset">전체 보기</button>' : ""}</div>`;
    return;
  }
  grid.innerHTML = visible.map(renderSnsCard).join("");
}

async function loadSns(refresh = false) {
  const sns = state.sns;
  sns.loading = true;
  sns.error = "";
  renderSns();
  try {
    const response = await fetch("/api/sns-trends" + (refresh ? "?refresh=1" : ""), {
      signal: AbortSignal.timeout(45000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok)
      throw new Error(data.error || "SNS 인기 키워드를 불러오지 못했습니다.");
    sns.items = Array.isArray(data.items) ? data.items : [];
    sns.meta = data;
    sns.loaded = true;
    sns.match = {};
  } catch (error) {
    if (error.name !== "AbortError")
      sns.error = error.message || "SNS 인기 키워드를 불러오지 못했습니다.";
  } finally {
    sns.loading = false;
    renderSns();
  }
}

async function loadSnsMatch(keyword) {
  const sns = state.sns;
  const existing = sns.match[keyword];
  if (existing && !existing.error) {
    delete sns.match[keyword];
    renderSns();
    return;
  }
  sns.match[keyword] = { loading: true, data: existing?.data || null, error: "" };
  renderSns();
  try {
    const response = await fetch("/api/sns-trends/match?keyword=" + encodeURIComponent(keyword), {
      signal: AbortSignal.timeout(40000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok)
      throw new Error(data.error || "4대 소싱처 매칭을 불러오지 못했습니다.");
    sns.match[keyword] = { loading: false, data, error: "" };
  } catch (error) {
    sns.match[keyword] = {
      loading: false,
      data: existing?.data || null,
      error:
        error.name === "AbortError"
          ? "응답 시간이 초과되었습니다."
          : error.message || "4대 소싱처 매칭을 불러오지 못했습니다.",
    };
  } finally {
    if (state.view === "sns") renderSns();
  }
}

/** SNS 키워드에서 상품 소싱 검색으로 이동하고 같은 맥락(searchOrigin)을 상품에 붙인다. */
function snsSearchFor(keyword, options = {}) {
  const kw = String(keyword || "").trim().slice(0, 100);
  if (!kw) {
    toast("검색할 키워드를 입력해주세요.");
    return;
  }
  if (state.view !== "discover") setView("discover");
  state.mode = "live";
  $("dataMode").value = "live";
  if (options.source && ["domeggook", "domemae", "ownerclan", "domesin"].includes(options.source))
    state.source = options.source;
  if (!["domeggook", "domemae", "ownerclan", "domesin"].includes(state.source))
    state.source = "domeggook";
  renderSourceFilter();
  $("sourceFilter").value = state.source;
  state.query = kw;
  $("searchInput").value = kw;
  state.page = 1;
  state.idea = null;
  const rank = Number(options.rank);
  state.snsOrigin = {
    originTag: "sns",
    trendScope: `최근 7일 SNS 인기 · ${kw}`.slice(0, 80),
    trendRank: Number.isFinite(rank) && rank > 0 ? rank : null,
    keyword: kw,
  };
  renderSources();
  syncUrl();
  searchLive();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function snsDirectSearch() {
  const kw = ($("snsInput")?.value || state.sns.query || "").trim().slice(0, 100);
  if (!kw) {
    toast("4대 소싱처에서 검색할 키워드를 입력해주세요.");
    $("snsInput")?.focus();
    return;
  }
  const match = snsVisibleItems().find(
    (item) => item.keyword.toLocaleLowerCase("ko-KR") === kw.toLocaleLowerCase("ko-KR"),
  );
  snsSearchFor(kw, { rank: match?.rank || null });
}

/** 판매 준비 화면의 가벼운 연결: 어느 SNS 인기 키워드에서 왔는지와 돌아가기. */
function renderPrepareTrendLink(product) {
  const box = $("editorTrendLink");
  if (!box) return;
  const origin = product?.searchOrigin;
  if (origin?.originTag === "sns" && origin.keyword) {
    box.hidden = false;
    box.innerHTML = `<span class="sns-origin-chip">${icon("megaphone")}SNS 인기 출발</span> 최근 7일 SNS 인기 ‘<strong>${esc(origin.keyword)}</strong>’${origin.trendRank ? ` #${origin.trendRank}` : ""} 검색에서 선택한 상품입니다. <button type="button" class="text-button" data-action="sns-back" data-sns-keyword="${esc(origin.keyword)}">이전 SNS 트렌드로 돌아가기</button> <button type="button" class="text-button" data-action="sns-similar" data-sns-keyword="${esc(origin.keyword)}">유사 키워드 SNS 인기 보기</button>`;
    return;
  }
  const token =
    String(product?.name || "")
      .trim()
      .split(/\s+/)
      .find((part) => part.length >= 2) || "";
  if (!token) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  box.innerHTML = `<button type="button" class="text-button" data-action="sns-similar" data-sns-keyword="${esc(token.slice(0, 20))}">${icon("megaphone")}‘${esc(token.slice(0, 20))}’ SNS 인기 키워드 보기</button>`;
}

/** 판매 준비에서 SNS 인기 탭으로 돌아간다. filter=true 면 해당 키워드로 목록을 걸러 보여준다. */
function openSnsTrend(keyword = "", { filter = false } = {}) {
  if (state.view !== "sns") setView("sns");
  state.sns.query = filter ? String(keyword || "").trim().slice(0, 40) : "";
  state.sns.category = "all";
  if ($("snsInput")) $("snsInput").value = state.sns.query;
  renderSns();
  if (!state.sns.loaded && !state.sns.loading) loadSns();
  window.scrollTo({ top: 0, behavior: "auto" });
}

/* ── 등록 대기열(Register Queue) ────────────────────────────────────────
 * 소싱처에서 고른 상품을 POST /api/register-queue 로 담고,
 * 상태 전환은 PATCH /api/register-queue/:id, 삭제는 DELETE 로 처리한다.
 */
function renderQueueBadge() {
  const badge = $("registerQueueNavCount");
  if (badge) badge.textContent = String(Number(state.queue.counts?.pending ?? 0));
}

function queueQueryParams() {
  const params = new URLSearchParams({ limit: "100", sort: "trending" });
  if (state.queue.filter === "trending") params.set("origin", "trending");
  else if (state.queue.filter === "sns") params.set("origin", "sns");
  else if (state.queue.filter === "hold") params.set("status", "hold,rejected");
  else if (state.queue.filter !== "all") params.set("status", state.queue.filter);
  return params;
}

async function loadRegisterQueue({ silent = false } = {}) {
  const queue = state.queue;
  if (!silent) {
    queue.loading = true;
    queue.error = "";
    renderRegisterQueue();
  }
  try {
    const response = await fetch("/api/register-queue?" + queueQueryParams(), {
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok)
      throw new Error(data.error || "등록 대기열을 불러오지 못했습니다.");
    queue.items = Array.isArray(data.items) ? data.items : [];
    if (data.counts) queue.counts = { ...queue.counts, ...data.counts };
    queue.loaded = true;
    queue.error = "";
  } catch (error) {
    if (error.name !== "AbortError")
      queue.error = error.message || "등록 대기열을 불러오지 못했습니다.";
    queue.loaded = true;
  } finally {
    queue.loading = false;
    renderQueueBadge();
    if (state.view === "registerqueue") renderRegisterQueue();
  }
}

function queueFilterCount(id) {
  const counts = state.queue.counts || {};
  if (id === "all") return counts.total ?? 0;
  if (id === "hold") return (counts.hold ?? 0) + (counts.rejected ?? 0);
  return counts[id] ?? 0;
}

function renderQueueChips() {
  const box = $("queueChips");
  if (!box) return;
  box.innerHTML = QUEUE_FILTERS.map((filter) => {
    const active = state.queue.filter === filter.id;
    return `<button type="button" class="trend-chip queue-chip ${active ? "active" : ""}" data-queue-filter="${filter.id}" aria-pressed="${active}">${esc(filter.label)} <span class="queue-chip-count">${queueFilterCount(filter.id)}</span></button>`;
  }).join("");
}

function queueApprovalText(item) {
  const lines = [
    "[피클 승인 요청 · 등록 대기열]",
    "- 큐 ID: " + item.id,
    "- 상품명: " + (item.displayTitle || item.title),
    "- 소싱처: " + (QUEUE_SOURCE_NAMES[item.source] || item.source) + " · 상품코드 " + item.itemNo,
    "- 공급가: " + money(item.wholesalePrice) + (item.shippingFee === null ? " (배송비 미확인)" : " + 배송 " + money(item.shippingFee)),
    "- 권장 판매가: " + (item.recommendedPrice === null ? "확인 필요" : money(item.recommendedPrice)) + " / 예상 이익 " + (item.expectedProfit === null ? "확인 필요" : (item.expectedProfit >= 0 ? "+" : "") + money(item.expectedProfit)),
    "- 최소주문: " + (item.minOrder === null ? "확인 필요" : item.minOrder + "개") + " / 재고: " + (item.stock === null ? "확인 필요" : item.stock + "개"),
  ];
  if (item.originTag === "trending")
    lines.push("- 급등: " + (item.trendScope || "급등 상품") + (item.trendRank ? " #" + item.trendRank : ""));
  if (item.originTag === "sns")
    lines.push("- SNS 인기: " + (item.trendScope || "최근 7일 SNS 인기") + (item.trendRank ? " #" + item.trendRank : ""));
  if (item.warnings?.length) lines.push("- 확인 필요: " + item.warnings.join(", "));
  lines.push("- 원문: " + item.sourceUrl);
  lines.push("이 상품을 승인 카드로 상정해줘. 승인 전에는 WING에 등록하지 마.");
  return lines.join("\n");
}

function renderQueueCard(item) {
  const id = esc(item.id);
  const sourceName = esc(QUEUE_SOURCE_NAMES[item.source] || item.source);
  const title = esc(item.displayTitle || item.title);
  const status = item.status;
  const trend =
    item.originTag === "trending"
      ? `<span class="queue-badge trend">${icon("flame")}급등${item.trendRank ? ` #${item.trendRank}` : ""}</span>${item.trendScope ? `<span class="queue-badge trend-scope">${esc(item.trendScope)}</span>` : ""}`
      : item.originTag === "sns"
        ? `<span class="queue-badge sns">${icon("megaphone")}SNS${item.trendRank ? ` #${item.trendRank}` : ""}</span>${item.trendScope ? `<span class="queue-badge trend-scope">${esc(item.trendScope)}</span>` : ""}`
        : "";
  const warnings = (item.warnings || [])
    .map((warning) => `<span class="queue-badge warn">⚠ ${esc(warning)}</span>`)
    .join("");
  const thumbUrl = safeExternalUrl(item.imageUrl);
  const thumb = thumbUrl
    ? `<img class="queue-thumb" src="${esc(thumbUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
    : `<span class="queue-thumb queue-thumb-empty">${icon("box")}</span>`;
  const buttons = [];
  if (status === "queued" || status === "approved") {
    buttons.push(
      `<button class="button button-secondary button-small" data-action="queue-hold" data-id="${id}">보류</button>`,
      `<button class="button button-secondary button-small" data-action="queue-cancel" data-id="${id}">취소</button>`,
    );
  } else if (status === "hold") {
    buttons.push(
      `<button class="button button-secondary button-small" data-action="queue-requeue" data-id="${id}">대기로</button>`,
      `<button class="button button-secondary button-small" data-action="queue-cancel" data-id="${id}">취소</button>`,
    );
  } else if (status === "rejected" || status === "cancelled") {
    buttons.push(
      `<button class="button button-secondary button-small" data-action="queue-requeue" data-id="${id}">대기로</button>`,
    );
  }
  if (["queued", "cancelled", "rejected"].includes(status))
    buttons.push(
      `<button class="button button-quiet button-small queue-delete" data-action="queue-delete" data-id="${id}">${icon("trash")}삭제</button>`,
    );
  const wingRow =
    status === "approved"
      ? `<div class="queue-wing-row"><input type="text" inputmode="numeric" maxlength="40" data-wing-id-for="${id}" placeholder="WING 상품ID" aria-label="${title} WING 상품ID" /><button class="button button-primary button-small" data-action="queue-register" data-id="${id}">${icon("check")}등록완료 기록</button></div>`
      : "";
  const wingUrl = safeExternalUrl(item.wingUrl);
  const wingInfo =
    status === "registered"
      ? `<p class="queue-wing-info">${icon("check")}WING 상품ID <strong>${esc(item.wingProductId || "-")}</strong>${wingUrl ? ` · <a href="${esc(wingUrl)}" target="_blank" rel="noopener noreferrer">WING에서 보기 ${icon("arrow-up-right")}</a>` : ""}</p>`
      : "";
  const profit =
    item.expectedProfit === null
      ? "확인 필요"
      : (item.expectedProfit >= 0 ? "+" : "") + money(item.expectedProfit);
  return `<article class="queue-card status-${esc(status)}" data-queue-id="${id}">
    <div class="queue-card-head">${thumb}<div class="queue-card-main">
      <div class="queue-badges"><span class="queue-badge source">${sourceName}</span><span class="queue-badge status ${esc(status)}">${esc(QUEUE_STATUS_LABELS[status] || status)}</span>${trend}${warnings}</div>
      <h3 class="queue-title">${title}</h3>
      <p class="queue-figures"><span>공급 ${money(item.wholesalePrice)}${item.shippingFee === null ? " (배송 미확인)" : " + 배송 " + money(item.shippingFee)}</span><span>권장가 <b>${item.recommendedPrice === null ? "확인 필요" : money(item.recommendedPrice)}</b></span><span>예상 이익 <b>${profit}</b></span></p>
      <p class="queue-meta">코드 ${esc(item.itemNo)} · 최소 ${item.minOrder === null ? "확인 필요" : item.minOrder + "개"} · 재고 ${item.stock === null ? "확인 필요" : item.stock + "개"} · ${esc(kstShort(item.createdAt))} 담음</p>
      ${item.note ? `<p class="queue-note">메모: ${esc(item.note)}</p>` : ""}
    </div></div>
    ${wingRow}${wingInfo}
    <div class="queue-card-actions">
      <button class="button button-primary button-small" data-action="queue-copy-request" data-id="${id}">${icon("sparkles")}피클 승인 요청 문구 복사</button>
      ${buttons.join("")}
      <a class="button button-secondary button-small" href="${esc(safeExternalUrl(item.sourceUrl) || "#")}" target="_blank" rel="noopener noreferrer">원문 ${icon("arrow-up-right")}</a>
    </div>
  </article>`;
}

function renderRegisterQueue() {
  renderQueueChips();
  const queue = state.queue;
  const counts = queue.counts || {};
  const meta = $("registerQueueMeta");
  if (meta)
    meta.innerHTML =
      `<span>${icon("bag")}등록 대기열 <strong>${counts.total ?? 0}건</strong></span>` +
      `<span class="meta-dot">·</span><span>대기 ${counts.queued ?? 0} · 보류 ${counts.hold ?? 0} · 승인 ${counts.approved ?? 0} · 등록완료 ${counts.registered ?? 0}</span>`;
  const error = $("queueError");
  if (error) {
    error.hidden = !queue.error;
    error.innerHTML = queue.error
      ? esc(queue.error) + '<button data-action="queue-refresh">다시 시도</button>'
      : "";
  }
  $("queueStatus").textContent = queue.loading
    ? "등록 대기열을 불러오는 중입니다…"
    : `${queue.items.length}건 표시 · 전체 ${counts.total ?? 0}건` +
      (queue.filter === "trending"
        ? " · 🔥 급등 상품만"
        : queue.filter === "sns"
          ? " · 📣 SNS 인기 상품만"
          : "");
  const list = $("queueList");
  if (queue.loading && !queue.items.length) {
    list.innerHTML =
      '<div class="loading-state"><span class="spinner"></span>등록 대기열을 불러오고 있어요</div>';
    return;
  }
  if (!queue.items.length) {
    list.innerHTML =
      queue.filter === "all"
        ? `<div class="empty-state">${icon("bag")}<h2>등록 대기열이 비어 있어요</h2><p>급등 상품 카드나 상품 상세의 <strong>등록 대기열 담기</strong>를 누르면<br>여기에 차곡차곡 모여요.</p><button class="button button-primary" data-view="trending">${icon("flame")}급등 상품 보러 가기</button></div>`
        : `<div class="empty-state">${icon("bag")}<h2>이 조건의 항목이 없어요</h2><p>다른 상태 필터를 골라보세요.</p><button class="button button-secondary" data-queue-filter="all">전체 보기</button></div>`;
    return;
  }
  list.innerHTML = queue.items.map(renderQueueCard).join("");
}

function buildQueuePayload(product, overrides = {}) {
  const risk = marginRisk(product);
  const estimate = estimateProduct(product);
  const fromTrending =
    overrides.originTag === "trending" ||
    Boolean(product.rank && product.rankScope) ||
    state.view === "trending";
  const fromSns =
    !fromTrending &&
    (overrides.originTag === "sns" || product.searchOrigin?.originTag === "sns")
      ? product.searchOrigin || {
          originTag: "sns",
          trendScope: overrides.trendScope || null,
          trendRank: overrides.trendRank ?? null,
        }
      : null;
  const itemNo = product.sku || String(product.id || "").replace(/^live-[a-z]+-/, "");
  const wholesalePrice = overrides.wholesalePrice ?? product.wholesalePrice;
  const shippingFee =
    overrides.shippingFee !== undefined ? overrides.shippingFee : product.shippingFee;
  return {
    source: product.sourceId,
    itemNo,
    title: product.name,
    displayTitle: (overrides.displayTitle || product.name).trim(),
    wholesalePrice,
    shippingFee,
    returnFee: 10000,
    recommendedPrice:
      overrides.recommendedPrice !== undefined ? overrides.recommendedPrice : estimate?.salePrice ?? null,
    expectedProfit:
      overrides.expectedProfit !== undefined ? overrides.expectedProfit : estimate?.netProfit ?? null,
    minOrder: product.minOrder ?? null,
    stock: product.stock ?? null,
    imageUrl: product.imageUrl || "",
    sourceUrl: safeExternalUrl(product.url) || overrides.sourceUrl || "",
    category: overrides.category || categoryName(product.categoryId) || "",
    optionsSummary: overrides.optionsSummary || "",
    originTag: fromTrending ? "trending" : fromSns ? "sns" : overrides.originTag || "search",
    trendScope: fromTrending
      ? product.rankScope || overrides.trendScope || null
      : fromSns
        ? overrides.trendScope || fromSns.trendScope || null
        : null,
    trendRank: fromTrending
      ? product.rank ?? null
      : fromSns
        ? overrides.trendRank ?? fromSns.trendRank ?? null
        : null,
    marketPrice: overrides.marketPrice !== undefined ? overrides.marketPrice : marketPriceOf(product),
    isLoss: risk?.isLoss === true,
    blockRegistration: risk?.isLoss === true,
    warnings: overrides.warnings || [],
    note: overrides.note || "",
  };
}

function renderEnqueueState(id) {
  if (state.view === "trending") renderTrending();
  if (!id) return;
  document.querySelectorAll('[data-action="enqueue"]').forEach((button) => {
    if (button.dataset.id === id) button.disabled = state.queue.adding.has(id);
  });
}

async function submitEnqueue(payload, busyId = "") {
  const key = busyId || payload.itemNo;
  state.queue.adding.add(key);
  renderEnqueueState(busyId);
  try {
    const response = await fetch("/api/register-queue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409) {
      toast("이미 대기열에 있는 상품이에요. 등록 큐 탭에서 확인하세요.");
      await loadRegisterQueue({ silent: true });
      return { ok: false, reason: "duplicate" };
    }
    if (!response.ok || !data.ok) {
      toast(data.error || "등록 대기열에 담지 못했어요.");
      return { ok: false, reason: data.code || "error" };
    }
    const item = data.item;
    // 배지 카운트는 서버 재조회를 기다리지 않고 바로 올린다(서버 응답이 곧 진실).
    const counts = state.queue.counts;
    counts.total = (counts.total ?? 0) + 1;
    if (Object.hasOwn(counts, item.status)) counts[item.status] = (counts[item.status] ?? 0) + 1;
    if (item.originTag === "trending") counts.trending = (counts.trending ?? 0) + 1;
    if (item.originTag === "sns") counts.sns = (counts.sns ?? 0) + 1;
    if (["queued", "hold", "approved"].includes(item.status))
      counts.pending = (counts.pending ?? 0) + 1;
    renderQueueBadge();
    const warningNote = item.warnings?.length
      ? ` 확인 필요: ${item.warnings.join(" · ")}`
      : "";
    toast(
      item.status === "hold"
        ? `등록 큐에 담았어요(보류).${warningNote}`
        : `등록 큐에 담았어요.${warningNote}`,
    );
    await loadRegisterQueue({ silent: true });
    return { ok: true, item };
  } catch (error) {
    toast(error.message || "등록 대기열에 담지 못했어요.");
    return { ok: false, reason: "network" };
  } finally {
    state.queue.adding.delete(key);
    renderEnqueueState(busyId);
    if (state.view === "registerqueue") renderRegisterQueue();
  }
}

async function enqueueProduct(id) {
  const product = findProduct(id);
  if (!product) return toast("상품을 찾을 수 없어요.");
  if (!QUEUE_SOURCES.includes(product.sourceId))
    return toast("도매꾹·도매매·오너클랜·도매의신 상품만 등록 대기열에 담을 수 있어요.");
  if (product.dataKind !== "live")
    return toast("실시간 소싱 상품만 등록 대기열에 담을 수 있어요.");
  const risk = marginRisk(product);
  if (risk?.isLoss) {
    toast(
      `역마진 상품이라 등록 대기열에 담을 수 없어요. 쿠팡 최저가 ${money(risk.marketPrice)} - 100원에서 순마진 ${money(risk.netProfit)}입니다.`,
    );
    return;
  }
  if (!safeExternalUrl(product.url))
    return toast("상품 원문 URL이 없어 등록 대기열에 담을 수 없어요.");
  if (!(Number(product.wholesalePrice) > 0))
    return toast("공급가가 확인되지 않아 등록 대기열에 담을 수 없어요.");
  await submitEnqueue(buildQueuePayload(product), id);
}

async function enqueueActiveProduct() {
  if (!$("editName").reportValidity() || !$("editName").value.trim()) return;
  if (blockLossRegistration()) return;
  let estimate;
  try {
    estimate = getMargin();
  } catch (error) {
    toast(error.message);
    return;
  }
  flushDraft();
  const draft = state.drafts.get(state.activeProduct),
    product = state.selected.get(state.activeProduct);
  if (!product) return toast("판매 후보를 먼저 선택해주세요.");
  if (!QUEUE_SOURCES.includes(product.sourceId))
    return toast("도매꾹·도매매·오너클랜·도매의신 상품만 등록 대기열에 담을 수 있어요.");
  if (product.dataKind !== "live")
    return toast("실시간 소싱 상품만 등록 대기열에 담을 수 있어요.");
  if (!safeExternalUrl(product.url))
    return toast("상품 원문 URL이 없어 등록 대기열에 담을 수 없어요.");
  const risk = activeMarginRisk();
  if (risk?.isLoss) return toast("역마진 상품이라 등록 대기열에 담을 수 없어요.");
  const detail = state.detail && state.detail.no === product.sku ? state.detail : null;
  const optionsSummary = (detail?.options || [])
    .map(
      (option) =>
        `${option.name || "옵션"}: ${(option.values || []).slice(0, 8).join(",")}`,
    )
    .join(" / ")
    .slice(0, 300);
  const payload = buildQueuePayload(product, {
    wholesalePrice: Number(draft.price),
    shippingFee: draft.shipping === "" ? null : Number(draft.shipping),
    displayTitle: (draft.seoName || draft.name || product.name).trim(),
    recommendedPrice: estimate.salePrice,
    expectedProfit: estimate.netProfit,
    marketPrice: risk?.marketPrice ?? null,
    category: categoryName(product.categoryId),
    optionsSummary,
  });
  await submitEnqueue(payload, state.activeProduct);
}

async function queueAction(id, body, successMessage) {
  try {
    const response = await fetch("/api/register-queue/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      toast(data.error || "등록 큐 상태를 바꾸지 못했어요.");
      return null;
    }
    toast(successMessage || "등록 큐 상태를 바꿨어요.");
    await loadRegisterQueue({ silent: true });
    return data.item;
  } catch (error) {
    toast(error.message || "등록 큐 상태를 바꾸지 못했어요.");
    return null;
  }
}

async function deleteQueueItem(id) {
  if (!confirm("이 항목을 등록 대기열에서 삭제할까요?")) return;
  try {
    const response = await fetch("/api/register-queue/" + encodeURIComponent(id), {
      method: "DELETE",
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) return toast(data.error || "삭제하지 못했어요.");
    toast("등록 큐에서 삭제했어요.");
    await loadRegisterQueue({ silent: true });
  } catch (error) {
    toast(error.message || "삭제하지 못했어요.");
  }
}

async function copyQueueApproval(id) {
  const item = state.queue.items.find((entry) => entry.id === id);
  if (!item) return toast("항목을 찾을 수 없어요. 새로 고침 후 다시 시도해주세요.");
  try {
    await navigator.clipboard.writeText(queueApprovalText(item));
    toast("피클 승인 요청 문구를 복사했어요. 피클 대화창에 붙여넣으세요.");
  } catch {
    toast("복사 권한을 사용할 수 없습니다.");
  }
}

const AGENT_ICONS = {
  discovery: "search",
  audit: "shield",
  registration: "bag",
  monitoring: "paw",
};
const AGENT_STATES = {
  active: { tone: "ready", label: "가동 중" },
  attention: { tone: "review", label: "확인 필요" },
  paused: { tone: "review", label: "한도 소진" },
  limited: { tone: "block", label: "제약 있음" },
};

function renderAgentsSummary(agents) {
  const data = agents.data;
  const box = $("agentsSummary");
  if (!data) {
    box.innerHTML = "";
    return;
  }
  const queue = data.queue;
  const chips = [
    { label: "오늘 등록", value: queue.registeredToday + "건", tone: "" },
    { label: "남은 한도", value: queue.remaining + "건", tone: queue.remaining ? "good" : "warn" },
    { label: "등록 후보(ready)", value: queue.readyCount + "건", tone: queue.readyCount ? "good" : "warn" },
    { label: "안전 한도", value: queue.dailyQuota + " / 상한 " + queue.hardCap + "건", tone: "" },
    {
      label: "수집",
      value: data.teams.find((team) => team.id === "discovery")?.metrics?.[0]?.value || "-",
      tone: "",
    },
  ];
  box.innerHTML = chips
    .map(
      (chip) =>
        `<div class="agents-chip ${chip.tone}"><span>${esc(chip.label)}</span><strong>${esc(chip.value)}</strong></div>`,
    )
    .join("");
}

function renderAgentsRuns(agents) {
  const data = agents.data;
  const list = $("agentsRunList");
  const meta = $("agentsRunsMeta");
  if (!data) {
    list.innerHTML = "";
    meta.textContent = "";
    return;
  }
  meta.textContent = data.storage?.backend
    ? `${data.storage.backend} · 최근 ${data.storage.maxRuns}건`
    : "";
  const runs = data.runs || [];
  if (!runs.length) {
    list.innerHTML =
      '<li class="agents-run-empty">아직 실행 기록이 없습니다. 팀 카드의 실행 버튼을 누르면 이곳에 기록됩니다.</li>';
    return;
  }
  const teamName = Object.fromEntries(data.teams.map((team) => [team.id, team.name]));
  list.innerHTML = runs
    .map(
      (run) => `<li class="agents-run-item ${esc(run.state)}">
        <div class="agents-run-top"><strong>${esc(teamName[run.team] || run.team)}</strong><span class="agents-run-action">${esc(run.action)}</span><span class="agents-run-time">${esc(kstShort(run.finishedAt))}${run.ms !== null && run.ms !== undefined ? ` · ${Math.round(run.ms / 100) / 10}초` : ""}${run.source === "external" ? " · 브릿지 기록" : ""}</span></div>
        <p>${esc(run.summary)}</p>
      </li>`,
    )
    .join("");
}

function renderAgentsQueue(agents) {
  const box = $("agentsQueue");
  if (!agents.queueOpen) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  if (agents.queueLoading) {
    box.innerHTML =
      '<div class="trend-queue-head"><strong>오늘 등록 큐</strong></div><p class="trend-queue-hint"><span class="spinner"></span>후보를 다시 계산하는 중입니다…</p>';
    return;
  }
  const queue = agents.queue;
  if (!queue) {
    box.innerHTML =
      '<div class="trend-queue-head"><strong>오늘 등록 큐</strong></div><p class="trend-queue-hint">후보를 불러오지 못했습니다.</p>';
    return;
  }
  const rows = (queue.candidates || [])
    .map((item) => {
      const verdict = VERDICTS[item.verdict] || VERDICTS.review;
      const failed = (item.checks || []).filter((check) => !check.ok);
      const trackLabel =
        item.track === "highticket"
          ? `<span class="verdict highticket" title="공급가 10만 원 초과~25만 원 이하 · 왕복 반품비 2만 원 반영 순마진 2만 원 이상">💎 하이티켓 트랙</span>`
          : "";
      const highticketFigure =
        item.highticket?.passed && Number.isFinite(item.highticket.netProfitAfterReturn)
          ? ` · 하이티켓 순마진(반품비 반영) +${money(item.highticket.netProfitAfterReturn)}`
          : "";
      return `<li class="trend-queue-item"><div class="trend-queue-top"><span class="verdict ${verdict.tone}">${verdict.label}</span>${trackLabel}<span class="trend-queue-name">${esc(item.name)}</span></div><p class="trend-queue-figures">${esc(item.sourceName)} · 공급가 ${money(item.wholesalePrice)} · 권장가 ${money(item.estimate?.salePrice)} · 예상 이익 ${item.estimate ? money(item.estimate.netProfit) : "계산 불가"}${highticketFigure}${item.rank ? ` · ${esc(item.rankScope || "")} ${item.rank}위` : ""}</p><ul class="trend-checks">${failed.map((check) => `<li>${esc(check.pending ? "확인 필요" : "미충족")} · ${esc(check.label)} (${esc(check.note)})</li>`).join("") || "<li>검수 항목을 모두 통과했습니다.</li>"}</ul></li>`;
    })
    .join("");
  box.innerHTML = `<div class="trend-queue-head"><strong>오늘 등록 큐</strong><span>하루 안전 ${queue.dailyQuota}건 · 상한 ${queue.hardCap}건 · 오늘 등록 ${queue.registeredToday}건 · 남은 ${queue.remaining}건</span></div><ul class="trend-queue-list">${rows || '<li class="trend-queue-item">조건에 맞는 후보가 없습니다.</li>'}</ul>`;
}

function renderAgents() {
  const agents = state.agents;
  const data = agents.data;
  $("agentsError").hidden = !agents.error;
  $("agentsError").innerHTML = agents.error
    ? esc(agents.error) + '<button data-action="agents-refresh">다시 시도</button>'
    : "";
  if (data?.scanAt) {
    $("agentsMeta").innerHTML =
      `<span>${icon("bot")}안전 한도 완전 자동형 <strong>하루 ${data.queue.dailyQuota}~${data.queue.hardCap}건</strong></span>` +
      `<span class="meta-dot">·</span><span>마지막 스캔 ${esc(kstShort(data.scanAt))}</span>` +
      `<span class="meta-dot">·</span><span>07:00 · 08:30 자동</span>`;
  }
  $("agentsStatus").textContent = agents.loading
    ? "4팀 상태와 오늘 안전 큐를 계산하는 중입니다…"
    : data
      ? `4팀 가동 · 검수 대상 ${data.queue.evaluatedTotal}건 · ready ${data.queue.readyCount}건 · 실행 로그 ${data.runs.length}건`
      : "";
  renderAgentsSummary(agents);
  const grid = $("agentsGrid");
  if (!data) {
    grid.innerHTML = agents.loading
      ? '<div class="loading-state"><span class="spinner"></span>4팀 상태를 불러오고 있어요</div>'
      : "";
    renderAgentsQueue(agents);
    renderAgentsRuns(agents);
    return;
  }
  grid.innerHTML = data.teams
    .map((team) => {
      const state = AGENT_STATES[team.state] || AGENT_STATES.attention;
      const busy = agents.busy === team.id;
      const metrics = (team.metrics || [])
        .map(
          (metric) =>
            `<div class="agent-metric"><dt>${esc(metric.label)}</dt><dd>${esc(String(metric.value))}</dd><small>${esc(metric.hint || "")}</small></div>`,
        )
        .join("");
      const actions = (team.actions || [])
        .map((action) =>
          action.id === "queue"
            ? `<button class="button button-secondary" data-action="agents-queue">${icon("columns")}${esc(action.label)}</button>`
            : `<button class="button button-secondary" data-action="agents-run" data-team="${esc(team.id)}" ${busy ? "disabled" : ""}>${icon("refresh")}${busy ? "실행 중…" : esc(action.label)}</button>`,
        )
        .join("");
      const lastRun = team.lastRun;
      return `<article class="agent-card ${esc(team.state)}">
        <header class="agent-card-head"><span class="agent-glyph">${icon(AGENT_ICONS[team.id] || "bot")}</span><div class="agent-title"><h2>${esc(team.name)}</h2><p>${esc(team.role)}</p></div><span class="verdict ${state.tone}">${state.label}</span></header>
        <p class="agent-headline">${esc(team.headline)}</p>
        <dl class="agent-metrics${team.id === "monitoring" ? " two-col" : ""}">${metrics}</dl>
        <details class="agent-rules"><summary>운영 규칙 ${(team.rules || []).length}개</summary><ul>${(team.rules || []).map((rule) => `<li>${esc(rule)}</li>`).join("")}</ul></details>
        <footer class="agent-card-foot">${actions}<span class="agent-lastrun">${lastRun ? `마지막 ${esc(kstShort(lastRun.finishedAt))} · ${esc(lastRun.action)}` : "실행 기록 없음"}</span></footer>
      </article>`;
    })
    .join("");
  renderAgentsQueue(agents);
  renderAgentsRuns(agents);
  $("agentsNotes").innerHTML = data.notes?.length
    ? `<details><summary>이 화면이 확인한 것과 확인하지 못한 것</summary><ul>${data.notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>${data.storage?.note ? `<p class="agents-storage-note">${esc(data.storage.note)}</p>` : ""}</details>`
    : "";
}

async function loadAgents(fresh = false) {
  const agents = state.agents;
  agents.loading = true;
  agents.error = "";
  renderAgents();
  try {
    const response = await fetch("/api/agents/status" + (fresh ? "?fresh=1" : ""), {
      signal: AbortSignal.timeout(60000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || "AI 운영팀 상태를 불러오지 못했습니다.");
    if (!Array.isArray(data.teams) || data.teams.length !== 4)
      throw new Error("AI 운영팀 응답 형식이 올바르지 않습니다.");
    agents.data = data;
  } catch (error) {
    if (error.name !== "AbortError")
      agents.error = error.message || "AI 운영팀 상태를 불러오지 못했습니다.";
  } finally {
    agents.loading = false;
    renderAgents();
  }
}

async function runAgentTeam(team) {
  const agents = state.agents;
  if (agents.busy) return;
  agents.busy = team;
  agents.error = "";
  renderAgents();
  try {
    const response = await fetch("/api/agents/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ team }),
      signal: AbortSignal.timeout(90000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || "에이전트를 실행하지 못했습니다.");
    if (data.status) agents.data = data.status;
    const name = agents.data?.teams?.find((entry) => entry.id === team)?.name || team;
    toast(`${name} 실행 완료 — ${data.run.summary}`);
  } catch (error) {
    agents.error = error.message || "에이전트를 실행하지 못했습니다.";
    toast("에이전트 실행 실패 — " + agents.error);
  } finally {
    agents.busy = "";
    renderAgents();
  }
}

async function loadAgentsQueue() {
  const agents = state.agents;
  agents.queueOpen = true;
  agents.queueLoading = true;
  renderAgentsQueue(agents);
  try {
    const response = await fetch("/api/trending/queue?limit=3", {
      signal: AbortSignal.timeout(60000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || "등록 큐를 불러오지 못했습니다.");
    agents.queue = data;
  } catch (error) {
    agents.queue = null;
    agents.error = error.name === "AbortError" ? "" : error.message || "등록 큐를 불러오지 못했습니다.";
  } finally {
    agents.queueLoading = false;
    renderAgents();
  }
}

async function loadIdea() {
  cancelLive();
  const requestId = liveRequestId;
  state.mode = "live";
  $("dataMode").value = "live";
  state.view = "discover";
  state.liveLoading = true;
  state.liveError = "";
  state.liveQuery = "아이디어";
  state.liveProducts = [];
  state.liveHasMore = false;
  state.liveTotal = null;
  renderCatalog();
  try {
    const response = await fetch("/api/idea-products", {
      signal: AbortSignal.timeout(40000),
    });
    const data = await response.json();
    if (!response.ok || !data.ok)
      throw new Error(data.error || "아이디어 상품을 불러오지 못했습니다.");
    if (requestId !== liveRequestId) return;
    state.idea = { keywords: data.keywords || [], note: data.note || "" };
    state.liveProducts = (data.products || []).filter(isStoredProduct);
    state.liveTotal = data.total ?? state.liveProducts.length;
  } catch (error) {
    if (requestId === liveRequestId)
      state.liveError = error.message || "아이디어 상품을 불러오지 못했습니다.";
  } finally {
    if (requestId === liveRequestId) {
      state.liveLoading = false;
      renderCatalog();
    }
  }
}

function applySearch() {
  state.query = $("searchInput").value.trim().slice(0, 100);
  state.snsOrigin = null;
  state.page = 1;
  state.idea = null;
  renderSources();
  syncUrl();
  if (state.mode === "live" && state.view === "discover") searchLive();
  else renderCatalog();
}
function stopSeo() {
  seoRequestId++;
  seoController?.abort();
  $("generateSeo").disabled = false;
  $("generateSeo").innerHTML = icon("sparkles") + "상품명·태그 초안 만들기";
}

function defaultDraft(product) {
  return {
    name: product.name,
    price:
      product.wholesalePrice === null ? "" : String(product.wholesalePrice),
    shipping: product.shippingFee === null ? "" : String(product.shippingFee),
    margin: "30",
    fee: "10.8",
    description: product.dataKind === "demo" ? "" : product.description || "",
    seoName: "",
    tags: [],
    points: [],
    seoNote: "",
  };
}

function readDraft() {
  const previous = state.drafts.get(state.activeProduct) || {};
  return {
    ...previous,
    name: $("editName").value,
    price: $("editPrice").value,
    shipping: $("editShipping").value,
    margin: $("editMargin").value,
    fee: $("editFee").value,
    description: $("editDescription").value,
    seoName: $("editSeoName").value,
  };
}

function flushDraft() {
  if (
    state.view !== "preparation" ||
    !state.activeProduct ||
    !state.selected.has(state.activeProduct) ||
    $("prepareLayout").hidden ||
    $("prepareForm").dataset.product !== state.activeProduct
  )
    return;
  state.drafts.set(state.activeProduct, readDraft());
  const success = persist();
  $("draftStatus").textContent = success
    ? "이 브라우저에 자동 저장됨"
    : "저장 실패 · CSV 내보내기 권장";
}

function getMargin() {
  for (const field of ["editPrice", "editShipping", "editMargin", "editFee"])
    if (!$(field).validity.valid || $(field).value === "")
      throw new Error("공급가·배송비·마진율·수수료율을 올바르게 입력해주세요.");
  return calculateSafePrice(
    $("editPrice").value,
    $("editShipping").value,
    Number($("editMargin").value) / 100,
    Number($("editFee").value) / 100,
  );
}

function activeMarginRisk() {
  const product = state.selected.get(state.activeProduct);
  const field = Number($("editMarketPrice").value);
  const marketPrice =
    Number.isSafeInteger(field) && field > 0
      ? field
      : marketPriceOf(product);
  return assessResaleMargin({
    wholesalePrice: $("editPrice").value,
    shippingFee: $("editShipping").value,
    marketPrice,
    coupangFeeRate:
      Number($("editFee").value) > 0
        ? Number($("editFee").value) / 100
        : DEFAULT_COUPANG_FEE_RATE,
  });
}

function renderMarketGuard() {
  const box = $("marginGuard");
  if (!box) return;
  const risk = activeMarginRisk();
  if (!risk) {
    box.className = "margin-guard hint";
    box.innerHTML =
      "쿠팡 동급 최저가를 입력하면 <strong>최저가 − 100원</strong> 판매가에서 도매 원가·배송비·수수료를 뺀 순마진을 자동 계산합니다. 0원 이하면 역마진으로 등록을 막습니다.";
    return;
  }
  box.className = "margin-guard " + risk.verdict;
  box.innerHTML =
    `<strong>${risk.isLoss ? "⛔ 역마진 자동 차단" : risk.verdict === "thin" ? "⚠️ 마진 주의" : "✅ 최저가 대비 흑자"}</strong><span>쿠팡 최저가 ${money(risk.marketPrice)} → 판매가 ${money(risk.salePrice)} · 수수료 ${money(risk.coupangFee)} · 총원가 ${money(risk.totalCost)} · 순마진 <b>${risk.netProfit > 0 ? "+" : ""}${money(risk.netProfit)}</b> (${risk.marginRate}%)</span>` +
    (risk.isLoss
      ? '<small>이 가격에 팔면 팔수록 손해입니다. 판매 후보·WING 등록·CSV 내보내기가 차단됩니다.</small>'
      : risk.verdict === "thin"
        ? '<small>최저가 경쟁에서 순마진이 5% 미만입니다. 자동 등록하지 말고 직접 확인하세요.</small>'
        : "");
}

/** 역마진으로 판정된 상품의 등록·내보내기 경로를 막는다. */
function blockLossRegistration() {
  const risk = activeMarginRisk();
  if (!risk?.isLoss) return false;
  toast(
    `역마진 상품이라 등록을 차단했어요. 쿠팡 최저가 ${money(risk.marketPrice)} - 100원에서 순마진 ${money(risk.netProfit)}입니다. 최저가를 다시 확인하거나, 최저가 항목을 비우면 판정하지 않습니다.`,
  );
  return true;
}

function renderMargin() {
  renderMarketGuard();
  try {
    const result = getMargin();
    $("marginError").hidden = true;
    $("marginResult").className = "margin-result";
    $("marginResult").innerHTML =
      `<div class="margin-stat"><span>권장 판매가 · 무료배송 가정</span><strong>${money(result.salePrice)}</strong></div><div class="margin-stat profit"><span>1개 판매 시 예상 이익</span><strong>+${money(result.netProfit)}</strong></div><div class="margin-breakdown"><span>총 원가 <b>${money(result.totalCost)}</b></span><span>수수료 <b>${money(result.coupangFee)}</b></span><span>추정 마진율 <b>${result.marginRate}%</b></span></div>`;
  } catch (error) {
    $("marginError").textContent = error.message;
    $("marginError").hidden = false;
    $("marginResult").className = "margin-result is-invalid";
    $("marginResult").textContent =
      "입력값 확인 후 권장 판매가와 예상 이익을 계산합니다.";
  }
}

function renderSeoOutput(draft) {
  $("editSeoName").value = draft.seoName || "";
  $("seoTags").innerHTML = (draft.tags || [])
    .map((tag) => `<span class="tag">#${esc(tag)}</span>`)
    .join("");
  $("seoPoints").innerHTML = (draft.points || [])
    .map((point) => `<li>${esc(point)}</li>`)
    .join("");
  $("seoNote").textContent =
    draft.seoNote ||
    (state.integrations.seo
      ? "AI 연결됨 · 버튼을 누르면 상품명·설명이 설정된 AI 제공자에게 전송됩니다. 생성 결과는 직접 검토하세요."
      : "AI 미연결 · 입력한 사실만 기본 템플릿으로 정리합니다.");
}

function renderPreparation() {
  $("prepareEmpty").hidden = state.selected.size > 0;
  $("prepareLayout").hidden = !state.selected.size;
  $("candidateCount").textContent = state.selected.size;
  if (!state.selected.size) {
    state.activeProduct = null;
    $("prepareForm").dataset.product = "";
    return;
  }
  if (!state.selected.has(state.activeProduct))
    state.activeProduct = state.selected.keys().next().value;
  $("candidateList").innerHTML = [...state.selected.values()]
    .map(
      (product) =>
        `<div class="candidate-item ${product.id === state.activeProduct ? "active" : ""}"><button class="candidate-pick" data-action="candidate" data-id="${esc(product.id)}" ${product.id === state.activeProduct ? 'aria-current="true"' : ""}><strong>${esc(product.name)}</strong><small>${esc(getSource(product).name)} · ${kindLabel(product)} · ${money(product.wholesalePrice)}</small></button><button class="icon-button" data-action="select" data-id="${esc(product.id)}" aria-label="${esc(product.name)} 판매 후보 해제">${icon("x")}</button></div>`,
    )
    .join("");
  const product = state.selected.get(state.activeProduct);
  const draft = {
    ...defaultDraft(product),
    ...state.drafts.get(state.activeProduct),
  };
  state.drafts.set(state.activeProduct, draft);
  $("prepareForm").dataset.product = state.activeProduct;
  const link = productLink(product);
  $("editorSource").innerHTML =
    `${esc(getSource(product).name)} · ${kindLabel(product)} · 최소 ${product.minOrder === null ? "수량 확인 필요" : product.minOrder + "개"} ${link ? ` · <a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${product.dataKind === "demo" ? "유사 상품 찾기" : "공급사 확인"} ${icon("arrow-up-right")}</a>` : ""}`;
  $("editorDemoNotice").hidden = product.dataKind !== "demo";
  renderPrepareTrendLink(product);
  for (const [id, key] of [
    ["editName", "name"],
    ["editPrice", "price"],
    ["editShipping", "shipping"],
    ["editMargin", "margin"],
    ["editFee", "fee"],
    ["editDescription", "description"],
  ])
    $(id).value = draft[key];
  $("editMarketPrice").value = marketPriceOf(product) ?? "";
  $("draftStatus").textContent = state.storageFailed
    ? "저장 공간 확인 필요"
    : "이 브라우저에 자동 저장";
  renderSeoOutput(draft);
  renderMargin();
  renderRegisterResult();
}

async function generateSeo() {
  if (!$("editName").reportValidity()) return;
  if (!$("editName").value.trim()) return toast("상품명을 입력해주세요.");
  flushDraft();
  stopSeo();
  const id = state.activeProduct,
    requestId = seoRequestId,
    draft = state.drafts.get(id);
  const product = state.selected.get(id);
  seoController = new AbortController();
  $("generateSeo").disabled = true;
  $("generateSeo").innerHTML = '<span class="spinner"></span>초안 작성 중…';
  try {
    const response = await fetch("/api/generate-seo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.any([
        seoController.signal,
        AbortSignal.timeout(20000),
      ]),
      body: JSON.stringify({
        name: draft.name.trim(),
        description: draft.description,
        category: categoryName(product.categoryId),
      }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok || !data.result)
      throw new Error(data.error || "초안을 생성하지 못했습니다.");
    if (requestId !== seoRequestId || id !== state.activeProduct) return;
    if (
      $("editName").value !== draft.name ||
      $("editDescription").value !== draft.description
    )
      return toast("입력 정보가 변경되었어요. 초안을 다시 생성해주세요.");
    const updated = {
      ...readDraft(),
      seoName: data.result.productName || draft.name,
      tags: data.result.searchTags || [],
      points: data.result.sellingPoints || [],
      seoNote: data.note || "상품 등록 전 사실을 확인하세요.",
    };
    state.drafts.set(id, updated);
    renderSeoOutput(updated);
    persist();
    toast(
      data.mode === "template"
        ? "AI 미연결 · 입력 정보를 이용한 기본 초안을 만들었어요."
        : "AI 초안을 만들었어요. 판매 전 내용을 검토하세요.",
    );
  } catch (error) {
    if (requestId === seoRequestId && error.name !== "AbortError") {
      $("seoNote").textContent = error.message;
      toast(error.message);
    }
  } finally {
    if (requestId === seoRequestId) {
      $("generateSeo").disabled = false;
      $("generateSeo").innerHTML = icon("sparkles") + "상품명·태그 초안 만들기";
    }
  }
}

async function copyDraft() {
  if (!$("editName").reportValidity() || !$("editName").value.trim()) return;
  if (blockLossRegistration()) return;
  let estimate;
  try {
    estimate = getMargin();
  } catch (error) {
    toast(error.message);
    return;
  }
  flushDraft();
  const draft = state.drafts.get(state.activeProduct),
    product = state.selected.get(state.activeProduct);
  const text = [
    product.dataKind === "demo"
      ? "주의: 예시 상품. 공급사 실제 정보 확인 필요."
      : "상품 등록 준비용 초안. 공급 조건 최종 확인 필요.",
    "상품명: " + (draft.seoName.trim() || draft.name.trim()),
    "소싱처: " + getSource(product).name,
    "도매 공급가: " + money(estimate.wholesalePrice),
    "공급사 배송비: " + money(estimate.wholesaleShipping),
    "권장 판매가: " + money(estimate.salePrice),
    "추정 이익: " + money(estimate.netProfit),
    "추정 마진율: " + estimate.marginRate + "%",
    "검색 태그: " + (draft.tags || []).join(", "),
    "상품 설명: " + draft.description,
    "공급사 확인 링크: " + productLink(product),
    "쿠팡 등록은 ‘쿠팡 WING에 등록 실행’ 또는 ‘피클 비서에게 등록 요청’으로 진행합니다.",
  ].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    toast("등록 준비 데이터를 복사했어요. WING에서 검토 후 직접 등록하세요.");
  } catch {
    toast(
      "복사 권한을 사용할 수 없습니다. 선택 상품 CSV 내보내기를 이용해주세요.",
    );
  }
}

async function copyForPickle() {
  if (!$("editName").reportValidity() || !$("editName").value.trim()) return;
  if (blockLossRegistration()) return;
  let estimate;
  try {
    estimate = getMargin();
  } catch (error) {
    toast(error.message);
    return;
  }
  flushDraft();
  const draft = state.drafts.get(state.activeProduct),
    product = state.selected.get(state.activeProduct);
  const text = [
    "[피클 상품 등록 요청]",
    "- 상품명: " + (draft.seoName.trim() || draft.name.trim()),
    "- 소싱처: " + getSource(product).name + (productLink(product) ? " (" + productLink(product) + ")" : ""),
    "- 상품코드: " + (product.sku || "미확인"),
    "- 도매원가: " + money(estimate.wholesalePrice) + " (배송비 " + money(estimate.wholesaleShipping) + ")",
    "- 최소주문: " + (product.minOrder ?? "확인 필요") + "개 / 재고: " + (state.detail?.no === product.sku && state.detail?.inventory !== null ? state.detail.inventory + "개" : "상세 확인"),
    "- 쿠팡 판매가: " + money(estimate.salePrice) + " (무료배송)",
    "- 목표마진: " + estimate.marginRate + "% (예상 순수익 " + money(estimate.netProfit) + ")",
    "- 검색 태그: " + (draft.tags || []).join(", "),
    "- 핵심 소구점: " + (draft.points || []).join(" / "),
    "- 반품배송비: 초도 10,000원 / 반품 10,000원 (왕복 20,000원)",
    "위 조건으로 쿠팡 WING에 대행 등록해줘!",
  ].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    toast("피클 비서 등록 요청문을 복사했어요! 피클 대화창에 붙여넣으시면 즉시 WING 등록을 진행합니다.");
  } catch {
    toast("복사 권한을 사용할 수 없습니다.");
  }
}

function noticeTemplate(kind, product, detail) {
  const model = detail?.detail?.model || product.sku || product.name;
  const maker = detail?.detail?.manufacturer || getSource(product).name;
  const origin = detail?.detail?.origin || "상세설명 참조";
  const base = [
    { categoryName: kind, detailName: "품명 및 모델명", content: model },
    { categoryName: kind, detailName: "제조자/수입자", content: maker },
    { categoryName: kind, detailName: "제조국", content: origin },
    {
      categoryName: kind,
      detailName: "A/S 책임자와 전화번호",
      content: "아모가 010-2846-8906",
    },
  ];
  if (kind === "패션잡화")
    base.push({
      categoryName: kind,
      detailName: "크기",
      content: detail?.detail?.size || "상세설명 참조",
    });
  return base;
}

function registrationInput() {
  const draft = state.drafts.get(state.activeProduct),
    product = state.selected.get(state.activeProduct);
  if (!draft || !product) throw new Error("판매 후보를 먼저 선택해주세요.");
  const estimate = getMargin();
  const risk = activeMarginRisk();
  const detail =
    state.detail && state.detail.no === (product.sku || "")
      ? state.detail
      : null;
  const images = [];
  for (const url of [product.imageUrl, detail?.image]) {
    if (url && !images.includes(url)) images.push(url);
  }
  return {
    product,
    estimate,
    detail,
    input: {
      name: (draft.seoName || draft.name || product.name).trim(),
      itemName: (draft.name || product.name).trim(),
      salePrice: estimate.salePrice,
      originalPrice: estimate.salePrice,
      displayCategoryCode: $("wingCategory").value.trim(),
      images,
      description: draft.description || product.description || "",
      sku: product.sku || "",
      deliveryCharge: 0,
      returnCharge: 10000,
      // 서버가 등록 직전에 역마진을 한 번 더 검증하는 근거입니다.
      marketPrice: risk?.marketPrice ?? null,
      wholesalePrice: estimate.wholesalePrice,
      shippingFee: estimate.wholesaleShipping,
      attributes: [],
      notices: noticeTemplate($("wingNotice").value, product, detail),
    },
  };
}

async function registerToWing() {
  // 진행 중 재클릭(더블클릭)으로 같은 상품이 두 번 등록되지 않게 막는다.
  if (state.registerLoading) return;
  if (!$("editName").reportValidity()) return;
  if (blockLossRegistration()) return;
  flushDraft();
  let prepared;
  try {
    prepared = registrationInput();
  } catch (error) {
    return toast(error.message);
  }
  state.registerLoading = true;
  renderRegisterResult();
  try {
    const response = await fetch("/api/register-product", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(40000),
      body: JSON.stringify(prepared.input),
    });
    const data = await response.json();
    state.registerResult = data;
    if (data.ok)
      toast(
        "쿠팡에 상품 등록을 요청했고 쿠팡이 접수했습니다. WING에서 승인 상태를 확인하세요.",
      );
    else toast(data.error || "쿠팡이 등록 요청을 거부했습니다.");
  } catch (error) {
    state.registerResult = {
      ok: false,
      error:
        error.name === "TimeoutError"
          ? "쿠팡 응답이 40초 안에 오지 않았습니다."
          : "등록 요청을 보내지 못했습니다: " + error.message,
    };
  } finally {
    state.registerLoading = false;
    renderRegisterResult();
  }
}

function renderRegisterResult() {
  const box = $("registerResult");
  if (!box) return;
  if (state.registerLoading) {
    box.hidden = false;
    box.className = "alert alert-info";
    box.innerHTML =
      '<span class="spinner"></span><p>쿠팡 WING Open API로 등록을 요청하는 중입니다…</p>';
    return;
  }
  const result = state.registerResult;
  if (!result) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  box.className = "alert " + (result.ok ? "alert-success" : "alert-error");
  const detailBits = [];
  if (result.status) detailBits.push("HTTP " + result.status);
  if (result.code) detailBits.push("코드 " + result.code);
  if (result.message) detailBits.push(String(result.message).slice(0, 300));
  if (Array.isArray(result.problems) && result.problems.length)
    detailBits.push("부족한 항목: " + result.problems.join(", "));
  if (result.detail?.code) detailBits.push("상세: " + result.detail.code);
  box.innerHTML =
    `<p><strong>${result.ok ? "쿠팡 등록 요청 접수됨" : "쿠팡이 등록을 거부했습니다."}</strong> ` +
    esc(result.error || "") +
    (detailBits.length ? "<br>" + esc(detailBits.join(" · ")) : "") +
    "</p>" +
    (result.ok
      ? ""
      : '<p class="form-hint">쿠팡 Open API는 WING &gt; 판매자정보 &gt; 추가판매정보에 등록한 IP에서만 호출됩니다. 이 앱은 Cloudflare에서 실행되어 송신 IP가 매번 달라지므로 등록 IP와 일치하지 않을 수 있습니다. WING 화면 등록은 아래 <strong>피클 비서에게 등록 요청 복사</strong>로 진행하세요.</p>');
}

function downloadWingPayload() {
  if (!$("editName").reportValidity() || !$("editName").value.trim()) return;
  if (blockLossRegistration()) return;
  flushDraft();
  let prepared;
  try {
    prepared = registrationInput();
  } catch (error) {
    return toast(error.message);
  }
  downloadFile(
    JSON.stringify(prepared.input, null, 2),
    "쿠팡등록_페이로드_" + (prepared.input.name || "상품").slice(0, 15) + ".json",
  );
  toast("쿠팡 상품 등록 API 페이로드(JSON)를 내려받았습니다.");
}


function downloadFile(content, filename) {
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/csv;charset=utf-8;" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openImport() {
  importRequestId++;
  state.pendingImport = null;
  $("csvFile").value = "";
  $("csvText").value = "";
  $("importPreview").hidden = true;
  $("importPreview").innerHTML = "";
  $("importError").hidden = true;
  $("confirmImport").disabled = true;
  $("confirmImport").innerHTML = icon("check") + "상품 가져오기";
  openDialog("importDialog");
}

function clearImportPreview() {
  state.pendingImport = null;
  $("confirmImport").disabled = true;
  $("importPreview").hidden = true;
  $("importError").hidden = true;
}

function previewImport(text) {
  clearImportPreview();
  try {
    const result = importCsv(text);
    state.pendingImport = result;
    $("importPreview").hidden = false;
    $("importPreview").innerHTML =
      `<div class="import-preview-heading"><strong>${result.products.length}개 상품</strong> 가져오기 가능 · 오류 ${result.errors.length}행${result.duplicates ? " · 중복 " + result.duplicates + "행 (마지막 값 반영)" : ""}</div>${
        result.products.length
          ? `<table class="import-preview-table"><thead><tr><th>상품명 (처음 5개)</th><th>공급가</th><th>소싱처</th></tr></thead><tbody>${result.products
              .slice(0, 5)
              .map(
                (product) =>
                  `<tr><td>${esc(product.name)}</td><td>${money(product.wholesalePrice)}</td><td>${esc(getSource(product).name)}</td></tr>`,
              )
              .join("")}</tbody></table>`
          : ""
      }${
        result.errors.length
          ? `<ul class="import-preview-errors">${result.errors
              .slice(0, 8)
              .map((error) => `<li>${error.row}행: ${esc(error.message)}</li>`)
              .join(
                "",
              )}${result.errors.length > 8 ? "<li>그 외 " + (result.errors.length - 8) + "개 오류</li>" : ""}</ul>`
          : ""
      }`;
    $("confirmImport").disabled = !result.products.length;
    $("confirmImport").innerHTML =
      icon("check") +
      (result.errors.length
        ? `정상 ${result.products.length}개만 가져오기`
        : `${result.products.length}개 상품 가져오기`);
  } catch (error) {
    $("importError").textContent = error.message;
    $("importError").hidden = false;
  }
}

function confirmImport() {
  const pending = state.pendingImport;
  if (!pending?.products.length) return;
  const merged = new Map(
    state.imported.map((product) => [product.id, product]),
  );
  let updated = 0;
  for (const product of pending.products) {
    if (merged.has(product.id)) updated++;
    merged.set(product.id, product);
  }
  if (merged.size > MAX_PRODUCTS) {
    $("importError").textContent =
      "이 브라우저에는 최대 1,000개 상품을 가져올 수 있습니다. 기존 목록을 정리하거나 파일을 줄여주세요.";
    $("importError").hidden = false;
    return;
  }
  flushDraft();
  stopSeo();
  cancelLive();
  state.imported = [...merged.values()];
  for (const collection of [state.favorites, state.selected, state.compare])
    for (const product of pending.products)
      if (collection.has(product.id)) collection.set(product.id, product);
  state.mode = "imported";
  $("dataMode").value = "imported";
  const success = persist();
  $("importDialog").close();
  state.pendingImport = null;
  setView("discover");
  resetFilters(true);
  renderBadges();
  renderCatalog();
  renderSources();
  syncUrl();
  toast(
    success
      ? `${pending.products.length}개 상품을 가져왔어요${updated ? " · 기존 " + updated + "개 업데이트" : ""}.`
      : "가져왔지만 브라우저 저장에 실패했어요. 새로고침 전에 CSV로 내보내세요.",
  );
}

function exportSelection() {
  flushDraft();
  const products = [...state.selected.values()].map((product) => {
    const draft = state.drafts.get(product.id);
    if (!draft) return product;
    const validMoney = (value) =>
      /^\d+$/.test(value) && Number(value) <= 100000000;
    return {
      ...product,
      name: draft.name.trim() || product.name,
      wholesalePrice: validMoney(draft.price)
        ? Number(draft.price)
        : product.wholesalePrice,
      shippingFee: validMoney(draft.shipping)
        ? Number(draft.shipping)
        : product.shippingFee,
      description: draft.description || product.description,
    };
  });
  // 역마진으로 판정된 상품은 일괄 등록용 CSV에서도 뺄다.
  const safe = products.filter((product) => !marginRisk(product)?.isLoss);
  const blocked = products.length - safe.length;
  if (!safe.length)
    return toast("역마진으로 차단된 상품만 있어 내보낼 수 없습니다.");
  downloadFile(exportProducts(safe), "판매후보_상품.csv");
  if (blocked)
    toast(
      `역마진 ${blocked}건을 빼고 ${safe.length}건을 내보냈어요. 차단된 상품은 최저가를 다시 확인하세요.`,
    );
}

// One delegated handler keeps generated cards free of inline JavaScript.
document.addEventListener("click", (event) => {
  const target = event.target.closest(
    "[data-action], [data-view], [data-query], [data-close], [data-page], [data-category], [data-keyword], [data-filter-clear], [data-trend-source], [data-queue-filter], [data-sns-category]",
  );
  if (!target || target.disabled) return;
  if (target.dataset.snsCategory) {
    state.sns.category = target.dataset.snsCategory;
    renderSns();
    return;
  }
  if (target.dataset.view) {
    setView(target.dataset.view);
    return;
  }
  if (target.dataset.queueFilter) {
    state.queue.filter = target.dataset.queueFilter;
    renderRegisterQueue();
    loadRegisterQueue();
    return;
  }
  if (target.dataset.trendSource) {
    state.trending.source = target.dataset.trendSource;
    state.trending.queueOpen = false;
    loadTrending();
    return;
  }
  if (target.dataset.close) {
    $(target.dataset.close).close();
    return;
  }
  if (target.dataset.query) {
    $("searchInput").value = target.dataset.query;
    applySearch();
    return;
  }
  if (target.dataset.keyword) {
    $("searchInput").value = target.dataset.keyword;
    applySearch();
    return;
  }
  if (target.dataset.category) {
    state.category = target.dataset.category;
    state.page = 1;
    renderCatalog();
    syncUrl();
    return;
  }
  if (target.dataset.page) {
    state.page = Number(target.dataset.page);
    renderCatalog();
    $("resultsHeading").scrollIntoView({
      block: "start",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
    return;
  }
  if (target.dataset.filterClear) {
    const key = target.dataset.filterClear;
    if (key === "query") {
      $("searchInput").value = "";
      applySearch();
    } else if (key === "category") state.category = "all";
    else if (key === "sourceFilter") $("sourceFilter").value = "all";
    else if (key === "price") {
      $("minPrice").value = "";
      $("maxPrice").value = "";
    } else $(key).checked = false;
    state.page = 1;
    renderCatalog();
    syncUrl();
    return;
  }
  const id = target.dataset.id;
  switch (target.dataset.action) {
    case "favorite":
      toggleFavorite(id);
      break;
    case "select":
      toggleSelected(id);
      break;
    case "compare":
      toggleCompare(id);
      break;
    case "detail":
      showProduct(id);
      break;
    case "sources-open":
      renderSources();
      openDialog("sourcesDialog");
      closeSidebar();
      break;
    case "import-open":
      openImport();
      closeSidebar();
      break;
    case "manual-open":
      $("manualForm").reset();
      $("manualCategory").value = "other";
      $("manualError").hidden = true;
      openDialog("manualDialog");
      closeSidebar();
      $("manualName").focus();
      break;
    case "idea":
      loadIdea();
      break;
    case "search-mode":
      state.idea = null;
      searchLive();
      break;
    case "retry":
      state.mode === "live" ? searchLive() : renderCatalog();
      break;
    case "trend-refresh":
      state.trending.queueOpen = false;
      loadTrending();
      break;
    case "trend-queue":
      loadTrendQueue();
      break;
    case "sns-refresh":
      loadSns(true);
      break;
    case "sns-search":
      snsSearchFor(target.dataset.snsKeyword, { rank: target.dataset.snsRank });
      break;
    case "sns-match":
      loadSnsMatch(target.dataset.snsKeyword);
      break;
    case "sns-source-search":
      snsSearchFor(target.dataset.snsKeyword, { source: target.dataset.snsSource });
      break;
    case "sns-direct-search":
      snsDirectSearch();
      break;
    case "sns-reset":
      state.sns.query = "";
      state.sns.category = "all";
      if ($("snsInput")) $("snsInput").value = "";
      renderSns();
      break;
    case "sns-back":
      openSnsTrend("", { filter: false });
      break;
    case "sns-similar":
      openSnsTrend(target.dataset.snsKeyword, { filter: true });
      break;
    case "enqueue":
      enqueueProduct(id);
      break;
    case "queue-refresh":
      loadRegisterQueue();
      break;
    case "queue-hold":
      queueAction(id, { status: "hold" }, "보류로 옮겼어요. 확인 후 다시 승인 요청하세요.");
      break;
    case "queue-requeue":
      queueAction(id, { status: "queued" }, "대기 상태로 되돌렸어요.");
      break;
    case "queue-cancel":
      queueAction(id, { status: "cancelled" }, "등록 큐에서 취소했어요.");
      break;
    case "queue-delete":
      deleteQueueItem(id);
      break;
    case "queue-copy-request":
      copyQueueApproval(id);
      break;
    case "queue-register": {
      const input = document.querySelector(`[data-wing-id-for="${CSS.escape(id)}"]`);
      const wingId = (input?.value || "").trim();
      if (!wingId) {
        toast("WING 상품ID를 입력하면 등록완료로 기록할 수 있어요.");
        input?.focus();
        break;
      }
      queueAction(
        id,
        { status: "registered", wingProductId: wingId },
        "등록완료로 기록했어요.",
      );
      break;
    }
    case "agents-refresh":
      loadAgents(true);
      break;
    case "agents-run":
      runAgentTeam(target.dataset.team || "");
      break;
    case "agents-queue":
      loadAgentsQueue();
      break;
    case "load-live":
      searchLive(true);
      break;
    case "reset-all":
      resetFilters(true);
      applySearch();
      break;
    case "market-save": {
      const product = findProduct(id);
      if (!product) break;
      const saved = setMarketPrice(id, $("detailMarketPrice").value);
      const risk = marginRisk(product);
      if (risk?.isLoss && state.selected.has(id)) {
        state.selected.delete(id);
        if (state.activeProduct === id) {
          state.activeProduct = state.selected.keys().next().value || null;
          stopSeo();
        }
      }
      persist();
      renderBadges();
      renderCurrentView();
      if ($("productDialog").open) showProduct(id, false);
      if (state.trending.queueOpen) loadTrendQueue();
      toast(
        !saved
          ? "쿠팡 최저가를 지웠어요. 최저가 미확인 상품은 역마진 판정을 하지 않습니다."
          : !risk
            ? "쿠팡 최저가를 저장했어요. 공급가·배송비를 확인하면 역마진을 자동 판정합니다."
            : risk.isLoss
              ? `역마진으로 판정했습니다. 최저가 ${money(saved)} - 100원에서 ${money(risk.netProfit)} 손해라 판매 후보에서 제외했어요.`
              : `쿠팡 최저가 ${money(saved)} 기준 순마진 ${money(risk.netProfit)} (${risk.marginRate}%)입니다.`,
      );
      break;
    }
    case "queue-market": {
      const input = document.querySelector(
        `[data-market-for="${CSS.escape(id)}"]`,
      );
      const saved = setMarketPrice(id, input?.value);
      const product = findProduct(id);
      const risk = product ? marginRisk(product) : null;
      if (risk?.isLoss && state.selected.has(id)) {
        state.selected.delete(id);
        if (state.activeProduct === id)
          state.activeProduct = state.selected.keys().next().value || null;
      }
      persist();
      renderBadges();
      renderCurrentView();
      if (state.trending.queueOpen) loadTrendQueue();
      toast(
        !saved
          ? "쿠팡 최저가를 지웠어요."
          : !risk
            ? "쿠팡 최저가를 저장했어요. 공급가·배송비를 확인하면 자동 판정합니다."
            : risk.isLoss
              ? `역마진 차단: 최저가 ${money(saved)} - 100원에서 ${money(risk.netProfit)} 손해입니다.`
              : `쿠팡 최저가 ${money(saved)} 기준 순마진 ${money(risk.netProfit)}입니다.`,
      );
      break;
    }
    case "candidate":
      flushDraft();
      stopSeo();
      state.activeProduct = id;
      renderPreparation();
      break;
    case "clear-imported":
      if (
        confirm(
          "가져온 카탈로그를 모두 삭제할까요? 관심 상품·판매 후보로 저장한 상품과 초안은 유지됩니다.",
        )
      ) {
        state.imported = [];
        persist();
        renderBadges();
        renderCatalog();
      }
      break;
  }
});

$("searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  applySearch();
});
$("searchInput").addEventListener("input", () => {
  renderSources();
  if (!$("searchInput").value && state.query) applySearch();
});
$("dataMode").addEventListener("change", () => {
  cancelLive();
  state.mode = $("dataMode").value === "imported" ? "imported" : "live";
  resetFilters(false);
  persist();
  renderSourceFilter();
  renderBadges();
  renderCatalog();
  syncUrl();
  if (state.mode === "live") {
    if (!state.query) {
      state.query = DEFAULT_QUERY;
      $("searchInput").value = DEFAULT_QUERY;
      syncUrl();
    }
    searchLive();
  }
});
$("sourceFilter").addEventListener("change", () => {
  if (state.mode !== "live") return;
  const value = $("sourceFilter").value;
  state.source = ["ownerclan", "domemae", "domesin"].includes(value) ? value : "domeggook";
  syncUrl();
  searchLive();
});
for (const key of [
  "singleOrder",
  "freeShipping",
  "consignment",
  "filterMarginSafe",
  "sortOrder",
])
  $(key).addEventListener("change", () => {
    state.page = 1;
    syncUrl();
    if (state.mode === "live" && state.view === "discover") refreshLive();
    else renderCatalog();
  });
let priceTimer;
for (const key of ["minPrice", "maxPrice"])
  $(key).addEventListener("input", () => {
    state.page = 1;
    syncUrl();
    if (!validatePriceFilters()) {
      renderCatalog();
      return;
    }
    clearTimeout(priceTimer);
    priceTimer = setTimeout(() => {
      if (state.mode === "live" && state.view === "discover" && state.query)
        searchLive();
      else renderCatalog();
    }, 400);
  });
$("resetFilters").addEventListener("click", () => {
  resetFilters();
  syncUrl();
  if (state.mode === "live" && state.view === "discover" && state.query)
    searchLive();
  else renderCatalog();
});
$("trendForm").addEventListener("submit", (event) => {
  event.preventDefault();
  state.trending.query = $("trendInput").value.trim().slice(0, 40);
  state.trending.queueOpen = false;
  loadTrending();
});
$("snsForm")?.addEventListener("submit", (event) => {
  event.preventDefault();
  state.sns.query = ($("snsInput").value || "").trim().slice(0, 40);
  renderSns();
});
$("snsInput")?.addEventListener("input", () => {
  state.sns.query = ($("snsInput").value || "").trim().slice(0, 40);
  if (state.view === "sns") renderSns();
});
for (const [id, key] of [
  ["trendStock", "stock"],
  ["trendSingleOrder", "singleOrder"],
  ["trendFreeShipping", "freeShipping"],
])
  $(id).addEventListener("change", () => {
    state.trending[key] = $(id).checked;
    state.trending.queueOpen = false;
    loadTrending();
  });
$("filterToggle").addEventListener("click", () => {
  const open = $("filtersPanel").classList.toggle("open");
  $("filterToggle").setAttribute("aria-expanded", String(open));
  if (open)
    $("filtersPanel").scrollIntoView({ block: "start", behavior: "auto" });
});
$("compareOpen").addEventListener("click", () => {
  if (state.compare.size >= 2) {
    renderComparison();
    openDialog("compareDialog");
  }
});
$("clearSelection").addEventListener("click", () => {
  state.selected.clear();
  state.activeProduct = null;
  persist();
  renderBadges();
  renderCatalog();
  toast("판매 후보 선택을 해제했어요. 작성한 초안은 유지됩니다.");
});
$("menuToggle").addEventListener("click", () => {
  const open = $("sidebar").classList.toggle("open");
  $("sidebarBackdrop").hidden = !open;
  $("menuToggle").setAttribute("aria-expanded", String(open));
  $("sidebar").inert = !open;
  $("sidebar").setAttribute("aria-hidden", String(!open));
  if (open) $("sidebar").querySelector("[aria-current='page']")?.focus();
});
$("sidebarBackdrop").addEventListener("click", () => {
  closeSidebar();
  $("menuToggle").focus();
});
matchMedia("(max-width: 760px)").addEventListener("change", closeSidebar);
document.addEventListener("keydown", (event) => {
  if (!$("sidebar").classList.contains("open")) return;
  if (event.key === "Escape") {
    closeSidebar();
    $("menuToggle").focus();
  }
  if (event.key === "Tab") {
    const items = [
      ...$("sidebar").querySelectorAll("a, button:not(:disabled)"),
    ];
    const first = items[0],
      last = items.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
});
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("close", () => {
    if ($("toast").parentElement === dialog)
      document.body.appendChild($("toast"));
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      const bounds = dialog.getBoundingClientRect();
      if (
        event.clientX < bounds.left ||
        event.clientX > bounds.right ||
        event.clientY < bounds.top ||
        event.clientY > bounds.bottom
      )
        dialog.close();
    }
  });
}
$("prepareForm").addEventListener("submit", (event) => event.preventDefault());
$("prepareForm").addEventListener("input", (event) => {
  if (!state.activeProduct) return;
  if (event.target.id === "editMarketPrice") {
    setMarketPrice(state.activeProduct, event.target.value);
    persist();
  }
  if (event.target.id === "editName" || event.target.id === "editDescription") {
    const draft = state.drafts.get(state.activeProduct);
    if (draft && (draft.seoName || draft.tags?.length)) {
      draft.seoName = "";
      draft.tags = [];
      draft.points = [];
      draft.seoNote =
        "공급 정보가 변경되었어요. 상품 등록 초안을 다시 작성해주세요.";
      renderSeoOutput(draft);
    }
  }
  flushDraft();
  renderMargin();
});
$("generateSeo").addEventListener("click", generateSeo);
$("copyDraft").addEventListener("click", copyDraft);
$("copyForPickle")?.addEventListener("click", copyForPickle);
$("enqueueRegisterQueue")?.addEventListener("click", enqueueActiveProduct);
$("registerWing")?.addEventListener("click", registerToWing);
$("downloadWingPayload")?.addEventListener("click", downloadWingPayload);
$("downloadTemplate").addEventListener("click", () =>
  downloadFile(CSV_TEMPLATE, "상품_가져오기_양식.csv"),
);
$("previewCsv").addEventListener("click", () => {
  importRequestId++;
  previewImport($("csvText").value);
});
$("csvText").addEventListener("input", () => {
  importRequestId++;
  clearImportPreview();
});
$("csvFile").addEventListener("change", async () => {
  const file = $("csvFile").files[0],
    requestId = ++importRequestId;
  clearImportPreview();
  if (!file) return;
  try {
    if (file.size > MAX_FILE_BYTES)
      throw new Error("파일은 2MB 이하여야 합니다.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      await file.arrayBuffer(),
    );
    if (requestId === importRequestId) previewImport(text);
  } catch {
    if (requestId === importRequestId) {
      $("importError").textContent =
        "파일을 읽을 수 없습니다. 2MB 이하 UTF-8 CSV 파일인지 확인해주세요.";
      $("importError").hidden = false;
    }
  }
});
$("confirmImport").addEventListener("click", confirmImport);
$("exportSelected").addEventListener("click", exportSelection);
$("exportFavorites").addEventListener("click", () => {
  if (state.favorites.size)
    downloadFile(
      exportProducts([...state.favorites.values()]),
      "관심_상품.csv",
    );
});
document.addEventListener(
  "error",
  (event) => {
    const image = event.target;
    if (image.tagName !== "IMG" || !image.dataset.productImage) return;
    const product = findProduct(image.dataset.productImage);
    if (!product) return;
    const wrapper = document.createElement("span");
    wrapper.innerHTML = illustration(product, image.className);
    image.replaceWith(wrapper.firstElementChild);
  },
  true,
);
window.addEventListener("pagehide", flushDraft);

// A single sourced product can be selected without preparing a CSV file.
$("sourceSuggestions").innerHTML = SOURCES.map(
  (source) => `<option value="${source.name}"></option>`,
).join("");
$("manualCategory").innerHTML = CATEGORIES.filter(
  (category) => category.id !== "all",
)
  .map((category) => `<option value="${category.id}">${category.name}</option>`)
  .join("");
$("manualCategory").value = "other";
$("manualForm").addEventListener("submit", (event) => {
  event.preventDefault();
  $("manualError").hidden = true;
  try {
    const product = normalizeImportedProduct({
      name: $("manualName").value,
      wholesalePrice: $("manualPrice").value,
      shippingFee: $("manualShipping").value,
      source: $("manualSource").value,
      category: $("manualCategory").value,
      url: $("manualUrl").value,
      minOrder: $("manualMoq").value,
      fulfillment: $("manualFulfillment").value,
      sku: $("manualSku").value,
      importMethod: "manual",
    });
    const existing = state.imported.findIndex((item) => item.id === product.id);
    if (existing < 0 && state.imported.length >= MAX_PRODUCTS)
      throw new Error("카탈로그는 최대 1,000개까지 저장할 수 있습니다.");
    if (!state.selected.has(product.id) && state.selected.size >= 100)
      throw new Error("판매 후보는 최대 100개까지 선택할 수 있습니다.");
    flushDraft();
    stopSeo();
    cancelLive();
    if (existing < 0) state.imported.push(product);
    else state.imported[existing] = product;
    for (const collection of [state.favorites, state.compare])
      if (collection.has(product.id)) collection.set(product.id, product);
    state.selected.set(product.id, product);
    const previousDraft = state.drafts.get(product.id);
    if (previousDraft) {
      // Unlike a background CSV refresh, this is an explicit edit by the user.
      state.drafts.set(product.id, {
        ...previousDraft,
        name: product.name,
        price: String(product.wholesalePrice),
        shipping:
          product.shippingFee === null ? "" : String(product.shippingFee),
        seoName: "",
        tags: [],
        points: [],
        seoNote: "공급 정보를 직접 수정했어요. 등록 초안을 다시 확인해주세요.",
      });
    }
    state.mode = "imported";
    $("dataMode").value = "imported";
    $("manualDialog").close();
    // Flush the previous editor before changing the active candidate.
    setView("preparation");
    state.activeProduct = product.id;
    renderPreparation();
    const success = persist();
    renderBadges();
    toast(
      success
        ? "직접 찾은 상품을 판매 후보로 추가했어요."
        : "추가했지만 저장에 실패했어요. CSV로 내보내주세요.",
    );
  } catch (error) {
    $("manualError").textContent = error.message;
    $("manualError").hidden = false;
  }
});

/* ── URL 원스톱 분석 & 등록 ─────────────────────────────────────────────── */
let oneStopData = null;

function oneStopCurrentValues() {
  const wholesaleRaw = $("oneStopWholesale").value.trim();
  const shippingRaw = $("oneStopShipping").value.trim();
  const marketRaw = $("oneStopMarketPrice").value.trim();
  const targetMarginPct = Number($("oneStopTargetMarginInput").value || 30);
  const feePct = Number($("oneStopFeeRateInput").value || 10.8);
  return {
    url: oneStopData?.url || $("oneStopUrlInput").value.trim(),
    name: $("oneStopName").value.trim(),
    wholesalePrice: wholesaleRaw === "" ? null : Number(wholesaleRaw),
    shippingFee: shippingRaw === "" ? null : Number(shippingRaw),
    marketPrice: marketRaw === "" ? null : Number(marketRaw),
    category: $("oneStopCategory").value.trim(),
    categoryCode: $("oneStopCategoryCode").value.trim(),
    imageUrl: $("oneStopImageUrl").value.trim(),
    description: $("oneStopDescription").value.trim(),
    targetMarginRate:
      Number.isFinite(targetMarginPct) && targetMarginPct >= 0
        ? targetMarginPct / 100
        : 0.3,
    coupangFeeRate:
      Number.isFinite(feePct) && feePct >= 0
        ? feePct / 100
        : DEFAULT_COUPANG_FEE_RATE,
  };
}

function updateOneStopMarginLive(syncSalePrice = false) {
  const v = oneStopCurrentValues();
  const effectiveShipping = v.shippingFee !== null ? v.shippingFee : 3000;
  let calc = null;
  if (v.wholesalePrice !== null && Number.isFinite(v.wholesalePrice)) {
    try {
      calc = calculateSafePrice(
        v.wholesalePrice,
        effectiveShipping,
        v.targetMarginRate,
        v.coupangFeeRate,
      );
    } catch {
      calc = null;
    }
  }
  const resale =
    v.wholesalePrice !== null && v.marketPrice !== null
      ? assessResaleMargin({
          wholesalePrice: v.wholesalePrice,
          shippingFee: effectiveShipping,
          marketPrice: v.marketPrice,
          coupangFeeRate: v.coupangFeeRate,
        })
      : null;

  const badge = $("oneStopMarginBadge");
  const grid = $("oneStopMarginSummary");
  if (!calc) {
    badge.className = "onestop-badge warn";
    badge.textContent = "공급가 입력 필요";
    grid.innerHTML = `<div class="onestop-metric" style="grid-column: 1 / -1;"><span class="onestop-metric-label">안내</span><span class="onestop-metric-value">공급가(도매가)를 입력하면 추천 판매가와 순마진이 자동 계산됩니다.</span></div>`;
  } else {
    badge.className =
      "onestop-badge " + (calc.isSafe ? "good" : "warn");
    badge.textContent = calc.isSafe
      ? `목표 마진 확보 (${calc.marginRate}%)`
      : `마진 주의 (${calc.marginRate}%)`;
    const shippingNote =
      v.shippingFee === null ? " (배송비 3,000원 임시 적용)" : "";
    grid.innerHTML = `
      <div class="onestop-metric">
        <span class="onestop-metric-label">추천 판매가</span>
        <span class="onestop-metric-value">${money(calc.salePrice)}</span>
      </div>
      <div class="onestop-metric">
        <span class="onestop-metric-label">예상 순마진 (${calc.marginRate}%)</span>
        <span class="onestop-metric-value ${calc.netProfit > 0 ? "profit" : "loss"}">${money(calc.netProfit)}</span>
      </div>
      <div class="onestop-metric">
        <span class="onestop-metric-label">총 원가${shippingNote}</span>
        <span class="onestop-metric-value">${money(calc.totalCost)}</span>
      </div>
      <div class="onestop-metric">
        <span class="onestop-metric-label">쿠팡 수수료 (${(v.coupangFeeRate * 100).toFixed(1)}%)</span>
        <span class="onestop-metric-value">${money(calc.coupangFee)}</span>
      </div>
    `;
    if (syncSalePrice || !$("oneStopFinalSalePrice").value) {
      $("oneStopFinalSalePrice").value = String(
        resale && !resale.isLoss ? resale.salePrice : calc.salePrice,
      );
    }
  }

  const resaleBox = $("oneStopResaleBox");
  if (resale) {
    resaleBox.hidden = false;
    resaleBox.className = "onestop-resale-box " + resale.verdict;
    const verdictLabel =
      resale.verdict === "loss"
        ? "역마진 차단"
        : resale.verdict === "thin"
          ? "박리다매 주의"
          : "최저가 경쟁 흑자";
    resaleBox.innerHTML = `<strong>${verdictLabel}</strong> · 쿠팡 최저가 ${money(resale.marketPrice)} - 100원(${money(resale.salePrice)}) 판매 시 순마진 <strong>${money(resale.netProfit)} (${resale.marginRate}%)</strong>`;
    $("oneStopRegisterBtn").disabled = resale.isLoss;
  } else {
    resaleBox.hidden = true;
    $("oneStopRegisterBtn").disabled =
      oneStopData?.analysis?.readiness === "blocked";
  }

  // 이미지 미리보기 동기화
  const preview = $("oneStopImagePreview");
  const safeImg = safeExternalUrl(v.imageUrl);
  preview.innerHTML = safeImg
    ? `<img src="${esc(safeImg)}" alt="상품 대표 이미지 미리보기" />`
    : `<span class="onestop-image-empty">이미지 없음</span>`;
}

function renderOneStopResult(data) {
  oneStopData = data;
  $("oneStopResult").hidden = false;

  const readiness = data.analysis?.readiness || "review";
  const pillLabel =
    readiness === "ready"
      ? "등록 가능"
      : readiness === "blocked"
        ? "등록 차단"
        : "확인 필요";
  const banner = $("oneStopBanner");
  banner.className = "onestop-banner " + readiness;
  banner.innerHTML = `<span class="onestop-banner-pill">${pillLabel}</span><span>${esc(data.analysis?.summary || "")}</span>`;

  const warn = $("oneStopFetchWarning");
  if (data.fetchWarning) {
    warn.textContent = data.fetchWarning;
    warn.hidden = false;
  } else {
    warn.hidden = true;
  }

  const p = data.product || {};
  $("oneStopSourceBadge").textContent = p.sourceName || "외부 URL";
  $("oneStopName").value = p.name || "";
  $("oneStopWholesale").value =
    p.wholesalePrice !== null && p.wholesalePrice !== undefined
      ? String(p.wholesalePrice)
      : "";
  $("oneStopShipping").value =
    p.shippingFee !== null && p.shippingFee !== undefined
      ? String(p.shippingFee)
      : "";
  $("oneStopMarketPrice").value =
    data.settings?.marketPrice !== null &&
    data.settings?.marketPrice !== undefined
      ? String(data.settings.marketPrice)
      : "";
  $("oneStopCategory").value = p.category || "";
  $("oneStopImageUrl").value = p.imageUrl || "";
  $("oneStopDescription").value = p.description || "";
  $("oneStopFinalSalePrice").value = "";
  $("oneStopRegisterStatus").hidden = true;

  // 체크리스트 렌더링
  $("oneStopChecks").innerHTML = (data.analysis?.checks || [])
    .map(
      (c) => `
      <li class="onestop-check-item ${c.ok ? "ok" : "fail"}">
        <span><span class="onestop-check-dot">${c.ok ? "✓" : "!"}</span> ${esc(c.label)}</span>
        <span class="onestop-check-note">${esc(c.note)}</span>
      </li>`,
    )
    .join("");

  // SEO 초안 렌더링
  const seo = data.seo;
  const seoBody = $("oneStopSeoBody");
  if (seo && seo.seoProductName) {
    const tags = Array.isArray(seo.searchTags) ? seo.searchTags : [];
    const points = Array.isArray(seo.sellingPoints) ? seo.sellingPoints : [];
    seoBody.innerHTML = `
      <div class="onestop-seo-title">${esc(seo.seoProductName)}</div>
      ${
        tags.length
          ? `<div class="onestop-seo-tags">${tags.map((t) => `<span class="onestop-seo-tag">#${esc(t)}</span>`).join("")}</div>`
          : ""
      }
      ${
        points.length
          ? `<ul style="margin:0;padding-left:18px;">${points.map((pt) => `<li>${esc(pt)}</li>`).join("")}</ul>`
          : ""
      }
    `;
    $("oneStopApplySeoBtn").hidden = false;
  } else {
    seoBody.innerHTML = `<p style="margin:0;color:var(--muted);">상품명을 입력하고 다시 분석하면 쿠팡 SEO 초안을 자동으로 만들어 드립니다.</p>`;
    $("oneStopApplySeoBtn").hidden = true;
  }

  updateOneStopMarginLive(true);
}

$("oneStopForm")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const urlValue = $("oneStopUrlInput").value.trim();
  const errBox = $("oneStopError");
  errBox.hidden = true;
  if (!urlValue) {
    errBox.textContent = "분석할 상품 URL을 입력해주세요.";
    errBox.hidden = false;
    return;
  }
  const btn = $("oneStopAnalyzeBtn");
  btn.disabled = true;
  const prevHtml = btn.innerHTML;
  btn.textContent = "분석 중...";
  try {
    const marketRaw = $("oneStopMarketPriceInput").value.trim();
    const res = await fetch("/api/analyze-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: urlValue,
        marketPrice: marketRaw === "" ? undefined : Number(marketRaw),
        targetMarginRate: Number($("oneStopTargetMarginInput").value || 30),
        coupangFeeRate: Number($("oneStopFeeRateInput").value || 10.8),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "URL 분석에 실패했습니다.");
    }
    renderOneStopResult(data);
    toast("URL 상품 분석과 마진 계산이 완료되었습니다.");
  } catch (err) {
    errBox.textContent = err.message || "URL 분석 중 오류가 발생했습니다.";
    errBox.hidden = false;
  } finally {
    btn.disabled = false;
    btn.innerHTML = prevHtml;
  }
});

[
  "oneStopWholesale",
  "oneStopShipping",
  "oneStopMarketPrice",
  "oneStopImageUrl",
  "oneStopTargetMarginInput",
  "oneStopFeeRateInput",
].forEach((id) => {
  $(id)?.addEventListener("input", () => {
    if (oneStopData) updateOneStopMarginLive(id === "oneStopWholesale" || id === "oneStopShipping");
  });
});

$("oneStopApplySeoBtn")?.addEventListener("click", () => {
  if (oneStopData?.seo?.seoProductName) {
    $("oneStopName").value = oneStopData.seo.seoProductName;
    toast("추천 쿠팡 상품명을 적용했어요.");
  }
});

$("oneStopAddToPrepBtn")?.addEventListener("click", () => {
  const v = oneStopCurrentValues();
  if (!v.name) {
    toast("상품명을 입력해주세요.");
    return;
  }
  if (v.wholesalePrice === null || !Number.isFinite(v.wholesalePrice)) {
    toast("공급가(도매가)를 입력해주세요.");
    return;
  }
  try {
    const product = normalizeImportedProduct({
      name: v.name,
      sourceId: oneStopData?.sourceId || "external",
      sourceName: oneStopData?.sourceName || "외부 URL",
      categoryId: "other",
      wholesalePrice: v.wholesalePrice,
      shippingFee: v.shippingFee,
      minOrder: oneStopData?.product?.minOrder || 1,
      fulfillment: "consignment",
      sku: oneStopData?.product?.sku || "URL-" + Date.now().toString(36),
      url: v.url,
      imageUrl: v.imageUrl,
      description: v.description,
      marketPrice: v.marketPrice,
      dataKind: "manual",
    });
    state.imported = [
      product,
      ...state.imported.filter((item) => item.id !== product.id),
    ].slice(0, MAX_PRODUCTS);
    state.selected.set(product.id, product);
    state.drafts.set(product.id, {
      price: String(product.wholesalePrice),
      shipping:
        product.shippingFee === null ? "" : String(product.shippingFee),
      seoName: oneStopData?.seo?.seoProductName || "",
      tags: Array.isArray(oneStopData?.seo?.searchTags)
        ? oneStopData.seo.searchTags
        : [],
      points: Array.isArray(oneStopData?.seo?.sellingPoints)
        ? oneStopData.seo.sellingPoints
        : [],
      seoNote: "URL 원스톱 분석으로 추가된 상품입니다.",
    });
    state.mode = "imported";
    $("dataMode").value = "imported";
    setView("preparation");
    state.activeProduct = product.id;
    renderPreparation();
    persist();
    renderBadges();
    toast("판매 준비함에 담았어요.");
  } catch (err) {
    toast(err.message || "판매 준비함에 담지 못했습니다.");
  }
});

$("oneStopRegisterBtn")?.addEventListener("click", async () => {
  const v = oneStopCurrentValues();
  const salePrice = Number($("oneStopFinalSalePrice").value);
  const statusBox = $("oneStopRegisterStatus");
  statusBox.hidden = false;
  if (!v.name) {
    statusBox.className = "onestop-register-status error";
    statusBox.textContent = "상품명을 입력해주세요.";
    return;
  }
  if (!Number.isFinite(salePrice) || salePrice < 100) {
    statusBox.className = "onestop-register-status error";
    statusBox.textContent = "최종 쿠팡 판매가를 100원 이상으로 입력해주세요.";
    return;
  }
  const btn = $("oneStopRegisterBtn");
  btn.disabled = true;
  statusBox.className = "onestop-register-status";
  statusBox.textContent = "쿠팡 WING 등록을 요청하는 중입니다...";
  try {
    const res = await fetch("/api/register-product", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: v.name,
        displayProductName: v.name,
        itemName: v.name,
        salePrice: Math.round(salePrice),
        wholesalePrice: v.wholesalePrice,
        shippingFee: v.shippingFee ?? 3000,
        marketPrice: v.marketPrice,
        displayCategoryCode: v.categoryCode || undefined,
        images: v.imageUrl ? [v.imageUrl] : [],
        description: v.description || v.name,
        sku: oneStopData?.product?.sku || undefined,
      }),
    });
    const result = await res.json();
    if (res.ok && result.ok) {
      statusBox.className = "onestop-register-status ok";
      statusBox.textContent =
        result.message || "쿠팡 WING에 상품이 등록되었습니다.";
      toast("쿠팡 WING 등록 요청이 완료되었습니다.");
    } else {
      statusBox.className = "onestop-register-status error";
      statusBox.textContent =
        result.error ||
        result.message ||
        `등록 실패 (HTTP ${res.status}). WING API 키와 필수 항목을 확인해주세요.`;
    }
  } catch (err) {
    statusBox.className = "onestop-register-status error";
    statusBox.textContent = err.message || "등록 요청 중 오류가 발생했습니다.";
  } finally {
    btn.disabled = false;
  }
});

/* ── 확장 기능: 대량 URL / 카테고리 추천 / 옵션 / 실순이익 / 상세HTML / WING 엑셀 / 모니터링 ── */
let oneStopOptions = [];
let oneStopBulkItems = [];
const MONITOR_STORAGE_KEY = "coupang-seller-monitor-v1";

function loadMonitoredItems() {
  try {
    const raw = localStorage.getItem(MONITOR_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveMonitoredItems(items) {
  try {
    localStorage.setItem(MONITOR_STORAGE_KEY, JSON.stringify(items.slice(0, 50)));
  } catch {
    /* ignore storage quota */
  }
  const badge = $("monitorNavCount");
  if (badge) badge.textContent = String(items.length);
}

let monitoredItems = loadMonitoredItems();
if ($("monitorNavCount")) $("monitorNavCount").textContent = String(monitoredItems.length);

function downloadCsvFile(filename, csvContent) {
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 1) 단일 / 대량 모드 전환
document.querySelectorAll("[data-onestop-mode]").forEach((tab) => {
  tab.addEventListener("click", () => {
    const mode = tab.dataset.onestopMode;
    document.querySelectorAll("[data-onestop-mode]").forEach((t) => {
      const active = t.dataset.onestopMode === mode;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("oneStopForm").hidden = mode !== "single";
    $("oneStopBulkPanel").hidden = mode !== "bulk";
    if (mode === "bulk") $("oneStopResult").hidden = true;
    else if (oneStopData) $("oneStopResult").hidden = false;
  });
});

// 2) 카테고리 추천 / 실제 순이익 시뮬레이터 / 옵션 / 상세 HTML 빌더 갱신
function buildCurrentDetailHtml() {
  const v = oneStopCurrentValues();
  return buildDetailHtml({
    name: v.name,
    description: v.description,
    imageUrls: v.imageUrl ? [v.imageUrl] : [],
    sellingPoints: Array.isArray(oneStopData?.seo?.sellingPoints)
      ? oneStopData.seo.sellingPoints
      : [],
    includeShippingNotice: Boolean($("oneStopNoticeShipping")?.checked),
    includeReturnNotice: Boolean($("oneStopNoticeReturn")?.checked),
    includeKcNotice: Boolean($("oneStopNoticeKc")?.checked),
  });
}

function updateOneStopRealProfit() {
  const v = oneStopCurrentValues();
  const salePrice = Number($("oneStopFinalSalePrice").value || 0);
  const wrap = $("oneStopRealProfitSummary");
  if (!wrap) return;
  if (!salePrice || v.wholesalePrice === null) {
    wrap.innerHTML = `<div class="onestop-metric" style="grid-column:1/-1;"><span class="onestop-metric-label">안내</span><span class="onestop-metric-value">판매가와 공급가가 입력되면 세금·광고·반품 반영 순이익이 계산됩니다.</span></div>`;
    return;
  }
  const sim = calculateRealNetProfit({
    salePrice,
    wholesalePrice: v.wholesalePrice,
    shippingFee: v.shippingFee ?? 3000,
    coupangFeeRate: v.coupangFeeRate,
    taxMode: $("oneStopTaxMode")?.value || "general",
    adCostRate: Number($("oneStopAdRate")?.value || 0) / 100,
    returnRate: Number($("oneStopReturnRate")?.value || 0) / 100,
  });
  if (!sim) return;
  wrap.innerHTML = `
    <div class="onestop-metric">
      <span class="onestop-metric-label">실제 순이익 (${sim.realMarginRate}%)</span>
      <span class="onestop-metric-value ${sim.isProfitable ? "profit" : "loss"}">${money(sim.realNetProfit)}</span>
    </div>
    <div class="onestop-metric">
      <span class="onestop-metric-label">손익분기 ROAS</span>
      <span class="onestop-metric-value">${sim.breakEvenRoas ? sim.breakEvenRoas + "%" : "적자"}</span>
    </div>
    <div class="onestop-metric">
      <span class="onestop-metric-label">예상 부가세</span>
      <span class="onestop-metric-value">${money(sim.vatAmount)}</span>
    </div>
    <div class="onestop-metric">
      <span class="onestop-metric-label">광고비 + 예상 반품비</span>
      <span class="onestop-metric-value">${money(sim.adCost + sim.returnCost)}</span>
    </div>
  `;
}

function renderOneStopOptions() {
  const wrap = $("oneStopOptionsWrap");
  if (!wrap) return;
  const v = oneStopCurrentValues();
  const ship = v.shippingFee ?? 3000;
  if (!oneStopOptions.length) {
    wrap.innerHTML = `<p style="margin:0;font-size:0.85rem;color:var(--muted);">단일 상품입니다. 색상·사이즈 옵션이 있다면 <strong>+ 옵션 추가</strong>로 옵션별 마진을 계산하세요.</p>`;
    return;
  }
  wrap.innerHTML = oneStopOptions
    .map((opt, idx) => {
      let calc = null;
      if (opt.wholesalePrice !== null && Number.isFinite(Number(opt.wholesalePrice))) {
        try {
          calc = calculateSafePrice(
            Number(opt.wholesalePrice),
            ship,
            v.targetMarginRate,
            v.coupangFeeRate,
          );
        } catch {
          calc = null;
        }
      }
      return `
      <div class="onestop-opt-row" data-opt-idx="${idx}">
        <input type="text" data-opt-field="name" value="${esc(opt.name)}" placeholder="옵션명 (예: 블랙 / L)" />
        <input type="number" data-opt-field="wholesalePrice" value="${opt.wholesalePrice ?? ""}" placeholder="공급가" />
        <span style="font-weight:700;color:var(--ink);">${calc ? money(calc.salePrice) : "-"}</span>
        <span style="font-weight:700;color:${calc && calc.netProfit > 0 ? "var(--green)" : "var(--danger)"};">${calc ? money(calc.netProfit) : "-"}</span>
        <button type="button" class="icon-button" data-opt-remove="${idx}" aria-label="옵션 삭제">×</button>
      </div>`;
    })
    .join("");
}

function updateOneStopDetailPreview() {
  const preview = $("oneStopDetailPreview");
  if (!preview) return;
  preview.innerHTML = buildCurrentDetailHtml();
}

function updateOneStopCategoryHint() {
  const box = $("oneStopCategoryRecommend");
  if (!box) return;
  const v = oneStopCurrentValues();
  const rec = recommendCoupangCategory(v.name, v.category);
  box.hidden = false;
  box.innerHTML = `
    <span>추천 카테고리: <strong>${esc(rec.name)}</strong> · 표준 수수료 <strong>${(rec.feeRate * 100).toFixed(1)}%</strong> · 코드 <strong>${esc(rec.displayCategoryCode)}</strong></span>
    <button type="button" class="button button-quiet button-sm" id="oneStopApplyCatBtn">수수료·코드 적용</button>
  `;
  $("oneStopApplyCatBtn")?.addEventListener("click", () => {
    $("oneStopFeeRateInput").value = (rec.feeRate * 100).toFixed(1);
    $("oneStopCategoryCode").value = rec.displayCategoryCode;
    $("oneStopCategory").value = rec.name;
    updateOneStopMarginLive(true);
    updateOneStopRealProfit();
    renderOneStopOptions();
    toast(`${rec.name} 수수료(${(rec.feeRate * 100).toFixed(1)}%)와 코드를 적용했어요.`);
  });
}

// 기존 renderOneStopResult 호출 시 확장 UI도 함께 갱신되도록 감싼다.
const _origRenderOneStopResult = renderOneStopResult;
renderOneStopResult = function (data) {
  _origRenderOneStopResult(data);
  if (data.product?.displayCategoryCode) {
    $("oneStopCategoryCode").value = data.product.displayCategoryCode;
  }
  if (data.settings?.coupangFeeRate) {
    $("oneStopFeeRateInput").value = (data.settings.coupangFeeRate * 100).toFixed(1);
  }
  oneStopOptions = Array.isArray(data.product?.options)
    ? data.product.options.map((o) => ({ ...o }))
    : [];
  updateOneStopCategoryHint();
  renderOneStopOptions();
  updateOneStopRealProfit();
  updateOneStopDetailPreview();
};

[
  "oneStopFinalSalePrice",
  "oneStopTaxMode",
  "oneStopAdRate",
  "oneStopReturnRate",
  "oneStopWholesale",
  "oneStopShipping",
  "oneStopFeeRateInput",
].forEach((id) => {
  $(id)?.addEventListener("input", () => {
    updateOneStopRealProfit();
    renderOneStopOptions();
  });
  $(id)?.addEventListener("change", () => {
    updateOneStopRealProfit();
    renderOneStopOptions();
  });
});

[
  "oneStopName",
  "oneStopDescription",
  "oneStopImageUrl",
  "oneStopNoticeShipping",
  "oneStopNoticeReturn",
  "oneStopNoticeKc",
].forEach((id) => {
  $(id)?.addEventListener("input", () => {
    updateOneStopDetailPreview();
    if (id === "oneStopName") updateOneStopCategoryHint();
  });
  $(id)?.addEventListener("change", updateOneStopDetailPreview);
});

$("oneStopAddOptionBtn")?.addEventListener("click", () => {
  const v = oneStopCurrentValues();
  oneStopOptions.push({
    name: `옵션 ${oneStopOptions.length + 1}`,
    wholesalePrice: v.wholesalePrice ?? 0,
    stock: 999,
  });
  renderOneStopOptions();
});

$("oneStopOptionsWrap")?.addEventListener("input", (e) => {
  const row = e.target.closest("[data-opt-idx]");
  if (!row) return;
  const idx = Number(row.dataset.optIdx);
  const field = e.target.dataset.optField;
  if (!oneStopOptions[idx] || !field) return;
  oneStopOptions[idx][field] =
    field === "wholesalePrice"
      ? e.target.value === ""
        ? null
        : Number(e.target.value)
      : e.target.value;
  if (field === "wholesalePrice") renderOneStopOptions();
});

$("oneStopOptionsWrap")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-opt-remove]");
  if (!btn) return;
  oneStopOptions.splice(Number(btn.dataset.optRemove), 1);
  renderOneStopOptions();
});

$("oneStopCopyDetailHtmlBtn")?.addEventListener("click", async () => {
  const html = buildCurrentDetailHtml();
  try {
    await navigator.clipboard.writeText(html);
    toast("상세페이지 HTML을 클립보드에 복사했어요.");
  } catch {
    toast("복사에 실패했습니다. 브라우저 권한을 확인해주세요.");
  }
});

$("oneStopExportWingBtn")?.addEventListener("click", () => {
  const v = oneStopCurrentValues();
  if (!v.name) {
    toast("상품명을 먼저 입력해주세요.");
    return;
  }
  const csv = buildWingBulkCsv([
    {
      name: v.name,
      displayCategoryCode: v.categoryCode,
      salePrice: Number($("oneStopFinalSalePrice").value) || undefined,
      wholesalePrice: v.wholesalePrice,
      shippingFee: v.shippingFee ?? 3000,
      imageUrl: v.imageUrl,
      detailHtml: buildCurrentDetailHtml(),
      searchTags: oneStopData?.seo?.searchTags || [],
      sku: oneStopData?.product?.sku || "",
      url: v.url,
      options: oneStopOptions,
    },
  ]);
  downloadCsvFile(`coupang-wing-${Date.now()}.csv`, csv);
  toast("쿠팡 WING 대량등록용 CSV를 다운로드했어요.");
});

$("oneStopTrackMonitorBtn")?.addEventListener("click", () => {
  const v = oneStopCurrentValues();
  if (!v.url) {
    toast("모니터링할 상품 URL이 없습니다.");
    return;
  }
  const entry = {
    id: oneStopData?.product?.sku || v.url,
    name: v.name || v.url,
    url: v.url,
    wholesalePrice: v.wholesalePrice,
    shippingFee: v.shippingFee ?? 3000,
    salePrice: Number($("oneStopFinalSalePrice").value) || null,
    coupangFeeRate: v.coupangFeeRate,
    status: "unknown",
    alerts: [],
    checkedAt: null,
  };
  monitoredItems = [
    entry,
    ...monitoredItems.filter((it) => it.url !== entry.url),
  ];
  saveMonitoredItems(monitoredItems);
  toast("가격·품절 모니터링 목록에 등록했어요.");
});

// 3) URL 대량 일괄 분석
$("oneStopBulkAnalyzeBtn")?.addEventListener("click", async () => {
  const raw = $("oneStopBulkInput").value.trim();
  const errBox = $("oneStopBulkError");
  errBox.hidden = true;
  if (!raw) {
    errBox.textContent = "분석할 URL을 1개 이상 입력해주세요.";
    errBox.hidden = false;
    return;
  }
  const btn = $("oneStopBulkAnalyzeBtn");
  btn.disabled = true;
  const prev = btn.innerHTML;
  btn.textContent = "일괄 분석 중...";
  try {
    const res = await fetch("/api/analyze-urls", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        urls: raw,
        targetMarginRate: Number($("oneStopTargetMarginInput").value || 30),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "일괄 분석 실패");
    oneStopBulkItems = data.items || [];
    $("oneStopBulkResult").hidden = false;
    const s = data.summary || {};
    $("oneStopBulkSummary").innerHTML = `
      <span class="onestop-summary-chip">전체 ${s.total || 0}건</span>
      <span class="onestop-summary-chip good">등록 가능 ${s.ready || 0}건</span>
      <span class="onestop-summary-chip warn">확인 필요 ${s.review || 0}건</span>
      <span class="onestop-summary-chip bad">차단/실패 ${(s.blocked || 0) + (s.failed || 0)}건</span>
    `;
    $("oneStopBulkTbody").innerHTML = oneStopBulkItems
      .map((item, idx) => {
        const readiness = item.analysis?.readiness || "blocked";
        const badgeCls =
          readiness === "ready" ? "good" : readiness === "review" ? "warn" : "bad";
        const badgeTxt =
          readiness === "ready"
            ? "등록 가능"
            : readiness === "review"
              ? "확인 필요"
              : "차단";
        const p = item.product || {};
        const cat = item.recommendedCategory;
        const checked = readiness !== "blocked" && item.ok ? "checked" : "";
        return `
        <tr>
          <td><input type="checkbox" class="bulk-item-check" data-bulk-idx="${idx}" ${checked} /></td>
          <td><span class="onestop-badge ${badgeCls}">${badgeTxt}</span></td>
          <td>
            <div style="font-weight:700;color:var(--ink);">${esc(p.name || item.url)}</div>
            <div style="font-size:0.78rem;color:var(--muted);">${esc(p.sourceName || item.error || "")}</div>
          </td>
          <td>${cat ? `${esc(cat.name)} (${(cat.feeRate * 100).toFixed(1)}%)` : "-"}</td>
          <td>${p.wholesalePrice !== null && p.wholesalePrice !== undefined ? money(p.wholesalePrice) : "-"}</td>
          <td>${item.margin ? money(item.margin.salePrice) : "-"}</td>
          <td style="font-weight:700;color:${item.margin && item.margin.netProfit > 0 ? "var(--green)" : "var(--muted)"};">${item.margin ? money(item.margin.netProfit) : "-"}</td>
        </tr>`;
      })
      .join("");
    toast(`총 ${s.total || 0}건의 URL 일괄 분석이 완료되었습니다.`);
  } catch (err) {
    errBox.textContent = err.message || "일괄 분석 중 오류가 발생했습니다.";
    errBox.hidden = false;
  } finally {
    btn.disabled = false;
    btn.innerHTML = prev;
  }
});

$("oneStopBulkCheckAll")?.addEventListener("change", (e) => {
  document.querySelectorAll(".bulk-item-check").forEach((cb) => {
    cb.checked = e.target.checked;
  });
});

function selectedBulkItems() {
  const indices = [...document.querySelectorAll(".bulk-item-check:checked")].map(
    (cb) => Number(cb.dataset.bulkIdx),
  );
  return indices.map((i) => oneStopBulkItems[i]).filter((it) => it && it.ok);
}

$("oneStopBulkAddPrepBtn")?.addEventListener("click", () => {
  const picked = selectedBulkItems();
  if (!picked.length) {
    toast("판매 준비함에 담을 상품을 선택해주세요.");
    return;
  }
  let added = 0;
  for (const item of picked) {
    const p = item.product || {};
    if (!p.name || p.wholesalePrice === null) continue;
    try {
      const product = normalizeImportedProduct({
        name: p.name,
        sourceId: item.sourceId || "external",
        sourceName: item.sourceName || "외부 URL",
        categoryId: "other",
        wholesalePrice: p.wholesalePrice,
        shippingFee: p.shippingFee,
        minOrder: p.minOrder || 1,
        fulfillment: "consignment",
        sku: p.sku || "BULK-" + Math.random().toString(36).slice(2, 8),
        url: item.url,
        imageUrl: p.imageUrl,
        description: p.description,
        dataKind: "manual",
      });
      state.imported = [
        product,
        ...state.imported.filter((x) => x.id !== product.id),
      ].slice(0, MAX_PRODUCTS);
      state.selected.set(product.id, product);
      added += 1;
    } catch {
      /* skip invalid */
    }
  }
  persist();
  renderBadges();
  toast(`${added}개 상품을 판매 준비함에 일괄 담았어요.`);
});

$("oneStopBulkExportWingBtn")?.addEventListener("click", () => {
  const picked = selectedBulkItems();
  if (!picked.length) {
    toast("내보낼 상품을 선택해주세요.");
    return;
  }
  const csv = buildWingBulkCsv(
    picked.map((item) => ({
      name: item.seo?.seoProductName || item.product?.name,
      displayCategoryCode: item.product?.displayCategoryCode || "",
      salePrice: item.margin?.salePrice,
      wholesalePrice: item.product?.wholesalePrice,
      shippingFee: item.product?.effectiveShipping ?? 3000,
      imageUrl: item.product?.imageUrl || "",
      detailHtml: item.detailHtml || item.product?.description || "",
      searchTags: item.seo?.searchTags || [],
      sku: item.product?.sku || "",
      url: item.url,
      options: item.product?.options || [],
    })),
  );
  downloadCsvFile(`coupang-wing-bulk-${Date.now()}.csv`, csv);
  toast(`${picked.length}개 상품을 쿠팡 WING 엑셀(CSV)로 내보냈어요.`);
});

$("oneStopBulkMonitorBtn")?.addEventListener("click", () => {
  const picked = selectedBulkItems();
  if (!picked.length) {
    toast("모니터링에 등록할 상품을 선택해주세요.");
    return;
  }
  for (const item of picked) {
    const entry = {
      id: item.product?.sku || item.url,
      name: item.product?.name || item.url,
      url: item.url,
      wholesalePrice: item.product?.wholesalePrice ?? null,
      shippingFee: item.product?.effectiveShipping ?? 3000,
      salePrice: item.margin?.salePrice ?? null,
      coupangFeeRate: item.settings?.coupangFeeRate ?? DEFAULT_COUPANG_FEE_RATE,
      status: "unknown",
      alerts: [],
      checkedAt: null,
    };
    monitoredItems = [
      entry,
      ...monitoredItems.filter((it) => it.url !== entry.url),
    ];
  }
  saveMonitoredItems(monitoredItems);
  toast(`${picked.length}개 상품을 가격·품절 모니터링에 등록했어요.`);
});

// 4) 가격·품절 모니터링 대시보드
function renderMonitorList() {
  const listEl = $("monitorList");
  if (!listEl) return;
  if (!monitoredItems.length) {
    listEl.innerHTML = `<div class="onestop-card" style="text-align:center;color:var(--muted);">모니터링 중인 상품이 없습니다. <strong>URL 원스톱</strong>에서 등록하거나 <strong>판매 준비함 상품 불러오기</strong>를 눌러보세요.</div>`;
    $("monitorSummary").hidden = true;
    return;
  }
  const statusMeta = {
    ok: { label: "정상", cls: "good" },
    out_of_stock: { label: "품절 감지", cls: "bad" },
    price_up: { label: "공급가 인상", cls: "warn" },
    margin_danger: { label: "역마진 위험", cls: "bad" },
    unknown: { label: "미점검/확인필요", cls: "" },
  };
  listEl.innerHTML = monitoredItems
    .map((item, idx) => {
      const meta = statusMeta[item.status] || statusMeta.unknown;
      const alerts = Array.isArray(item.alerts) ? item.alerts : [];
      return `
      <div class="monitor-item">
        <div class="monitor-item-main">
          <div class="monitor-item-title">
            <span class="onestop-badge ${meta.cls}">${meta.label}</span>
            <span>${esc(item.name)}</span>
          </div>
          <div class="monitor-item-meta">
            <span>기준 공급가: <strong>${money(item.wholesalePrice)}</strong></span>
            ${item.currentWholesale !== undefined && item.currentWholesale !== null ? `<span>현재 공급가: <strong>${money(item.currentWholesale)}</strong></span>` : ""}
            <span>쿠팡 판매가: <strong>${money(item.salePrice)}</strong></span>
            ${item.currentNetProfit !== undefined && item.currentNetProfit !== null ? `<span>현재 순마진: <strong>${money(item.currentNetProfit)}</strong></span>` : ""}
          </div>
          ${alerts.length ? `<ul class="monitor-item-alerts">${alerts.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""}
        </div>
        <div>
          <button type="button" class="button button-quiet button-sm" data-monitor-remove="${idx}">삭제</button>
        </div>
      </div>`;
    })
    .join("");
}

$("monitorList")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-monitor-remove]");
  if (!btn) return;
  monitoredItems.splice(Number(btn.dataset.monitorRemove), 1);
  saveMonitoredItems(monitoredItems);
  renderMonitorList();
});

$("monitorImportPrepBtn")?.addEventListener("click", () => {
  const candidates = state.imported.filter((p) => p.url);
  if (!candidates.length) {
    toast("URL이 있는 판매 준비 상품이 없습니다.");
    return;
  }
  for (const p of candidates) {
    const est = estimateProduct(p);
    const entry = {
      id: p.id,
      name: p.name,
      url: p.url,
      wholesalePrice: p.wholesalePrice,
      shippingFee: p.shippingFee ?? 3000,
      salePrice: est?.salePrice ?? null,
      coupangFeeRate: DEFAULT_COUPANG_FEE_RATE,
      status: "unknown",
      alerts: [],
      checkedAt: null,
    };
    monitoredItems = [
      entry,
      ...monitoredItems.filter((it) => it.url !== entry.url),
    ];
  }
  saveMonitoredItems(monitoredItems);
  renderMonitorList();
  toast(`판매 준비 상품 ${candidates.length}건을 모니터링에 불러왔어요.`);
});

$("monitorRunAllBtn")?.addEventListener("click", async () => {
  if (!monitoredItems.length) {
    toast("점검할 상품이 없습니다.");
    return;
  }
  const btn = $("monitorRunAllBtn");
  btn.disabled = true;
  const prev = btn.innerHTML;
  btn.textContent = "공급사 상태 점검 중...";
  try {
    const res = await fetch("/api/monitor/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: monitoredItems }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "모니터링 점검 실패");
    const byUrl = new Map((data.results || []).map((r) => [r.url, r]));
    monitoredItems = monitoredItems.map((it) => {
      const updated = byUrl.get(it.url);
      return updated ? { ...it, ...updated } : it;
    });
    saveMonitoredItems(monitoredItems);
    const s = data.summary || {};
    $("monitorSummary").hidden = false;
    $("monitorSummary").innerHTML = `
      <span class="onestop-summary-chip">전체 ${s.total || 0}건</span>
      <span class="onestop-summary-chip good">정상 ${s.ok || 0}건</span>
      <span class="onestop-summary-chip bad">품절 ${s.outOfStock || 0}건</span>
      <span class="onestop-summary-chip warn">가격 인상 ${s.priceUp || 0}건</span>
      <span class="onestop-summary-chip bad">역마진 위험 ${s.marginDanger || 0}건</span>
    `;
    renderMonitorList();
    toast("전체 상품 가격·품절 점검을 완료했어요.");
  } catch (err) {
    toast(err.message || "점검 중 오류가 발생했습니다.");
  } finally {
    btn.disabled = false;
    btn.innerHTML = prev;
  }
});

renderSources();
renderBadges();
setView(state.view, true);
loadRegisterQueue({ silent: true });
loadMeta().then(() => {
  if (state.mode === "live" && state.view === "discover") {
    if (!state.query) {
      state.query = DEFAULT_QUERY;
      $("searchInput").value = DEFAULT_QUERY;
      syncUrl();
    }
    searchLive();
  }
});
