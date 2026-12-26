// v2.1 회귀 테스트: Arena 2차 심층 점검(Opus 5.6 · GPT-6.3 Astra)에서 재현·수정한 버그.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../../src/index.js";
import { buildSellerProductPayload, registerSellerProduct } from "../../src/wing.js";
import { writeSnapshot } from "../../src/trending.js";
import { isSellableKeyword } from "../../src/snsTrends.js";
import { checkListingCompliance } from "../../public/lib/compliance.js";
import { rankSuppliers, sameProductLikelihood, toJamo, fuzzyWordMatch } from "../../public/lib/opportunity.js";
import { aggregateSettlement, reconcileSettlement, parseCostTable } from "../../public/lib/settlement.js";
import { checkMonitoredProducts } from "../../src/monitor.js";
import { callJsonLLM } from "../../src/ai.js";
import { clearMemoryRegisterQueue, enqueueRegisterItem, patchRegisterItem } from "../../src/registerQueue.js";
import { listWingJobs, reportWingJob, DEFAULT_NOTICES } from "../../src/autopilot.js";
import { validate, WingReportBody, ComplianceBody } from "../../src/schemas.js";

const call = (path, init, env = {}) => worker.fetch(new Request("https://app.example" + path, init), env);
const post = (body, headers = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});
const wingInput = (over = {}) => ({
  name: "차량용 방향제",
  salePrice: 12900,
  displayCategoryCode: "56137",
  notices: DEFAULT_NOTICES,
  images: ["https://example.com/a.jpg"],
  ...over,
});

beforeEach(() => clearMemoryRegisterQueue());

test("WING 페이로드: 선택한 노출카테고리 코드가 실제로 전송되고 5자리 코드도 허용", () => {
  const built = buildSellerProductPayload({}, wingInput());
  assert.equal(built.ok, true, built.problems?.join());
  assert.equal(built.payload.displayCategoryCode, 56137);
});

test("WING 판매 시작 시각은 UTC 시계가 아니라 KST로 만든다", () => {
  const built = buildSellerProductPayload({}, wingInput({ saleStartedAt: "2026-12-26T15:30:00Z" }));
  assert.equal(built.payload.saleStartedAt, "2026-12-27T00:30:00");
  const kst = buildSellerProductPayload({}, wingInput({ saleStartedAt: "2027-01-02T09:00:00" }));
  assert.equal(kst.payload.saleStartedAt, "2027-01-02T09:00:00");
});

test("WING 등록: HTTP 200이라도 code:ERROR면 실패로 본다", async () => {
  const env = { WING_ACCESS_KEY: "a", WING_SECRET_KEY: "b", WING_VENDOR_ID: "A1" };
  const fetcher = async () => new Response(JSON.stringify({ code: "ERROR", message: "카테고리 오류" }), { status: 200 });
  const result = await registerSellerProduct(env, wingInput(), fetcher);
  assert.equal(result.ok, false);
  const okFetcher = async () => new Response(JSON.stringify({ code: "SUCCESS", data: 123 }), { status: 200 });
  assert.equal((await registerSellerProduct(env, wingInput(), okFetcher)).ok, true);
});

test("급등 스냅샷: Map 순위가 {}로 사라지지 않고 객체로 저장된다", async () => {
  let saved;
  const cache = { put: async (_req, res) => { saved = await res.json(); } };
  await writeSnapshot(cache, "https://x/snap", "2026-12-26", new Map([["sku1", 3], ["sku2", 7]]));
  assert.deepEqual(saved.ranks, { sku1: 3, sku2: 7 });
});

test("SNS 키워드: 크리스마스트리·스테인리스·플리스·여행용·맥주잔은 상품으로 인정, 리스·장기리스는 제외", () => {
  for (const k of ["크리스마스트리", "스테인리스 텀블러", "플리스 자켓", "여행용 파우치", "맥주잔 세트"])
    assert.equal(isSellableKeyword(k), true, k);
  for (const k of ["장기 리스", "리스", "해외여행"]) assert.equal(isSellableKeyword(k), false, k);
});

