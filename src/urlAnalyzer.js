import {
  assessResaleMargin,
  calculateSafePrice,
  DEFAULT_COUPANG_FEE_RATE,
} from "../public/lib/margin.js";
import { recommendCoupangCategory } from "../public/lib/categories.js";
import { buildDetailHtml } from "../public/lib/detailBuilder.js";
import { generateProductSeo } from "./prompt.js";
import { getDomeggookItem, SourcingError } from "./sourcing.js";
import { getDomesinItem, isValidIcode } from "./domesin.js";
import { BLOCK_WORDS, REVIEW_WORDS } from "./trending.js";

const FETCH_TIMEOUT_MS = 10000;
const MAX_HTML_BYTES = 512_000;

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^\[?::1\]?$/,
  /^\[?fc/i,
  /^\[?fd/i,
  /^\[?fe80/i,
  /\.local$/i,
  /\.internal$/i,
];

/** 10진수·16진수 IPv4 표기(예: 2130706433, 0x7f000001)와 IPv4-mapped IPv6도 내부 주소로 본다. */
function isObfuscatedInternalHost(host) {
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^\[?::ffff:/i.test(host)) return true;
  if (/^(0|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host)) return true;
  return false;
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/** redirect:"manual"로 받아 Location을 매번 validateProductUrl로 재검증한다. */
export async function fetchWithSafeRedirects(fetcher, url, init = {}, maxHops = 3) {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const response = await fetcher(current, { ...init, redirect: "manual" });
    if (!REDIRECT_CODES.has(response.status)) return response;
    const location = response.headers?.get?.("Location");
    if (!location) return response;
    current = validateProductUrl(new URL(location, current).toString());
  }
  throw new SourcingError("리다이렉트가 너무 많습니다.", 400);
}

/** 응답 본문을 maxBytes까지만 읽는다(대용량 응답으로 메모리 고갈 방지). */
export async function readBoundedText(response, maxBytes = MAX_HTML_BYTES) {
  if (!response.body?.getReader) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  try {
    await reader.cancel();
  } catch {
    /* 이미 닫힘 */
  }
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, Math.min(chunk.byteLength, merged.length - offset));
    merged.set(part, offset);
    offset += part.byteLength;
    if (offset >= merged.length) break;
  }
  return new TextDecoder().decode(merged);
}

export function validateProductUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed)
    throw new SourcingError("분석할 상품 URL을 입력해주세요.", 400);
  if (trimmed.length > 2048)
    throw new SourcingError("URL은 2,048자 이내로 입력해주세요.", 400);
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourcingError(
      "올바른 URL 형식이 아닙니다. https://로 시작하는 주소를 입력해주세요.",
      400,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new SourcingError("http:// 또는 https:// 주소만 지원합니다.", 400);
  const host = parsed.hostname.toLowerCase();
  if (parsed.username || parsed.password)
    throw new SourcingError("계정 정보가 들어간 URL은 분석할 수 없습니다.", 400);
  if (!host || PRIVATE_HOST_PATTERNS.some((re) => re.test(host)) || isObfuscatedInternalHost(host))
    throw new SourcingError("내부 네트워크 주소는 분석할 수 없습니다.", 400);
  return parsed.toString();
}

