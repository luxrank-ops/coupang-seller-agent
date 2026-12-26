import { SourcingError } from "./sourcing.js";
import { safeExternalUrl } from "../public/lib/products.js";

/**
 * 도매의신(domesin.com) 판매회원 Open API v13 어댑터.
 *
 * - 인증: POST application/x-www-form-urlencoded, api_key(Worker secret DOMESIN_API_KEY) + m_id(hakdory75)
 * - 읽기 전용 엔드포인트: https://data.domesin.com/API/v13/
 *     item_list.php(신규상품), item_last_month_hit.php(월간인기상품), item_info.php(단품 상세)
 * - item_list.php 에는 키워드(kw) 검색 파라미터가 없다. 그래서 최근 신규 상품(어제+오늘, 최대 500건)과
 *   월간 인기 상품(500건)을 한 번 받아 약 12분간 메모리 캐시에 두고, 상품명·브랜드·제조사·키워드·
 *   카테고리·상품코드에서 직접 키워드 필터링한다(과호출 차단 에러코드 20 회피).
 *   최근 상품 창을 14일로 넓히면 item_list.php 응답이 12~13초까지 느려져(실측 2026-12-23) 2일 창으로 좁혔다.
 * - 재고 수량·최소주문수량(MOQ)은 API가 제공하지 않으므로 null(미제공)로 둔다. 임의 숫자를 채우지 않는다.
 * - 응답 코드: 0000 성공 / 0010·0017·0300 키 오류 / 0011·0200 권한 없음 / 0015 없는 상품코드 / 20 요청과다
 */

export const DOMESIN_ENDPOINT = "https://data.domesin.com/API/v13/";
export const DOMESIN_DEFAULT_MEMBER_ID = "hakdory75";
// item_list.php start_date 는 domesinDay(-DOMESIN_RECENT_DAYS) = 어제 00:00(KST).
// 어제+오늘(2일 창)은 실측 약 452건·0.4~6초, 3일 이상(1,600건↑)은 12~13초로 느려졌다.
export const DOMESIN_RECENT_DAYS = 1;
export const DOMESIN_RECENT_LIMIT = 500;
export const DOMESIN_MONTHLY_LIMIT = 500;
export const DOMESIN_MONTHLY_PAGE_SIZE = 100; // item_last_month_hit.php 실측 상한(rows=500 요청해도 100건만 반환)
export const DOMESIN_CACHE_TTL_MS = 12 * 60 * 1000;
export const DOMESIN_RANK_SCOPE = "도매의신 월간인기";

const REQUEST_TIMEOUT_MS = 15000;
const PARTIAL_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_BODY = 4_000_000;
const UA = "CoupangSellerAgent/2.0 (+https://coupang-seller-agent.luxrank.workers.dev)";

const UPSTREAM_HEADERS = {
  Accept: "application/json,text/plain;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9",
  "User-Agent": UA,
};

const DELIVERY_TYPE_LABELS = {
  "0": "기본배송",
  "1": "무료배송",
  "2": "착불배송",
  "3": "수량별배송",
};

const STATUS_LABELS = {
  "0": "판매중",
  "1": "품절",
  "2": "단종",
};

/* ── 메모리 캐시(Worker 아이솔레이트 로컬, 약 12분) ───────────────────── */

const memo = {
  pool: { key: null, builtAt: 0, value: null, pending: null },
  monthly: { key: null, builtAt: 0, value: null, pending: null },
};

/** 단위 테스트에서 캐시를 비울 때 쓴다. */
export function resetDomesinCache() {
  memo.pool = { key: null, builtAt: 0, value: null, pending: null };
  memo.monthly = { key: null, builtAt: 0, value: null, pending: null };
}

function freshCache(slot, key) {
  if (slot.key !== key || !slot.value) return null;
  const ttl = slot.value.partial ? PARTIAL_CACHE_TTL_MS : DOMESIN_CACHE_TTL_MS;
  return Date.now() - slot.builtAt < ttl ? slot.value : null;
}

/* ── 기본 도구 ─────────────────────────────────────────────────────────── */

const text = (value) => (typeof value === "string" ? value.trim() : value === null || value === undefined ? "" : String(value).trim());

