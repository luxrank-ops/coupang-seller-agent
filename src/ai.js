/**
 * 상위 AI 모델(Arena API: Claude Opus·GPT 계열 등) 연동과 '등록 패키지' 생성.
 *
 * 공급자 우선순위: Arena(ARENA_API_KEY) → Gemini(GEMINI_API_KEY) → OpenAI(OPENAI_API_KEY).
 * 키는 Worker secret으로만 넣는다. 결과는 규정 검사(compliance)를 통과한 것만 '추천'으로 표시한다.
 */
import { SourcingError } from "./sourcing.js";
import { checkListingCompliance, sanitizeTitle } from "../public/lib/compliance.js";

export const ARENA_ENDPOINT = "https://api.arena.ai/v1/chat/completions";
export const DEFAULT_ARENA_MODEL = "claude-opus-5-6";
const ATTEMPT_TIMEOUT_MS = 45000;

export function aiProviders(env = {}) {
  const list = [];
  if (env.ARENA_API_KEY) list.push("arena");
  if (env.GEMINI_API_KEY) list.push("gemini");
  if (env.OPENAI_API_KEY) list.push("openai");
  return list;
}

/** 텍스트에서 첫 JSON 객체를 꺼낸다(코드펜스·앞뒤 설명 허용). */
export function extractJson(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("empty");
  const cleaned = text.replace(/```(?:json)?/gi, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("json");
    return JSON.parse(cleaned.slice(start, end + 1));
  }
}

async function callArena(env, system, user, fetcher, maxTokens) {
  const response = await fetcher(ARENA_ENDPOINT, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.ARENA_API_KEY}`,
      "User-Agent": "coupang-seller-agent/2.0",
    },
    body: JSON.stringify({
      model: env.ARENA_MODEL || DEFAULT_ARENA_MODEL,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!response.ok) throw new Error("arena HTTP " + response.status);
  const data = await response.json();
  return {
    text: data.choices?.[0]?.message?.content || "",
    model: data.model || env.ARENA_MODEL || DEFAULT_ARENA_MODEL,
    cost: data.usage?.cost ?? null,
  };
}

async function callGemini(env, system, user, fetcher) {
  const model = env.GEMINI_MODEL || "gemini-3.5-flash";
  const response = await fetcher(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: system + "\n\n" + user }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    },
  );
  if (!response.ok) throw new Error("gemini HTTP " + response.status);
  const data = await response.json();
  return { text: data.candidates?.[0]?.content?.parts?.[0]?.text || "", model, cost: null };
}

async function callOpenai(env, system, user, fetcher) {
  const model = env.OPENAI_MODEL || "gpt-4o-mini";
  const response = await fetcher("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
    }),
  });
  if (!response.ok) throw new Error("openai HTTP " + response.status);
  const data = await response.json();
  return { text: data.choices?.[0]?.message?.content || "", model, cost: null };
}

/** 설정된 공급자를 순서대로 시도해 JSON 객체를 돌려준다. */
export async function callJsonLLM(env, system, user, options = {}) {
  const fetcher = options.fetcher || fetch;
  const providers = aiProviders(env);
  if (!providers.length) return null;
  let cause;
  for (const provider of providers) {
    try {
      const out =
        provider === "arena"
          ? await callArena(env, system, user, fetcher, options.maxTokens || 3000)
          : provider === "gemini"
            ? await callGemini(env, system, user, fetcher)
            : await callOpenai(env, system, user, fetcher);
      const data = extractJson(out.text);
      // null·배열·빈 객체는 '성공'이 아니므로 다음 공급자로 넘어간다.
      if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length)
        throw new Error(provider + ": JSON 객체가 비어 있음");
      return { provider, model: out.model, cost: out.cost, data };
    } catch (error) {
      cause = error;
    }
  }
  throw new SourcingError(
    "AI 응답을 받지 못했습니다(" + String(cause?.message || cause).slice(0, 100) + ").",
    502,
  );
}

