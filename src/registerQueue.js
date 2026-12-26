/**
 * 등록 대기열(Register Queue) — 소싱처에서 고른 상품을 저장하고
 * 피클 승인 → WING 등록 결과를 추적하는 영속 큐.
 *
 * 저장소는 Cloudflare Durable Object(바인딩 REGISTER_QUEUE_DO, 클래스 RegisterQueueDurableObject)의
 * 저장소를 쓴다. 단일 인스턴스라 쓰기 직후 읽기가 항상 최신 값을 돌려준다.
 * (KV는 결국 일관성 때문에 담자마자 목록이 비거나 늦게 보여서 쓰지 않는다.)
 * DO 바인딩이 없는 로컬 테스트/미리보기에서는 인메모리 Map으로 떨어진다.
 */
import {
  assessResaleMargin,
  calculateSafePrice,
  DEFAULT_COUPANG_FEE_RATE,
} from "../public/lib/margin.js";
import { checkAccess } from "./auth.js";
import { checkListingCompliance } from "../public/lib/compliance.js";
import { scoreOpportunity } from "../public/lib/opportunity.js";

export const QUEUE_SOURCES = ["domeggook", "domemae", "ownerclan", "domesin"];
export const QUEUE_STATUSES = [
  "queued",
  "approved",
  "registered",
  "hold",
  "rejected",
  "cancelled",
];
export const QUEUE_ORIGIN_TAGS = ["trending", "sns", "search", "url", "manual"];
/** 같은 source+itemNo가 이 상태에 있으면 중복으로 막는다. */
export const ACTIVE_STATUSES = ["queued", "approved", "registered", "hold"];
/** 삭제를 허용하는 상태. */
export const DELETABLE_STATUSES = ["queued", "cancelled", "rejected"];
/** 상태 전환 표. */
export const STATUS_TRANSITIONS = {
  queued: ["hold", "approved", "rejected", "cancelled"],
  hold: ["queued", "approved", "rejected", "cancelled"],
  approved: ["registered", "hold", "cancelled"],
  registered: [],
  rejected: ["queued"],
  cancelled: ["queued"],
};

const STORAGE_PREFIX = "item:";
const META_PREFIX = "meta:";
const memoryMeta = new Map();
const MAX_MONEY = 100000000;
const LOW_STOCK_THRESHOLD = 15;

/** 테스트·로컬 폴백: 바인딩이 없을 때 쓰는 프로세스 내 저장소. */
const memoryStore = new Map();

/**
 * Durable Object 클래스. 단일 인스턴스 저장소에 등록 대기열 항목을 두고
 * Worker가 내부 fetch(/all, /get, /put, /delete)로 읽고 쓴다.
 */
export class RegisterQueueDurableObject {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const storage = this.state.storage;
    if (url.pathname === "/all") {
      const stored = await storage.list({ prefix: STORAGE_PREFIX });
      return Response.json([...stored.values()]);
    }
    if (url.pathname === "/get") {
      const id = url.searchParams.get("id") || "";
      const value = await storage.get(STORAGE_PREFIX + id);
      return Response.json(value ?? null);
    }
    if (url.pathname === "/put" && request.method === "POST") {
      const item = await request.json();
      if (!item || typeof item.id !== "string")
        return Response.json({ ok: false, error: "invalid item" }, { status: 400 });
      await storage.put(STORAGE_PREFIX + item.id, item);
      return Response.json({ ok: true });
    }
    // 운영 메타데이터(자동 감시 결과 등). 대기열 항목과 다른 접두사로 저장한다.
    if (url.pathname === "/meta-get") {
      const key = String(url.searchParams.get("key") || "").slice(0, 80);
      const value = key ? await storage.get(META_PREFIX + key) : null;
      return Response.json(value ?? null);
    }
    if (url.pathname === "/meta-put" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const key = String(body?.key || "").slice(0, 80);
      if (!key) return Response.json({ ok: false, error: "invalid key" }, { status: 400 });
      await storage.put(META_PREFIX + key, body.value ?? null);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/delete" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (body?.id) await storage.delete(STORAGE_PREFIX + String(body.id));
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false, error: "unknown op" }, { status: 404 });
  }
}

