import { normalizeMoney, safeExternalUrl } from "../public/lib/products.js";

export class SourcingError extends Error {
  constructor(message, status = 502, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function boundedInteger(value, fallback, max) {
  if (value === null || value === undefined || value === "")
    return fallback;
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > max)
    throw new SourcingError(`숫자 범위는 1~${max}입니다.`, 400);
  return Number(value);
}

/**
 * 도매꾹 Open API 문서가 지정한 기본 엔드포인트는 www.domeggook.com 이다.
 * (openapi.domeggook.com > 상품리스트 4.1, Endpoint: https://www.domeggook.com/ssl/api/)
 * Cloudflare 엣지에서 apex 호스트가 막히는 경우가 있어 두 주소를 순서대로 시도한다.
 */
export const DOMEGGOOK_ENDPOINTS = [
  "https://www.domeggook.com/ssl/api/",
  "https://domeggook.com/ssl/api/",
];

/**
 * 같은 Open API 키·엔드포인트를 market 파라미터로 나눠 쓰는 두 판매처.
 * - dome  (도매꾹): price.dome · deli.dome · qty.domeMoq 기준 도매꾹 판매 조건
 * - supply(도매매): price.supply · deli.supply · qty.supplyUnit 기준 도매매(배송대행) 판매 조건
 * 응답 JSON 구조는 같고, 가격·배송비·MOQ 필드만 판매처에 맞는 쪽을 읽는다.
 */
export const MARKETS = {
  dome: {
    code: "dome",
    sourceId: "domeggook",
    sourceName: "도매꾹",
    label: "도매꾹",
    fulfillment: "wholesale",
    hosts: ["domeggook.com", "www.domeggook.com"],
    itemUrl: (no) => "https://domeggook.com/" + no,
  },
  supply: {
    code: "supply",
    sourceId: "domemae",
    sourceName: "도매매",
    label: "도매매",
    fulfillment: "consignment",
    hosts: ["domeme.domeggook.com"],
    itemUrl: (no) => "https://domeme.domeggook.com/s/" + no,
  },
};

const UA = "CoupangSellerAgent/2.0 (+https://coupang-seller-agent.luxrank.workers.dev)";
const UPSTREAM_HEADERS = {
  Accept: "application/json,text/plain;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9",
  "User-Agent": UA,
};
const MAX_BODY = 2_000_000;
const PAGE_SIZE = 40;

const num = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const parsed = Number(text.replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
};

const text = (value) => (typeof value === "string" ? value.trim() : "");
const flag = (value) => value === true || value === "true" || value === "y";

function marketMeta(market) {
  return MARKETS[market] || MARKETS.dome;
}

function httpsUrl(value) {
  let url = String(value || "").trim();
  if (url.startsWith("//")) url = "https:" + url;
  if (url.startsWith("http://")) url = "https://" + url.slice(7);
  return safeExternalUrl(url);
}

/**
 * 상세 API의 판매 단가는 고정가(숫자·"30200") 또는 수량별 차등할인 문자열
 * ("1+3800|20+3500|50+3300" = 1~19개 3,800원 / 20~49개 3,500원 …)로 온다.
 * 문자열을 그대로 숫자로 바꾸면 터무니없는 값이 되므로, 첫 구간(최소 수량)의
 * 단가를 기본 공급가로 쓰고 구간표는 tiers 로 따로 돌려준다.
 */
export function parseSalePrice(value) {
  if (value === null || value === undefined) return { price: null, tiers: [] };
  if (typeof value === "number")
    return { price: Number.isFinite(value) ? Math.round(value) : null, tiers: [] };
  const raw = String(value).trim();
  if (!raw) return { price: null, tiers: [] };
  if (raw.includes("+") || raw.includes("|")) {
    const tiers = raw
      .split("|")
      .map((part) => {
        const [qty, unitPrice] = part.split("+");
        const from = num(qty);
        const price = num(unitPrice);
        return from !== null && price !== null && from >= 1
          ? { from: Math.round(from), price: Math.round(price) }
          : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.from - b.from);
    return tiers.length ? { price: tiers[0].price, tiers } : { price: null, tiers: [] };
  }
  const price = num(raw);
  return { price: price !== null && price >= 0 ? Math.round(price) : null, tiers: [] };
}

/**
 * 상품 원문 URL. 응답의 url 필드를 우선 쓰되 판매처 호스트가 맞을 때만 채택한다.
 * (도매매 목록은 http://domeme.domeggook.com/s/{no} 로 주므로 https 로 올린다.)
 */
export function marketItemUrl(item, market = "dome") {
  const meta = marketMeta(market);
  const candidate = httpsUrl(item?.url);
  if (candidate) {
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (meta.hosts.includes(host)) return candidate;
    } catch {
      /* 해석할 수 없는 URL은 판매처 기본 주소로 대체한다. */
    }
  }
  return meta.itemUrl(String(item?.no ?? ""));
}

/** 서버 오류 메시지에 업스트림 URL(=API 키 포함)이 새지 않도록 지운다. */
function sanitize(message) {
  return String(message || "")
    .replace(/https?:\/\/[^\s"']+/g, "[upstream]")
    .replace(/aid=[^&\s"']+/g, "aid=[redacted]")
    .slice(0, 160);
}

export function buildDomeggookListQuery(params, pageSize = PAGE_SIZE, market = "dome") {
  const meta = marketMeta(market);
  const query = {
    ver: "4.1",
    mode: "getItemList",
    market: meta.code,
    om: "json",
    sz: String(pageSize),
    pg: String(boundedInteger(params.get("page"), 1, 500)),
  };
  const keyword = text(params.get("q")).slice(0, 100);
  const category = text(params.get("category"));
  if (keyword) query.kw = keyword;
  if (/^\d{2}(?:_\d{2}){4}$/.test(category)) query.ca = category;
  if (!keyword && !category && !text(params.get("seller")))
    throw new SourcingError("검색어를 1~100자로 입력해주세요.", 400);
  if (text(params.get("seller"))) query.id = text(params.get("seller")).slice(0, 40);
  // 검색어가 있으면 정확도순, 없으면 인기상품순(기본값)이다.
  // sort=popular(인기상품순 ha)·rank(도매꾹랭킹순 rd)를 주면 판매 실적이 반영된 순서를 그대로 쓴다.
  const sort = text(params.get("sort"));
  query.so = sort === "popular" ? "ha" : sort === "rank" ? "rd" : keyword ? "se" : "rd";
  const minPrice = text(params.get("minPrice"));
  const maxPrice = text(params.get("maxPrice"));
  if (minPrice) query.mnp = String(normalizeMoney(minPrice));
  if (maxPrice) query.mxp = String(normalizeMoney(maxPrice));
  // mnq/mxq는 범위 조건이다. 1개부터 주문 가능한 상품만 보려면 최소·최대를 모두 1로 준다.
  // (도매매는 이 조건을 도매매 최소구매수량 기준으로 거른다.)
  if (params.get("singleOrder") === "true") {
    query.mnq = "1";
    query.mxq = "1";
  }
  if (params.get("freeShipping") === "true") query.who = "S";
  return query;
}

export function buildDomemaeListQuery(params, pageSize = PAGE_SIZE) {
  return buildDomeggookListQuery(params, pageSize, "supply");
}

async function callDomeggook(env, query, fetcher, endpoint) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ ...query, aid: env.DOMEGGOOK_API_KEY }).toString();
  const started = Date.now();
  let response;
  try {
    response = await fetcher(url.toString(), {
      headers: UPSTREAM_HEADERS,
      signal: AbortSignal.timeout(12000),
      redirect: "follow",
    });
  } catch (error) {
    return {
      ok: false,
      endpoint,
      ms: Date.now() - started,
      errorName: sanitize(error?.name || "Error"),
      errorMessage: sanitize(error?.message || String(error)),
    };
  }
  let body = "";
  try {
    body = await response.text();
  } catch (error) {
    return {
      ok: false,
      endpoint,
      status: response.status,
      ms: Date.now() - started,
      errorName: "BodyError",
      errorMessage: sanitize(error?.message || String(error)),
    };
  }
  return {
    ok: response.ok,
    endpoint,
    status: response.status,
    ms: Date.now() - started,
    body: body.slice(0, MAX_BODY),
  };
}

function parseEnvelope(body, label = "도매꾹") {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return { error: `${label} 응답이 JSON 형식이 아닙니다.` };
  }
  if (data?.errors) {
    return {
      error:
        `${label} API가 요청을 거부했습니다: ` +
        sanitize(data.errors.dmessage || data.errors.message || data.errors.dcode),
      code: data.errors.dcode || data.errors.code,
    };
  }
  const root = data?.domeggook;
  if (!root) return { error: `${label} 응답 형식이 예상과 다릅니다.` };
  if (root.header && root.header.code && !root.header.numberOfItems) {
    return {
      error:
        `${label} API가 요청을 거부했습니다: ` +
        sanitize(root.header.dmessage || root.header.message),
      code: root.header.dcode || root.header.code,
    };
  }
  return { root };
}

export function normalizeDomeggookItem(item, market = "dome") {
  const meta = marketMeta(market);
  if (
    !item ||
    !/^\d{1,20}$/.test(String(item.no)) ||
    typeof item.title !== "string" ||
    !item.title.trim()
  )
    return null;
  const price = parseSalePrice(item.price).price;
  const who = text(item.deli?.who);
  const fee = num(item.deli?.fee);
  const moq = num(item.unitQty);
  const tags = [];
  if (who === "S") tags.push("무료배송");
  if (flag(item.comOnly)) tags.push("사업자전용");
  if (flag(item.adultOnly)) tags.push("성인전용");
  if (flag(item.deli?.fromOversea)) tags.push("해외직배송");
  if (who === "B") tags.push("착불");
  if (who === "C") tags.push("선결제·착불 선택");
  if (meta.code === "supply") tags.push("도매매 판매중");
  const seller = text(item.nick) || text(item.id);
  return {
    id: "live-" + meta.sourceId + "-" + item.no,
    name: item.title.trim().slice(0, 160),
    sourceId: meta.sourceId,
    sourceName: meta.sourceName,
    categoryId: "other",
    wholesalePrice: price !== null && price >= 0 ? price : null,
    // 목록 API의 배송비 부담 구분(S=무료)과 금액을 그대로 옮긴다. 도매매 목록은 도매매 배송 조건이다.
    shippingFee:
      who === "S" ? 0 : fee !== null && fee >= 0 ? Math.round(fee) : null,
    minOrder: moq !== null && moq >= 1 ? Math.round(moq) : null,
    fulfillment: meta.fulfillment,
    sku: String(item.no),
    url: marketItemUrl(item, market),
    imageUrl: httpsUrl(item.thumb),
    art: "box",
    tags,
    seller,
    description:
      `${meta.label} 상품 ` +
      item.no +
      (seller ? " · 판매자 " + seller : "") +
      ". 목록 API 값이며 재고·옵션별 공급가·최종 배송비는 상세 정보에서 확인하세요.",
    dataKind: "live",
    capturedAt: new Date().toISOString(),
  };
}

export function normalizeDomemaeItem(item) {
  return normalizeDomeggookItem(item, "supply");
}

function listNote(market) {
  return market === "supply"
    ? "도매매 Open API 4.1 목록 조회 결과입니다(market=supply). 도매매 판매 단가·최소구매수량·배송비를 돌려주며, 옵션별 공급가·재고·최종 조건은 상품 상세에서 확인해야 합니다."
    : "도매꾹 Open API 4.1 목록 조회 결과입니다. 목록 정보는 배송비 부담 구분과 금액까지 제공하지만, 옵션별 공급가·재고·MOQ는 상품 상세에서 최종 확인해야 합니다.";
}

async function searchMarket(env, params, fetcher, market) {
  const meta = marketMeta(market);
  if (!env.DOMEGGOOK_API_KEY)
    throw new SourcingError(
      `${meta.label} API 키가 서버에 설정되지 않았습니다.`,
      503,
    );
  const pageSize = boundedInteger(params.get("pageSize"), PAGE_SIZE, 120);
  const query = buildDomeggookListQuery(params, pageSize, meta.code);
  const attempts = [];
  let parsed = null;
  for (const endpoint of DOMEGGOOK_ENDPOINTS) {
    const result = await callDomeggook(env, query, fetcher, endpoint);
    if (!result.ok) {
      attempts.push({
        endpoint,
        status: result.status ?? null,
        errorName: result.errorName || "HTTPError",
        errorMessage: result.errorMessage || `HTTP ${result.status}`,
      });
      continue;
    }
    const envelope = parseEnvelope(result.body, meta.label);
    if (envelope.error) {
      attempts.push({
        endpoint,
        status: result.status ?? null,
        errorName: "ApiError",
        errorMessage: envelope.error,
      });
      continue;
    }
    parsed = { root: envelope.root, endpoint, ms: result.ms };
    break;
  }
  if (!parsed) {
    const apiError = attempts.find((attempt) => attempt.errorName === "ApiError");
    throw new SourcingError(
      apiError
        ? apiError.errorMessage
        : `${meta.label} API에서 상품을 받아오지 못했습니다. 잠시 후 다시 시도해주세요.`,
      502,
      { upstream: attempts },
    );
  }

  const root = parsed.root;
  let items = root.list?.item;
  if (items === undefined || items === null) {
    // 명시적 빈 목록은 정상, 목록 자체가 없으면 성공으로 보지 않는다.
    if (
      root.list !== "" &&
      root.list !== null &&
      !(Array.isArray(root.list) && root.list.length === 0) &&
      !(
        root.list &&
        typeof root.list === "object" &&
        Object.keys(root.list).length === 0
      )
    )
      throw new SourcingError(`${meta.label} 응답 형식이 예상과 다릅니다.`);
    items = [];
  }
  if (!Array.isArray(items)) items = [items];
  const products = items
    .map((item) => normalizeDomeggookItem(item, meta.code))
    .filter(Boolean);
  if (items.length && !products.length)
    throw new SourcingError(`${meta.label} 상품 정보를 해석할 수 없습니다.`);

  const page = Number(query.pg);
  const total = num(root.header?.numberOfItems);
  const numberOfPages = num(root.header?.numberOfPages);
  return {
    ok: true,
    mode: "live",
    source: meta.sourceId,
    sourceName: meta.sourceName,
    market: meta.code,
    products,
    page,
    pageSize,
    total,
    hasMore: numberOfPages ? page < Math.min(numberOfPages, 500) : items.length >= pageSize,
    note: listNote(meta.code),
    upstreamMs: parsed.ms,
  };
}

export async function searchDomeggook(env, params, fetcher = fetch) {
  return searchMarket(env, params, fetcher, "dome");
}

export async function searchDomemae(env, params, fetcher = fetch) {
  return searchMarket(env, params, fetcher, "supply");
}

/**
 * 상품 상세정보 4.6 (getItemView) — 재고·MOQ·배송비·카테고리·옵션까지 실제 값.
 * market=supply(도매매)면 price.supply·deli.supply·qty.supplyUnit 기준으로 읽는다.
 * (4.1 이후 응답은 두 판매처 정보를 함께 주므로 market 파라미터는 판매처 선택용이다.)
 */
async function getMarketItem(env, itemNo, fetcher, market) {
  const meta = marketMeta(market);
  if (!env.DOMEGGOOK_API_KEY)
    throw new SourcingError(`${meta.label} API 키가 서버에 설정되지 않았습니다.`, 503);
  if (!/^\d{1,20}$/.test(String(itemNo || "")))
    throw new SourcingError("상품번호가 올바르지 않습니다.", 400);
  const query = {
    ver: "4.6",
    mode: "getItemView",
    market: meta.code,
    om: "json",
    no: String(itemNo),
  };
  const attempts = [];
  let data = null;
  for (const endpoint of DOMEGGOOK_ENDPOINTS) {
    const result = await callDomeggook(env, query, fetcher, endpoint);
    if (!result.ok) {
      attempts.push({
        endpoint,
        status: result.status ?? null,
        errorName: result.errorName || "HTTPError",
        errorMessage: result.errorMessage || `HTTP ${result.status}`,
      });
      continue;
    }
    const envelope = parseEnvelope(result.body, meta.label);
    if (envelope.error) {
      attempts.push({
        endpoint,
        status: result.status ?? null,
        errorName: "ApiError",
        errorMessage: envelope.error,
      });
      continue;
    }
    data = envelope.root;
    break;
  }
  if (!data)
    throw new SourcingError(
      `${meta.label} 상품 상세를 불러오지 못했습니다.`,
      502,
      { upstream: attempts },
    );

  const basis = data.basis || {};
  const deli = data.deli || {};
  const qty = data.qty || {};
  const category = data.category || {};
  const options = (() => {
    try {
      const parsed = JSON.parse(data.selectOpt || "");
      const set = Array.isArray(parsed?.set) ? parsed.set : [];
      return set
        .map((entry) => ({
          name: text(entry?.name),
          values: Array.isArray(entry?.opts) ? entry.opts.map(text).filter(Boolean) : [],
        }))
        .filter((entry) => entry.values.length);
    } catch {
      return [];
    }
  })();
  const keywords = Array.isArray(basis.keywords?.kw)
    ? basis.keywords.kw.map(text).filter(Boolean).slice(0, 20)
    : [];

  // 도매매는 deli.supply(도매매 구매 배송비)를 우선하고, 없는 항목은 deli.dome 조건을 따른다(API 문서).
  const domeDeli = deli.dome && typeof deli.dome === "object" ? deli.dome : {};
  const supplyRaw =
    deli.supply && typeof deli.supply === "object" ? deli.supply : {};
  const supplyDeli = Object.fromEntries(
    Object.entries(supplyRaw).filter(
      ([, value]) => value !== "" && value !== null && value !== undefined,
    ),
  );
  const chosenDeli =
    meta.code === "supply" ? { ...domeDeli, ...supplyDeli } : domeDeli;
  const payRaw = text(chosenDeli.pay) || text(deli.pay);
  const feeTable = text(chosenDeli.tbl);
  const tableFirst = feeTable
    ? num(feeTable.split("|")[0]?.split("+")[1] ?? "")
    : null;
  const feeValue = num(chosenDeli.fee);
  const fee =
    payRaw === "무료배송"
      ? 0
      : feeValue !== null
        ? Math.round(feeValue)
        : tableFirst;

  // 가격은 판매처에 맞는 필드를 쓴다(도매매=supply, 도매꾹=dome). 없으면 상대 판매처만 취급하는 상품이다.
  const domePrice = parseSalePrice(data.price?.dome);
  const supplyPrice = parseSalePrice(data.price?.supply);
  const primaryPrice = meta.code === "supply" ? supplyPrice : domePrice;

  // 도매매에는 supplyMoq 필드가 없고 구매단위(supplyUnit)가 최소 구매 수량 역할을 한다.
  // (목록 API의 unitQty도 도매매에서는 1 = supplyUnit 기준으로 돌려준다.)
  const supplyMoq = num(qty.supplyMoq);
  const moq =
    meta.code === "supply"
      ? supplyMoq !== null && supplyMoq >= 1
        ? Math.round(supplyMoq)
        : num(qty.supplyUnit)
      : num(qty.domeMoq);
  const unit =
    meta.code === "supply" ? num(qty.supplyUnit) : num(qty.domeUnit);

  const no = String(basis.no || itemNo);
  return {
    ok: true,
    source: meta.sourceId,
    sourceName: meta.sourceName,
    market: meta.code,
    no,
    title: text(basis.title),
    status: text(basis.status),
    price: primaryPrice.price,
    supplyPrice: supplyPrice.price,
    domePrice: domePrice.price,
    priceTiers: primaryPrice.tiers,
    inventory: num(qty.inventory),
    moq,
    unit,
    category: {
      name: text(category.current?.name),
      code: text(category.current?.code),
      parents: Array.isArray(category.parents?.elem)
        ? category.parents.elem.map((entry) => text(entry?.name)).filter(Boolean)
        : [],
    },
    keywords,
    options,
    channels: data.channel
      ? { dome: flag(data.channel.dome), supply: flag(data.channel.supply) }
      : null,
    delivery: {
      method: text(deli.method),
      pay: payRaw,
      fee,
      feeTable,
      sendAverage: text(deli.sendAvg),
      fromOversea: flag(deli.fromOversea),
      jejuExtra: num(deli.feeExtra?.jeju),
      islandExtra: num(deli.feeExtra?.islands),
    },
    seller: {
      id: text(data.seller?.id),
      nick: text(data.seller?.nick),
      company: text(data.seller?.company?.name),
      score: text(data.seller?.score?.avg),
    },
    detail: {
      origin: text(data.detail?.country),
      manufacturer: text(data.detail?.manufacturer),
      model: text(data.detail?.model),
      weight: text(data.detail?.weight),
      size: text(data.detail?.size),
    },
    returnInfo: {
      address: [
        text(data.return?.addr?.address1),
        text(data.return?.addr?.address2),
      ]
        .filter(Boolean)
        .join(" "),
      fee: num(data.return?.deliAmt),
      feeDouble: flag(data.return?.deliAmtDouble),
    },
    image: httpsUrl(data.thumb?.original || data.thumb?.large),
    imageLicence: text(data.desc?.license?.msg),
    url: meta.itemUrl(no),
    capturedAt: new Date().toISOString(),
  };
}

/** 상품 상세정보 4.6 (getItemView) — 도매꾹(market=dome). */
export async function getDomeggookItem(env, itemNo, fetcher = fetch) {
  return getMarketItem(env, itemNo, fetcher, "dome");
}

/** 상품 상세정보 4.6 (getItemView) — 도매매(market=supply). */
export async function getDomemaeItem(env, itemNo, fetcher = fetch) {
  return getMarketItem(env, itemNo, fetcher, "supply");
}

async function probeMarket(env, market, fetcher) {
  const meta = marketMeta(market);
  const query = {
    ver: "4.1",
    mode: "getItemList",
    market: meta.code,
    om: "json",
    sz: "1",
    pg: "1",
    kw: "수납",
    so: "se",
  };
  const results = [];
  if (!env.DOMEGGOOK_API_KEY) {
    return { configured: false, endpoints: [] };
  }
  for (const endpoint of DOMEGGOOK_ENDPOINTS) {
    const result = await callDomeggook(env, query, fetcher, endpoint);
    if (!result.ok) {
      results.push({
        endpoint,
        ok: false,
        status: result.status ?? null,
        ms: result.ms,
        error: `${result.errorName}: ${result.errorMessage}`,
      });
      continue;
    }
    const envelope = parseEnvelope(result.body, meta.label);
    const raw = envelope.root?.list?.item;
    const rawItems = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const sample = rawItems.length
      ? normalizeDomeggookItem(rawItems[0], meta.code)
      : null;
    results.push({
      endpoint,
      ok: !envelope.error,
      status: result.status,
      ms: result.ms,
      error: envelope.error || null,
      items: rawItems.length,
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
    });
  }
  return { configured: true, endpoints: results };
}

/** 통합 상태 점검용 — 각 엔드포인트에 실제로 1건 조회를 시도한다. */
export async function probeDomeggook(env, fetcher = fetch) {
  return probeMarket(env, "dome", fetcher);
}

/** 도매매(market=supply) 1건 실조회 — 목록 응답과 정규화된 샘플 1건을 돌려준다. */
export async function probeDomemae(env, fetcher = fetch) {
  return probeMarket(env, "supply", fetcher);
}