export const LISTING_PACK_PROMPT = `당신은 쿠팡 마켓플레이스 상위 셀러의 상품 등록 전문가입니다.
규칙:
- 입력에 있는 사실만 사용합니다. 수량·함량·인증·효능·브랜드·원산지를 지어내지 않습니다.
- 건강기능식품이면 질병 예방·치료, 의약품 오인, 체험기, 전문가 추천, 효과 보장 표현을 절대 쓰지 않고,
  입력에 있는 식약처 인정 기능성 문구만 씁니다.
- 상품명: '브랜드 + 제품명 + 핵심 속성 + 용량/수량' 순서, 50~90자, 특수문자 장식·홍보 문구(무료배송·특가·할인) 금지.
- 검색어: 쿠팡 고객이 실제로 칠 만한 구매 의도 키워드(용도·대상·상황·규격) 위주, 중복·브랜드 도용 금지.
다음 JSON만 반환합니다:
{"titles":["상품명 후보 3개"],"searchTags":["검색어 최대 20개"],"sellingPoints":["핵심 장점 3~5개(사실 기반)"],
 "detailSections":[{"heading":"상세페이지 소제목","body":"2~3문장"}],
 "faq":[{"q":"구매 전 자주 묻는 질문","a":"사실 기반 답변 또는 '판매자 확인 필요'"}],
 "targetCustomers":["주요 구매자 2~3개"],"checkBeforeSale":["판매 전 판매자가 확인할 사실 2~4개"]}`;

const strList = (value, max, len) =>
  (Array.isArray(value) ? value : [])
    .filter((v) => typeof v === "string" && v.trim())
    .slice(0, max)
    .map((v) => v.trim().slice(0, len));

/** AI 응답을 안전한 모양으로 정리하고 규정 검사 결과를 붙인다. */
export function normalizeListingPack(raw, info = {}) {
  const data = raw && typeof raw === "object" ? raw : {};
  const titles = strList(data.titles, 3, 120).map((t) => sanitizeTitle(t)).filter(Boolean);
  const searchTags = [...new Set(strList(data.searchTags, 20, 40))];
  const sellingPoints = strList(data.sellingPoints, 5, 200);
  const detailSections = (Array.isArray(data.detailSections) ? data.detailSections : [])
    .filter((s) => s && typeof s.heading === "string" && typeof s.body === "string")
    .slice(0, 6)
    .map((s) => ({ heading: s.heading.slice(0, 60), body: s.body.slice(0, 600) }));
  const faq = (Array.isArray(data.faq) ? data.faq : [])
    .filter((f) => f && typeof f.q === "string" && typeof f.a === "string")
    .slice(0, 5)
    .map((f) => ({ q: f.q.slice(0, 120), a: f.a.slice(0, 300) }));
  const description = [
    ...sellingPoints,
    ...detailSections.map((s) => s.heading + " " + s.body),
    ...faq.map((f) => f.q + " " + f.a),
  ].join("\n");
  const titleChecks = titles.map((title) => ({
    title,
    ...checkListingCompliance({ title, tags: [], description: "", category: info.category }), // 태그는 bodyCheck에서 검사
  }));
  const best = titleChecks.filter((t) => !t.blocked).sort((a, b) => b.score - a.score)[0] || null;
  const bodyCheck = checkListingCompliance({
    title: best?.title || info.name || "",
    tags: searchTags,
    description,
    category: info.category,
  });
  return {
    titles: titleChecks.map(({ title, score, blocked, findings }) => ({ title, score, blocked, findings })),
    recommendedTitle: best?.title || null,
    searchTags,
    sellingPoints,
    detailSections,
    faq,
    targetCustomers: strList(data.targetCustomers, 3, 60),
    checkBeforeSale: strList(data.checkBeforeSale, 4, 160),
    compliance: bodyCheck,
  };
}

/**
 * 상품 1개의 등록 패키지(상품명 3안·태그·상세 구성·FAQ)를 만든다.
 * AI가 없으면 mode:"unavailable"로 알려 주고 만들어 내지 않는다.
 */
export async function generateListingPack(info, env = {}, options = {}) {
  const input = {
    name: String(info?.name || "").trim().slice(0, 160),
    category: String(info?.category || "").slice(0, 100),
    description: String(info?.description || "").slice(0, 3000),
    options: String(info?.options || "").slice(0, 300),
    price: Number.isFinite(Number(info?.price)) ? Number(info.price) : undefined,
  };
  if (!input.name) throw new SourcingError("상품명은 1~160자로 입력해주세요.", 400);
  const result = await callJsonLLM(
    env,
    LISTING_PACK_PROMPT,
    "입력: " + JSON.stringify(input),
    { ...options, maxTokens: 3000 },
  );
  if (!result)
    return {
      ok: true,
      mode: "unavailable",
      note: "AI 키(ARENA_API_KEY·GEMINI_API_KEY·OPENAI_API_KEY)가 없어 등록 패키지를 만들지 않았습니다.",
      compliance: checkListingCompliance({ title: input.name, description: input.description, category: input.category }),
    };
  return {
    ok: true,
    mode: "ai",
    provider: result.provider,
    model: result.model,
    cost: result.cost,
    pack: normalizeListingPack(result.data, input),
    note: "AI 초안입니다. 함량·인증·구성은 공급사 자료로 직접 확인하세요.",
  };
}
