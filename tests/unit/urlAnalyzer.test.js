import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeProductUrl,
  detectSourceFromUrl,
  parseHtmlProductMeta,
  validateProductUrl,
} from "../../src/urlAnalyzer.js";
import worker from "../../src/index.js";

test("validateProductUrl accepts public http/https URLs and blocks private/invalid URLs", () => {
  assert.equal(
    validateProductUrl("https://domeggook.com/12345678"),
    "https://domeggook.com/12345678",
  );
  assert.throws(() => validateProductUrl(""), /URL/);
  assert.throws(() => validateProductUrl("ftp://example.com/item"), /http/);
  assert.throws(() => validateProductUrl("http://localhost:8787/test"), /내부/);
  assert.throws(() => validateProductUrl("http://127.0.0.1/admin"), /내부/);
  assert.throws(() => validateProductUrl("http://192.168.0.1/item"), /내부/);
});

test("detectSourceFromUrl identifies Korean wholesale malls and external domains", () => {
  assert.deepEqual(detectSourceFromUrl("https://domeggook.com/54321098"), {
    sourceId: "domeggook",
    sourceName: "도매꾹",
    sku: "54321098",
  });
  assert.deepEqual(
    detectSourceFromUrl("https://ownerclan.com/V2/product/view.php?selfcode=W123456"),
    {
      sourceId: "ownerclan",
      sourceName: "오너클랜",
      sku: "W123456",
    },
  );
  assert.deepEqual(
    detectSourceFromUrl("https://www.onchannel.co.kr/prd/view.php?prd_code=CH9988"),
    {
      sourceId: "onchannel",
      sourceName: "온채널",
      sku: "CH9988",
    },
  );
  assert.deepEqual(
    detectSourceFromUrl("https://shop.example.com/items/mug-01"),
    {
      sourceId: "external",
      sourceName: "shop.example.com",
      sku: "",
    },
  );
});

test("parseHtmlProductMeta extracts JSON-LD and OpenGraph metadata without fabricating prices", () => {
  const html = `
    <html>
      <head>
        <title>무선 미니 선풍기</title>
        <meta property="og:title" content="실리콘 주방 조리도구 5종 세트" />
        <meta property="og:image" content="/images/kit.jpg" />
        <meta property="og:description" content="내열 실리콘 소재의 주방 조리도구 세트" />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Product",
            "name": "실리콘 주방 조리도구 5종 세트",
            "sku": "KIT-500",
            "category": "주방용품",
            "offers": { "@type": "Offer", "price": "12500" }
          }
        </script>
      </head>
      <body></body>
    </html>
  `;
  const meta = parseHtmlProductMeta(html, "https://shop.example.com/p/1");
  assert.equal(meta.name, "실리콘 주방 조리도구 5종 세트");
  assert.equal(meta.wholesalePrice, 12500);
  assert.equal(meta.imageUrl, "https://shop.example.com/images/kit.jpg");
  assert.equal(meta.sku, "KIT-500");
  assert.equal(meta.category, "주방용품");

  const noPriceHtml = `<html><head><title>가격 미표시 상품</title></head></html>`;
  const noPriceMeta = parseHtmlProductMeta(noPriceHtml, "https://shop.example.com/p/2");
  assert.equal(noPriceMeta.name, "가격 미표시 상품");
  assert.equal(noPriceMeta.wholesalePrice, null);
});

test("analyzeProductUrl extracts HTML, calculates margin, generates SEO and marks ready", async () => {
  const sampleHtml = `
    <html>
      <head>
        <meta property="og:title" content="스테인리스 진공 보온 텀블러 500ml" />
        <meta property="og:image" content="https://cdn.example.com/tumbler.jpg" />
        <meta property="product:price:amount" content="8000" />
      </head>
    </html>
  `;
  const fakeFetch = async () =>
    new Response(sampleHtml, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });

  const result = await analyzeProductUrl(
    {},
    {
      url: "https://shop.example.com/tumbler",
      shippingFee: 3000,
      marketPrice: 22000,
    },
    { fetcher: fakeFetch },
  );

  assert.equal(result.ok, true);
  assert.equal(result.product.name, "스테인리스 진공 보온 텀블러 500ml");
  assert.equal(result.product.wholesalePrice, 8000);
  assert.equal(result.product.shippingFee, 3000);
  assert.equal(result.margin.totalCost, 11000);
  assert.ok(result.margin.salePrice > 11000);
  assert.equal(result.resale.isLoss, false);
  assert.equal(result.analysis.readiness, "ready");
  assert.equal(result.analysis.canRegister, true);
  assert.ok(result.seo?.seoProductName);
});

test("analyzeProductUrl blocks reverse-margin and banned-keyword products", async () => {
  const sampleHtml = `
    <html>
      <head>
        <meta property="og:title" content="스테인리스 텀블러 500ml" />
        <meta property="product:price:amount" content="12000" />
      </head>
    </html>
  `;
  const fakeFetch = async () => new Response(sampleHtml, { status: 200 });

  const lossResult = await analyzeProductUrl(
    {},
    {
      url: "https://shop.example.com/tumbler",
      shippingFee: 3000,
      marketPrice: 14000,
    },
    { fetcher: fakeFetch },
  );
  assert.equal(lossResult.resale.isLoss, true);
  assert.equal(lossResult.analysis.readiness, "blocked");
  assert.equal(lossResult.analysis.canRegister, false);

  const brandResult = await analyzeProductUrl(
    {},
    {
      url: "https://shop.example.com/brand",
      name: "나이키 스타일 운동화",
      wholesalePrice: 10000,
      shippingFee: 3000,
    },
    { fetcher: fakeFetch },
  );
  assert.equal(brandResult.analysis.readiness, "blocked");
  assert.ok(brandResult.analysis.blockedWords.includes("나이키"));
});

test("POST /api/analyze-url validates method and URL via worker fetch", async () => {
  const getRes = await worker.fetch(
    new Request("https://example.com/api/analyze-url", { method: "GET" }),
  );
  assert.equal(getRes.status, 405);

  const badUrlRes = await worker.fetch(
    new Request("https://example.com/api/analyze-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "http://127.0.0.1/secret" }),
    }),
  );
  assert.equal(badUrlRes.status, 400);
  const body = await badUrlRes.json();
  assert.equal(body.ok, false);
});
