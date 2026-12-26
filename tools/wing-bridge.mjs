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
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const DONE_LOG = process.env.WING_DONE_LOG || "wing-done.jsonl";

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
  // 쿠팡 등록 성공 후 결과 보고가 실패해도 다음 실행에서 중복 등록하지 않도록 로컬 기록을 남긴다.
  const done = new Map();
  if (existsSync(DONE_LOG))
    for (const line of readFileSync(DONE_LOG, "utf8").split("\n").filter(Boolean)) {
      try {
        const row = JSON.parse(line);
        done.set(row.id, row);
      } catch {
        /* 손상된 줄은 무시 */
      }
    }
  console.log(`승인된 등록 작업 ${jobs.length}건`);
  for (const job of jobs) {
    if (done.has(job.id)) {
      const prev = done.get(job.id);
      console.log(`- ${job.title}: 이미 등록됨(로컬 기록 ${prev.wingProductId}) → 결과만 다시 보고`);
      if (SEND) await reportWithRetry({ id: job.id, ok: true, wingProductId: prev.wingProductId });
      continue;
    }
    const input = {
      name: job.title,
      salePrice: job.salePrice,
      images: job.imageUrl ? [job.imageUrl] : [],
      description: job.title,
      sku: job.itemNo,
      displayCategoryCode: job.displayCategoryCode,
      notices: job.notices,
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
    if (ok) appendFileSync(DONE_LOG, JSON.stringify({ id: job.id, wingProductId: String(body.data), at: new Date().toISOString() }) + "\n");
    await reportWithRetry(
      ok
        ? { id: job.id, ok: true, wingProductId: String(body.data) }
        : { id: job.id, ok: false, error: `HTTP ${response.status} ${body.message || text.slice(0, 200)}` },
    );
  }
}

async function reportWithRetry(payload, tries = 3) {
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      return await app("/api/wing-bridge/report", { method: "POST", body: JSON.stringify(payload) });
    } catch (error) {
      if (attempt === tries) {
        console.error(`  결과 보고 실패(${payload.id}): ${error.message} — 다음 실행 때 다시 보고합니다.`);
        return null;
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
