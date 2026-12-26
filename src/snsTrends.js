/**
 * 최근 7일 SNS·검색 인기 상품 트렌드 (/api/sns-trends)
 *
 * 지어낸 순위·검색량·후기는 만들지 않는다. 실제 접근 가능한 공개 소스에서 가져온 값만 쓰고,
 * 소스별 성공/실패와 관측 시각을 그대로 돌려준다.
 *
 * 실제 연결한 소스
 * 1) 네이버 데이터랩 쇼핑인사이트 분야별 인기 검색어 (일간, 최근 7일)
 *    POST https://datalab.naver.com/shoppingInsight/getCategoryKeywordRank.naver
 *    → 쇼핑 분야(cid)별 클릭이 발생한 검색어 순위. 데이터랩은 “통계데이터는 쇼핑 랭킹과 무관”이라고 명시한다.
 * 2) Google 트렌드 KR 일일 급상승 검색어 RSS — 뉴스·연예·스포츠는 버리고 판매 가능한 상품 키워드만 남긴다.
 * 3) 4대 소싱처 인기 상품 교차 — collectTrending(도매꾹·오너클랜·온채널 공개 순위)의 실제 상품명에서
 *    같은 키워드가 반복 등장하면 ‘도매 검증됨’ 배지를 붙인다.
 * 4) 공개 SNS 실시간 피드(X·Threads·Reddit·YouTube 등)는 인증 없이 쓸 수 있는 공개 엔드포인트가 없어
 *    sources.snsPublic.ok=false 로 정직하게 표시한다(지어내지 않음).
 */
import { searchDomeggook, searchDomemae } from "./sourcing.js";
import { searchDomesin } from "./domesin.js";
import { ownerclanConfigured, searchOwnerclan } from "./ownerclan.js";
import {
  BANNED_WORDS,
  BRAND_WORDS,
  cleanText,
  collectTrending,
} from "./trending.js";

export const SNS_WINDOW_DAYS = 7;
export const SNS_CACHE_SECONDS = 6 * 60 * 60;
export const SNS_MATCH_CACHE_SECONDS = 5 * 60;
export const SNS_MAX_ITEMS = 30;
export const SNS_PER_CATEGORY = 5;

export const SNS_CATEGORIES = [
  { id: "all", name: "전체" },
  { id: "living", name: "생활·수납" },
  { id: "winter", name: "겨울·방한" },
  { id: "camping", name: "차량·캠핑" },
  { id: "kitchen", name: "주방·살림" },
  { id: "petbeauty", name: "반려·뷰티" },
  { id: "digital", name: "디지털·문구" },
];

/**
 * 네이버 데이터랩 쇼핑인사이트 분야 코드.
 * 위탁판매 상품이 아니거나 별도 자격·KC 검토가 필요한 분야는 조회만 하고 목록에서 제외한다.
 */
export const NAVER_CATEGORIES = [
  { cid: "50000000", name: "패션의류", include: true },
  { cid: "50000001", name: "패션잡화", include: true },
  { cid: "50000002", name: "화장품/미용", include: true },
  { cid: "50000003", name: "디지털/가전", include: true },
  { cid: "50000004", name: "가구/인테리어", include: true },
  { cid: "50000005", name: "출산/육아", include: false, reason: "유아동 KC·안전확인 대상과 브랜드 비중이 높음" },
  { cid: "50000006", name: "식품", include: false, reason: "식품·건강기능식품은 위탁판매 자격·표시 기준을 별도 검토해야 함" },
  { cid: "50000007", name: "스포츠/레저", include: true },
  { cid: "50000008", name: "생활/건강", include: true },
  { cid: "50000009", name: "여행/문화", include: false, reason: "상품이 아닌 여행·문화·상품권 검색어" },
];

const NAVER_RANK_URL =
  "https://datalab.naver.com/shoppingInsight/getCategoryKeywordRank.naver";
const NAVER_REFERER =
  "https://datalab.naver.com/shoppingInsight/sCategory.naver";
const GOOGLE_TRENDS_RSS = "https://trends.google.com/trending/rss?geo=KR";
const GOOGLE_RSS_LABEL = GOOGLE_TRENDS_RSS;
const NAVER_LABEL = "네이버 쇼핑인사이트 인기 검색어";

const NAVER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 CoupangSellerAgent/2.0";
const UA = "CoupangSellerAgent/2.0 (+https://coupang-seller-agent.luxrank.workers.dev)";

/** 데이터랩 응답에 자주 나오는 브랜드·유통사(지재권·허위 표시 위험) — 목록에서 제외한다. */
export const TREND_EXTRA_BRANDS = [
  "에르노", "막스마라", "버버리", "잇미샤", "에고이스트", "로이드", "호카",
  "스케쳐스", "디스커버리", "스노우피크", "아이더", "블랙야크", "네파",
  "아이스비스킷", "베베드피노", "프렌치캣", "실바니안", "쿠쿠", "조말론",
  "디올", "헤라", "ahc", "록시땅", "도브", "세포랩", "한가닉", "빵쿵즈",
  "뮤즈핑", "삼성", "생활공작소", "파리바게트", "투썸", "메가커피", "신세계",
  "cgv", "코스트코", "슈퍼쉘", "k2", "뉴타입", "마데카", "에어로", "캐노픽스",
];

/**
 * 판매 상품이 아닌 검색어(뉴스·정치·연예·스포츠·여행·상품권·금융 등)를 거르는 패턴.
 * 상품 키워드와 겹치지 않도록 ‘사건·인물·서비스’ 단어만 둔다.
 */