export class QueueError extends Error {
  constructor(message, status = 400, code = "QUEUE_ERROR", detail = null) {
    super(message);
    this.name = "QueueError";
    this.status = status;
    this.code = code;
    this.detail = detail ? { code, ...detail } : { code };
  }
}

/** 테스트에서 인메모리 저장소를 비운다. */
export function clearMemoryRegisterQueue() {
  memoryMeta.clear();
  memoryStore.clear();
}

function doStore(env) {
  const namespace = env?.REGISTER_QUEUE_DO;
  if (
    !namespace ||
    typeof namespace.idFromName !== "function" ||
    typeof namespace.get !== "function"
  )
    return null;
  let stub;
  try {
    stub = namespace.get(namespace.idFromName("register-queue"), { locationHint: "apac" });
  } catch {
    stub = namespace.get(namespace.idFromName("register-queue"));
  }
  const call = async (path, init) => {
    const response = await stub.fetch("https://register-queue.internal" + path, init);
    if (!response.ok) throw new Error("등록 대기열 저장소 요청이 실패했습니다.");
    return response.json();
  };
  const postJson = (path, body) =>
    call(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  return {
    kind: "durable-object",
    async listIds() {
      const items = await call("/all");
      return items.map((item) => item.id);
    },
    async listAll() {
      return call("/all");
    },
    async get(id) {
      return call("/get?id=" + encodeURIComponent(id));
    },
    async put(item) {
      await postJson("/put", item);
    },
    async remove(id) {
      await postJson("/delete", { id });
    },
  };
}

/**
 * 운영 메타데이터 읽기/쓰기(Durable Object 영속, 바인딩이 없으면 메모리).
 * 값은 JSON 직렬화 가능한 객체여야 한다.
 */
export async function readQueueMeta(env, key) {
  const namespace = env?.REGISTER_QUEUE_DO;
  if (namespace && typeof namespace.idFromName === "function") {
    const stub = namespace.get(namespace.idFromName("register-queue"));
    const response = await stub.fetch(
      "https://register-queue.internal/meta-get?key=" + encodeURIComponent(key),
    );
    return response.ok ? response.json() : null;
  }
  return memoryMeta.has(key) ? structuredClone(memoryMeta.get(key)) : null;
}

export async function writeQueueMeta(env, key, value) {
  const namespace = env?.REGISTER_QUEUE_DO;
  if (namespace && typeof namespace.idFromName === "function") {
    const stub = namespace.get(namespace.idFromName("register-queue"));
    const response = await stub.fetch("https://register-queue.internal/meta-put", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, value }),
    });
    return response.ok;
  }
  memoryMeta.set(key, structuredClone(value));
  return true;
}

function kvStore(env) {
  const kv = env?.REGISTER_QUEUE_KV;
  if (
    !kv ||
    typeof kv.list !== "function" ||
    typeof kv.get !== "function" ||
    typeof kv.put !== "function" ||
    typeof kv.delete !== "function"
  )
    return null;
  const prefix = "regq:item:";
  return {
    kind: "kv",
    async listIds() {
      const ids = [];
      let cursor;
      for (let page = 0; page < 20; page++) {
        const result = await kv.list({ prefix, cursor });
        for (const key of result?.keys || []) {
          if (key?.name?.startsWith(prefix))
            ids.push(key.name.slice(prefix.length));
        }
        if (!result?.list_complete || !result?.cursor) break;
        cursor = result.cursor;
      }
      return ids;
    },
    async get(id) {
      const value = await kv.get(prefix + id, "json");
      return value && typeof value === "object" ? value : null;
    },
    async put(item) {
      await kv.put(prefix + item.id, JSON.stringify(item));
    },
    async remove(id) {
      await kv.delete(prefix + id);
    },
  };
}

function memoryAdapter() {
  return {
    kind: "memory",
    async listIds() {
      return [...memoryStore.keys()];
    },
    async get(id) {
      return memoryStore.get(id) || null;
    },
    async put(item) {
      memoryStore.set(item.id, item);
    },
    async remove(id) {
      memoryStore.delete(id);
    },
  };
}

function storeOf(env) {
  return doStore(env) || kvStore(env) || memoryAdapter();
}

