/**
 * 쿠팡 주요 카테고리별 표준 판매수수료율 및 대표 노출 카테고리 코드.
 * 실제 수수료는 쿠팡 WING 정책·세부 카테고리에 따라 달라질 수 있으므로
 * 등록 전 WING에서 최종 확인한다.
 */
export const COUPANG_CATEGORIES = [
  {
    id: "electronics",
    name: "가전·디지털",
    feeRate: 0.078,
    displayCategoryCode: "78647",
    keywords: [
      "가전", "디지털", "이어폰", "헤드폰", "스피커", "블루투스", "충전기",
      "보조배터리", "케이블", "선풍기", "가습기", "청소기", "드라이기", "고데기",
      "LED", "조명", "스탠드", "시계", "스마트워치", "웹캠", "마이크",
    ],
  },
  {
    id: "computer",
    name: "컴퓨터·주변기기",
    feeRate: 0.078,
    displayCategoryCode: "78655",
    keywords: [
      "키보드", "마우스", "노트북", "거치대", "허브", "USB", "SSD", "모니터",
      "패드", "태블릿", "아이패드", "맥북", "쿨러", "공유기",
    ],
  },
  {
    id: "kitchen",
    name: "주방용품",
    feeRate: 0.108,
    displayCategoryCode: "77836",
    keywords: [
      "주방", "텀블러", "보온병", "머그", "컵", "냄비", "프라이팬", "도마",
      "칼", "수저", "젓가락", "실리콘", "조리도구", "밀폐용기", "도시락",
      "식기", "그릇", "접시", "행주", "수세미", "물병", "트레이",
    ],
  },
  {
    id: "living",
    name: "생활용품",
    feeRate: 0.108,
    displayCategoryCode: "77800",
    keywords: [
      "생활", "수납", "정리함", "옷걸이", "빨래", "세탁", "욕실", "샤워기",
      "칫솔", "치약", "수건", "타월", "휴지통", "방향제", "탈취제", "우산",
      "슬리퍼", "매트", "청소", "밀대", "걸레", "행거", "선반",
    ],
  },
  {
    id: "fashion",
    name: "패션의류·잡화",
    feeRate: 0.105,
    displayCategoryCode: "76844",
    keywords: [
      "의류", "티셔츠", "맨투맨", "후드", "바지", "청바지", "원피스", "자켓",
      "코트", "양말", "모자", "가방", "백팩", "지갑", "벨트", "신발", "운동화",
      "장갑", "목도리", "스카프", "파우치", "에코백", "속옷",
    ],
  },
  {
    id: "beauty",
    name: "뷰티·화장품",
    feeRate: 0.096,
    displayCategoryCode: "76900",
    keywords: [
      "화장품", "뷰티", "스킨", "로션", "크림", "세럼", "마스크팩", "클렌징",
      "샴푸", "린스", "트리트먼트", "바디워시", "향수", "립스틱", "브러쉬",
      "거울", "손톱깎이", "네일", "면봉", "화장솜",
    ],
  },
  {
    id: "pet",
    name: "반려동물용품",
    feeRate: 0.108,
    displayCategoryCode: "78400",
    keywords: [
      "강아지", "고양이", "반려", "애견", "애묘", "사료", "간식", "배변패드",
      "모래", "스크래쳐", "목줄", "하네스", "이동장", "장난감", "급식기",
    ],
  },
  {
    id: "sports",
    name: "스포츠·캠핑·레저",
    feeRate: 0.108,
    displayCategoryCode: "78200",
    keywords: [
      "캠핑", "등산", "텐트", "랜턴", "체어", "의자", "테이블", "요가",
      "헬스", "아령", "덤벨", "줄넘기", "자전거", "골프", "낚시", "수영",
      "튜브", "아이스박스", "보냉백", "운동",
    ],
  },
  {
    id: "car",
    name: "자동차용품",
    feeRate: 0.10,
    displayCategoryCode: "78300",
    keywords: [
      "자동차", "차량", "세차", "와이퍼", "블랙박스", "핸들", "카매트",
      "햇빛가리개", "트렁크", "방향제", "충전", "주차번호판", "시트",
    ],
  },
  {
    id: "office",
    name: "문구·오피스",
    feeRate: 0.108,
    displayCategoryCode: "78100",
    keywords: [
      "문구", "볼펜", "노트", "다이어리", "파일", "바인더", "테이프", "가위",
      "스테이플러", "독서대", "필통", "포스트잇", "스티커", "화이트보드",
    ],
  },
  {
    id: "baby",
    name: "출산·유아동",
    feeRate: 0.10,
    displayCategoryCode: "77500",
    keywords: [
      "유아", "아동", "키즈", "베이비", "신생아", "아기", "젖병", "턱받이",
      "유모차", "카시트", "블록", "완구", "인형",
    ],
  },
  {
    id: "interior",
    name: "가구·홈인테리어",
    feeRate: 0.108,
    displayCategoryCode: "77900",
    keywords: [
      "인테리어", "가구", "커튼", "블라인드", "쿠션", "방석", "이불", "베개",
      "침구", "러그", "카페트", "액자", "화분", "조화", "벽시계", "스툴",
    ],
  },
  {
    id: "food",
    name: "식품·음료",
    feeRate: 0.106,
    displayCategoryCode: "77100",
    keywords: [
      "식품", "커피", "원두", "차", "음료", "과자", "스낵", "견과", "라면",
      "소스", "양념", "건강식품", "비타민", "프로틴",
    ],
  },
];

export const DEFAULT_COUPANG_CATEGORY = {
  id: "living",
  name: "생활용품 (기본)",
  feeRate: 0.108,
  displayCategoryCode: "77800",
  matchedKeywords: [],
  confidence: "default",
};

/**
 * 상품명과 카테고리 힌트를 바탕으로 가장 적합한 쿠팡 카테고리와
 * 표준 수수료율·대표 카테고리 코드를 추천한다.
 */
export function recommendCoupangCategory(name = "", categoryHint = "") {
  const haystack = `${String(name || "")} ${String(categoryHint || "")}`
    .toLocaleLowerCase("ko-KR")
    .trim();
  if (!haystack) return { ...DEFAULT_COUPANG_CATEGORY };

  let best = null;
  let bestScore = 0;

  for (const cat of COUPANG_CATEGORIES) {
    const matched = cat.keywords.filter((kw) =>
      haystack.includes(kw.toLocaleLowerCase("ko-KR")),
    );
    if (matched.length > bestScore) {
      bestScore = matched.length;
      best = {
        id: cat.id,
        name: cat.name,
        feeRate: cat.feeRate,
        displayCategoryCode: cat.displayCategoryCode,
        matchedKeywords: matched,
        confidence: matched.length >= 2 ? "high" : "medium",
      };
    }
  }

  return best || { ...DEFAULT_COUPANG_CATEGORY };
}
