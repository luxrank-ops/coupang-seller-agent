import { validate, ComplianceBody, ListingPackBody, WingReportBody, RegisterProductBody } from "./schemas.js";
import { SOURCES, KEYWORDS } from "../public/lib/sources.js";
import {
  assessResaleMargin,
  DEFAULT_COUPANG_FEE_RATE,
  DEFAULT_PRICE_UNDERCUT,
  normalizeMarketPrices,
} from "../public/lib/margin.js";
import { generateProductSeo } from "./prompt.js";
import {
  getDomeggookItem,
  getDomemaeItem,
  probeDomeggook,
  probeDomemae,
  searchDomeggook,
  searchDomemae,
  SourcingError,
} from "./sourcing.js";
import {
  getDomesinItem,
  probeDomesin,
  searchDomesin,
} from "./domesin.js";
import { probeOwnerclan, searchOwnerclan, ownerclanConfigured } from "./ownerclan.js";
import { searchIdeaProducts } from "./ideaDiscovery.js";
import { buildRegistrationQueue, collectTrending } from "./trending.js";
import {
  buildAgentsStatus,
  listRuns,
  recordRun,
  runAgent,
} from "./agents.js";
import {
  probeWing,
  registerSellerProduct,
  wingConfigured,
  wingNotes,
} from "./wing.js";
import { analyzeProductUrl, analyzeProductUrls } from "./urlAnalyzer.js";
import { checkMonitoredProducts } from "./monitor.js";
import {
  handleRegisterQueue,
  RegisterQueueDurableObject,
} from "./registerQueue.js";
import { getSnsMatch, getSnsTrends } from "./snsTrends.js";
import {
  authMode,
  checkAccess,
  clientKey,
  PROTECTED_ROUTES,
  rateLimit,
  RATE_LIMITS,
} from "./auth.js";
import { aiProviders, generateListingPack } from "./ai.js";
import {
  getDailyActions,
  listWingJobs,
  reportWingJob,
  runAutopilot,
} from "./autopilot.js";
import {
  calculateUnitEconomics,
  feeRateForCategory,
  recommendPrice,
  salesNeededForGoal,
  suggestBundles,
} from "../public/lib/profit.js";
import { checkListingCompliance, sanitizeTitle } from "../public/lib/compliance.js";
import { rankSuppliers } from "../public/lib/opportunity.js";

// Durable Object 클래스는 워커 엔트리에서 export 해야 바인딩된다.
export { RegisterQueueDurableObject };

const jsonHeaders = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...jsonHeaders, ...headers },
  });

async function readJson(request) {
  if (!request.headers.get("Content-Type")?.includes("application/json"))
    throw new SourcingError("JSON 형식으로 요청해주세요.", 415);
  const text = await request.text();
  if (text.length > 16000)
    throw new SourcingError("요청 데이터가 너무 큽니다.", 413);
  try {
    const body = JSON.parse(text);
    if (!body || Array.isArray(body) || typeof body !== "object")
      throw new Error("shape");
    return body;
  } catch {
    throw new SourcingError("올바른 JSON 객체가 필요합니다.", 400);
  }
}

const CACHE_SECONDS = 60;

async function cachedJson(ctx, url, key, compute, ttl = CACHE_SECONDS) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache) return json(await compute());
  const cacheUrl = new URL("/api/_cache", url.origin);
  cacheUrl.search = key;
  const cacheKey = new Request(cacheUrl.toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const response = json(await compute(), 200, {
    "Cache-Control": `public, max-age=${ttl}`,
  });
  try {
    if (ctx?.waitUntil) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  } catch {
    /* 캐시 저장 실패는 조회 결과에 영향을 주지 않는다. */
  }
  return response;
}