async function allItems(store) {
  if (typeof store.listAll === "function") {
    const items = await store.listAll();
    return (Array.isArray(items) ? items : []).filter(Boolean);
  }
  const ids = await store.listIds();
  const items = await Promise.all(ids.map((id) => store.get(id)));
  return items.filter(Boolean);
}

/* ── 입력 정리 ─────────────────────────────────────────────────────────── */

const isBlank = (value) =>
  value === null || value === undefined || String(value).trim() === "";

function parseMoney(value, label, { optional = false } = {}) {
  if (isBlank(value)) {
    if (optional) return null;
    throw new QueueError(`${label} 값을 입력해주세요.`, 400, "INVALID_INPUT");
  }
  const number =
    typeof value === "number" ? value : Number(String(value).replace(/,/g, "").trim());
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0 || number > MAX_MONEY)
    throw new QueueError(`${label}은(는) 0~1억 원 사이의 정수여야 합니다.`, 400, "INVALID_INPUT");
  return number;
}

function parseCount(value, label, { min = 0, max = 1000000 } = {}) {
  if (isBlank(value)) return null;
  const number = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < min || number > max)
    throw new QueueError(`${label}은(는) ${min}~${max.toLocaleString("ko-KR")} 사이의 정수여야 합니다.`, 400, "INVALID_INPUT");
  return number;
}

function parseText(value, label, { max = 200, required = false, fallback = "" } = {}) {
  const text = String(value ?? "").trim();
  if (!text) {
    if (required) throw new QueueError(`${label}을(를) 입력해주세요.`, 400, "INVALID_INPUT");
    return fallback;
  }
  if (text.length > max)
    throw new QueueError(`${label}은(는) ${max}자 이내여야 합니다.`, 400, "INVALID_INPUT");
  return text;
}

function parseHttpsUrl(value, label, { required = false } = {}) {
  const text = String(value ?? "").trim();
  if (!text) {
    if (required) throw new QueueError(`${label}이(가) 필요합니다.`, 400, "INVALID_INPUT");
    return "";
  }
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password || url.href.length > 2048)
      throw new Error("shape");
    return url.href;
  } catch {
    throw new QueueError(`${label}은(는) https 주소여야 합니다.`, 400, "INVALID_INPUT");
  }
}

function makeId() {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return "rq_" + Date.now().toString(36) + random.slice(0, 6);
}

function profitFor(recommendedPrice, wholesalePrice, shippingFee) {
  if (recommendedPrice === null || shippingFee === null) return null;
  const fee = Math.round(recommendedPrice * DEFAULT_COUPANG_FEE_RATE);
  return recommendedPrice - fee - (wholesalePrice + shippingFee);
}

function buildWarnings(input) {
  const warnings = [];
  if (input.stock === null) warnings.push("재고 미확인");
  else if (input.stock === 0) warnings.push("품절(재고 0)");
  else if (input.stock < LOW_STOCK_THRESHOLD) warnings.push(`소량 재고(${input.stock}개)`);
  if (input.minOrder === null) warnings.push("최소주문수량 미확인");
  if (input.shippingFee === null) warnings.push("배송비 미확인");
  const kc =
    input.kcRequired === true ||
    input.kcCheck === true ||
    input.needsKcCheck === true ||
    Boolean(input.kcFlag);
  if (kc) warnings.push("KC 인증 확인 필요");
  const supplied = Array.isArray(input.warnings) ? input.warnings : [];
  for (const entry of supplied) {
    const text = String(entry ?? "").trim().slice(0, 80);
    if (text && !warnings.includes(text)) warnings.push(text);
  }
  const requiresHold =
    input.stock === null ||
    input.stock === 0 ||
    input.minOrder === null ||
    input.shippingFee === null ||
    kc;
  return { warnings, requiresHold };
}

/* ── 조회 ──────────────────────────────────────────────────────────────── */

function countsOf(items) {
  const counts = {
    queued: 0,
    approved: 0,
    registered: 0,
    hold: 0,
    rejected: 0,
    cancelled: 0,
    trending: 0,
    sns: 0,
    pending: 0,
    total: items.length,
  };
  for (const item of items) {
    if (Object.hasOwn(counts, item.status)) counts[item.status] += 1;
    if (item.originTag === "trending") counts.trending += 1;
    if (item.originTag === "sns") counts.sns += 1;
    if (["queued", "hold", "approved"].includes(item.status)) counts.pending += 1;
  }
  return counts;
}

