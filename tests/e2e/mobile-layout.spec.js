import { test, expect } from "@playwright/test";
import { mockApis } from "./fixtures.js";

const trendProduct = {
  id: "live-domeggook-777",
  name: "[테스트] 난연소재 현관문 고무패킹 6.3M 도어패킹",
  sourceId: "domeggook",
  sourceName: "도매꾹",
  categoryId: "other",
  wholesalePrice: 7200,
  shippingFee: 0,
  minOrder: 1,
  fulfillment: "consignment",
  sku: "777",
  url: "https://domeggook.com/777",
  imageUrl: "",
  art: "box",
  stock: null,
  inStock: true,
  tags: ["도매꾹 인기상품순", "수납"],
  description: "테스트 상품",
  dataKind: "live",
  capturedAt: "2026-12-20T00:00:00.000Z",
  rank: 1,
  rankScope: "도매꾹 인기상품순",
  rankDelta: null,
  isNew: false,
  baselineDay: null,
  topic: "수납",
  signals: ["도매꾹 인기상품순 1위"],
  trendScore: 59.4,
};

const trending = {
  ok: true,
  generatedAt: "2026-12-20T13:00:00.000Z",
  source: "all",
  query: "",
  topics: ["수납"],
  baselineDays: { domeggook: "2026-12-18", ownerclan: null, onchannel: null },
  sources: {
    domeggook: { ok: true, configured: true, requested: true, topics: [] },
    ownerclan: { ok: true, requested: true, items: 0, ranked: 0, keywords: [], error: null },
    onchannel: { ok: true, requested: true, rankItems: 0, ranked: 0, basisDate: "", keywords: [], error: null },
  },
  filters: { stock: "available", singleOrder: false, freeShipping: false, minPrice: null, maxPrice: null },
  total: 1,
  products: [trendProduct],
  notes: [],
};

const queue = {
  ok: true,
  date: "2026-12-20",
  dailyQuota: 3,
  hardCap: 5,
  registeredToday: 0,
  remaining: 3,
  recommendedNow: 1,
  readyCount: 1,
  evaluatedTotal: 1,
  verdictCounts: { ready: 1, review: 0, block: 0 },
  marginCheckedCount: 0,
  marginBlockedCount: 0,
  thinMarginCount: 0,
  blockedKeywords: [],
  candidates: [
    {
      id: trendProduct.id,
      name: "대형 고래 인형 150cm 초대형 바디필로우 롱쿠션 봉제인형 애착 수면 베개 세트",
      product: trendProduct,
      sourceName: "도매꾹",
      wholesalePrice: 7200,
      shippingFee: 0,
      minOrder: 1,
      inStock: true,
      rank: 1,
      rankScope: "도매꾹 인기상품순",
      verdict: "ready",
      estimate: { salePrice: 12300, netProfit: 3772 },
      checks: [],
      marginAtLowest: null,
      marketPrice: null,
    },
  ],
  rules: [],
  nextStep: "테스트",
};

async function openView(page, view) {
  if (page.viewportSize().width <= 760)
    await page.locator("#menuToggle").click();
  await page.locator(`#sidebar [data-view="${view}"]`).click();
}

test.beforeEach(async ({ page }) => {
  await mockApis(page);
  await page.route("**/api/trending?**", (route) => route.fulfill({ json: trending }));
  await page.route("**/api/trending/queue**", (route) => route.fulfill({ json: queue }));
  await page.route("**/api/agents/status**", (route) =>
    route.fulfill({ json: { ok: false, error: "테스트 응답" } }),
  );
  await page.goto("/");
});

test("급등 상품·AI 운영팀 히어로는 좁은 화면에서 세로로 쌓이고 가로로 넘치지 않는다", async ({
  page,
}) => {
  const narrow = page.viewportSize().width <= 760;
  for (const view of ["trending", "agents"]) {
    await openView(page, view);
    const hero = page.locator(`#${view}View .hero`);
    await expect(hero).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, view).toBeLessThanOrEqual(0);
    const copy = await hero.locator(".hero-copy").boundingBox();
    const actions = await hero.locator(".trending-hero-actions").boundingBox();
    if (narrow) {
      // 좁은 화면: 제목이 한두 글자씩 꺾이지 않도록 히어로가 세로로 쌓인다.
      expect(copy.width, view).toBeGreaterThan(240);
      expect(actions.y, view).toBeGreaterThanOrEqual(copy.y + copy.height - 1);
    } else {
      expect(actions.x, view).toBeGreaterThan(copy.x + copy.width - 1);
    }
  }
});

