/**
 * API 접근 제어와 호출량 제한.
 *
 * - APP_ADMIN_TOKEN(Worker secret)을 설정하면 비용·쓰기 API(AI 생성, 상품 등록, URL 분석,
 *   운영팀 실행, 대기열 변경 등)는 X-App-Token(또는 Authorization: Bearer) 헤더가 맞아야 한다.
 * - 미설정이면 기존처럼 열려 있다(하위 호환). /api/health가 auth:"open" 경고를 낸다.
 * - 쿠팡 WING 실제 등록(/api/register-product)은 토큰 미설정이어도 막는다(fail-closed).
 */

const encoder = new TextEncoder();

async function digest(value) {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(String(value))),
  );
}

/** 길이와 무관하게 일정 시간 비교(해시 후 XOR). */
export async function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function tokenFrom(request) {
  const header =
    request.headers.get("X-App-Token") ||
    request.headers.get("X-Register-Queue-Token") ||
    (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return header.trim();
}

/** 설정된 관리자 토큰(APP_ADMIN_TOKEN 우선, 예전 REGISTER_QUEUE_TOKEN도 인정). */
export function adminToken(env = {}) {
  return env.APP_ADMIN_TOKEN || env.REGISTER_QUEUE_TOKEN || "";
}

export function authMode(env = {}) {
  return adminToken(env) ? "token" : "open";
}

/**
 * @param {{failClosed?: boolean}} options failClosed=true면 토큰 미설정 시에도 거부
 * @returns {Promise<{ok:boolean,status?:number,error?:string,code?:string}>}
 */
export async function checkAccess(request, env = {}, options = {}) {
  const expected = adminToken(env);
  if (!expected) {
    if (options.failClosed)
      return {
        ok: false,
        status: 403,
        code: "TOKEN_NOT_CONFIGURED",
        error:
          "실제 등록은 관리자 토큰(APP_ADMIN_TOKEN)을 설정한 뒤에만 허용됩니다.",
      };
    return { ok: true };
  }
  if (await safeEqual(tokenFrom(request), expected)) return { ok: true };
  return {
    ok: false,
    status: 401,
    code: "UNAUTHORIZED",
    error: "관리자 토큰이 필요합니다. 화면 오른쪽 위 '수익 연구소 > 접근 토큰'에 입력하세요.",
  };
}

/* ── 아이솔레이트 단위 호출량 제한(최선 노력) ──────────────────────────── */
const buckets = new Map();
const MAX_KEYS = 2000;

export function resetRateLimits() {
  buckets.clear();
}

/**
 * 고정 창(window) 방식. 같은 아이솔레이트 안에서만 유효하지만 폭주·남용을 크게 줄인다.
 * @returns {{ok:boolean, retryAfter?:number, remaining?:number}}
 */
export function rateLimit(key, limit = 10, windowMs = 60000, now = Date.now()) {
  if (buckets.size > MAX_KEYS) buckets.clear();
  const slot = buckets.get(key);
  if (!slot || now - slot.start >= windowMs) {
    buckets.set(key, { start: now, count: 1 });
    return { ok: true, remaining: limit - 1 };
  }
  if (slot.count >= limit)
    return { ok: false, retryAfter: Math.ceil((slot.start + windowMs - now) / 1000) };
  slot.count += 1;
  return { ok: true, remaining: limit - slot.count };
}

export function clientKey(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "anon"
  );
}

/** 경로별 분당 한도. 목록에 없는 경로는 제한하지 않는다. */
export const RATE_LIMITS = {
  "/api/generate-seo": 12,
  "/api/ai/listing-pack": 6,
  "/api/analyze-url": 20,
  "/api/analyze-urls": 6,
  "/api/monitor/check": 6,
  "/api/agents/run": 6,
  "/api/register-product": 6,
  "/api/supplier-compare": 10,
};

/** 토큰이 설정됐을 때 보호하는 경로(쓰기·비용 발생). */
export const PROTECTED_ROUTES = new Set([
  "/api/generate-seo",
  "/api/ai/listing-pack",
  "/api/analyze-url",
  "/api/analyze-urls",
  "/api/monitor/check",
  "/api/agents/run",
  "/api/supplier-compare",
]);