function sortItems(items, sort) {
  const byNewest = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
  if (sort === "newest") return items.sort(byNewest);
  if (sort === "oldest") return items.sort((a, b) => -byNewest(a, b));
  // 기본(급등 우선): 급등 상품 → SNS 인기 출발 상품 → 그 안에서 최신순.
  const originWeight = (item) =>
    item.originTag === "trending" ? 2 : item.originTag === "sns" ? 1 : 0;
  return items.sort((a, b) => {
    const weightA = originWeight(a);
    const weightB = originWeight(b);
    if (weightA !== weightB) return weightB - weightA;
    return byNewest(a, b);
  });
}

export async function listRegisterQueue(env, params = {}) {
  const store = storeOf(env);
  const items = await allItems(store);
  const counts = countsOf(items);
  const statusParam = String(params.status || "").trim();
  const statuses = statusParam
    ? statusParam.split(",").map((value) => value.trim()).filter(Boolean)
    : [];
  if (statuses.some((value) => !QUEUE_STATUSES.includes(value)))
    throw new QueueError("허용되지 않은 상태값입니다.", 400, "INVALID_STATUS", {
      allowed: QUEUE_STATUSES,
    });
  const source = String(params.source || "").trim();
  if (source && !QUEUE_SOURCES.includes(source))
    throw new QueueError("지원하지 않는 소싱처입니다.", 400, "INVALID_SOURCE", {
      allowed: QUEUE_SOURCES,
    });
  const origin = String(params.origin || "").trim();
  if (origin && !QUEUE_ORIGIN_TAGS.includes(origin))
    throw new QueueError("허용되지 않은 유입 경로입니다.", 400, "INVALID_ORIGIN", {
      allowed: QUEUE_ORIGIN_TAGS,
    });
  const sortParam = String(params.sort || "trending").trim();
  const sort = ["trending", "newest", "oldest"].includes(sortParam) ? sortParam : "trending";
  const limitNumber = Number(params.limit);
  const limit = Number.isFinite(limitNumber)
    ? Math.max(1, Math.min(200, Math.trunc(limitNumber)))
    : 100;

  const filtered = sortItems(
    items.filter(
      (item) =>
        (!statuses.length || statuses.includes(item.status)) &&
        (!source || item.source === source) &&
        (!origin || item.originTag === origin),
    ),
    sort,
  );
  return {
    ok: true,
    items: filtered.slice(0, limit).map(withOpportunity),
    counts,
    total: filtered.length,
    allCount: items.length,
    storage: store.kind,
    filters: { status: statuses, source: source || null, origin: origin || null, sort, limit },
    generatedAt: new Date().toISOString(),
  };
}

/** 목록 응답에만 붙이는 계산값(저장하지 않음): 수익성 소싱 점수. */
function withOpportunity(item) {
  const result = scoreOpportunity({
    ...item,
    marketPrice: undefined,
  });
  return result
    ? { ...item, opportunity: { score: result.score, grade: result.grade, reasons: result.reasons } }
    : item;
}

/* ── 추가 ──────────────────────────────────────────────────────────────── */