test("규정 검사: 룸미러·미러리스·Best는 차단하지 않고, 미러급·레플리카·~st는 차단", () => {
  for (const title of ["차량용 룸미러 와이드", "미러리스 카메라 가방", "Car Organizer Best"])
    assert.equal(checkListingCompliance({ title, category: "자동차용품" }).blocked, false, title);
  for (const title of ["명품 미러급 지갑", "레플리카 시계", "샤넬st 가방"])
    assert.equal(checkListingCompliance({ title, category: "잡화" }).blocked, true, title);
});

test("공급사 비교: 공급가 미확인(null)을 0원으로 보지 않는다", () => {
  const ranked = rankSuppliers({ name: "캠핑의자" }, [
    { name: "캠핑의자", wholesalePrice: null, shippingFee: 3000, minOrder: 1 },
    { name: "캠핑의자", wholesalePrice: 9000, shippingFee: 3000, minOrder: 1 },
  ]);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].landedCost, 12000);
});

test("동일 상품 판정: 띄어쓰기·자모 오탈자는 흡수하고 규격 차이는 다른 상품", () => {
  assert.equal(sameProductLikelihood("캠핑의자", "캠핑 의자"), 1);
  assert.equal(sameProductLikelihood("루테인 30정", "루테인 60정"), 0);
  assert.ok(fuzzyWordMatch("스테인레스", "스테인리스"));
  assert.equal(fuzzyWordMatch("방향제", "탈취제"), false);
  assert.equal(toJamo("각").length, 3);
});

test("정산: 정산금액 빈 행은 판매-수수료로, 배송비는 주문 수만큼, 원가표 쉼표 오해 방지", () => {
  const csv = "주문번호,판매자상품코드,판매수량,판매금액,판매수수료,정산금액\nO1,S1,3,30000,3000,27000\nO2,S1,1,10000,1000,\n";
  const agg = aggregateSettlement(csv);
  assert.equal(agg.skus[0].settlement, 36000);
  assert.equal(agg.skus[0].orderCount, 2);
  const [row] = reconcileSettlement(agg, { S1: { unitCost: 5000, shippingPerOrder: 3000 } });
  assert.equal(row.profit, 36000 - 5000 * 4 - 3000 * 2);
  assert.deepEqual(parseCostTable("S1\t12,000\t3,000"), { S1: { unitCost: 12000, shippingPerOrder: 3000 } });
  assert.deepEqual(parseCostTable("S1,\nS2,abc\nS3,1,200,500"), {});
  assert.deepEqual(parseCostTable("S4,8000,2500"), { S4: { unitCost: 8000, shippingPerOrder: 2500 } });
});

test("모니터: 공급가 빈 문자열을 0원으로 보고 거짓 '공급가 인상'을 내지 않는다", async () => {
  const fetcher = async () => new Response("<html><span class='price'>10,000원</span></html>", { status: 200, headers: { "Content-Type": "text/html" } });
  const report = await checkMonitoredProducts({}, [{ id: "a", name: "x", url: "https://domeggook.com/1", wholesalePrice: "", salePrice: 20000 }], { fetcher });
  assert.notEqual(report.results[0].status, "price_up");
});

test("AI: 빈 JSON 객체는 성공이 아니라 다음 공급자로 넘어간다", async () => {
  const env = { ARENA_API_KEY: "k", GEMINI_API_KEY: "g" };
  let n = 0;
  const fetcher = async (url) => {
    n += 1;
    if (String(url).includes("arena")) return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"titles":["a"]}' }] } }] }));
  };
  const out = await callJsonLLM(env, "s", "u", { fetcher });
  assert.ok(n >= 2);
  assert.notEqual(out.provider, "arena");
  assert.deepEqual(out.data.titles, ["a"]);
});

