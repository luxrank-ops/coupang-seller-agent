/**
 * 쿠팡 동급 최저가를 확인하기 위한 검색 링크 도우미.
 * 공급사 상품명은 홍보 문구·대괄호 브랜드명·구분자가 섞여 있어 그대로 검색하면
 * 쿠팡 결과가 잘 나오지 않는다. 검색에 불필요한 조각만 덜어내고 원문의 핵심 단어 순서는 유지한다.
 * 가격·마진 계산에는 어떤 값도 쓰지 않는다.
 */

export const COUPANG_SEARCH_BASE = "https://www.coupang.com/np/search?q=";

const BRACKET_PATTERNS = [
  /\[[^\]]*\]/g,
  /\([^)]*\)/g,
  /（[^）]*）/g,
  /【[^】]*】/g,
];

/** 쿠팡 검색에서 소음이 되는 판매·홍보 문구. */
const NOISE_WORDS = [
  "도매꾹",
  "최저가",
  "무료배송",
  "당일발송",
  "당일출고",
  "빠른배송",
  "국내배송",
  "땡처리",
  "사은품",
  "특가",
  "세일",
  "할인",
  "KC인증",
];

const MAX_TOKENS = 7;
const MAX_LENGTH = 60;

/**
 * 상품명에서 쿠팡 검색어를 만든다.
 * @param {string} name 공급사 상품명
 * @returns {string} 검색어 (비어 있으면 빈 문자열)
 */
export function buildMarketSearchQuery(name) {
  const original = String(name ?? "").normalize("NFKC");
  let text = original.replace(/<[^>]*>/g, " ");
  for (const pattern of BRACKET_PATTERNS) text = text.replace(pattern, " ");
  text = text.replace(/[/|,\u00b7\u2022]+/g, " ");
  for (const word of NOISE_WORDS) {
    text = text.replace(new RegExp(word, "giu"), " ");
  }
  text = text
    .replace(/[^\p{L}\p{N}\s.]/gu, " ")
    .replace(/(?<!\d)\.|\.(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = text.split(" ").filter(Boolean).slice(0, MAX_TOKENS);
  let query = tokens.join(" ").slice(0, MAX_LENGTH).trim();
  if (!query) {
    query = original.replace(/\s+/g, " ").trim().slice(0, MAX_LENGTH);
  }
  return query;
}

/**
 * 쿠팡 검색 URL. 검색어를 만들 수 없으면 빈 문자열을 돌려준다.
 * @param {string} name 공급사 상품명
 * @returns {string}
 */
export function buildCoupangMarketSearchUrl(name) {
  const query = buildMarketSearchQuery(name);
  if (!query) return "";
  return COUPANG_SEARCH_BASE + encodeURIComponent(query);
}