export async function enqueueRegisterItem(env, body = {}, now = new Date()) {
  const store = storeOf(env);
  const source = String(body.source || "").trim();
  if (!QUEUE_SOURCES.includes(source))
    throw new QueueError(
      "source는 domeggook·domemae·ownerclan·domesin 중 하나여야 합니다.",
      400,
      "INVALID_SOURCE",
      { allowed: QUEUE_SOURCES },
    );
  const itemNo = parseText(body.itemNo ?? body.id, "상품코드(itemNo)", {
    max: 80,
    required: true,
  });
  const title = parseText(body.title ?? body.name, "상품명(title)", {
    max: 200,
    required: true,
  });
  const wholesalePrice = parseMoney(body.wholesalePrice, "공급가(wholesalePrice)");
  if (wholesalePrice <= 0)
    throw new QueueError("공급가(wholesalePrice)는 0보다 커야 합니다.", 400, "INVALID_INPUT");
  const shippingFee = parseMoney(body.shippingFee, "배송비(shippingFee)", { optional: true });
  const returnFee = parseMoney(body.returnFee, "반품비(returnFee)", { optional: true });
  const minOrder = parseCount(body.minOrder, "최소주문수량(minOrder)", { min: 1 });
  const stock = parseCount(body.stock, "재고(stock)", { min: 0 });
  const sourceUrl = parseHttpsUrl(body.sourceUrl ?? body.url, "상품 원문 URL(sourceUrl)", {
    required: true,
  });
  const imageUrl = parseHttpsUrl(body.imageUrl, "이미지 URL(imageUrl)");
  const displayTitle = parseText(body.displayTitle, "전시 상품명(displayTitle)", {
    max: 200,
    fallback: title,
  });
  const category = parseText(body.category, "카테고리(category)", { max: 100 });
  const optionsSummary = parseText(body.optionsSummary, "옵션 요약(optionsSummary)", {
    max: 300,
  });
  const note = parseText(body.note, "메모(note)", { max: 500 });
  const originTag = QUEUE_ORIGIN_TAGS.includes(body.originTag)
    ? body.originTag
    : "search";
  const trendScope = parseText(body.trendScope, "급등 순위 범위(trendScope)", { max: 80 }) || null;
  const trendRank = parseCount(body.trendRank, "급등 순위(trendRank)", { min: 1, max: 100000 });

  // ── 강제 안전 가드 1: 역마진 자동 차단 ──
  let lossAssessment = null;
  if (body.marketPrice !== undefined && body.marketPrice !== null && body.marketPrice !== "") {
    lossAssessment = assessResaleMargin({
      wholesalePrice,
      shippingFee: shippingFee ?? 0,
      marketPrice: body.marketPrice,
      coupangFeeRate:
        Number(body.coupangFeeRate) > 1
          ? Number(body.coupangFeeRate) / 100
          : Number(body.coupangFeeRate) || DEFAULT_COUPANG_FEE_RATE,
    });
  }
  if (body.isLoss === true || body.blockRegistration === true || lossAssessment?.isLoss === true) {
    throw new QueueError(
      "역마진 상품이라 등록 대기열에 담을 수 없습니다." +
        (lossAssessment?.isLoss
          ? ` 쿠팡 최저가 ${lossAssessment.marketPrice.toLocaleString("ko-KR")}원 - 100원에서 순마진 ${lossAssessment.netProfit.toLocaleString("ko-KR")}원입니다.`
          : ""),
      400,
      "LOSS_BLOCKED",
      lossAssessment ? { assessment: lossAssessment } : {},
    );
  }

  // ── 강제 안전 가드 2: 동일 source+itemNo 활성 항목 중복 차단 ──
  const items = await allItems(store);
  const duplicate = items.find(
    (item) =>
      item.source === source &&
      item.itemNo === itemNo &&
      ACTIVE_STATUSES.includes(item.status),
  );
  if (duplicate)
    throw new QueueError(
      "이미 등록 대기열에 있는 상품입니다.",
      409,
      "DUPLICATE",
      { existing: duplicate },
    );

  const { warnings, requiresHold } = buildWarnings({
    stock,
    minOrder,
    shippingFee,
    kcRequired: body.kcRequired,
    kcCheck: body.kcCheck,
    needsKcCheck: body.needsKcCheck,
    kcFlag: body.kcFlag,
    warnings: body.warnings,
  });
  // ── 안전 가드 3: 상품명 규정 검사(건기식 금지 표현 등). 차단 표현이면 보류로 담는다. ──
  const compliance = checkListingCompliance({ title: displayTitle, category });
  let holdForCompliance = false;
  for (const finding of compliance.findings.filter((f) => f.severity === "block")) {
    const text = `규정 위반 의심: '${finding.match}'`;
    if (!warnings.includes(text)) warnings.push(text);
    holdForCompliance = true;
  }

  let recommendedPrice = parseMoney(body.recommendedPrice, "권장 판매가(recommendedPrice)", {
    optional: true,
  });
  if (recommendedPrice !== null && recommendedPrice <= 0)
    throw new QueueError("권장 판매가(recommendedPrice)는 0보다 커야 합니다.", 400, "INVALID_INPUT");
  if (recommendedPrice === null && shippingFee !== null) {
    try {
      recommendedPrice = calculateSafePrice(wholesalePrice, shippingFee).salePrice;
    } catch {
      recommendedPrice = null;
    }
  }
  let expectedProfit = parseMoney(body.expectedProfit, "예상 이익(expectedProfit)", {
    optional: true,
  });
  if (expectedProfit === null)
    expectedProfit = profitFor(recommendedPrice, wholesalePrice, shippingFee);
  // ── 강제 안전 가드 1-2: 지정한 권장 판매가 자체가 역마진이면 담지 않는다. ──
  const computedProfit = profitFor(recommendedPrice, wholesalePrice, shippingFee);
  if (computedProfit !== null && computedProfit < 0)
    throw new QueueError(
      "권장 판매가가 역마진입니다(예상 이익 " + computedProfit.toLocaleString("ko-KR") + "원).",
      400,
      "LOSS_BLOCKED",
    );

  const at = now.toISOString();
  const status = requiresHold || holdForCompliance ? "hold" : "queued";
  const item = {
    id: makeId(),
    source,
    itemNo,
    title,
    displayTitle,
    wholesalePrice,
    shippingFee,
    returnFee,
    recommendedPrice,
    expectedProfit,
    minOrder,
    stock,
    imageUrl,
    sourceUrl,
    category,
    optionsSummary,
    warnings,
    status,
    wingProductId: null,
    wingUrl: null,
    note,
    originTag,
    trendScope,
    trendRank,
    createdAt: at,
    updatedAt: at,
    history: [
      {
        at,
        action: "created",
        from: null,
        to: status,
        note: warnings.length ? warnings.join(", ") : "",
      },
    ],
  };
  await store.put(item);
  return { ok: true, item, storage: store.kind };
}