test("대기열: 권장 판매가가 역마진이면 담기·수정을 막고, 상품명 수정도 규정 검사", async () => {
  const base = { source: "domeggook", itemNo: "1", title: "차량용 방향제", wholesalePrice: 10000, shippingFee: 3000, stock: 100, minOrder: 1, sourceUrl: "https://domeggook.com/1" };
  await assert.rejects(enqueueRegisterItem({}, { ...base, recommendedPrice: 5000 }), (e) => e.code === "LOSS_BLOCKED");
  const { item } = await enqueueRegisterItem({}, { ...base, itemNo: "2" });
  await assert.rejects(patchRegisterItem({}, item.id, { recommendedPrice: 5000 }), (e) => e.code === "LOSS_BLOCKED");
  await assert.rejects(patchRegisterItem({}, item.id, { displayTitle: "명품 레플리카 방향제" }), (e) => e.code === "COMPLIANCE_BLOCKED");
});

test("WING 브리지: 손익 계산 불가 건은 내보내지 않고(fail-closed), 고시정보 기본값을 붙인다", async () => {
  const base = { source: "domeggook", title: "차량용 방향제 200ml", wholesalePrice: 5000, shippingFee: 3000, stock: 100, minOrder: 1, sourceUrl: "https://domeggook.com/1" };
  const a = (await enqueueRegisterItem({}, { ...base, itemNo: "a1" })).item;
  await patchRegisterItem({}, a.id, { status: "approved", recommendedPrice: 19900 });
  const b = (await enqueueRegisterItem({}, { ...base, itemNo: "b1", shippingFee: null })).item;
  await patchRegisterItem({}, b.id, { status: "approved", recommendedPrice: null }).catch(() => {});
  const { jobs } = await listWingJobs({});
  assert.deepEqual(jobs.map((j) => j.id), [a.id]);
  assert.equal(jobs[0].notices.length, 5);
  assert.equal(jobs[0].noticesDefaulted, true);
  const bad = await reportWingJob({}, { id: a.id, ok: true });
  assert.equal(bad.ok, false);
});

test("입력 검증(valibot): 잘못된 보고·규정 검사 본문은 400과 한국어 사유", async () => {
  assert.equal(validate(WingReportBody, { id: "x", ok: true, wingProductId: "12a" }).ok, false);
  assert.equal(validate(WingReportBody, { id: "x", ok: true, wingProductId: 123 }).data.wingProductId, "123");
  assert.equal(validate(ComplianceBody, { title: 5 }).ok, false);
  const res = await call("/api/compliance/check", post({ title: "x".repeat(301) }));
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, "INVALID_INPUT");
  const reg = await call("/api/register-product", post({ name: "a", salePrice: "abc" }), { APP_ADMIN_TOKEN: "t" });
  assert.equal(reg.status, 401);
});

test("등록 API: 공급가가 숫자가 아니면 손익 계산 불가로 차단(fail-closed)", async () => {
  const env = { APP_ADMIN_TOKEN: "t", WING_ACCESS_KEY: "a", WING_SECRET_KEY: "b" };
  const res = await call("/api/register-product", post({ name: "a", salePrice: 10000, wholesalePrice: "문의" }, { "X-App-Token": "t" }), env);
  assert.ok(res.status === 400 || res.status === 422);
});

test("판매 준비함 담기: Map인 state.selected에 .add()를 호출하지 않는다", () => {
  const src = readFileSync(new URL("../../public/app.js", import.meta.url), "utf8");
  assert.equal(/state\.selected\.add\(/.test(src), false);
  assert.match(src, /if \(state\.registerLoading\) return;/);
  // SNS 직접 검색 버튼이 정의되지 않은 함수(visibleSnsItems)를 불러 ReferenceError가 나던 문제
  assert.equal(/visibleSnsItems\(/.test(src), false);
});