export function detectSourceFromUrl(urlString) {
  const parsed = new URL(urlString);
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;

  // 도매매 상품 URL은 domeggook.com 하위 호스트(domeme.domeggook.com/s/{no})를 쓴다.
  if (host === "domeme.domeggook.com") {
    const queryNo = parsed.searchParams.get("no");
    const pathMatch = path.match(/\/(\d{5,12})(?:\/|$)/);
    const itemNo = queryNo && /^\d{4,12}$/.test(queryNo) ? queryNo : pathMatch?.[1] || "";
    return {
      sourceId: "domemae",
      sourceName: "도매매",
      sku: itemNo,
    };
  }
  if (host === "domeggook.com" || host.endsWith(".domeggook.com")) {
    const queryNo = parsed.searchParams.get("no");
    const pathMatch = path.match(/\/(\d{5,12})(?:\/|$)/);
    const itemNo = queryNo && /^\d{4,12}$/.test(queryNo) ? queryNo : pathMatch?.[1] || "";
    return {
      sourceId: "domeggook",
      sourceName: "도매꾹",
      sku: itemNo,
    };
  }
  // 도매의신 상품 URL: https://www.domesin.com/shop.html?p=view.html&icode=TS15123796
  if (host === "domesin.com" || host.endsWith(".domesin.com")) {
    const icode = (parsed.searchParams.get("icode") || "").trim();
    return {
      sourceId: "domesin",
      sourceName: "도매의신",
      sku: isValidIcode(icode) ? icode : "",
    };
  }
  if (host === "ownerclan.com" || host.endsWith(".ownerclan.com")) {
    const selfcode = parsed.searchParams.get("selfcode") || "";
    return {
      sourceId: "ownerclan",
      sourceName: "오너클랜",
      sku: selfcode,
    };
  }
  if (host === "onchannel.co.kr" || host.endsWith(".onchannel.co.kr")) {
    const code =
      parsed.searchParams.get("prd_code") ||
      parsed.searchParams.get("p_code") ||
      "";
    return {
      sourceId: "onchannel",
      sourceName: "온채널",
      sku: code,
    };
  }
  if (host === "coupang.com" || host.endsWith(".coupang.com")) {
    const match = path.match(/\/products\/(\d+)/);
    return {
      sourceId: "coupang",
      sourceName: "쿠팡",
      sku: match?.[1] || "",
    };
  }
  if (host === "smartstore.naver.com" || host === "brand.naver.com") {
    const match = path.match(/\/products\/(\d+)/);
    return {
      sourceId: "smartstore",
      sourceName: "네이버 스마트스토어",
      sku: match?.[1] || "",
    };
  }
  return {
    sourceId: "external",
    sourceName: host.replace(/^www\./, ""),
    sku: "",
  };
}

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function parsePriceNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const cleaned = String(raw).replace(/[^\d.]/g, "");
  if (!cleaned) return null;
  const num = Math.round(Number(cleaned));
  if (!Number.isFinite(num) || num <= 0 || num > 100_000_000) return null;
  return num;
}

function resolveUrl(candidate, baseUrl) {
  const trimmed = String(candidate || "").trim();
  if (!trimmed) return "";
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol === "https:" || resolved.protocol === "http:")
      return resolved.toString();
  } catch {
    /* ignore invalid image URL */
  }
  return "";
}

function extractMetaMap(html) {
  const map = new Map();
  const metaRegex = /<meta\s+[^>]*>/gi;
  let match;
  while ((match = metaRegex.exec(html)) !== null) {
    const tag = match[0];
    const keyMatch = tag.match(/(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i);
    const contentMatch = tag.match(/content\s*=\s*["']([^"']*)["']/i);
    if (keyMatch && contentMatch) {
      const key = keyMatch[1].toLowerCase().trim();
      if (!map.has(key)) map.set(key, decodeHtmlEntities(contentMatch[1]));
    }
  }
  return map;
}

function findProductJsonLd(node) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findProductJsonLd(item);
      if (found) return found;
    }
    return null;
  }
  const type = node["@type"];
  const isProduct =
    type === "Product" ||
    (Array.isArray(type) && type.includes("Product"));
  if (isProduct) return node;
  if (Array.isArray(node["@graph"])) {
    return findProductJsonLd(node["@graph"]);
  }
  return null;
}

function extractJsonLdProduct(html) {
  const scriptRegex =
    /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const product = findProductJsonLd(parsed);
      if (product) return product;
    } catch {
      /* skip malformed JSON-LD */
    }
  }
  return null;
}