function integrations(env) {
  return {
    domeggook: Boolean(env.DOMEGGOOK_API_KEY),
    // 도매매는 도매꾹 Open API 키를 market=supply 로 함께 쓴다.
    domemae: Boolean(env.DOMEGGOOK_API_KEY),
    // 도매의신은 판매회원 전용 Open API 키(DOMESIN_API_KEY)를 따로 쓴다.
    domesin: Boolean(env.DOMESIN_API_KEY),
    ownerclan: ownerclanConfigured(env),
    wing: wingConfigured(env),
    seo: Boolean(
      env.LLM_PROVIDER === "openai"
        ? env.OPENAI_API_KEY
        : env.LLM_PROVIDER === "arena"
          ? env.ARENA_API_KEY
          : env.GEMINI_API_KEY,
    ),
    ai: aiProviders(env),
    auth: authMode(env),
  };
}

/** 단위 손익 시뮬레이션 입력을 쿼리/본문에서 읽는다. */
function profitInput(source = {}) {
  const pick = (key) => (source[key] === undefined ? undefined : source[key]);
  const feeRate =
    pick("coupangFeeRate") !== undefined && pick("coupangFeeRate") !== ""
      ? pick("coupangFeeRate")
      : feeRateForCategory(pick("category") || pick("name") || "");
  return {
    salePrice: pick("salePrice"),
    wholesalePrice: pick("wholesalePrice"),
    shippingFee: pick("shippingFee") ?? 0,
    packagingCost: pick("packagingCost") ?? 0,
    coupangFeeRate: feeRate,
    adRate: pick("adRate") ?? 0,
    returnRate: pick("returnRate") ?? 0,
    returnCost: pick("returnCost") ?? 0,
    vatMode: pick("vatMode"),
    purchaseHasInvoice: pick("purchaseHasInvoice") === false || pick("purchaseHasInvoice") === "false" ? false : true,
    competitorPrice: pick("competitorPrice") ?? pick("marketPrice"),
    minMarginRate: pick("minMarginRate"),
    targetMarginRate: pick("targetMarginRate"),
  };
}

function simulateProfit(source = {}) {
  const input = profitInput(source);
  const economics =
    input.salePrice !== undefined && input.salePrice !== ""
      ? calculateUnitEconomics(input)
      : null;
  const recommendation = recommendPrice(input);
  const bundles = suggestBundles({ ...input, targetMarginRate: input.targetMarginRate ?? 20 });
  const unitProfit = economics?.netProfit ?? recommendation.economics?.netProfit;
  return {
    ok: true,
    input: { ...input, coupangFeeRate: Number(input.coupangFeeRate) },
    economics,
    recommendation,
    bundles,
    goal: source.monthlyGoal ? salesNeededForGoal(unitProfit, source.monthlyGoal) : null,
    note: "추정치입니다. 수수료율은 WING 카테고리 화면, 부가세는 세무 신고 기준으로 최종 확인하세요.",
  };
}

async function supplierCompare(env, url) {
  const q = (url.searchParams.get("q") || "").trim();
  if (q.length < 2 || q.length > 100)
    throw new SourcingError("검색어는 2~100자로 입력해주세요.", 400);
  const params = new URLSearchParams({ q, pageSize: "30" });
  const tasks = [];
  if (env.DOMEGGOOK_API_KEY) {
    tasks.push(["domeggook", searchDomeggook(env, params)]);
    tasks.push(["domemae", searchDomemae(env, params)]);
  }
  if (env.DOMESIN_API_KEY) tasks.push(["domesin", searchDomesin(env, params)]);
  const settled = await Promise.allSettled(tasks.map(([, p]) => p));
  const candidates = [];
  const sources = {};
  settled.forEach((r, i) => {
    const id = tasks[i][0];
    sources[id] = r.status === "fulfilled" ? (r.value.products || []).length : "error";
    if (r.status === "fulfilled") candidates.push(...(r.value.products || []));
  });
  const reference = {
    name: url.searchParams.get("name") || q,
    wholesalePrice: url.searchParams.get("wholesalePrice"),
    shippingFee: url.searchParams.get("shippingFee"),
  };
  const ranked = rankSuppliers(reference, candidates).slice(0, 15).map((c) => ({
    name: c.name,
    sourceName: c.sourceName,
    sourceId: c.sourceId,
    url: c.url,
    imageUrl: c.imageUrl,
    wholesalePrice: c.wholesalePrice,
    shippingFee: c.shippingFee,
    landedCost: c.landedCost,
    minOrder: c.minOrder,
    similarity: c.similarity,
    savingVsReference: c.savingVsReference,
  }));
  return {
    ok: true,
    query: q,
    sources,
    count: ranked.length,
    results: ranked,
    note: "이름·규격 유사도로 고른 후보입니다. 함량·정수·구성은 상세페이지에서 반드시 대조하세요.",
  };
}