const num = (value) => {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const cleaned = raw.replace(/[^\d.-]/g, "");
  // "문의"처럼 숫자가 없는 값은 0원이 아니라 '모름'(null)이다.
  if (!/\d/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
};

function bounded(value, fallback, min, max) {
  if (value === null || value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(String(value))) throw new SourcingError(`숫자 범위는 ${min}~${max}입니다.`, 400);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new SourcingError(`숫자 범위는 ${min}~${max}입니다.`, 400);
  return parsed;
}

/** 서버 오류 메시지에 업스트림 키·주소가 새지 않도록 지운다. */
function sanitize(message) {
  return String(message || "")
    .replace(/api_key=[^&\s"']+/gi, "api_key=[redacted]")
    .replace(/https?:\/\/[^\s"']+/g, "[upstream]")
    .slice(0, 160);
}

/** KST 기준 날짜 문자열(YYYY-MM-DD). */
export function domesinDay(offsetDays = 0) {
  return new Date(Date.now() + 9 * 3600 * 1000 + offsetDays * 86400 * 1000)
    .toISOString()
    .slice(0, 10);
}

function memberId(env) {
  return text(env?.DOMESIN_MEMBER_ID) || DOMESIN_DEFAULT_MEMBER_ID;
}

function httpsUrl(value) {
  let url = String(value || "").trim();
  if (url.startsWith("//")) url = "https:" + url;
  if (url.startsWith("http://")) url = "https://" + url.slice(7);
  return safeExternalUrl(url);
}

/** 도매의신 상품 원문 주소(2026-12-23 실측: HTTP 200, 상품명 표시 확인). */
export function domesinItemUrl(icode) {
  return "https://www.domesin.com/shop.html?p=view.html&icode=" + encodeURIComponent(String(icode || ""));
}

export function isValidIcode(icode) {
  return /^[A-Za-z0-9]{3,20}$/.test(String(icode || ""));
}

/* ── API 호출 ──────────────────────────────────────────────────────────── */

async function postDomesin(env, file, form, fetcher) {
  if (!env?.DOMESIN_API_KEY)
    throw new SourcingError("도매의신 API 키가 서버에 설정되지 않았습니다.", 503);
  const endpoint = DOMESIN_ENDPOINT + file;
  const body = new URLSearchParams({
    api_key: env.DOMESIN_API_KEY,
    m_id: memberId(env),
    ...form,
  }).toString();

  let response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        ...UPSTREAM_HEADERS,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (error) {
    const errorName = sanitize(error?.name || "Error");
    const errorMessage = sanitize(error?.message || String(error));
    throw new SourcingError(
      "도매의신 API에 연결하지 못했습니다. 잠시 후 다시 시도해주세요.",
      502,
      { upstream: [{ endpoint, status: null, errorName, errorMessage }] },
    );
  }

  let raw = "";
  try {
    raw = (await response.text()).slice(0, MAX_BODY);
  } catch (error) {
    throw new SourcingError("도매의신 응답을 읽지 못했습니다. 잠시 후 다시 시도해주세요.", 502, {
      upstream: [{ endpoint, status: response.status, errorName: "BodyError", errorMessage: sanitize(error?.message || String(error)) }],
    });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new SourcingError("도매의신 응답이 JSON 형식이 아닙니다.", 502, {
      upstream: [{ endpoint, status: response.status, errorName: "ParseError", errorMessage: "JSON 아님" }],
    });
  }

  if (!response.ok) {
    throw new SourcingError(`도매의신 API HTTP ${response.status} 오류가 발생했습니다.`, 502, {
      upstream: [{ endpoint, status: response.status, errorName: "HTTPError", errorMessage: `HTTP ${response.status}` }],
    });
  }

  const code = text(data?.code);
  if (code !== "0000") {
    const upstream = [{
      endpoint,
      status: response.status,
      errorName: "ApiError",
      errorMessage: sanitize(`도매의신 오류 ${code}: ${data?.message || ""}`),
    }];
    if (code === "0015")
      throw new SourcingError("도매의신에 해당 상품코드가 없습니다.", 404, { upstream });
    if (code === "20")
      throw new SourcingError(
        "도매의신 API 요청이 많아 잠시 제한되었습니다. 잠시 후 다시 시도해주세요.",
        503,
        { upstream },
      );
    if (code === "0010" || code === "0017" || code === "0300")
      throw new SourcingError("도매의신 API 키 인증에 실패했습니다. 서버 설정을 확인해주세요.", 503, { upstream });
    if (code === "0011" || code === "0200")
      throw new SourcingError("도매의신 판매회원 API 권한이 없습니다.", 403, { upstream });
    throw new SourcingError(
      `도매의신 API 오류(${code || "?"}): ${sanitize(data?.message || "알 수 없는 오류")}`,
      502,
      { upstream },
    );
  }
  return data;
}

/* ── 필드 정규화 ───────────────────────────────────────────────────────── */

/**
 * 배송비 규칙(도매의신 API 문서).
 * delivery_type: 0 기본배송(선결제) / 1 무료배송(0원) / 2 착불배송 / 3 수량별배송(묶음배송수량 delivery_qty)
 */
function deliveryFields(item) {
  const type = text(item?.delivery_type) || "0";
  const amount = num(item?.delivery_amount);
  const bundleRaw = num(item?.delivery_qty);
  const free = type === "1";
  const collect = type === "2";
  let fee;
  if (free) fee = 0;
  else if (collect) fee = amount !== null && amount > 0 ? Math.round(amount) : null;
  else fee = amount !== null && amount >= 0 ? Math.round(amount) : null;
  return {
    type,
    typeLabel: DELIVERY_TYPE_LABELS[type] || `배송구분 ${type}`,
    amount: amount !== null && amount >= 0 ? Math.round(amount) : null,
    fee,
    pay: free ? "무료배송" : collect ? "착불" : "선결제",
    bundleQty:
      type === "3" && bundleRaw !== null && bundleRaw > 0 ? Math.round(bundleRaw) : null,
  };
}

/**
 * select_option 문자열을 옵션 목록으로 바꾼다.
 * 형식: `[옵션명]` 또는 `[옵션명1=옵션명2]` 다음 줄부터
 *       `옵션값1=옵션값2=가격=준수가=기본가=품절상태`
 * (1차 옵션만 있으면 옵션값2가 빈 값으로 온다: `투명(KD901)==180=0=0=0`)
 * 재고 수량·옵션코드는 API가 제공하지 않는다. 품절상태 1은 "(품절)"로 표시한다.
 */
export function parseDomesinOptions(selectOption) {
  const lines = String(selectOption || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  const header = /^\[(.+)\]$/.exec(lines[0]);
  if (!header) return [];
  const names = header[1].split("=").map((name) => name.trim()).filter(Boolean);
  if (!names.length) return [];
  const multi = names.length > 1;
  const values = [];
  for (const line of lines.slice(1)) {
    const parts = line.split("=");
    if (parts.length < 6) continue;
    const v1 = parts[0].trim();
    const v2 = multi ? parts[1].trim() : "";
    if (!v1 && !v2) continue;
    const price = num(parts[2]);
    const soldOut = parts[5].trim() === "1";
    const combo = multi ? [v1, v2].filter(Boolean).join(" / ") : v1;
    values.push(
      combo +
        (price !== null ? " " + Math.round(price).toLocaleString("ko-KR") + "원" : "") +
        (soldOut ? " (품절)" : ""),
    );
  }
  if (!values.length) return [];
  const capped = values.slice(0, 100);
  if (values.length > capped.length) capped.push(`외 ${values.length - capped.length}개`);
  return [{ name: names.join(" / "), values: capped }];
}

function productTags(item, delivery) {
  const tags = [];
  if (delivery.type === "1") tags.push("무료배송");
  if (delivery.type === "2") tags.push("착불");
  if (delivery.type === "3")
    tags.push(delivery.bundleQty ? `수량별배송(${delivery.bundleQty}개 묶음)` : "수량별배송");
  if (text(item?.is_overseas) === "1") tags.push("해외직구");
  if (text(item?.tax) === "1") tags.push("면세");
  if (text(item?.islimit) === "1") tags.push("가격준수");
  if (text(item?.adult) === "1") tags.push("성인전용");
  if (text(item?.isreturn) === "0") tags.push("반품불가");
  return tags;
}

function categoryPathOf(item) {
  const source =
    text(item?.pa_auction) || text(item?.pa_gmarket) || text(item?.pa) || "";
  return source
    .split(">")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** 목록·상세 공통 정규화. 저장 상품(isStoredProduct) 형식에 맞춘다. */
export function normalizeDomesinItem(item) {
  const icode = text(item?.icode);
  if (!isValidIcode(icode)) return null;
  const name = text(item?.iname);
  if (!name) return null;
  const status = text(item?.status) || "0";
  const priceRaw = num(item?.price);
  const delivery = deliveryFields(item);
  const images = Array.isArray(item?.img)
    ? item.img.map(httpsUrl).filter(Boolean)
    : item?.img
      ? [httpsUrl(item.img)].filter(Boolean)
      : [];
  const brand = text(item?.brand);
  const maker = text(item?.maker);
  const path = categoryPathOf(item);
  const tags = productTags(item, delivery);
  if (status === "0") tags.unshift("도매의신 판매중");
  else if (status === "1") tags.unshift("도매의신 품절");
  else if (status === "2") tags.unshift("도매의신 단종");
  const keywords = text(item?.keyword)
    .split(",")
    .map((word) => word.trim())
    .filter(Boolean)
    .slice(0, 20);
  return {
    id: "live-domesin-" + icode,
    name: name.slice(0, 160),
    sourceId: "domesin",
    sourceName: "도매의신",
    categoryId: "other",
    wholesalePrice: priceRaw !== null && priceRaw >= 0 ? Math.round(priceRaw) : null,
    shippingFee: delivery.fee,
    // 도매의신 API는 최소주문수량(MOQ)을 제공하지 않는다 → 임의로 1을 넣지 않고 미확인(null).
    minOrder: null,
    fulfillment: "consignment",
    sku: icode,
    url: domesinItemUrl(icode),
    imageUrl: images[0] || "",
    art: "box",
    tags,
    seller: maker || brand || "",
    description:
      `도매의신 상품 ${icode}` +
      (brand ? ` · 브랜드 ${brand}` : "") +
      (maker ? ` · 제조사 ${maker}` : "") +
      (path.length ? ` · ${path.slice(-2).join(">")}` : "") +
      `. 배송구분은 ${delivery.typeLabel}` +
      (delivery.bundleQty ? `(${delivery.bundleQty}개 묶음, 배송비 ${delivery.fee === null ? "확인 필요" : delivery.fee.toLocaleString("ko-KR") + "원"})` : "") +
      "입니다. 재고 수량·최소주문수량은 도매의신 API가 제공하지 않아 미제공이며, 최종 조건은 상품 상세에서 확인하세요.",
    // 재고 수량 미제공(임의 숫자 금지) — 판매상태(0 판매중)만 판매중 여부로 옮긴다.
    stock: null,
    inStock: status === "0",
    status,
    dataKind: "live",
    capturedAt: new Date().toISOString(),
    brand,
    maker,
    deliveryType: delivery.type,
    deliveryTypeLabel: delivery.typeLabel,
    bundleQty: delivery.bundleQty,
    keywords,
  };
}

function searchIndex(item) {
  return [
    item?.iname,
    item?.iname_del,
    item?.brand,
    item?.maker,
    item?.model,
    item?.keyword,
    item?.icode,
    item?.cid,
    item?.vender_code,
    item?.pa,
    item?.pa_auction,
    item?.pa_gmarket,
    item?.pa_11st,
    item?.pa_interpark,
    item?.pa_storefarm,
    item?.pa_toss,
    item?.pa_lotteon,
  ]
    .filter(Boolean)
    .join(" ")
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR");
}

function tokensOf(query) {
  return text(query)
    .slice(0, 100)
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
}

/* ── 상품 풀 수집(캐시) ────────────────────────────────────────────────── */

/**
 * 최근 2일(어제 00:00~오늘) 신규상품 중 최근 500건.
 * item_list.php 는 등록일 오름차순이라 500건을 넘으면 마지막 페이지부터 받아 최신을 채운다.
 * (2일 창은 실측 452건·약 0.4~6초로 빠르고, 14일 창은 12~13초로 느렸다.)
 */
async function fetchRecentDomesin(env, fetcher) {
  const startDate = domesinDay(-DOMESIN_RECENT_DAYS);
  const endDate = domesinDay(0);
  const head = await postDomesin(
    env,
    "item_list.php",
    { page: "1", start_date: startDate, end_date: endDate, rows: "1" },
    fetcher,
  );
  const total = num(head?.total_count) || 0;
  if (total <= 0) return { items: [], total: 0 };
  const pageSize = DOMESIN_RECENT_LIMIT;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  // 마지막 페이지(최신)와 직전 페이지를 병렬로 받아 최신 500건 범위를 채운다(왕복 1회 절약).
  const fetchPage = (page) =>
    postDomesin(
      env,
      "item_list.php",
      { page: String(page), start_date: startDate, end_date: endDate, rows: String(pageSize) },
      fetcher,
    );
  const [lastResult, prevResult] = await Promise.allSettled([
    fetchPage(lastPage),
    lastPage > 1 ? fetchPage(lastPage - 1) : Promise.resolve(null),
  ]);
  if (lastResult.status === "rejected") throw lastResult.reason;
  const lastItems = Array.isArray(lastResult.value?.items) ? lastResult.value.items : [];
  const prevItems =
    prevResult.status === "fulfilled" && Array.isArray(prevResult.value?.items)
      ? prevResult.value.items
      : [];
  const items =
    prevItems.length && lastItems.length < pageSize
      ? [...prevItems, ...lastItems].slice(-pageSize)
      : lastItems.slice(-pageSize);
  return { items, total, startDate, endDate };
}

/** 월간인기상품(페이지당 100건 상한 → 500건은 5페이지 병렬 조회). */
async function fetchMonthlyDomesin(env, fetcher, limit = DOMESIN_MONTHLY_LIMIT) {
  const capped = Math.min(Math.max(1, Number(limit) || DOMESIN_MONTHLY_LIMIT), DOMESIN_MONTHLY_LIMIT);
  const pages = Math.max(1, Math.ceil(capped / DOMESIN_MONTHLY_PAGE_SIZE));
  const settled = await Promise.allSettled(
    Array.from({ length: pages }, (_, index) =>
      postDomesin(
        env,
        "item_last_month_hit.php",
        { page: String(index + 1), rows: String(DOMESIN_MONTHLY_PAGE_SIZE) },
        fetcher,
      ),
    ),
  );
  const items = [];
  let total = null;
  let lastError = null;
  for (const result of settled) {
    if (result.status === "fulfilled") {
      const value = result.value;
      if (total === null && num(value?.total_count) !== null) total = num(value.total_count);
      if (Array.isArray(value?.items)) items.push(...value.items);
    } else {
      lastError = result.reason;
    }
  }
  if (!items.length && lastError) throw lastError;
  return { items: items.slice(0, capped), total };
}

async function buildDomesinPool(env, fetcher) {
  const [recentResult, monthlyResult] = await Promise.allSettled([
    fetchRecentDomesin(env, fetcher),
    fetchMonthlyDomesin(env, fetcher, DOMESIN_MONTHLY_LIMIT),
  ]);
  const recent = recentResult.status === "fulfilled" ? recentResult.value : null;
  const monthly = monthlyResult.status === "fulfilled" ? monthlyResult.value : null;
  if (!recent && !monthly) {
    // 둘 다 실패하면 더 설명적인 오류(키 미설정 503 등)를 그대로 올린다.
    throw recentResult.reason?.status ? recentResult.reason : monthlyResult.reason;
  }

  const entries = [];
  const seen = new Set();
  let excluded = 0;
  const add = (item, hitRank) => {
    const product = normalizeDomesinItem(item);
    if (!product) return;
    if (!product.inStock) {
      excluded += 1;
      return;
    }
    if (seen.has(product.id)) return;
    seen.add(product.id);
    entries.push({
      product,
      search: searchIndex(item),
      nameSearch: product.name.normalize("NFKC").toLocaleLowerCase("ko-KR"),
      keywordSearch: text(item?.keyword).normalize("NFKC").toLocaleLowerCase("ko-KR"),
      hitRank: hitRank ?? null,
      regTime: text(item?.reg_datetime),
    });
  };
  (monthly?.items || []).forEach((item, index) => {
    const rank = num(item?.rank);
    add(item, rank !== null && rank > 0 ? Math.round(rank) : index + 1);
  });
  (recent?.items || []).forEach((item) => add(item, null));

  return {
    entries,
    recentCount: recent?.items?.length || 0,
    monthlyCount: monthly?.items?.length || 0,
    recentTotal: recent?.total ?? null,
    monthlyTotal: monthly?.total ?? null,
    excluded,
    recentError: recentResult.status === "rejected" ? sanitize(recentResult.reason?.message || "") : null,
    monthlyError: monthlyResult.status === "rejected" ? sanitize(monthlyResult.reason?.message || "") : null,
    partial: recentResult.status === "rejected" || monthlyResult.status === "rejected",
    builtAt: new Date().toISOString(),
  };
}

async function getDomesinPool(env, fetcher) {
  const key = memberId(env) + "|" + domesinDay(0);
  const cached = freshCache(memo.pool, key);
  if (cached) return { ...cached, cached: true };
  if (memo.pool.key === key && memo.pool.pending) {
    const value = await memo.pool.pending;
    return { ...value, cached: false };
  }
  // 아이솔레이트 메모리 캐시가 비어도 같은 콜로의 다른 아이솔레이트가 받아 둔 풀을 재사용한다(업스트림 호출 절감).
  const edgeCache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const edgeKey = new URL("https://coupang-seller-agent.luxrank.workers.dev/_internal/domesin-pool");
  edgeKey.searchParams.set("v", "1");
  edgeKey.searchParams.set("member", memberId(env));
  edgeKey.searchParams.set("day", domesinDay(0));
  const edgeRequest = edgeCache ? new Request(edgeKey.toString()) : null;
  if (edgeCache) {
    try {
      const hit = await edgeCache.match(edgeRequest);
      if (hit) {
        const value = await hit.json();
        if (Array.isArray(value?.entries)) {
          memo.pool.key = key;
          memo.pool.builtAt = Date.parse(value.builtAt) || Date.now();
          memo.pool.value = value;
          return { ...value, cached: true };
        }
      }
    } catch {
      /* 엣지 캐시 읽기 실패는 새로 받아오기로 처리한다. */
    }
  }
  memo.pool.key = key;
  const pending = buildDomesinPool(env, fetcher);
  memo.pool.pending = pending;
  try {
    const value = await pending;
    memo.pool.builtAt = Date.now();
    memo.pool.value = value;
    if (edgeCache) {
      try {
        const ttl = value.partial ? PARTIAL_CACHE_TTL_MS / 1000 : DOMESIN_CACHE_TTL_MS / 1000;
        await edgeCache.put(
          edgeRequest,
          new Response(JSON.stringify(value), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": `public, max-age=${ttl}`,
            },
          }),
        );
      } catch {
        /* 엣지 캐시 저장 실패는 조회 결과에 영향을 주지 않는다. */
      }
    }
    return { ...value, cached: false };
  } catch (error) {
    memo.pool.key = null;
    memo.pool.value = null;
    throw error;
  } finally {
    memo.pool.pending = null;
  }
}

/* ── 공개 API ──────────────────────────────────────────────────────────── */

function priceBound(value) {
  const raw = text(value);
  if (!raw) return null;
  const parsed = num(raw);
  if (parsed === null || parsed < 0) throw new SourcingError("가격 범위는 0 이상의 숫자여야 합니다.", 400);
  return Math.round(parsed);
}

/**
 * 도매의신 실시간 검색(키워드 필터 기반).
 * API에 검색 파라미터가 없어 캐시된 풀(최근 14일 최신 500건 + 월간 인기 500건)을 필터링한다.
 */
export async function searchDomesin(env, params, fetcher = fetch) {
  if (!env?.DOMESIN_API_KEY)
    throw new SourcingError("도매의신 API 키가 서버에 설정되지 않았습니다.", 503);
  const page = bounded(params.get("page"), 1, 1, 500);
  const pageSize = bounded(params.get("pageSize"), 40, 1, 120);
  const query = text(params.get("q")).slice(0, 100);
  const tokens = tokensOf(query);
  const minPrice = priceBound(params.get("minPrice"));
  const maxPrice = priceBound(params.get("maxPrice"));
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice)
    throw new SourcingError("최소 가격은 최대 가격 이하여야 합니다.", 400);
  const freeShipping = params.get("freeShipping") === "true";
  const singleOrder = params.get("singleOrder") === "true";
  const sort = text(params.get("sort"));

  const pool = await getDomesinPool(env, fetcher);

  const filtered = pool.entries.filter((entry) => {
    if (tokens.length && !tokens.every((token) => entry.search.includes(token))) return false;
    const price = entry.product.wholesalePrice;
    if (minPrice !== null && (price === null || price < minPrice)) return false;
    if (maxPrice !== null && (price === null || price > maxPrice)) return false;
    if (freeShipping && entry.product.shippingFee !== 0) return false;
    // singleOrder: 도매의신은 MOQ를 제공하지 않아 임의로 거르지 않는다(아래 coverage.singleOrderApplied=false).
    return true;
  });

  const scored = filtered.map((entry) => {
    let score = 0;
    for (const token of tokens) {
      if (entry.nameSearch.includes(token)) score += 3;
      else if (entry.keywordSearch.includes(token)) score += 2;
      else if (entry.search.includes(token)) score += 1;
    }
    return { entry, score };
  });
  scored.sort((a, b) => {
    if (sort === "priceAsc" || sort === "price-asc") {
      const diff = (a.entry.product.wholesalePrice ?? Infinity) - (b.entry.product.wholesalePrice ?? Infinity);
      if (diff) return diff;
    } else if (sort === "priceDesc" || sort === "price-desc") {
      const diff = (b.entry.product.wholesalePrice ?? -1) - (a.entry.product.wholesalePrice ?? -1);
      if (diff) return diff;
    }
    return (
      b.score - a.score ||
      (a.entry.hitRank ?? Number.MAX_SAFE_INTEGER) - (b.entry.hitRank ?? Number.MAX_SAFE_INTEGER) ||
      (b.entry.regTime || "").localeCompare(a.entry.regTime || "") ||
      a.entry.product.name.localeCompare(b.entry.product.name, "ko")
    );
  });

  const total = scored.length;
  const start = (page - 1) * pageSize;
  const capturedAt = new Date().toISOString();
  const products = scored
    .slice(start, start + pageSize)
    .map(({ entry }) => ({ ...entry.product, capturedAt }));

  const note =
    "도매의신 판매회원 Open API v13 결과입니다. 도매의신 API에는 키워드 검색 파라미터가 없어 " +
    `최근 2일(어제·오늘) 신규 상품 최신 ${pool.recentCount}건과 월간 인기 상품 ${pool.monthlyCount}건을 ` +
    "약 12분간 캐시해 두고 상품명·브랜드·제조사·키워드·카테고리·상품코드에서 필터링합니다. " +
    `품절·단종 ${pool.excluded}건은 제외했고, 재고 수량·최소주문수량(MOQ)은 API가 제공하지 않아 미제공으로 표시합니다` +
    (singleOrder ? ". ‘1개부터 주문’ 조건은 MOQ를 제공하지 않아 적용하지 않습니다" : "") +
    (pool.recentError ? ". 최근 신규 상품 목록 수집에 실패해 이번 응답은 월간 인기 상품만으로 필터링했습니다" : "") +
    (pool.monthlyError ? ". 월간 인기 상품 수집에 실패해 이번 응답은 최근 신규 상품만으로 필터링했습니다" : "") +
    ".";

  return {
    ok: true,
    mode: "live",
    source: "domesin",
    sourceName: "도매의신",
    products,
    page,
    pageSize,
    total,
    hasMore: start + pageSize < total,
    note,
    coverage: {
      recentDays: DOMESIN_RECENT_DAYS + 1,
      recentItems: pool.recentCount,
      recentTotal: pool.recentTotal,
      monthlyItems: pool.monthlyCount,
      monthlyTotal: pool.monthlyTotal,
      excludedSoldOut: pool.excluded,
      poolSize: pool.entries.length,
      cached: Boolean(pool.cached),
      builtAt: pool.builtAt,
      singleOrderApplied: false,
      partial: Boolean(pool.partial),
      recentError: pool.recentError,
      monthlyError: pool.monthlyError,
    },
  };
}

/** 단품 상세(item_info.php). 재고·MOQ는 API가 제공하지 않아 null로 둔다. */
export async function getDomesinItem(env, icode, fetcher = fetch) {
  const code = text(icode);
  if (!isValidIcode(code))
    throw new SourcingError("도매의신 상품코드가 올바르지 않습니다.", 400);
  const data = await postDomesin(env, "item_info.php", { icode: code }, fetcher);
  const raw = Array.isArray(data?.items) ? data.items[0] : null;
  if (!raw) throw new SourcingError("도매의신에 해당 상품코드가 없습니다.", 404);

  const delivery = deliveryFields(raw);
  const status = text(raw.status) || "0";
  const path = categoryPathOf(raw);
  const images = Array.isArray(raw.img)
    ? raw.img.map(httpsUrl).filter(Boolean)
    : raw.img
      ? [httpsUrl(raw.img)].filter(Boolean)
      : [];
  const price = num(raw.price);
  const priceBasic = num(raw.price_basic);
  const priceConsumer = num(raw.price_consumer);
  const returnFee = num(raw.r_delivery_amount);
  const keywords = text(raw.keyword)
    .split(",")
    .map((word) => word.trim())
    .filter(Boolean)
    .slice(0, 20);

  return {
    ok: true,
    source: "domesin",
    sourceName: "도매의신",
    no: code,
    title: text(raw.iname),
    status: STATUS_LABELS[status] || status,
    statusCode: status,
    price: price !== null && price >= 0 ? Math.round(price) : null,
    priceBasic: priceBasic !== null && priceBasic >= 0 ? Math.round(priceBasic) : null,
    priceConsumer:
      priceConsumer !== null && priceConsumer >= 0 ? Math.round(priceConsumer) : null,
    tax: text(raw.tax) === "1" ? "면세" : "과세",
    priceLimit: text(raw.islimit) === "1" ? "가격준수" : "자율",
    inventory: null,
    moq: null,
    unit: null,
    inventoryNote: "재고 수량은 도매의신 API가 제공하지 않습니다(상품 페이지·옵션에서 확인하세요).",
    category: {
      name: path[path.length - 1] || "",
      code: text(raw.cid) || text(raw.pa),
      parents: path.slice(0, -1),
    },
    keywords,
    options: parseDomesinOptions(raw.select_option),
    delivery: {
      method: "택배",
      pay: delivery.pay,
      fee: delivery.fee,
      feeTable: "",
      type: delivery.type,
      typeLabel: delivery.typeLabel,
      bundleQty: delivery.bundleQty,
      sendAverage: "",
      fromOversea: text(raw.is_overseas) === "1",
      jejuExtra: null,
      islandExtra: null,
    },
    seller: { id: "", nick: "", company: "" },
    detail: {
      origin: text(raw.icountry),
      manufacturer: text(raw.maker),
      brand: text(raw.brand),
      model: text(raw.model),
      weight: "",
      size: "",
    },
    returnInfo: {
      address: "",
      fee: returnFee !== null && returnFee >= 0 ? Math.round(returnFee) : null,
      feeDouble: false,
      available: text(raw.isreturn) === "1",
    },
    image: images[0] || "",
    images,
    imageLicence: "",
    vendorCode: text(raw.vender_code),
    isOverseas: text(raw.is_overseas) === "1",
    adult: text(raw.adult) === "1",
    url: domesinItemUrl(code),
    capturedAt: new Date().toISOString(),
  };
}

/**
 * 월간인기상품(item_last_month_hit.php)을 급등 소싱처 ‘도매의신’용으로 돌려준다.
 * 실측 응답에는 문서와 달리 rank·hit_count·order_count가 없어, 반환 순서를 인기순위로 쓴다.
 */
export async function getDomesinTrending(env, options = {}, fetcher = fetch) {
  if (!env?.DOMESIN_API_KEY)
    throw new SourcingError("도매의신 API 키가 서버에 설정되지 않았습니다.", 503);
  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), DOMESIN_MONTHLY_LIMIT);
  const query = text(options.q).slice(0, 40);
  const tokens = tokensOf(query);
  const key = memberId(env) + "|" + domesinDay(0) + "|" + limit;

  let monthly = freshCache(memo.monthly, key);
  if (!monthly) {
    if (memo.monthly.key === key && memo.monthly.pending) {
      monthly = await memo.monthly.pending;
    } else {
      memo.monthly.key = key;
      const pending = fetchMonthlyDomesin(env, fetcher, limit);
      memo.monthly.pending = pending;
      try {
        monthly = await pending;
        memo.monthly.builtAt = Date.now();
        memo.monthly.value = monthly;
      } catch (error) {
        memo.monthly.key = null;
        memo.monthly.value = null;
        throw error;
      } finally {
        memo.monthly.pending = null;
      }
    }
  }

  const items = [];
  monthly.items.forEach((item, index) => {
    const product = normalizeDomesinItem(item);
    if (!product || !product.inStock) return;
    if (tokens.length && !tokens.every((token) => searchIndex(item).includes(token))) return;
    const rankRaw = num(item?.rank);
    const rank = rankRaw !== null && rankRaw > 0 ? Math.round(rankRaw) : index + 1;
    items.push({ ...product, rank, rankScope: DOMESIN_RANK_SCOPE });
  });

  return {
    ok: true,
    source: "domesin",
    sourceName: "도매의신",
    rankScope: DOMESIN_RANK_SCOPE,
    total: monthly.total ?? monthly.items.length,
    fetched: monthly.items.length,
    items,
  };
}

/** 통합 상태 점검용 — item_list.php에 1건 실조회해 정규화 샘플을 돌려준다. */
export async function probeDomesin(env, fetcher = fetch) {
  const endpoint = DOMESIN_ENDPOINT + "item_list.php";
  if (!env?.DOMESIN_API_KEY) return { configured: false, endpoints: [] };
  const started = Date.now();
  try {
    const data = await postDomesin(
      env,
      "item_list.php",
      { page: "1", start_date: domesinDay(-1), end_date: domesinDay(0), rows: "1" },
      fetcher,
    );
    const rawItems = Array.isArray(data?.items) ? data.items : [];
    const sample = rawItems.length ? normalizeDomesinItem(rawItems[0]) : null;
    return {
      configured: true,
      endpoints: [
        {
          endpoint,
          ok: true,
          status: 200,
          ms: Date.now() - started,
          error: null,
          items: rawItems.length,
          total: num(data?.total_count),
          sample: sample
            ? {
                id: sample.id,
                name: sample.name,
                wholesalePrice: sample.wholesalePrice,
                shippingFee: sample.shippingFee,
                minOrder: sample.minOrder,
                url: sample.url,
              }
            : null,
        },
      ],
    };
  } catch (error) {
    return {
      configured: true,
      endpoints: [
        {
          endpoint,
          ok: false,
          status: error?.status ?? null,
          ms: Date.now() - started,
          error: sanitize(error?.message || String(error)),
          items: 0,
          sample: null,
        },
      ],
    };
  }
}