export function parseHtmlProductMeta(html, pageUrl) {
  const text = String(html || "").slice(0, MAX_HTML_BYTES);
  const meta = extractMetaMap(text);
  const ld = extractJsonLdProduct(text);

  const titleTagMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titleTag = titleTagMatch ? decodeHtmlEntities(titleTagMatch[1]) : "";

  const name = decodeHtmlEntities(
    ld?.name ||
      meta.get("og:title") ||
      meta.get("twitter:title") ||
      titleTag ||
      "",
  ).slice(0, 160);

  const description = decodeHtmlEntities(
    ld?.description ||
      meta.get("og:description") ||
      meta.get("description") ||
      "",
  ).slice(0, 500);

  const rawImage = Array.isArray(ld?.image)
    ? ld.image[0]
    : typeof ld?.image === "object"
      ? ld.image?.url
      : ld?.image || meta.get("og:image") || meta.get("twitter:image") || "";
  const imageUrl = resolveUrl(rawImage, pageUrl);

  const offers = Array.isArray(ld?.offers) ? ld.offers[0] : ld?.offers;
  const ldPrice = parsePriceNumber(offers?.price ?? offers?.lowPrice);
  const metaPrice = parsePriceNumber(
    meta.get("product:sale_price:amount") ||
      meta.get("product:price:amount") ||
      meta.get("og:price:amount") ||
      meta.get("price"),
  );

  // itemprop="price" fallback in body
  let itemPropPrice = null;
  if (!ldPrice && !metaPrice) {
    const ipMatch = text.match(
      /itemprop\s*=\s*["']price["'][^>]*(?:content|value)\s*=\s*["']([^"']+)["']/i,
    );
    if (ipMatch) itemPropPrice = parsePriceNumber(ipMatch[1]);
  }

  const wholesalePrice = ldPrice ?? metaPrice ?? itemPropPrice ?? null;
  const category = decodeHtmlEntities(
    typeof ld?.category === "string"
      ? ld.category
      : meta.get("product:category") || "",
  ).slice(0, 100);
  const sku = decodeHtmlEntities(ld?.sku || ld?.mpn || "").slice(0, 64);

  return {
    name,
    description,
    imageUrl,
    wholesalePrice,
    shippingFee: null,
    category,
    sku,
  };
}

function keywordHits(text, words) {
  const lowered = String(text || "").toLocaleLowerCase("ko-KR");
  if (!lowered) return [];
  return words.filter((word) =>
    lowered.includes(word.toLocaleLowerCase("ko-KR")),
  );
}

function parseOptionalMoney(value) {
  if (value === undefined || value === null || String(value).trim() === "")
    return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 100_000_000) return null;
  return Math.round(num);
}

function parseRate(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "")
    return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  const rate = num > 1 ? num / 100 : num;
  return rate >= 0 && rate < 1 ? rate : fallback;
}