async function searchLive(env, url, ctx) {
  const source = url.searchParams.get("source") || "domeggook";
  const keyword = (url.searchParams.get("q") || "").trim();
  if (keyword.length > 100)
    throw new SourcingError("검색어는 100자 이내로 입력해주세요.", 400);
  if (source === "ownerclan") {
    // 오너클랜 검색 API는 응답이 수십 초까지 느려질 때가 있어 성공 결과를 10분간 재사용한다.
    const ownerclanKey = new URLSearchParams({
      source,
      q: keyword,
      cursor: url.searchParams.get("cursor") || "",
      minPrice: url.searchParams.get("minPrice") || "",
      maxPrice: url.searchParams.get("maxPrice") || "",
      pageSize: url.searchParams.get("pageSize") || "24",
    }).toString();
    return cachedJson(
      ctx,
      url,
      "ownerclan:" + ownerclanKey,
      () => searchOwnerclan(env, url.searchParams),
      600,
    );
  }
  if (source !== "domeggook" && source !== "domemae" && source !== "domesin")
    throw new SourcingError("지원하지 않는 소싱처입니다.", 400);
  if (source === "domesin") {
    // 도매의신은 API에 키워드 검색이 없어 캐시된 상품 풀(약 12분)을 걸러 돌려준다.
    // 응답 캐시도 5분 두어 같은 검색어를 반복 호출해도 상류 요청이 늘지 않게 한다.
    const domesinKey = new URLSearchParams({
      source,
      q: keyword,
      page: url.searchParams.get("page") || "1",
      pageSize: url.searchParams.get("pageSize") || "40",
      minPrice: url.searchParams.get("minPrice") || "",
      maxPrice: url.searchParams.get("maxPrice") || "",
      singleOrder: url.searchParams.get("singleOrder") || "",
      freeShipping: url.searchParams.get("freeShipping") || "",
      sort: url.searchParams.get("sort") || "",
    }).toString();
    return cachedJson(
      ctx,
      url,
      "domesin:" + domesinKey,
      () => searchDomesin(env, url.searchParams),
      300,
    );
  }
  const cacheKey = new URLSearchParams({
    source,
    q: keyword,
    page: url.searchParams.get("page") || "1",
    pageSize: url.searchParams.get("pageSize") || "40",
    minPrice: url.searchParams.get("minPrice") || "",
    maxPrice: url.searchParams.get("maxPrice") || "",
    singleOrder: url.searchParams.get("singleOrder") || "",
    freeShipping: url.searchParams.get("freeShipping") || "",
    category: url.searchParams.get("category") || "",
    sort: url.searchParams.get("sort") || "",
  }).toString();
  return cachedJson(ctx, url, cacheKey, () =>
    source === "domemae"
      ? searchDomemae(env, url.searchParams)
      : searchDomeggook(env, url.searchParams),
  );
}