test("좁은 화면에서 급등 검색 폼과 결과 헤더가 화면 밖으로 넘치지 않는다", async ({
  page,
}) => {
  await openView(page, "discover");
  await expect(page.locator(".product-card").first()).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await openView(page, "trending");
  await page.locator('#trendingView [data-action="trend-queue"]').click();
  await expect(page.locator("#trendQueue")).toBeVisible();
  await expect(page.locator("#trendQueue .trend-queue-item")).toHaveCount(1);
  const formOverflow = await page.evaluate(() => {
    const form = document.querySelector("#trendForm").getBoundingClientRect();
    const controls = document.querySelector(".trending-controls").getBoundingClientRect();
    return {
      form: form.right - controls.right,
      page: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(formOverflow.form).toBeLessThanOrEqual(1);
  expect(formOverflow.page).toBeLessThanOrEqual(0);
});

test("오늘 등록 후보의 하이티켓 트랙 배지가 좁은 화면에서도 넘치지 않는다", async ({ page }) => {
  const highticketQueue = {
    ...queue,
    highticketCount: 1,
    highticketReadyCount: 1,
    candidates: [
      {
        ...queue.candidates[0],
        name: "[테스트] 공구함 카트 대형 이동식 수납함 3단",
        wholesalePrice: 186170,
        track: "highticket",
        highticket: {
          eligible: true,
          inRange: true,
          overCap: false,
          netProfitAfterReturn: 35038,
          passed: true,
          note: "186,170원 · 하이티켓 트랙 통과",
        },
        marginAtLowest: {
          marketPrice: 249000,
          salePrice: 248900,
          undercut: 100,
          coupangFeeRate: 0.108,
          coupangFee: 26881,
          totalCost: 189170,
          netProfit: 55038,
          marginRate: 22.1,
          isLoss: false,
          verdict: "ok",
        },
        checks: [],
      },
    ],
  };
  await page.route("**/api/trending/queue**", (route) =>
    route.fulfill({ json: highticketQueue }),
  );
  await openView(page, "trending");
  await page.locator('#trendingView [data-action="trend-queue"]').click();
  await expect(page.locator("#trendQueue")).toBeVisible();
  await expect(page.locator("#trendQueue .verdict.highticket")).toContainText(
    "하이티켓 트랙",
  );
  await expect(page.locator("#trendQueue")).toContainText("하이티켓 트랙 1건");
  await expect(page.locator("#trendQueue")).toContainText(
    "하이티켓 순마진(반품비 반영) +35,038원",
  );
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const badge = await page.locator("#trendQueue .verdict.highticket").boundingBox();
  expect(badge.x + badge.width).toBeLessThanOrEqual(page.viewportSize().width);
});

test("상세와 오늘 등록 후보에서 쿠팡 최저가 검색 링크를 연다", async ({ page }) => {
  await page.locator(".product-name").first().click();
  await expect(page.locator("#productDialog")).toBeVisible();
  const detailLink = page.locator("#productDialog .market-search-hint a");
  await expect(detailLink).toHaveAttribute("target", "_blank");
  expect(await detailLink.getAttribute("href")).toContain(
    "https://www.coupang.com/np/search?q=",
  );
  await page.locator("#productDialog [data-close]").first().click();

  await openView(page, "trending");
  await page.locator('#trendingView [data-action="trend-queue"]').click();
  await expect(page.locator("#trendQueue")).toBeVisible();
  const queueLink = page.locator("#trendQueue .market-search-hint a").first();
  await expect(queueLink).toHaveAttribute("rel", "noopener noreferrer");
  expect(await queueLink.getAttribute("href")).toContain(
    encodeURIComponent("대형 고래 인형 150cm 초대형 바디필로우 롱쿠션"),
  );
});