export const NON_SHOPPING_PATTERN =
  /(배편|여행(?!용|가방|파우치)|숙소|호텔|리조트|펜션|상품권|기프트카드|연극|뮤지컬|공연|티켓|케이크|꽃다발|화환|팝콘|(?:^|\s)리스(?:$|\s)|(?:자동차|차량|장기)\s*리스|렌트|보험|대출|환전|유심|이심|항공|온천|돌반지|상조|야구|축구|배구|농구|선거|주식|코인|비트코인|환율|날씨|속보|정치|대통령|의원|장관|법원|검찰|경찰|구속|재판|수사|선수|감독|이적|우승|결승|열애|결혼|이혼|사망|별세|컴백|앨범|콘서트|드라마|영화|예능|시청률|아이돌|배우|가수|전자담배|담배|주류|와인(?!잔|오프너)|맥주(?!컵|잔)|소주(?!잔))/i;

/** Google 트렌드 급상승 검색어 중 ‘판매 가능한 상품 키워드’로 볼 수 있는 단어. */
export const SHOPPING_TERM_PATTERN =
  /(패딩|무스탕|코트|자켓|조끼|니트|원피스|후리스|핫팩|넥워머|머플러|장갑|방한|아이젠|등산|캠핑|낚시|전기요|이불|매트|베개|커튼|수납|정리함|행거|선반|옷장|서랍|빨래건조대|청소기|가습기|제습기|온풍기|히터|에어프라이어|전자레인지|인덕션|냄비|프라이팬|밥솥|식기|수저|텀블러|보온병|도시락|컵|정수기|공기청정기|비데|안마의자|마사지|가전|노트북|태블릿|이어폰|헤드폰|충전기|케이블|모니터|키보드|마우스|스피커|홈캠|무전기|선풍기|금고|멀티탭|다이어리|달력|북커버|독서대|문구|가방|백팩|캐리어|지갑|신발|운동화|부츠|슬리퍼|양말|화장품|핸드크림|크림|마스크팩|립밤|샴푸|로션|향수|바디워시|비누|반려|강아지|고양이|사료|간식|장난감|수건|욕실|주방|살림|크리스마스|트리|선물|세트|출시|신제품|판매|할인|세일|최저가|특가|품절)/i;

const BRAND_LOOKUP = [
  ...new Set(
    [...BRAND_WORDS, ...TREND_EXTRA_BRANDS]
      .map((word) => String(word).trim().toLocaleLowerCase("ko-KR"))
      .filter(Boolean),
  ),
];
const BANNED_LOOKUP = BANNED_WORDS.map((word) =>
  String(word).trim().toLocaleLowerCase("ko-KR"),
).filter(Boolean);

const CATEGORY_RULES = [
  [
    "camping",
    /(스노우체인|차량|캠핑|난방텐트|전기자전거|캐리어|등산|아이젠|루프박스|카시트|타이어|워셔액|부동액|트렁크|세차)/i,
  ],
  [
    "petbeauty",
    /(강아지|고양이|반려|펫|핸드크림|마스크팩|립밤|바디|샴푸|헤어|염색|쿠션|아이크림|에센스|오일|비누|사우나모자|향수|네일|화장품|메이크업|로션|토너|미스트|크림|세럼|선크림|치약|칫솔|면도|고데기|드라이기|빗)/i,
  ],
  [
    "winter",
    /(패딩|무스탕|코트|자켓|후리스|핫팩|넥워머|머플러|방한|발열|기모|극세사|전기요|장갑|양말|내복|온열)/i,
  ],
  [
    "digital",
    /(노트북|모니터|무전기|홈캠|안경|태블릿|이어폰|헤드폰|충전|케이블|허브|다이어리|달력|북커버|독서대|문구|사무용|멀티탭|금고|키보드|마우스|스피커|카메라|드론|프린터|복합기|공유기|usb|c타입)/i,
  ],
  [
    "kitchen",
    /(텀블러|도시락|식기|수저|앞치마|에어프라이어|전자레인지|인덕션|냉장고|밥솥|계란찜기|가습기|제습기|온풍기|청소기|빨래건조대|수건|커피|냄비|프라이팬|싱크대|수전|안마의자|비데|주방|살림|그릇|컵|정수기|공기청정기|식탁보|행주|설거지|세제|물티슈|휴지)/i,
  ],
  [
    "living",
    /(행거|화장대|식탁|침대|옷장|쇼파|책상|서랍|파티션|책장|수납|러그|이불|베개|거울|사이드테이블|크리스마스|트리|감사패|마스크|방향제|의자|매트|커튼|블라인드|선반|정리|걸이|빨래|건조|보관|박스)/i,
  ],
];

const NAVER_CATEGORY_FALLBACK = {
  "디지털/가전": "digital",
  "화장품/미용": "petbeauty",
  "스포츠/레저": "camping",
  "가구/인테리어": "living",
  "패션의류": "winter",
  "패션잡화": "living",
  "생활/건강": "living",
};

const WHOLESALE_STOPWORDS = new Set([
  "세트", "무료배송", "당일발송", "당일", "국산", "최신", "인기", "특가", "대용량",
  "남녀공용", "커플", "신제품", "정품", "도매", "사입", "판매", "가정용", "업소용",
  "미니", "대형", "소형", "휴대용", "다용도", "고급", "프리미엄", "사은품", "증정",
  "포함", "타입", "컬러", "색상", "블랙", "화이트", "핑크", "베이지", "그레이",
  "남성", "여성", "남자", "여자", "아동", "키즈", "신상", "품절", "임박", "한정",
  "기획", "국내", "해외", "직수입", "수입", "당일출고", "빠른배송", "무료", "배송",
  "택배", "착불", "랜덤", "옵션", "선택", "단품", "상품", "보호", "필수",
]);

const kstDate = (offsetDays = 0, nowMs = Date.now()) =>
  new Date(nowMs + 9 * 3600 * 1000 + offsetDays * 86400 * 1000)
    .toISOString()
    .slice(0, 10);