/* ── 상태·필드 갱신 ─────────────────────────────────────────────────────── */

export async function patchRegisterItem(env, id, body = {}, now = new Date()) {
  const store = storeOf(env);
  const itemId = String(id || "").trim();
  if (!itemId) throw new QueueError("항목 id가 필요합니다.", 400, "INVALID_INPUT");
  const existing = await store.get(itemId);
  if (!existing)
    throw new QueueError("등록 대기열에서 항목을 찾을 수 없습니다.", 404, "NOT_FOUND");

  const item = { ...existing, history: [...(existing.history || [])] };
  const changes = [];
  const previousStatus = item.status;

  if (body.status !== undefined) {
    const next = String(body.status || "").trim();
    if (!QUEUE_STATUSES.includes(next))
      throw new QueueError("허용되지 않은 상태값입니다.", 400, "INVALID_STATUS", {
        allowed: QUEUE_STATUSES,
      });
    if (next !== previousStatus) {
      const allowed = STATUS_TRANSITIONS[previousStatus] || [];
      if (!allowed.includes(next))
        throw new QueueError(
          `'${previousStatus}' 상태에서 '${next}'(으)로 바꿀 수 없습니다.`,
          400,
          "INVALID_TRANSITION",
          { from: previousStatus, to: next, allowed },
        );
      item.status = next;
      changes.push(`status:${previousStatus}→${next}`);
    }
  }

  if (body.wingProductId !== undefined) {
    const wingId = parseText(body.wingProductId, "WING 상품ID(wingProductId)", { max: 40 });
    if (wingId !== (item.wingProductId || "")) {
      item.wingProductId = wingId || null;
      changes.push("wingProductId");
    }
  }
  if (body.wingUrl !== undefined) {
    const wingUrl = parseHttpsUrl(body.wingUrl, "WING 상품 URL(wingUrl)");
    if (wingUrl !== (item.wingUrl || "")) {
      item.wingUrl = wingUrl || null;
      changes.push("wingUrl");
    }
  }
  if (body.note !== undefined) {
    const note = parseText(body.note, "메모(note)", { max: 500 });
    if (note !== (item.note || "")) {
      item.note = note;
      changes.push("note");
    }
  }
  if (body.displayTitle !== undefined) {
    const displayTitle = parseText(body.displayTitle, "전시 상품명(displayTitle)", {
      max: 200,
      required: true,
    });
    if (displayTitle !== item.displayTitle) {
      // 바꾼 상품명도 규정 검사를 다시 한다(담을 때만 검사하면 금지 표현으로 바꿔 우회 가능).
      const recheck = checkListingCompliance({ title: displayTitle, category: item.category });
      if (recheck.findings.some((f) => f.severity === "block"))
        throw new QueueError(
          "상품명에 규정 위반 의심 표현이 있습니다: " +
            recheck.findings.filter((f) => f.severity === "block").map((f) => f.match).join(", "),
          400,
          "COMPLIANCE_BLOCKED",
        );
      item.displayTitle = displayTitle;
      changes.push("displayTitle");
    }
  }
  if (body.recommendedPrice !== undefined) {
    const recommendedPrice = parseMoney(body.recommendedPrice, "권장 판매가(recommendedPrice)", {
      optional: true,
    });
    if (recommendedPrice !== null && recommendedPrice <= 0)
      throw new QueueError("권장 판매가(recommendedPrice)는 0보다 커야 합니다.", 400, "INVALID_INPUT");
    const nextProfit = profitFor(recommendedPrice, item.wholesalePrice, item.shippingFee);
    if (nextProfit !== null && nextProfit < 0)
      throw new QueueError("권장 판매가가 역마진입니다(예상 이익 " + nextProfit.toLocaleString("ko-KR") + "원).", 400, "LOSS_BLOCKED");
    if (recommendedPrice !== item.recommendedPrice) {
      item.recommendedPrice = recommendedPrice;
      item.expectedProfit = profitFor(recommendedPrice, item.wholesalePrice, item.shippingFee);
      changes.push("recommendedPrice");
    }
  }
  if (body.expectedProfit !== undefined) {
    const expectedProfit = parseMoney(body.expectedProfit, "예상 이익(expectedProfit)", {
      optional: true,
    });
    if (expectedProfit !== item.expectedProfit) {
      item.expectedProfit = expectedProfit;
      changes.push("expectedProfit");
    }
  }
  if (body.originTag !== undefined) {
    if (!QUEUE_ORIGIN_TAGS.includes(body.originTag))
      throw new QueueError("허용되지 않은 유입 경로입니다.", 400, "INVALID_ORIGIN", {
        allowed: QUEUE_ORIGIN_TAGS,
      });
    if (body.originTag !== item.originTag) {
      item.originTag = body.originTag;
      changes.push("originTag");
    }
  }
  if (body.trendScope !== undefined) {
    const trendScope = parseText(body.trendScope, "급등 순위 범위(trendScope)", { max: 80 }) || null;
    if (trendScope !== item.trendScope) {
      item.trendScope = trendScope;
      changes.push("trendScope");
    }
  }
  if (body.trendRank !== undefined) {
    const trendRank = parseCount(body.trendRank, "급등 순위(trendRank)", { min: 1, max: 100000 });
    if (trendRank !== item.trendRank) {
      item.trendRank = trendRank;
      changes.push("trendRank");
    }
  }

  // 등록완료로 바꿀 때는 WING 상품ID가 있어야 실제 등록 근거가 남는다.
  if (
    item.status === "registered" &&
    previousStatus !== "registered" &&
    !String(item.wingProductId || "").trim()
  )
    throw new QueueError(
      "등록완료로 바꾸려면 WING 상품ID(wingProductId)가 필요합니다.",
      400,
      "WING_ID_REQUIRED",
    );

  if (!changes.length) return { ok: true, item, unchanged: true, storage: store.kind };

  const at = now.toISOString();
  item.updatedAt = at;
  item.history.push({
    at,
    action: item.status !== previousStatus ? "status" : "update",
    from: previousStatus,
    to: item.status,
    changes,
    note: typeof body.historyNote === "string" ? body.historyNote.trim().slice(0, 200) : "",
  });
  await store.put(item);
  return { ok: true, item, storage: store.kind };
}