export async function analyzeProductUrl(env = {}, input = {}, options = {}) {
  const fetcher = options.fetcher || fetch;
  const normalizedUrl = validateProductUrl(input.url);
  const detected = detectSourceFromUrl(normalizedUrl);

  let extracted = {
    name: "",
    description: "",
    imageUrl: "",
    wholesalePrice: null,
    shippingFee: null,
    minOrder: 1,
    category: "",
    sku: detected.sku,
    stock: null,
    inStock: null,
    options: [],
  };
  let extractionMethod = "html";
  let fetchWarning = "";

  // 1) 도매꾹 API 키가 설정되어 있고 상품번호가 있으면 공식 상세 API를 우선 조회한다.
  if (
    detected.sourceId === "domeggook" &&
    detected.sku &&
    env.DOMEGGOOK_API_KEY
  ) {
    try {
      const detail = await getDomeggookItem(env, detected.sku, { fetcher });
      const item = detail.item || {};
      extracted = {
        name: item.name || "",
        description: "",
        imageUrl: item.imageUrl || "",
        wholesalePrice: item.wholesalePrice ?? null,
        shippingFee: item.shippingFee ?? null,
        minOrder: item.minOrder ?? 1,
        category: item.categoryName || "",
        sku: item.sku || detected.sku,
        stock: item.stock ?? null,
        inStock: item.inStock ?? null,
        options: Array.isArray(item.options) ? item.options : [],
      };
      extractionMethod = "domeggook_api";
    } catch (err) {
      fetchWarning =
        "도매꾹 상세 API 조회에 실패해 웹페이지 메타 정보로 대체했습니다.";
    }
  }

  // 1-2) 도매의신 판매회원 API 키가 있으면 공식 상세 API(item_info.php)로 실제 값을 읽는다.
  if (
    detected.sourceId === "domesin" &&
    detected.sku &&
    env.DOMESIN_API_KEY
  ) {
    try {
      const detail = await getDomesinItem(env, detected.sku, fetcher);
      extracted = {
        ...extracted,
        name: detail.title || extracted.name,
        description: "",
        imageUrl: detail.image || "",
        wholesalePrice: detail.price ?? null,
        shippingFee: detail.delivery?.fee ?? null,
        // 도매의신은 MOQ를 제공하지 않는다 → 미확인(null)
        minOrder: detail.moq ?? null,
        category: detail.category?.name || "",
        sku: detail.no || detected.sku,
        stock: detail.inventory ?? null,
        inStock: detail.statusCode === "0" ? true : detail.statusCode ? false : null,
        options: [],
      };
      extractionMethod = "domesin_api";
    } catch (err) {
      fetchWarning =
        "도매의신 상세 API 조회에 실패해 웹페이지 메타 정보로 대체했습니다.";
    }
  }

  // 2) API 조회를 하지 않았거나 상품명을 못 가져왔으면 웹페이지 HTML에서 메타 정보를 추출한다.
  if (!extracted.name) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      // 리다이렉트는 직접 따라가며 매 단계 주소를 다시 검증한다(내부망 우회 방지, 최대 3회).
      const response = await fetchWithSafeRedirects(fetcher, normalizedUrl, {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; CoupangSellerAgent/2.0; +https://github.com/luxrank-ops/coupang-seller-agent)",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.5",
        },
      });
      if (!response.ok) {
        fetchWarning = `상품 페이지 응답 오류(HTTP ${response.status}). 아래 입력칸에서 상품명·공급가를 직접 보완해 마진 분석과 등록을 진행할 수 있습니다.`;
      } else {
        const html = await readBoundedText(response, MAX_HTML_BYTES);
        const meta = parseHtmlProductMeta(html, normalizedUrl);
        extracted = {
          ...extracted,
          name: meta.name || extracted.name,
          description: meta.description || extracted.description,
          imageUrl: meta.imageUrl || extracted.imageUrl,
          wholesalePrice: meta.wholesalePrice ?? extracted.wholesalePrice,
          shippingFee: meta.shippingFee ?? extracted.shippingFee,
          category: meta.category || extracted.category,
          sku: meta.sku || extracted.sku,
        };
        extractionMethod = "html";
      }
    } catch (err) {
      fetchWarning =
        err?.name === "AbortError"
          ? "상품 페이지 응답 시간이 초과되었습니다. 상품명과 공급가를 직접 입력해 계속 진행할 수 있습니다."
          : "상품 페이지를 불러오지 못했습니다(접근 차단 또는 네트워크 오류). 상품명과 공급가를 직접 입력해 계속 진행할 수 있습니다.";
    } finally {
      clearTimeout(timer);
    }
  }

  // 3) 사용자가 함께 전달한 값(수정값)이 있으면 우선 반영한다.
  const name =
    typeof input.name === "string" && input.name.trim()
      ? input.name.trim().slice(0, 160)
      : extracted.name;
  const category =
    typeof input.category === "string" && input.category.trim()
      ? input.category.trim().slice(0, 100)
      : extracted.category;
  const description =
    typeof input.description === "string" && input.description.trim()
      ? input.description.trim().slice(0, 2000)
      : extracted.description;
  const imageUrl =
    typeof input.imageUrl === "string" && input.imageUrl.trim()
      ? resolveUrl(input.imageUrl, normalizedUrl)
      : extracted.imageUrl;

  const overrideWholesale = parseOptionalMoney(input.wholesalePrice);
  const overrideShipping = parseOptionalMoney(input.shippingFee);
  const marketPrice = parseOptionalMoney(input.marketPrice);

  const wholesalePrice =
    overrideWholesale !== null ? overrideWholesale : extracted.wholesalePrice;
  const shippingFee =
    overrideShipping !== null ? overrideShipping : extracted.shippingFee;

  // 3.5) 쿠팡 카테고리 및 표준 수수료율 자동 추천
  const recommendedCategory = recommendCoupangCategory(name, category);
  const explicitFee =
    input.coupangFeeRate !== undefined &&
    input.coupangFeeRate !== null &&
    String(input.coupangFeeRate).trim() !== "";

  const targetMarginRate = parseRate(
    input.targetMarginRate,
    Number(env.DEFAULT_TARGET_MARGIN || 0.3),
  );
  const coupangFeeRate = explicitFee
    ? parseRate(
        input.coupangFeeRate,
        Number(env.DEFAULT_COUPANG_FEE || DEFAULT_COUPANG_FEE_RATE),
      )
    : recommendedCategory.feeRate;

  // 4) 자동 마진 계산
  const effectiveShipping = shippingFee !== null ? shippingFee : 3000;
  const shippingAssumed = shippingFee === null;
  let margin = null;
  if (wholesalePrice !== null) {
    try {
      margin = calculateSafePrice(
        wholesalePrice,
        effectiveShipping,
        targetMarginRate,
        coupangFeeRate,
      );
    } catch {
      margin = null;
    }
  }

  // 4.5) 옵션별 원가 및 마진 자동 매핑
  const rawOptions = Array.isArray(input.options)
    ? input.options
    : extracted.options;
  const mappedOptions = (Array.isArray(rawOptions) ? rawOptions : [])
    .slice(0, 50)
    .map((opt) => {
      const optName = String(opt?.name || opt?.value || "").trim().slice(0, 100);
      if (!optName) return null;
      const addPrice = Number.isFinite(Number(opt?.addPrice))
        ? Math.round(Number(opt.addPrice))
        : 0;
      const optWholesale =
        opt?.wholesalePrice !== null &&
        opt?.wholesalePrice !== undefined &&
        String(opt.wholesalePrice).trim() !== "" &&
        Number.isFinite(Number(opt.wholesalePrice)) &&
        Number(opt.wholesalePrice) >= 0
          ? Math.round(Number(opt.wholesalePrice))
          : wholesalePrice !== null
            ? Math.max(0, wholesalePrice + addPrice)
            : null;
      const stock =
        opt?.stock !== null && opt?.stock !== undefined && Number.isFinite(Number(opt.stock))
          ? Math.max(0, Math.round(Number(opt.stock)))
          : null;
      const inStock =
        typeof opt?.inStock === "boolean"
          ? opt.inStock
          : stock !== null
            ? stock > 0
            : true;
      let optMargin = null;
      if (optWholesale !== null) {
        try {
          optMargin = calculateSafePrice(
            optWholesale,
            effectiveShipping,
            targetMarginRate,
            coupangFeeRate,
          );
        } catch {
          optMargin = null;
        }
      }
      return {
        name: optName,
        addPrice,
        wholesalePrice: optWholesale,
        stock,
        inStock,
        salePrice: optMargin?.salePrice ?? null,
        netProfit: optMargin?.netProfit ?? null,
        marginRate: optMargin?.marginRate ?? null,
      };
    })
    .filter(Boolean);

  const resale =
    wholesalePrice !== null && marketPrice !== null
      ? assessResaleMargin({
          wholesalePrice,
          shippingFee: effectiveShipping,
          marketPrice,
          coupangFeeRate,
        })
      : null;

  // 5) 상품 리스크 & 등록 가능 여부 분석
  const blockedWords = keywordHits(name, BLOCK_WORDS);
  const reviewWords = keywordHits(name, REVIEW_WORDS);

  const checks = [
    {
      key: "name",
      label: "상품명 추출",
      ok: Boolean(name),
      note: name ? "확인됨" : "상품명을 직접 입력해주세요",
    },
    {
      key: "price",
      label: "공급가(도매가) 확인",
      ok: wholesalePrice !== null,
      note:
        wholesalePrice !== null
          ? `${wholesalePrice.toLocaleString("ko-KR")}원`
          : "페이지에서 가격을 찾지 못했습니다(로그인 필요 또는 동적 로딩)",
    },
    {
      key: "shipping",
      label: "배송비 확인",
      ok: !shippingAssumed,
      note: shippingAssumed
        ? "미확인(기본 3,000원으로 임시 계산됨)"
        : `${shippingFee.toLocaleString("ko-KR")}원`,
    },
    {
      key: "compliance",
      label: "지재권·금지어 점검",
      ok: blockedWords.length === 0,
      note:
        blockedWords.length > 0
          ? `차단 키워드 감지: ${blockedWords.join(", ")}`
          : reviewWords.length > 0
            ? `인증·주의 키워드: ${reviewWords.join(", ")}`
            : "특이사항 없음",
    },
    {
      key: "resale",
      label: "쿠팡 최저가 역마진 점검",
      ok: resale ? !resale.isLoss : true,
      note: resale
        ? resale.isLoss
          ? `역마진(${resale.netProfit.toLocaleString("ko-KR")}원) — 등록 차단`
          : `최저가 -100원 기준 순마진 ${resale.netProfit.toLocaleString("ko-KR")}원 (${resale.marginRate}%)`
        : "쿠팡 최저가를 입력하면 역마진 여부를 자동 판정합니다",
    },
    {
      key: "image",
      label: "대표 이미지",
      ok: Boolean(imageUrl),
      note: imageUrl ? "이미지 URL 추출됨" : "대표 이미지 URL 확인 필요",
    },
  ];

  let readiness = "ready";
  let summary = "마진과 기본 조건을 통과해 쿠팡 등록을 바로 진행할 수 있습니다.";
  if (blockedWords.length > 0) {
    readiness = "blocked";
    summary = `지재권·금지어(${blockedWords.join(", ")})가 감지되어 등록을 차단했습니다.`;
  } else if (resale?.isLoss) {
    readiness = "blocked";
    summary = `쿠팡 최저가 -100원 기준 역마진(${resale.netProfit.toLocaleString("ko-KR")}원)이라 등록을 차단했습니다.`;
  } else if (
    !name ||
    wholesalePrice === null ||
    shippingAssumed ||
    reviewWords.length > 0 ||
    resale?.verdict === "thin"
  ) {
    readiness = "review";
    summary =
      !name || wholesalePrice === null
        ? "페이지에서 일부 정보를 자동으로 읽지 못했습니다. 누락된 값을 입력하면 바로 등록할 수 있습니다."
        : reviewWords.length > 0
          ? `인증·주의 키워드(${reviewWords.join(", ")})를 확인한 뒤 등록하세요.`
          : resale?.verdict === "thin"
            ? "쿠팡 최저가 기준 순마진율이 5% 미만입니다. 판매가와 원가를 다시 확인하세요."
            : "배송비가 기본값(3,000원)으로 계산되었습니다. 실제 배송비를 확인한 뒤 등록하세요.";
  }

  // 6) 쿠팡 SEO 자동 초안 생성
  let seo = null;
  if (name) {
    try {
      const generated = await generateProductSeo(
        { name, category, description },
        env,
        fetcher,
      );
      if (generated?.result) {
        seo = {
          ...generated.result,
          seoProductName:
            generated.result.productName ||
            generated.result.seoProductName ||
            "",
          mode: generated.mode,
          note: generated.note,
        };
      }
    } catch {
      seo = null;
    }
  }

  const detailHtml = name
    ? buildDetailHtml({
        name: seo?.seoProductName || name,
        description,
        imageUrls: imageUrl ? [imageUrl] : [],
        sellingPoints: Array.isArray(seo?.sellingPoints)
          ? seo.sellingPoints
          : [],
        includeShippingNotice: true,
        includeReturnNotice: true,
        includeKcNotice: reviewWords.length > 0,
      })
    : "";

  return {
    ok: true,
    url: normalizedUrl,
    sourceId: detected.sourceId,
    sourceName: detected.sourceName,
    extractionMethod,
    fetchWarning: fetchWarning || null,
    product: {
      name,
      category: category || recommendedCategory.name,
      displayCategoryCode: recommendedCategory.displayCategoryCode,
      description,
      imageUrl,
      sku: extracted.sku || "",
      wholesalePrice,
      shippingFee,
      effectiveShipping,
      shippingAssumed,
      minOrder: extracted.minOrder,
      stock: extracted.stock,
      inStock: extracted.inStock,
      options: mappedOptions,
      url: normalizedUrl,
      sourceId: detected.sourceId,
      sourceName: detected.sourceName,
    },
    recommendedCategory,
    margin,
    resale,
    settings: {
      targetMarginRate,
      coupangFeeRate,
      marketPrice,
    },
    analysis: {
      readiness,
      canRegister: readiness !== "blocked" && Boolean(name) && wholesalePrice !== null,
      summary,
      blockedWords,
      reviewWords,
      checks,
    },
    seo,
    detailHtml,
  };
}