export default {
  // Cron(wrangler.toml [triggers]): 등록 대기열 상품의 공급사 품절·가격을 자동 점검한다.
  async scheduled(controller, env = {}, ctx = {}) {
    const job = runAutopilot(env, { ctx }).catch((error) => ({
      ok: false,
      error: String(error?.message || error),
    }));
    if (ctx?.waitUntil) ctx.waitUntil(job);
    return job;
  },

  async fetch(request, env = {}, ctx = {}) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/"))
      return env.ASSETS
        ? env.ASSETS.fetch(request)
        : new Response("Not found", { status: 404 });
    try {
      // 등록 대기열: 목록 GET, 담기 POST, 상태 변경 PATCH, 삭제 DELETE (/api/register-queue[/:id])
      if (
        url.pathname === "/api/register-queue" ||
        url.pathname.startsWith("/api/register-queue/")
      )
        return await handleRegisterQueue(request, env, url);

      const routeMethods = {
        "/api/health": "GET",
        "/api/catalog": "GET",
        "/api/products": "GET",
        "/api/item-detail": "GET",
        "/api/idea-products": "GET",
        "/api/trending": "GET",
        "/api/trending/queue": "GET",
        "/api/sns-trends": "GET",
        "/api/sns-trends/match": "GET",
        "/api/margin/assess": "MULTI",
        "/api/agents/status": "GET",
        "/api/agents/run": "POST",
        "/api/agents/runs": "MULTI",
        "/api/wing/status": "GET",
        "/api/analyze-url": "POST",
        "/api/analyze-urls": "POST",
        "/api/monitor/check": "POST",
        "/api/generate-seo": "POST",
        "/api/register-product": "POST",
        "/api/profit/simulate": "MULTI",
        "/api/compliance/check": "POST",
        "/api/ai/listing-pack": "POST",
        "/api/supplier-compare": "GET",
        "/api/daily-actions": "GET",
        "/api/autopilot/run": "POST",
        "/api/wing-bridge/jobs": "GET",
        "/api/wing-bridge/report": "POST",
      };
      const method = routeMethods[url.pathname];
      if (!method)
        return json({ ok: false, error: "요청한 API를 찾을 수 없습니다." }, 404);
      if (method === "MULTI") {
        if (request.method !== "GET" && request.method !== "POST")
          return json({ ok: false, error: "GET 또는 POST 요청만 지원합니다." }, 405, {
            Allow: "GET, POST",
          });
      } else if (request.method !== method) {
        return json({ ok: false, error: `${method} 요청만 지원합니다.` }, 405, {
          Allow: method,
        });
      }

      // 접근 제어: 비용·쓰기 API는 토큰 설정 시 보호, 실제 등록·WING 브리지는 항상 토큰 필요.
      const failClosed =
        url.pathname === "/api/register-product" ||
        url.pathname.startsWith("/api/wing-bridge/") ||
        url.pathname === "/api/autopilot/run";
      if (failClosed || PROTECTED_ROUTES.has(url.pathname)) {
        const access = await checkAccess(request, env, { failClosed });
        if (!access.ok)
          return json({ ok: false, error: access.error, code: access.code }, access.status);
      }
      const limit = RATE_LIMITS[url.pathname];
      if (limit) {
        const verdict = rateLimit(url.pathname + "|" + clientKey(request), limit);
        if (!verdict.ok)
          return json(
            { ok: false, error: "요청이 너무 잦습니다. 잠시 후 다시 시도해주세요.", code: "RATE_LIMITED" },
            429,
            { "Retry-After": String(verdict.retryAfter) },
          );
      }

      if (url.pathname === "/api/health") {
        const [domeggook, domemae, domesin, ownerclan, wing] = await Promise.all([
          probeDomeggook(env),
          probeDomemae(env),
          probeDomesin(env),
          probeOwnerclan(env),
          probeWing(env),
        ]);
        return json({
          ok: true,
          integrations: integrations(env),
          domeggook,
          domemae,
          domesin,
          ownerclan,
          wing: { ...wing, ...wingNotes(env) },
          version: "2.1.0",
          warnings:
            authMode(env) === "open"
              ? ["APP_ADMIN_TOKEN 미설정: AI·URL 분석 등 비용 API가 공개 상태입니다."]
              : [],
        });
      }

      if (url.pathname === "/api/profit/simulate") {
        const source =
          request.method === "POST" ? await readJson(request) : Object.fromEntries(url.searchParams);
        return json(simulateProfit(source));
      }

      if (url.pathname === "/api/compliance/check") {
        const checked = validate(ComplianceBody, await readJson(request));
        if (!checked.ok) return json(checked, 400);
        const body = checked.data;
        const result = checkListingCompliance({
          title: String(body.title || "").slice(0, 300),
          tags: Array.isArray(body.tags) ? body.tags.slice(0, 40).map(String) : [],
          description: String(body.description || "").slice(0, 8000),
          category: String(body.category || "").slice(0, 100),
        });
        return json({ ok: true, ...result, sanitizedTitle: sanitizeTitle(body.title || "") });
      }

      if (url.pathname === "/api/ai/listing-pack") {
        const checked = validate(ListingPackBody, await readJson(request));
        if (!checked.ok) return json(checked, 400);
        return json(await generateListingPack(checked.data, env));
      }

      if (url.pathname === "/api/supplier-compare") {
        return json(await supplierCompare(env, url));
      }

      if (url.pathname === "/api/daily-actions") {
        return json(await getDailyActions(env));
      }

      if (url.pathname === "/api/autopilot/run") {
        return json(await runAutopilot(env, { ctx, origin: url.origin }));
      }

      if (url.pathname === "/api/wing-bridge/jobs") {
        return json(await listWingJobs(env));
      }

      if (url.pathname === "/api/wing-bridge/report") {
        const checked = validate(WingReportBody, await readJson(request));
        if (!checked.ok) return json(checked, 400);
        const result = await reportWingJob(env, checked.data);
        return json(result, result.ok ? 200 : result.status || 400);
      }


      if (url.pathname === "/api/catalog")
        return json({
          ok: true,
          sources: SOURCES,
          keywords: KEYWORDS,
          integrations: integrations(env),
          wing: wingNotes(env),
        });

      if (url.pathname === "/api/products") {
        const mode = url.searchParams.get("mode") || "live";
        if (mode !== "live")
          throw new SourcingError("지원하지 않는 검색 모드입니다.", 400);
        return await searchLive(env, url, ctx);
      }

      if (url.pathname === "/api/item-detail") {
        const source = url.searchParams.get("source") || "domeggook";
        const no = url.searchParams.get("no") || "";
        if (source === "domeggook") return json(await getDomeggookItem(env, no));
        if (source === "domemae") return json(await getDomemaeItem(env, no));
        if (source === "domesin") return json(await getDomesinItem(env, no));
        throw new SourcingError("상세 조회는 현재 도매꾹·도매매·도매의신만 지원합니다.", 400);
      }

      if (url.pathname === "/api/idea-products") {
        return json(await searchIdeaProducts(env, url.searchParams));
      }

      if (url.pathname === "/api/trending") {
        // 소싱처 공개 순위는 분 단위로 바뀌지 않아 3분간 재사용한다(순위 스냅샷은 별도 키로 보관).
        const cacheKey = new URLSearchParams({
          source: url.searchParams.get("source") || "all",
          q: url.searchParams.get("q") || "",
          limit: url.searchParams.get("limit") || "24",
          stock: url.searchParams.get("stock") || "available",
          singleOrder: url.searchParams.get("singleOrder") || "",
          freeShipping: url.searchParams.get("freeShipping") || "",
          minPrice: url.searchParams.get("minPrice") || "",
          maxPrice: url.searchParams.get("maxPrice") || "",
        }).toString();
        return await cachedJson(
          ctx,
          url,
          "trending:" + cacheKey,
          () => collectTrending(env, url.searchParams, { ctx, origin: url.origin }),
          180,
        );
      }

      if (url.pathname === "/api/sns-trends") {
        // 최근 7일 SNS·검색 인기 키워드 — 엣지·메모리 6시간 캐시, refresh=1이면 다시 수집한다.
        return json(
          await getSnsTrends(env, url, { ctx, origin: url.origin }),
        );
      }

      if (url.pathname === "/api/sns-trends/match") {
        // SNS 키워드의 4대 소싱처 실매칭 요약(도매꾹·도매매·오너클랜·도매의신, 5분 캐시).
        return json(await getSnsMatch(env, url, { ctx, origin: url.origin }));
      }

      if (url.pathname === "/api/trending/queue") {
        // 후보 선정은 화면 표시 개수와 무관하게 넓게 본다.
        const queueParams = new URLSearchParams(url.searchParams);
        queueParams.set("limit", "60");
        const trending = await collectTrending(env, queueParams, {
          ctx,
          origin: url.origin,
        });
        const queue = buildRegistrationQueue(trending.products, {
          limit: url.searchParams.get("limit") || "3",
          registeredToday: url.searchParams.get("registeredToday") || "0",
          // 쿠팡 최저가(상품 id/SKU → 원)를 넘기면 역마진을 자동 판정해 차단한다.
          marketPrices: url.searchParams.get("marketPrices") || "",
        });
        return json({
          ...queue,
          source: trending.source,
          generatedAt: trending.generatedAt,
          baselineDays: trending.baselineDays,
          sources: trending.sources,
          notes: trending.notes,
          endpoint: url.origin + "/api/trending/queue",
        });
      }

      if (url.pathname === "/api/agents/status") {
        const registeredToday = url.searchParams.get("registeredToday") || "0";
        // 실행 로그·현재 상태를 그대로 보여주려고 캐시하지 않고 매번 계산한다(도매몰 3곳 스캔 약 2초).
        return json(
          await buildAgentsStatus(env, {
            origin: url.origin,
            ctx,
            registeredToday,
            fetcher: fetch,
          }),
        );
      }

      if (url.pathname === "/api/agents/run") {
        const body = await readJson(request);
        const result = await runAgent(env, body.team, {
          origin: url.origin,
          ctx,
          registeredToday:
            body.registeredToday ?? url.searchParams.get("registeredToday") ?? "0",
          fetcher: fetch,
        });
        return json(result);
      }

      if (url.pathname === "/api/agents/runs") {
        if (request.method === "GET")
          return json({
            ok: true,
            runs: await listRuns(url.origin, {
              team: url.searchParams.get("team") || "",
              limit: url.searchParams.get("limit") || "8",
            }),
          });
        const body = await readJson(request);
        const run = await recordRun(
          env,
          { ...body, source: body.source === "api" ? "api" : "external" },
          { origin: url.origin, ctx },
        );
        return json({ ok: true, run }, 201);
      }

      if (url.pathname === "/api/wing/status") {
        return json({
          ok: true,
          configured: wingConfigured(env),
          ...(await probeWing(env)),
          ...wingNotes(env),
        });
      }

      if (url.pathname === "/api/margin/assess") {
        // 쿠팡 최저가 -100원 기준 순마진 판정. 등록 전 자동 점검·정기 액션이 쓴다.
        const body = request.method === "POST" ? await readJson(request) : {};
        const source = request.method === "POST" ? body : Object.fromEntries(url.searchParams);
        const assessment = assessResaleMargin({
          wholesalePrice: source.wholesalePrice,
          shippingFee: source.shippingFee,
          marketPrice: source.marketPrice,
          coupangFeeRate:
            source.coupangFeeRate === undefined || source.coupangFeeRate === ""
              ? DEFAULT_COUPANG_FEE_RATE
              : Number(source.coupangFeeRate) > 1
                ? Number(source.coupangFeeRate) / 100
                : Number(source.coupangFeeRate),
          undercut:
            source.undercut === undefined || source.undercut === ""
              ? DEFAULT_PRICE_UNDERCUT
              : source.undercut,
        });
        return json({
          ok: true,
          assessed: Boolean(assessment),
          blockRegistration: assessment?.isLoss === true,
          assessment,
          note: assessment
            ? assessment.isLoss
              ? "쿠팡 최저가 -100원에서 순마진이 0원 이하입니다. 역마진이라 등록 후보에서 차단합니다."
              : assessment.verdict === "thin"
                ? "순마진율이 5% 미만입니다. 자동 등록하지 말고 사람이 확인하세요."
                : "최저가 -100원에서도 흑자입니다."
            : "쿠팡 최저가·공급가·배송비를 모두 확인해야 판정할 수 있습니다(추정하지 않음).",
        });
      }

      if (url.pathname === "/api/analyze-url") {
        const body = await readJson(request);
        const result = await analyzeProductUrl(env, body);
        return json(result);
      }

      if (url.pathname === "/api/analyze-urls") {
        const body = await readJson(request);
        const result = await analyzeProductUrls(env, body);
        return json(result);
      }

      if (url.pathname === "/api/monitor/check") {
        const body = await readJson(request);
        const result = await checkMonitoredProducts(env, body.items || []);
        return json(result);
      }

      if (url.pathname === "/api/register-product") {
        const body = await readJson(request);
        const checked = validate(RegisterProductBody, body);
        if (!checked.ok) return json(checked, 400);
        // 쿠팡 최저가가 함께 전달되면 등록 직전에 역마진을 한 번 더 막는다.
        const guard = assessResaleMargin({
          wholesalePrice: body.wholesalePrice,
          shippingFee: body.shippingFee,
          marketPrice: body.marketPrice,
        });
        if (guard?.isLoss)
          return json(
            {
              ok: false,
              error:
                "역마진 상품이라 등록을 차단했습니다: 쿠팡 최저가 " +
                guard.marketPrice.toLocaleString("ko-KR") +
                "원 - 100원에서 순마진 " +
                guard.netProfit.toLocaleString("ko-KR") +
                "원입니다.",
              code: "LOSS_BLOCKED",
              detail: { code: "LOSS_BLOCKED", ...guard },
            },
            422,
          );
        // 실제 판매가 기준(부가세·수수료 부가세 포함) 손익을 한 번 더 확인한다.
        const actual = calculateUnitEconomics({
          salePrice: body.salePrice,
          wholesalePrice: body.wholesalePrice,
          // 배송비 미상은 점검 로직과 같게 3,000원으로 본다(0원으로 보면 적자를 놓침).
          shippingFee:
            body.shippingFee === undefined || body.shippingFee === null || body.shippingFee === ""
              ? 3000
              : body.shippingFee,
          coupangFeeRate:
            body.coupangFeeRate ?? feeRateForCategory(body.category || body.name || ""),
        });
        // fail-closed: 공급가가 숫자가 아니거나 손익을 계산할 수 없으면 등록하지 않는다.
        if (!(Number(body.wholesalePrice) > 0) || !actual)
          return json(
            { ok: false, code: "MARGIN_UNKNOWN", error: "공급가·판매가를 확인해야 등록할 수 있습니다(손익 계산 불가)." },
            422,
          );
        if (actual && actual.netProfit <= 0)
          return json(
            {
              ok: false,
              code: "LOSS_BLOCKED",
              error:
                "판매가 " +
                actual.salePrice.toLocaleString("ko-KR") +
                "원 기준 부가세 포함 순이익이 " +
                actual.netProfit.toLocaleString("ko-KR") +
                "원이라 등록을 차단했습니다.",
              detail: { code: "LOSS_BLOCKED", ...actual },
            },
            422,
          );
        const result = await registerSellerProduct(env, {
          name: body.name,
          itemName: body.itemName,
          displayProductName: body.displayProductName,
          salePrice: body.salePrice,
          originalPrice: body.originalPrice,
          displayCategoryCode: body.displayCategoryCode,
          notices: body.notices,
          images: body.images,
          attributes: body.attributes,
          description: body.description,
          sku: body.sku,
          deliveryCharge: body.deliveryCharge,
          returnCharge: body.returnCharge,
          outboundShippingTimeDay: body.outboundShippingTimeDay,
          maximumBuyCount: body.maximumBuyCount,
        });
        return json({ ...result, ok: result.ok }, result.ok ? 200 : 502);
      }

      const body = await readJson(request);
      if (
        typeof body.name !== "string" ||
        !body.name.trim() ||
        body.name.length > 160
      )
        throw new SourcingError("상품명은 1~160자로 입력해주세요.", 400);
      const info = {
        name: body.name.trim(),
        category: String(body.category || "").slice(0, 100),
        description: String(body.description || "").slice(0, 2000),
      };
      const generated = await generateProductSeo(info, env);
      return json({ ok: true, ...generated });
    } catch (error) {
      const known = error instanceof SourcingError;
      const status = known ? error.status : error?.status || 502;
      return json(
        {
          ok: false,
          error: known
            ? error.message
            : error?.message &&
                typeof error.message === "string" &&
                status < 500
              ? error.message
              : "요청을 처리하지 못했습니다. 잠시 후 다시 시도해주세요.",
          upstream: known ? error.extra?.upstream : undefined,
          detail: error?.detail || undefined,
        },
        status,
      );
    }
  },
};