export function cleanKeyword(value) {
  return cleanText(value)
    .replace(/^#+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

function lower(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ko-KR");
}

export function isSellableKeyword(keyword) {
  const raw = cleanKeyword(keyword);
  const key = lower(raw);
  if (key.length < 2 || key.length > 30) return false;
  if (/^\d+$/.test(key)) return false;
  if (NON_SHOPPING_PATTERN.test(key)) return false;
  if (BRAND_LOOKUP.some((word) => key.includes(word))) return false;
  if (BANNED_LOOKUP.some((word) => key.includes(word))) return false;
  return true;
}

/** “여성패딩·여자롱패딩·롱패딩”처럼 수식어만 다른 검색어를 한 묶음으로 본다. */
export function variantKey(keyword) {
  const base = lower(keyword)
    .replace(/\s+/g, "")
    .replace(
      /(여성|여자|남성|남자|키즈|아동|유아|초등학생|성인|빅사이즈|롱|숏|경량|가열식|대용량|미니|가정용|업소용|휴대용|2026|2027|신상)/g,
      "",
    )
    .replace(/(용|형)$/, "");
  return base || lower(keyword);
}

export function categorizeKeyword(keyword, naverCategory = "") {
  const key = lower(keyword);
  for (const [id, pattern] of CATEGORY_RULES) {
    if (pattern.test(key)) return id;
  }
  return NAVER_CATEGORY_FALLBACK[naverCategory] || "living";
}

export function categoryLabel(id) {
  return SNS_CATEGORIES.find((category) => category.id === id)?.name || id;
}

/* ── Google 트렌드 KR RSS ──────────────────────────────────────────────── */

function decodeXml(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return " ";
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(Number(dec));
      } catch {
        return " ";
      }
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tagText(block, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i").exec(block);
  return match ? decodeXml(match[1]) : "";
}

export function parseGoogleTrendsRss(xml) {
  const source = String(xml || "");
  const parts = source.split(/<item>/i).slice(1, 30);
  const items = [];
  for (const part of parts) {
    const block = part.split(/<\/item>/i)[0];
    const title = tagText(block, "title");
    if (!title) continue;
    const newsItems = block.split(/<ht:news_item>/i).slice(1, 4).map((entry) =>
      entry.split(/<\/ht:news_item>/i)[0],
    );
    const firstNews = newsItems[0] || "";
    items.push({
      title,
      approxTraffic: tagText(block, "ht:approx_traffic"),
      pubDate: tagText(block, "pubDate"),
      newsTitle: tagText(firstNews || block, "ht:news_item_title"),
      newsUrl: tagText(firstNews || block, "ht:news_item_url"),
      newsSource: tagText(firstNews || block, "ht:news_item_source"),
      link: GOOGLE_RSS_LABEL,
    });
  }
  return items;
}

/** Google 급상승 검색어가 판매 가능한 상품 키워드인지 판별한다. */
export function isShoppingTrendKeyword(title) {
  const keyword = cleanKeyword(title);
  if (!isSellableKeyword(keyword)) return false;
  return SHOPPING_TERM_PATTERN.test(lower(keyword));
}

async function fetchGoogleTrends(fetcher = fetch) {
  const fetchedAt = new Date().toISOString();
  try {
    const response = await fetcher(GOOGLE_TRENDS_RSS, {
      headers: {
        Accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5",
        "Accept-Language": "ko-KR,ko;q=0.9",
        "User-Agent": UA,
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}`, items: [], shoppingItems: [], fetchedAt };
    }
    const xml = (await response.text()).slice(0, 500000);
    const items = parseGoogleTrendsRss(xml);
    const shoppingItems = items
      .filter((item) => isShoppingTrendKeyword(item.title))
      .map((item) => ({ ...item, keyword: cleanKeyword(item.title) }));
    return { ok: items.length > 0, items, shoppingItems, fetchedAt, error: items.length ? null : "피드 항목이 비어 있음" };
  } catch (error) {
    return {
      ok: false,
      error: error?.name === "TimeoutError" ? "12초 응답 없음" : String(error?.message || error).slice(0, 120),
      items: [],
      shoppingItems: [],
      fetchedAt,
    };
  }
}

/* ── 네이버 데이터랩 쇼핑인사이트 인기 검색어 ──────────────────────────── */

export function parseNaverKeywordRank(payload) {
  const data = typeof payload === "string" ? JSON.parse(payload) : payload;
  const ranks = Array.isArray(data?.ranks) ? data.ranks : [];
  const items = [];
  for (const entry of ranks) {
    const keyword = cleanKeyword(entry?.keyword);
    const rank = Number(entry?.rank);
    if (!keyword || !Number.isFinite(rank) || rank < 1) continue;
    items.push({ rank: Math.trunc(rank), keyword, linkId: String(entry?.linkId || "") });
  }
  items.sort((a, b) => a.rank - b.rank);
  return { range: String(data?.range || ""), items };
}

async function fetchNaverCategory(category, startDate, endDate, fetcher = fetch) {
  const fetchedAt = new Date().toISOString();
  try {
    const body = new URLSearchParams({
      cid: category.cid,
      timeUnit: "date",
      startDate,
      endDate,
      age: "",
      gender: "",
      device: "",
      page: "1",
      count: "20",
    });
    const response = await fetcher(NAVER_RANK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "ko-KR,ko;q=0.9",
        "User-Agent": NAVER_UA,
        Referer: NAVER_REFERER,
        Origin: "https://datalab.naver.com",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      return { cid: category.cid, name: category.name, ok: false, items: [], error: `HTTP ${response.status}`, fetchedAt };
    }
    const text = (await response.text()).slice(0, 200000);
    let payload;
    try {
      payload = parseNaverKeywordRank(text);
    } catch {
      return { cid: category.cid, name: category.name, ok: false, items: [], error: "응답을 해석할 수 없음", fetchedAt };
    }
    return {
      cid: category.cid,
      name: category.name,
      ok: payload.items.length > 0,
      range: payload.range,
      items: payload.items,
      error: payload.items.length ? null : "순위 항목이 비어 있음",
      fetchedAt,
    };
  } catch (error) {
    return {
      cid: category.cid,
      name: category.name,
      ok: false,
      items: [],
      error: error?.name === "TimeoutError" ? "12초 응답 없음" : String(error?.message || error).slice(0, 120),
      fetchedAt,
    };
  }
}

async function fetchNaverShopping(fetcher, startDate, endDate) {
  const wanted = NAVER_CATEGORIES.filter((category) => category.include);
  const categories = await Promise.all(
    wanted.map((category) => fetchNaverCategory(category, startDate, endDate, fetcher)),
  );
  const keywordsCollected = categories.reduce((sum, category) => sum + (category.items?.length || 0), 0);
  return {
    ok: categories.some((category) => category.ok),
    categories,
    keywordsCollected,
    fetchedAt: new Date().toISOString(),
    error: categories.some((category) => category.ok) ? null : "모든 분야 조회 실패",
  };
}

/* ── 4대 소싱처 인기 상품 교차 시그널 ─────────────────────────────────── */

export function extractWholesaleKeywords(names, limit = 12) {
  const counts = new Map();
  for (const rawName of Array.isArray(names) ? names : []) {
    const tokens = cleanText(rawName)
      .split(/[\s,/+&()[\]{}·~'"!?:;]+/)
      .map((token) => token.replace(/^#+/, "").trim())
      .filter((token) => token.length >= 2 && token.length <= 16);
    const seen = new Set();
    for (const token of tokens) {
      const key = lower(token);
      if (seen.has(key)) continue;
      seen.add(key);
      if (WHOLESALE_STOPWORDS.has(key)) continue;
      if (!isSellableKeyword(token)) continue;
      counts.set(token, (counts.get(token) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([keyword, count]) => ({ keyword, count }))
    .filter((entry) => entry.count >= 2)
    .sort((a, b) => b.count - a.count || a.keyword.localeCompare(b.keyword, "ko"))
    .slice(0, limit);
}

async function fetchWholesaleSignal(env, fetcher, ctx, origin) {
  const fetchedAt = new Date().toISOString();
  try {
    const params = new URLSearchParams({ source: "all", limit: "60", stock: "available" });
    const data = await collectTrending(env, params, { ctx, origin, fetcher });
    const products = (data.products || []).map((product) => ({
      name: String(product.name || ""),
      nameLower: lower(product.name),
      sourceName: String(product.sourceName || product.sourceId || ""),
    }));
    const topics = (Array.isArray(data.topics) ? data.topics : []).map(cleanKeyword).filter(Boolean);
    return {
      ok: products.length > 0,
      products,
      topics,
      tokens: extractWholesaleKeywords(products.map((product) => product.name), 12),
      scanned: products.length,
      sources: {
        domeggook: Boolean(data.sources?.domeggook?.ok),
        ownerclan: Boolean(data.sources?.ownerclan?.ok),
        onchannel: Boolean(data.sources?.onchannel?.ok),
      },
      fetchedAt,
      error: products.length ? null : "인기 상품을 읽지 못했습니다.",
    };
  } catch (error) {
    return {
      ok: false,
      products: [],
      topics: [],
      tokens: [],
      scanned: 0,
      sources: null,
      fetchedAt,
      error: String(error?.message || error).slice(0, 120),
    };
  }
}

export function verifyWholesaleKeyword(keyword, wholesale) {
  if (!wholesale?.ok) return { count: 0, sources: [] };
  const key = lower(keyword);
  if (!key) return { count: 0, sources: [] };
  let count = 0;
  const sources = new Set();
  for (const product of wholesale.products || []) {
    if (product.nameLower.includes(key)) {
      count += 1;
      if (product.sourceName) sources.add(product.sourceName);
    }
  }
  if (count === 0) {
    for (const topic of wholesale.topics || []) {
      const topicKey = lower(topic);
      if (topicKey.length >= 2 && (topicKey.includes(key) || key.includes(topicKey))) {
        count += 1;
        sources.add("인기 키워드");
      }
    }
  }
  return { count, sources: [...sources] };
}

/* ── 목록 조립 ─────────────────────────────────────────────────────────── */

function naverSourceUrl(keyword) {
  return (
    "https://datalab.naver.com/shoppingInsight/sKeyword.naver?keyword=" +
    encodeURIComponent(keyword)
  );
}

function describeSignal(candidate, rangeText) {
  const parts = [];
  if (candidate.naver) {
    parts.push(
      `네이버 데이터랩 쇼핑인사이트 '${candidate.naver.name}' 인기 검색어 ${candidate.naver.rank}위 (${rangeText})`,
    );
    if (candidate.naverMatches.length > 1) {
      parts.push(
        `다른 분야 ${candidate.naverMatches.length - 1}곳에서도 동시 등장 (${candidate.naverMatches
          .slice(1, 3)
          .map((match) => `${match.name} ${match.rank}위`)
          .join(", ")})`,
      );
    }
  }
  if (candidate.google) {
    parts.push(
      `Google 트렌드 KR 급상승 검색어 (${candidate.google.approxTraffic || "검색량 미표시"}${
        candidate.google.newsTitle ? " · " + candidate.google.newsTitle.slice(0, 60) : ""
      })`,
    );
  }
  if (candidate.wholesale?.count > 0) {
    parts.push(
      `도매 인기 상품 ${candidate.wholesale.count}건에서 '${candidate.keyword}' 확인 (${candidate.wholesale.sources.join("·")})`,
    );
  }
  return parts.join(" · ").slice(0, 260);
}

export function buildSnsTrendItems({ naver, google, wholesale, rangeText, observedAt }) {
  const candidates = new Map();
  const ensure = (keyword) => {
    const key = lower(keyword);
    if (!candidates.has(key)) {
      candidates.set(key, {
        keyword,
        naver: null,
        naverMatches: [],
        google: null,
        wholesale: null,
        category: "living",
      });
    }
    return candidates.get(key);
  };

  for (const run of naver?.categories || []) {
    if (!run.ok) continue;
    for (const entry of run.items || []) {
      if (!isSellableKeyword(entry.keyword)) continue;
      const candidate = ensure(entry.keyword);
      candidate.naverMatches.push({ cid: run.cid, name: run.name, rank: entry.rank });
    }
  }
  for (const candidate of candidates.values()) {
    candidate.naverMatches.sort((a, b) => a.rank - b.rank);
    candidate.naver = candidate.naverMatches[0] || null;
  }
  for (const item of google?.shoppingItems || []) {
    if (!isSellableKeyword(item.keyword)) continue;
    const candidate = ensure(item.keyword);
    if (!candidate.google) candidate.google = item;
  }
  for (const candidate of [...candidates.values()]) {
    candidate.wholesale = verifyWholesaleKeyword(candidate.keyword, wholesale);
    candidate.category = categorizeKeyword(candidate.keyword, candidate.naver?.name || "");
    const naverScore = candidate.naver
      ? 100 - Math.min(19, candidate.naver.rank - 1) * 3
      : 0;
    const googleScore = candidate.google ? 80 : 0;
    const wholesaleScore = candidate.wholesale.count
      ? 15 + Math.min(25, candidate.wholesale.count * 2)
      : 0;
    const multiBonus = Math.max(0, candidate.naverMatches.length - 1) * 6;
    candidate.score = naverScore + googleScore + wholesaleScore + multiBonus;
  }

  const sorted = [...candidates.values()].sort(
    (a, b) =>
      b.score - a.score ||
      (a.naver?.rank ?? 999) - (b.naver?.rank ?? 999) ||
      a.keyword.localeCompare(b.keyword, "ko"),
  );

  // 수식어만 다른 변형은 대표 1개로 묶는다.
  const collapsed = [];
  const byVariant = new Map();
  for (const candidate of sorted) {
    const key = variantKey(candidate.keyword);
    const existing = byVariant.get(key);
    if (existing) {
      if (existing.variants.length < 3 && !existing.variants.includes(candidate.keyword))
        existing.variants.push(candidate.keyword);
      continue;
    }
    const entry = { ...candidate, variants: [] };
    byVariant.set(key, entry);
    collapsed.push(entry);
  }

  const chosen = [];
  const overflow = [];
  const categoryCount = {};
  for (const entry of collapsed) {
    const used = categoryCount[entry.category] || 0;
    if (chosen.length < SNS_MAX_ITEMS && used < SNS_PER_CATEGORY) {
      chosen.push(entry);
      categoryCount[entry.category] = used + 1;
    } else {
      overflow.push(entry);
    }
  }
  if (chosen.length < SNS_MAX_ITEMS) {
    for (const entry of overflow) {
      if (chosen.length >= SNS_MAX_ITEMS) break;
      chosen.push(entry);
    }
  }

  return chosen.map((entry, index) => {
    const sources = [];
    if (entry.naver) {
      sources.push({
        id: "naver-shopping",
        label: NAVER_LABEL,
        rank: entry.naver.rank,
        detail: `'${entry.naver.name}' 분야 ${entry.naver.rank}위${entry.naverMatches.length > 1 ? ` · ${entry.naverMatches.length}개 분야 동시` : ""}`,
      });
    }
    if (entry.google) {
      sources.push({
        id: "google-trends",
        label: "Google 트렌드 KR 급상승",
        detail: entry.google.approxTraffic ? `검색량 ${entry.google.approxTraffic}` : "급상승 검색어",
        url: entry.google.newsUrl || entry.google.link || GOOGLE_RSS_LABEL,
      });
    }
    if (entry.wholesale?.count > 0) {
      sources.push({
        id: "wholesale-cross",
        label: "도매 검증됨",
        detail: `${entry.wholesale.sources.join("·")} 인기 상품 ${entry.wholesale.count}건`,
      });
    }
    const primaryGoogleOnly = Boolean(entry.google && !entry.naver);
    return {
      keyword: entry.keyword,
      rank: index + 1,
      category: entry.category,
      categoryLabel: categoryLabel(entry.category),
      source: primaryGoogleOnly ? "google-trends" : "naver-shopping",
      sourceLabel: primaryGoogleOnly ? "Google 트렌드 KR 급상승 검색어" : NAVER_LABEL,
      sources,
      signalSummary: describeSignal(entry, rangeText),
      sourceUrl: primaryGoogleOnly
        ? entry.google?.newsUrl || entry.google?.link || GOOGLE_RSS_LABEL
        : naverSourceUrl(entry.keyword),
      observedAt,
      windowDays: SNS_WINDOW_DAYS,
      isShoppingKeyword: true,
      score: entry.score,
      naverCategory: entry.naver?.name || null,
      naverRank: entry.naver?.rank || null,
      naverCategories: entry.naverMatches.map((match) => ({
        category: match.name,
        rank: match.rank,
      })),
      googleTraffic: entry.google?.approxTraffic || null,
      variants: entry.variants,
      wholesaleVerified: Boolean(entry.wholesale?.count > 0),
      wholesaleCount: entry.wholesale?.count || 0,
      wholesaleSources: entry.wholesale?.sources || [],
    };
  });
}

/* ── 데이터랩 원문 분야 상태(제외 분야도 이유를 함께 남긴다) ─────────────── */

function naverCategoryStatuses(runs) {
  const byCid = new Map((runs?.categories || []).map((run) => [run.cid, run]));
  return NAVER_CATEGORIES.map((category) => {
    if (!category.include) {
      return {
        cid: category.cid,
        name: category.name,
        included: false,
        ok: false,
        items: 0,
        error: null,
        reason: category.reason || "제외 분야",
      };
    }
    const run = byCid.get(category.cid);
    return {
      cid: category.cid,
      name: category.name,
      included: true,
      ok: Boolean(run?.ok),
      items: run?.items?.length || 0,
      error: run?.error || null,
    };
  });
}

async function computeSnsTrends(env = {}, options = {}) {
  const fetcher = options.fetcher || fetch;
  const ctx = options.ctx || {};
  const origin = options.origin || "https://coupang-seller-agent.luxrank.workers.dev";
  const now = options.now || new Date();
  const startDate = kstDate(-(SNS_WINDOW_DAYS - 1), now.getTime());
  const endDate = kstDate(0, now.getTime());
  const rangeText = `${startDate.replace(/-/g, ".")} ~ ${endDate.replace(/-/g, ".")}`;
  const observedAt = now.toISOString();

  const [naver, google, wholesale] = await Promise.all([
    fetchNaverShopping(fetcher, startDate, endDate),
    fetchGoogleTrends(fetcher),
    fetchWholesaleSignal(env, fetcher, ctx, origin),
  ]);

  const items = buildSnsTrendItems({ naver, google, wholesale, rangeText, observedAt });
  const categoryCounts = Object.fromEntries(
    SNS_CATEGORIES.map((category) => [
      category.id,
      category.id === "all"
        ? items.length
        : items.filter((item) => item.category === category.id).length,
    ]),
  );

  const notes = [
    `최근 ${SNS_WINDOW_DAYS}일(${rangeText}, KST) 기준입니다. 네이버 데이터랩 쇼핑인사이트의 분야별 인기 검색어 순위를 주 신호로 쓰며, 데이터랩은 통계 데이터가 실제 쇼핑 랭킹·판매량과 무관하다고 명시합니다.`,
    `Google 트렌드 KR 일일 급상승 검색어 ${google.items?.length || 0}건 중 판매 가능한 상품 키워드로 판별된 ${google.shoppingItems?.length || 0}건만 합쳤습니다(뉴스·정치·연예·스포츠·경기 결과는 제외).`,
    "공개 SNS 실시간 피드는 연결하지 못했습니다. X·Threads는 인증이 필요하고, Reddit·trends24는 403, YouTube 인기 급상승 페이지는 비로그인 공개 목록이 응답하지 않았습니다. 아래 소스 상태에 실패로 표시합니다.",
    `'도매 검증됨' 배지는 4대 소싱처(도매꾹·도매매·오너클랜·온채널) 공개 인기·급등 상품 ${wholesale.scanned || 0}건의 실제 상품명에 같은 키워드가 등장했는지 교차 확인한 표시입니다(현재 스냅샷).`,
    "브랜드·캐릭터(지재권), 식품·건강기능식품, 유아동, 여행·문화·상품권 카테고리는 판매 부적합·별도 자격 검토 대상이라 제외했습니다. 남은 키워드도 공급가·재고·KC 인증은 상품 검색 후 공급사에서 최종 확인하세요.",
  ];

  return {
    ok: true,
    title: "최근 7일 SNS·검색 인기 키워드",
    windowDays: SNS_WINDOW_DAYS,
    window: { startDate, endDate, label: rangeText, timezone: "Asia/Seoul" },
    generatedAt: observedAt,
    observedAt,
    total: items.length,
    categories: SNS_CATEGORIES,
    categoryCounts,
    items,
    sources: {
      naverShopping: {
        ok: naver.ok,
        label: `${NAVER_LABEL} (분야별 · 최근 7일)`,
        sourceUrl: NAVER_REFERER,
        categoriesRequested: NAVER_CATEGORIES.filter((category) => category.include).length,
        categoriesOk: naver.categories.filter((category) => category.ok).length,
        keywordsCollected: naver.keywordsCollected,
        keywordsKept: items.filter((item) => item.naverRank).length,
        categories: naverCategoryStatuses(naver),
        error: naver.error,
        fetchedAt: naver.fetchedAt,
      },
      googleTrends: {
        ok: google.ok,
        label: "Google 트렌드 KR 일일 급상승 검색어",
        sourceUrl: GOOGLE_TRENDS_RSS,
        items: google.items?.length || 0,
        shoppingMatched: google.shoppingItems?.length || 0,
        titlesPreview: (google.items || []).slice(0, 5).map((item) => item.title),
        error: google.error,
        fetchedAt: google.fetchedAt,
      },
      snsPublic: {
        ok: false,
        label: "공개 SNS 실시간 피드",
        sourceUrl: null,
        error:
          "공개 접근 가능한 SNS 트렌드 피드가 없습니다(X·Threads 인증 필요 · Reddit·trends24 403 · YouTube 인기 급상승 페이지 비공개). 지어내지 않고 미연결로 표시합니다.",
        fetchedAt: observedAt,
      },
      wholesaleCross: {
        ok: wholesale.ok,
        label: "4대 소싱처 인기 상품 교차",
        productsScanned: wholesale.scanned || 0,
        keywordsExtracted: wholesale.tokens?.length || 0,
        tokens: wholesale.tokens || [],
        topics: wholesale.topics || [],
        matched: items.filter((item) => item.wholesaleVerified).length,
        sources: wholesale.sources || null,
        error: wholesale.error,
        fetchedAt: wholesale.fetchedAt,
      },
    },
    notes,
  };
}

/* ── 캐시 ─────────────────────────────────────────────────────────────── */

const trendMemory = new Map();
const matchMemory = new Map();

export function resetSnsTrendsCaches() {
  trendMemory.clear();
  matchMemory.clear();
}

function cacheStore(options = {}) {
  if (options.cache !== undefined) return options.cache;
  return typeof caches !== "undefined" ? caches.default : null;
}

function filteredResponse(data, params) {
  const requested = String(params.get("category") || "all");
  const category = SNS_CATEGORIES.some((entry) => entry.id === requested) ? requested : "all";
  const q = cleanKeyword(params.get("q") || "");
  const needle = lower(q);
  let items = data.items || [];
  if (category !== "all") items = items.filter((item) => item.category === category);
  if (needle)
    items = items.filter(
      (item) =>
        lower(item.keyword).includes(needle) ||
        lower(item.signalSummary).includes(needle) ||
        lower(item.categoryLabel).includes(needle),
    );
  items = items.map((item, index) => ({
    ...item,
    overallRank: item.rank,
    rank: index + 1,
  }));
  return {
    ...data,
    filters: { category, q, windowDays: SNS_WINDOW_DAYS },
    unfilteredTotal: data.items?.length || 0,
    total: items.length,
    items,
  };
}

/**
 * GET /api/sns-trends?category=&q=&refresh=
 * - 엣지 캐시(caches.default) 6시간 + 아이솔레이트 메모리 캐시. refresh=1이면 다시 계산한다.
 * - category/q 필터는 캐시된 전체 목록에 적용한다.
 */
export async function getSnsTrends(env = {}, url, options = {}) {
  const params = url?.searchParams || new URLSearchParams();
  const refresh = params.get("refresh") === "1" || params.get("refresh") === "true";
  const cache = cacheStore(options);
  const origin = options.origin || "https://coupang-seller-agent.luxrank.workers.dev";
  const dayKey = kstDate(0, (options.now || new Date()).getTime());
  const memKey = "sns-trends:v1:" + dayKey;
  let data = null;
  let hit = "miss";
  if (!refresh) {
    const memo = trendMemory.get(memKey);
    if (memo && memo.expiresAt > Date.now()) {
      data = memo.data;
      hit = "memory";
    } else if (cache) {
      try {
        const hitResponse = await cache.match(
          new Request(`${origin}/api/_cache/sns-trends?day=${dayKey}&v=1`),
        );
        if (hitResponse) {
          data = await hitResponse.json();
          hit = "edge";
        }
      } catch {
        /* 캐시 조회 실패는 새로 계산한다. */
      }
    }
  }
  if (!data) {
    data = await computeSnsTrends(env, options);
    hit = refresh ? "refresh" : "miss";
    // 수집이 비었으면(일시 장애) 6시간 캐시하지 않고 1분만 보관해 곧 다시 시도한다.
    const good = Array.isArray(data?.items) && data.items.length > 0;
    trendMemory.set(memKey, {
      expiresAt: Date.now() + (good ? SNS_CACHE_SECONDS : 60) * 1000,
      data,
    });
    if (cache && good) {
      try {
        const cacheResponse = new Response(JSON.stringify(data), {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": `public, max-age=${SNS_CACHE_SECONDS}`,
          },
        });
        const keyRequest = new Request(`${origin}/api/_cache/sns-trends?day=${dayKey}&v=1`);
        if (options.ctx?.waitUntil) options.ctx.waitUntil(cache.put(keyRequest, cacheResponse));
        else await cache.put(keyRequest, cacheResponse);
      } catch {
        /* 캐시 저장 실패는 응답에 영향을 주지 않는다. */
      }
    }
  }
  const filtered = filteredResponse(data, params);
  return {
    ...filtered,
    cache: { hit, ttlSeconds: SNS_CACHE_SECONDS, refreshedAt: refresh ? new Date().toISOString() : null },
  };
}

/* ── 4곳 매칭 (/api/sns-trends/match?keyword=) ─────────────────────────── */

function httpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} 응답이 ${Math.round(ms / 1000)}초 안에 오지 않았습니다.`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errorText(error) {
  const message = String(error?.message || error || "조회 실패");
  return error?.name === "TimeoutError" ? "응답 시간 초과" : message.slice(0, 120);
}

function pickMatchSample(product) {
  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    wholesalePrice: product.wholesalePrice ?? null,
    shippingFee: product.shippingFee ?? null,
    minOrder: product.minOrder ?? null,
    url: product.url || "",
    imageUrl: product.imageUrl || "",
    sourceId: product.sourceId,
    sourceName: product.sourceName,
  };
}

function summarizeMatchSource(job, result) {
  const products = Array.isArray(result?.products) ? result.products : [];
  const prices = products
    .map((product) => Number(product.wholesalePrice))
    .filter((price) => Number.isFinite(price) && price > 0);
  return {
    ok: true,
    source: job.id,
    name: job.name,
    total: Number.isFinite(result?.total) ? result.total : products.length,
    matched: products.length,
    minPrice: prices.length ? Math.min(...prices) : null,
    maxPrice: prices.length ? Math.max(...prices) : null,
    samples: products.slice(0, 3).map(pickMatchSample),
    note: String(result?.note || "").slice(0, 240),
  };
}

function matchSourceJobs(env, keyword, fetcher) {
  return [
    {
      id: "domeggook",
      name: "도매꾹",
      enabled: Boolean(env.DOMEGGOOK_API_KEY),
      timeoutMs: 20000,
      run: () =>
        searchDomeggook(
          env,
          new URLSearchParams({ q: keyword, pageSize: "40", page: "1" }),
          fetcher,
        ),
    },
    {
      id: "domemae",
      name: "도매매",
      enabled: Boolean(env.DOMEGGOOK_API_KEY),
      timeoutMs: 20000,
      run: () =>
        searchDomemae(
          env,
          new URLSearchParams({ q: keyword, pageSize: "40", page: "1" }),
          fetcher,
        ),
    },
    {
      id: "ownerclan",
      name: "오너클랜",
      enabled: ownerclanConfigured(env),
      // 오너클랜 검색 API는 평소에도 느려(최대 80초) 매칭 화면에서는 8초만 기다리고,
      // 늦으면 ‘응답 없음’으로 정직하게 표시한다(나머지 3곳은 바로 표시).
      timeoutMs: 8000,
      run: () =>
        searchOwnerclan(env, new URLSearchParams({ q: keyword, pageSize: "24" }), fetcher),
    },
    {
      id: "domesin",
      name: "도매의신",
      enabled: Boolean(env.DOMESIN_API_KEY),
      timeoutMs: 25000,
      run: () =>
        searchDomesin(
          env,
          new URLSearchParams({ q: keyword, pageSize: "40", page: "1" }),
          fetcher,
        ),
    },
  ];
}

async function computeSnsMatch(env, keyword, options = {}) {
  const fetcher = options.fetcher || fetch;
  const jobs = matchSourceJobs(env, keyword, fetcher);
  const settled = await Promise.all(
    jobs.map(async (job) => {
      if (!job.enabled) {
        return [
          job.id,
          {
            ok: false,
            source: job.id,
            name: job.name,
            error: "API 키·인증이 서버에 설정되지 않았습니다.",
            total: null,
            matched: 0,
            minPrice: null,
            maxPrice: null,
            samples: [],
          },
        ];
      }
      try {
        const result = await withTimeout(job.run(), job.timeoutMs, job.name);
        return [job.id, summarizeMatchSource(job, result)];
      } catch (error) {
        return [
          job.id,
          {
            ok: false,
            source: job.id,
            name: job.name,
            error: errorText(error),
            total: null,
            matched: 0,
            minPrice: null,
            maxPrice: null,
            samples: [],
          },
        ];
      }
    }),
  );
  const sources = Object.fromEntries(settled);
  const list = Object.values(sources);
  const okList = list.filter((source) => source.ok);
  const prices = okList
    .map((source) => source.minPrice)
    .filter((price) => Number.isFinite(price) && price > 0);
  const best = [...okList].sort(
    (a, b) => (b.matched || 0) - (a.matched || 0) || (a.minPrice ?? Infinity) - (b.minPrice ?? Infinity),
  )[0];
  return {
    ok: true,
    keyword,
    observedAt: new Date().toISOString(),
    windowDays: SNS_WINDOW_DAYS,
    sources,
    summary: {
      okCount: okList.length,
      failed: list.filter((source) => !source.ok).map((source) => source.name),
      totalMatched: okList.reduce((sum, source) => sum + (Number(source.total) || source.matched || 0), 0),
      minPrice: prices.length ? Math.min(...prices) : null,
      bestSource: best?.source || null,
      bestSourceName: best?.name || null,
    },
  };
}

/**
 * GET /api/sns-trends/match?keyword=
 * 4대 소싱처(도매꾹·도매매·오너클랜·도매의신)의 실제 검색 결과로 매칭 건수·최저 공급가 범위를 요약한다(5분 캐시).
 */
export async function getSnsMatch(env = {}, url, options = {}) {
  const params = url?.searchParams || new URLSearchParams();
  const keyword = cleanKeyword(params.get("keyword") || "").slice(0, 40);
  if (!keyword) throw httpError("keyword 파라미터가 필요합니다.", 400);
  const refresh = params.get("refresh") === "1" || params.get("refresh") === "true";
  const cache = cacheStore(options);
  const origin = options.origin || "https://coupang-seller-agent.luxrank.workers.dev";
  const memKey = "sns-match:" + lower(keyword);
  let data = null;
  let hit = "miss";
  if (!refresh) {
    const memo = matchMemory.get(memKey);
    if (memo && memo.expiresAt > Date.now()) {
      data = memo.data;
      hit = "memory";
    } else if (cache) {
      try {
        const hitResponse = await cache.match(
          new Request(
            `${origin}/api/_cache/sns-trends-match?keyword=${encodeURIComponent(keyword)}&v=1`,
          ),
        );
        if (hitResponse) {
          data = await hitResponse.json();
          hit = "edge";
        }
      } catch {
        /* 캐시 조회 실패는 새로 계산한다. */
      }
    }
  }
  if (!data) {
    data = await computeSnsMatch(env, keyword, options);
    hit = refresh ? "refresh" : "miss";
    matchMemory.set(memKey, {
      expiresAt: Date.now() + SNS_MATCH_CACHE_SECONDS * 1000,
      data,
    });
    if (cache) {
      try {
        const cacheResponse = new Response(JSON.stringify(data), {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": `public, max-age=${SNS_MATCH_CACHE_SECONDS}`,
          },
        });
        const keyRequest = new Request(
          `${origin}/api/_cache/sns-trends-match?keyword=${encodeURIComponent(keyword)}&v=1`,
        );
        if (options.ctx?.waitUntil) options.ctx.waitUntil(cache.put(keyRequest, cacheResponse));
        else await cache.put(keyRequest, cacheResponse);
      } catch {
        /* 캐시 저장 실패는 응답에 영향을 주지 않는다. */
      }
    }
  }
  return {
    ...data,
    cache: { hit, ttlSeconds: SNS_MATCH_CACHE_SECONDS },
  };
}