/* ── 삭제 ──────────────────────────────────────────────────────────────── */

export async function deleteRegisterItem(env, id) {
  const store = storeOf(env);
  const itemId = String(id || "").trim();
  if (!itemId) throw new QueueError("항목 id가 필요합니다.", 400, "INVALID_INPUT");
  const existing = await store.get(itemId);
  if (!existing)
    throw new QueueError("등록 대기열에서 항목을 찾을 수 없습니다.", 404, "NOT_FOUND");
  if (!DELETABLE_STATUSES.includes(existing.status))
    throw new QueueError(
      `'${existing.status}' 상태의 항목은 삭제할 수 없습니다. 먼저 취소해 주세요.`,
      409,
      "DELETE_BLOCKED",
      { allowed: DELETABLE_STATUSES, status: existing.status },
    );
  await store.remove(itemId);
  return { ok: true, deleted: itemId, storage: store.kind };
}

/* ── HTTP 라우팅 ────────────────────────────────────────────────────────── */

async function authorized(request, env) {
  // APP_ADMIN_TOKEN 또는 REGISTER_QUEUE_TOKEN이 설정돼 있으면 일정 시간 비교로 확인한다.
  return (await checkAccess(request, env)).ok;
}

async function readQueueJson(request) {
  const type = request.headers.get("Content-Type") || "";
  if (!type.includes("application/json"))
    throw new QueueError("JSON 형식으로 요청해주세요.", 415, "UNSUPPORTED_MEDIA_TYPE");
  const text = await request.text();
  if (text.length > 32000)
    throw new QueueError("요청 데이터가 너무 큽니다.", 413, "PAYLOAD_TOO_LARGE");
  try {
    const body = JSON.parse(text);
    if (!body || Array.isArray(body) || typeof body !== "object")
      throw new Error("shape");
    return body;
  } catch {
    throw new QueueError("올바른 JSON 객체가 필요합니다.", 400, "INVALID_JSON");
  }
}

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });

/**
 * /api/register-queue 및 /api/register-queue/:id 요청을 처리한다.
 * @returns {Promise<Response>}
 */
export async function handleRegisterQueue(request, env = {}, url) {
  const pathname = url.pathname;
  const rest = pathname.startsWith("/api/register-queue/")
    ? decodeURIComponent(pathname.slice("/api/register-queue/".length))
    : "";
  try {
    if (!rest) {
      if (request.method === "GET") {
        // 공급가·예상이익·메모·WING ID가 담기므로 토큰을 설정했다면 조회도 막는다.
        if (!(await authorized(request, env)))
          return json({ ok: false, error: "등록 대기열 토큰이 필요합니다.", code: "UNAUTHORIZED" }, 401);
        const params = Object.fromEntries(url.searchParams);
        return json(await listRegisterQueue(env, params));
      }
      if (request.method === "POST") {
        if (!(await authorized(request, env)))
          return json({ ok: false, error: "등록 대기열 토큰이 필요합니다.", code: "UNAUTHORIZED" }, 401);
        const body = await readQueueJson(request);
        const result = await enqueueRegisterItem(env, body);
        return json(result, 201);
      }
      return json(
        { ok: false, error: "GET 또는 POST 요청만 지원합니다." },
        405,
        { Allow: "GET, POST" },
      );
    }
    if (rest.includes("/"))
      return json({ ok: false, error: "요청한 API를 찾을 수 없습니다." }, 404);
    if (request.method !== "PATCH" && request.method !== "DELETE")
      return json(
        { ok: false, error: "PATCH 또는 DELETE 요청만 지원합니다." },
        405,
        { Allow: "PATCH, DELETE" },
      );
    if (!(await authorized(request, env)))
      return json({ ok: false, error: "등록 대기열 토큰이 필요합니다.", code: "UNAUTHORIZED" }, 401);
    if (request.method === "DELETE")
      return json(await deleteRegisterItem(env, rest));
    const body = await readQueueJson(request);
    return json(await patchRegisterItem(env, rest, body));
  } catch (error) {
    const status = error instanceof QueueError ? error.status : error?.status || 500;
    return json(
      {
        ok: false,
        error:
          error instanceof QueueError
            ? error.message
            : "요청을 처리하지 못했습니다. 잠시 후 다시 시도해주세요.",
        code: error instanceof QueueError ? error.code : "INTERNAL_ERROR",
        detail: error?.detail || undefined,
      },
      status,
    );
  }
}