const MAX_BULK_URLS = 20;

/**
 * 최대 20개의 URL을 한 번에 일괄 분석하고 등록 가능/확인 필요/차단으로 분류한다.
 */
export async function analyzeProductUrls(env = {}, input = {}, options = {}) {
  const rawList = Array.isArray(input.urls)
    ? input.urls
    : String(input.urls || "")
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

  const uniqueUrls = [...new Set(rawList)].slice(0, MAX_BULK_URLS);
  if (!uniqueUrls.length)
    throw new SourcingError("분석할 상품 URL을 1개 이상 입력해주세요.", 400);

  const items = [];
  const concurrency = 5;
  for (let i = 0; i < uniqueUrls.length; i += concurrency) {
    const batch = uniqueUrls.slice(i, i + concurrency);
    const settled = await Promise.all(
      batch.map(async (rawUrl) => {
        try {
          return await analyzeProductUrl(
            env,
            {
              url: rawUrl,
              targetMarginRate: input.targetMarginRate,
              coupangFeeRate: input.coupangFeeRate,
            },
            options,
          );
        } catch (err) {
          return {
            ok: false,
            url: rawUrl,
            error: err?.message || "URL 분석 실패",
            analysis: {
              readiness: "blocked",
              canRegister: false,
              summary: err?.message || "URL 분석 실패",
            },
          };
        }
      }),
    );
    items.push(...settled);
  }

  const summary = {
    total: items.length,
    ready: items.filter((it) => it.ok && it.analysis?.readiness === "ready").length,
    review: items.filter((it) => it.ok && it.analysis?.readiness === "review").length,
    blocked: items.filter((it) => it.ok && it.analysis?.readiness === "blocked").length,
    failed: items.filter((it) => !it.ok).length,
  };

  return {
    ok: true,
    summary,
    items,
  };
}

