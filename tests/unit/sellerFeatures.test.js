import test from "node:test";
import assert from "node:assert/strict";
import { recommendCoupangCategory } from "../../public/lib/categories.js";
import { calculateRealNetProfit } from "../../public/lib/margin.js";
import { buildDetailHtml } from "../../public/lib/detailBuilder.js";
import { buildWingBulkCsv } from "../../public/lib/wingExport.js";
import { analyzeProductUrls } from "../../src/urlAnalyzer.js";
import { checkMonitoredProducts } from "../../src/monitor.js";
import worker from "../../src/index.js";

test("recommendCoupangCategory matches category, real fee rate and WING code", () => {
  const elec = recommendCoupangCategory("블루투스 무선 이어폰 고속 충전기");
  assert.equal(elec.id, "electronics");
  assert.equal(elec.feeRate, 0.078);
  assert.equal(elec.confidence, "high");

  const beauty = recommendCoupangCategory("수분 진정 세럼 마스크팩");
  assert.equal(beauty.id, "beauty");
  assert.equal(beauty.feeRate, 0.096);

  const fallback = recommendCoupangCategory("미분류 특수 상품 XYZ");
  assert.equal(fallback.confidence, "default");
  assert.equal(fallback.feeRate, 0.108);
});

test("calculateRealNetProfit calculates VAT, ad cost, return cost and break-even ROAS", () => {
  const gen = calculateRealNetProfit({
    salePrice: 30000,
    wholesalePrice: 12000,
    shippingFee: 3000,
    coupangFeeRate: 0.108,
    taxMode: "general",
    adCostRate: 0.1,
    returnRate: 0.05,
    returnShippingCost: 6000,
  });
  assert.ok(gen);
  assert.equal(gen.coupangFee, 3240);
  assert.equal(gen.adCost, 3000);
  assert.equal(gen.returnCost, 300);
  assert.ok(gen.vatAmount > 0);
  assert.ok(gen.realNetProfit > 0);
  assert.ok(gen.breakEvenRoas > 100);

  const simp = calculateRealNetProfit({
    salePrice: 30000,
    wholesalePrice: 12000,
    shippingFee: 3000,
    coupangFeeRate: 0.108,
    taxMode: "simplified",
    adCostRate: 0,
    returnRate: 0,
  });
  assert.equal(simp.vatAmount, 450);
  assert.ok(simp.realNetProfit > gen.realNetProfit);
});

test("buildDetailHtml escapes unsafe HTML and assembles notices and images", () => {
  const html = buildDetailHtml({
    name: "보온 텀블러 <script>alert(1)</script>",
    description: "스테인리스 304 소재",
    imageUrls: ["https://cdn.example.com/1.jpg", "javascript:alert(1)"],
    sellingPoints: ["보온 12시간 유지"],
    includeShippingNotice: true,
    includeReturnNotice: true,
    includeKcNotice: true,
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("https://cdn.example.com/1.jpg"));
  assert.ok(!html.includes("javascript:alert"));
  assert.ok(html.includes("[배송 안내]"));
  assert.ok(html.includes("[교환 및 반품 안내]"));
  assert.ok(html.includes("[안전·인증 안내]"));
});

test("buildWingBulkCsv exports UTF-8 BOM, expands options and neutralizes formulas", () => {
  const csv = buildWingBulkCsv([
    {
      name: "=HYPERLINK(\"http://evil\") 텀블러",
      displayCategoryCode: "77836",
      salePrice: 25000,
      wholesalePrice: 10000,
      shippingFee: 3000,
      options: [
        { name: "블랙", wholesalePrice: 10000, salePrice: 25000, stock: 50 },
        { name: "화이트", wholesalePrice: 11000, salePrice: 27000, stock: 30 },
      ],
    },
  ]);
  assert.ok(csv.startsWith("\uFEFF"));
  const lines = csv.slice(1).split("\r\n");
  assert.equal(lines.length, 3); // header + 2 options
  assert.ok(lines[1].includes("'=HYPERLINK"));
  assert.ok(lines[1].includes("블랙"));
  assert.ok(lines[2].includes("화이트"));
});

test("analyzeProductUrls batch-analyzes multiple URLs and summarizes readiness", async () => {
  const fakeFetch = async (url) => {
    if (String(url).includes("good")) {
      return new Response(
        `<meta property="og:title" content="실리콘 주방 도마" /><meta property="product:price:amount" content="9000" />`,
        { status: 200 },
      );
    }
    return new Response(
      `<meta property="og:title" content="나이키 스타일 가방" /><meta property="product:price:amount" content="15000" />`,
      { status: 200 },
    );
  };
  const result = await analyzeProductUrls(
    {},
    {
      urls: [
        "https://shop.example.com/good-1",
        "https://shop.example.com/bad-brand",
        "http://127.0.0.1/blocked",
      ],
    },
    { fetcher: fakeFetch },
  );
  assert.equal(result.ok, true);
  assert.equal(result.summary.total, 3);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.summary.blocked, 1);
  assert.equal(result.items[0].recommendedCategory.id, "kitchen");
});

test("checkMonitoredProducts detects price increases and margin danger", async () => {
  const fakeFetch = async () =>
    new Response(
      `<meta property="og:title" content="보온 텀블러" /><meta property="product:price:amount" content="18000" />`,
      { status: 200 },
    );
  const res = await checkMonitoredProducts(
    {},
    [
      {
        id: "t1",
        name: "보온 텀블러",
        url: "https://shop.example.com/tumbler",
        wholesalePrice: 10000,
        shippingFee: 3000,
        salePrice: 20000,
      },
    ],
    { fetcher: fakeFetch },
  );
  assert.equal(res.ok, true);
  assert.equal(res.summary.marginDanger, 1);
  assert.equal(res.results[0].status, "margin_danger");
  assert.equal(res.results[0].priceDiff, 8000);
});

test("worker routes /api/analyze-urls and /api/monitor/check validate methods and input", async () => {
  const r1 = await worker.fetch(
    new Request("https://example.com/api/analyze-urls", { method: "GET" }),
  );
  assert.equal(r1.status, 405);

  const r2 = await worker.fetch(
    new Request("https://example.com/api/monitor/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [] }),
    }),
  );
  assert.equal(r2.status, 400);
});
