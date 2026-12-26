#!/usr/bin/env node
/**
 * WING 작업 브리지 — 쿠팡 등록 IP의 PC/서버에서 실행한다.
 *
 * 앱(Worker)의 등록 대기열에서 '승인(approved)'된 상품을 가져와 쿠팡에 등록하고,
 * 결과(WING 상품ID 또는 실패 사유)를 앱에 보고한다. 기본은 미리보기(dry-run)이며
 * --send 를 붙여야 실제로 쿠팡에 전송한다.
 *
 * 사용법
 *   APP_URL=https://coupang-seller-agent.luxrank.workers.dev APP_ADMIN_TOKEN=... \
 *   WING_ACCESS_KEY=... WING_SECRET_KEY=... \
 *   node tools/wing-bridge.mjs            # 미리보기
 *   node tools/wing-bridge.mjs --send     # 실제 등록 + 결과 보고
 *
 * 승인 건에 노출카테고리 코드·고시정보가 없으면 쿠팡이 거부하고, 그 사유를 앱에 '보류'로 보고한다.
 */
import { authorizationFor, buildPayload } from "./wing-register.mjs";

const APP_URL = (process.env.APP_URL || "").replace(/\/$/, "");
const TOKEN = process.env.APP_ADMIN_TOKEN;
const SEND = process.argv.includes("--send");
const GATEWAY = "https://api-gateway.coupang.com";
const PATH = "/v2/providers/seller_api/apis/api/v1/marketplace/seller-products";

async function app(path, init = {}) {
  const response = await fetch(APP_URL + path, {
    ...init,
    headers: { "Content-Type": "application/json", "X-App-Token": TOKEN, ...(init.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${data.error || ""}`);
  return data;
}

async function main() {
  if (!APP_URL || !TOKEN) {
    console.error("APP_URL, APP_ADMIN_TOKEN 환경변수가 필요합니다.");
    process.exit(1);
  }
  if (SEND && (!process.env.WING_ACCESS_KEY || !process.env.WING_SECRET_KEY)) {
    console.error("--send 에는 WING_ACCESS_KEY / WING_SECRET_KEY 가 필요합니다.");
    process.exit(1);
  }
  const { jobs } = await app("/api/wing-bridge/jobs");
  console.log(`승인된 등록 작업 ${jobs.length}건`);
  for (const job of jobs) {
    const input = {
      name: job.title,
      salePrice: job.salePrice,
      images: job.imageUrl ? [job.imageUrl] : [],
      description: job.title,
      sku: job.itemNo,
      displayCategoryCode: job.displayCategoryCode,
    };
    let payload;
    try {
      payload = buildPayload(input);
    } catch (error) {
      console.log(`- ${job.title}: 페이로드 생성 실패 — ${error.message}`);
      if (SEND) await app("/api/wing-bridge/report", { method: "POST", body: JSON.stringify({ id: job.id, ok: false, error: error.message }) });
      continue;
    }
    if (!SEND) {
      console.log(`- [미리보기] ${job.title} · ${job.salePrice}원 · 예상 순이익 ${job.netProfit ?? "?"}원`);
      continue;
    }
    const response = await fetch(GATEWAY + PATH, {
      method: "POST",
      headers: {
        Authorization: authorizationFor("POST", PATH),
        "Content-Type": "application/json;charset=UTF-8",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      /* 원문 유지 */
    }
    const ok = response.ok && body.code === "SUCCESS" && body.data;
    console.log(`- ${job.title}: HTTP ${response.status} ${ok ? "등록 접수 " + body.data : text.slice(0, 200)}`);
    await app("/api/wing-bridge/report", {
      method: "POST",
      body: JSON.stringify(
        ok
          ? { id: job.id, ok: true, wingProductId: String(body.data) }
          : { id: job.id, ok: false, error: `HTTP ${response.status} ${body.message || text.slice(0, 200)}` },
      ),
    });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
