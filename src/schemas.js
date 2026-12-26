/**
 * 요청 본문 검증 스키마 — valibot(https://github.com/open-circle/valibot, MIT).
 * 모듈식이라 쓰는 검증기만 번들에 들어가 Workers 번들 증가가 수 KB 수준이다.
 * 알 수 없는 필드는 허용(looseObject)하고, 타입·범위가 틀린 값만 400으로 거절한다.
 */
import * as v from "valibot";

const text = (max) => v.pipe(v.string("문자열이어야 합니다."), v.maxLength(max, `${max}자 이하로 입력해주세요.`));
/** 숫자 또는 숫자 문자열("12,000" 허용). 비어 있으면 undefined. */
const money = v.pipe(
  v.union([v.number(), v.string(), v.null(), v.undefined()]),
  v.transform((x) => {
    if (x === null || x === undefined || String(x).trim() === "") return undefined;
    const n = Number(String(x).replace(/[,\s원]/g, ""));
    return Number.isFinite(n) ? n : NaN;
  }),
  v.check((n) => n === undefined || (Number.isFinite(n) && n >= 0 && n <= 100_000_000), "0~1억 사이 숫자여야 합니다."),
);

export const ComplianceBody = v.looseObject({
  title: v.optional(text(300), ""),
  tags: v.optional(v.pipe(v.array(v.pipe(v.unknown(), v.transform(String))), v.maxLength(40, "태그는 40개 이하입니다.")), []),
  description: v.optional(text(8000), ""),
  category: v.optional(text(100), ""),
});

export const ListingPackBody = v.looseObject({
  name: v.pipe(v.string("상품명이 필요합니다."), v.trim(), v.minLength(1, "상품명은 1~160자로 입력해주세요."), v.maxLength(160, "상품명은 1~160자로 입력해주세요.")),
  category: v.optional(text(100)),
  description: v.optional(text(3000)),
  options: v.optional(text(300)),
  price: v.optional(money),
});

export const WingReportBody = v.variant("ok", [
  v.looseObject({
    id: v.pipe(v.string(), v.trim(), v.minLength(1, "id가 필요합니다."), v.maxLength(80)),
    ok: v.literal(true),
    wingProductId: v.pipe(v.union([v.string(), v.number()]), v.transform(String), v.trim(), v.regex(/^\d{1,20}$/, "wingProductId는 숫자여야 합니다.")),
    wingUrl: v.optional(v.pipe(v.string(), v.url(), v.startsWith("https://"))),
  }),
  v.looseObject({
    id: v.pipe(v.string(), v.trim(), v.minLength(1, "id가 필요합니다."), v.maxLength(80)),
    ok: v.literal(false),
    error: v.optional(text(2000)),
  }),
], "ok는 true 또는 false여야 합니다.");

export const RegisterProductBody = v.looseObject({
  name: v.optional(text(200)),
  salePrice: v.optional(money),
  wholesalePrice: v.optional(money),
  shippingFee: v.optional(money),
  marketPrice: v.optional(money),
});

/** 검증 성공이면 {ok:true,data}, 실패면 {ok:false,error,issues} (첫 오류 메시지를 한국어로). */
export function validate(schema, body) {
  const result = v.safeParse(schema, body ?? {});
  if (result.success) return { ok: true, data: result.output };
  const issues = result.issues.slice(0, 5).map((i) => ({
    path: (i.path || []).map((p) => p.key).join("."),
    message: i.message,
  }));
  const first = issues[0];
  return {
    ok: false,
    code: "INVALID_INPUT",
    error: "입력값 오류" + (first ? `(${first.path || "본문"}): ${first.message}` : ""),
    issues,
  };
}
