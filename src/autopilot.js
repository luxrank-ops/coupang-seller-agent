/**
 * 오토파일럿: Cron으로 등록 대기열 상품의 공급사 상태를 자동 점검하고,
 * '오늘 할 일'과 WING 작업 브리지(허용 IP의 PC 스크립트가 승인 건을 가져가 등록)를 제공한다.
 */
import { checkMonitoredProducts } from "./monitor.js";
import {
  listRegisterQueue,
  patchRegisterItem,
  readQueueMeta,
  writeQueueMeta,
} from "./registerQueue.js";
import { recordRun } from "./agents.js";
import { buildDailyActions } from "../public/lib/opportunity.js";
import { calculateUnitEconomics, feeRateForCategory } from "../public/lib/profit.js";

export const MONITOR_META_KEY = "autopilot-monitor";
const MAX_PER_RUN = 15;
const STATUS_PRIORITY = { registered: 0, approved: 1, queued: 2, hold: 3 };

/** 점검 대상: 등록완료 → 승인 → 대기 순, 원문 URL이 있는 것만. */
export function pickMonitorTargets(items = [], previous = {}, limit = MAX_PER_RUN) {
  const lastChecked = previous?.checkedById || {};
  return items
    .filter((item) => item?.sourceUrl && item.status in STATUS_PRIORITY)
    .sort(
      (a, b) =>
        STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] ||
        String(lastChecked[a.id] || "").localeCompare(String(lastChecked[b.id] || "")),
    )
    .slice(0, limit)
    .map((item) => ({
      id: item.id,
      name: item.displayTitle || item.title,
      url: item.sourceUrl,
      wholesalePrice: item.wholesalePrice,
      shippingFee: item.shippingFee ?? 3000,
      salePrice: item.recommendedPrice,
      coupangFeeRate: feeRateForCategory(item.category || item.title),
    }));
}

/** Cron 1회 실행. 결과는 Durable Object에 저장하고 운영팀 로그에 남긴다. */
export async function runAutopilot(env = {}, options = {}) {
  const started = Date.now();
  const queue = await listRegisterQueue(env, { limit: 200 });
  const previous = (await readQueueMeta(env, MONITOR_META_KEY)) || {};
  const targets = pickMonitorTargets(queue.items, previous);
  if (!targets.length) {
    return { ok: true, checked: 0, note: "점검할 대기열 상품이 없습니다." };
  }
  const report = await checkMonitoredProducts(env, targets, options);
  const checkedById = { ...(previous.checkedById || {}) };
  for (const r of report.results) checkedById[r.id] = r.checkedAt;
  const changed = report.results.filter(
    (r) => r.status !== (previous.resultsById?.[r.id]?.status || "ok"),
  );
  const resultsById = { ...(previous.resultsById || {}) };
  for (const r of report.results) resultsById[r.id] = r;
  const snapshot = {
    checkedAt: report.checkedAt,
    summary: report.summary,
    resultsById,
    checkedById,
  };
  await writeQueueMeta(env, MONITOR_META_KEY, snapshot);
  try {
    await recordRun(env, {
      team: "monitoring",
      action: "오토파일럿 공급사 점검",
      state: report.summary.outOfStock || report.summary.marginDanger ? "warn" : "ok",
      summary: `${report.summary.total}건 점검: 품절 ${report.summary.outOfStock}, 역마진 ${report.summary.marginDanger}, 공급가 인상 ${report.summary.priceUp}, 확인불가 ${report.summary.unknown}`,
      findings: changed.slice(0, 12).map((r) => `${r.name}: ${r.status}`),
      ms: Date.now() - started,
      startedAt: new Date(started).toISOString(),
    }, options);
  } catch {
    /* 로그 실패는 점검 결과에 영향을 주지 않는다. */
  }
  return { ok: true, checked: report.results.length, changed: changed.length, summary: report.summary };
}

/** 오늘 할 일: 대기열 + 마지막 자동 점검 결과. */
export async function getDailyActions(env = {}) {
  const [queue, snapshot] = await Promise.all([
    listRegisterQueue(env, { limit: 200 }),
    readQueueMeta(env, MONITOR_META_KEY),
  ]);
  const monitor = Object.values(snapshot?.resultsById || {});
  const actions = buildDailyActions({ queue: queue.items, monitor });
  const registered = queue.items.filter((i) => i.status === "registered");
  const expectedMonthly = registered.reduce((sum, i) => sum + (Number(i.expectedProfit) || 0), 0);
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    lastAutopilotAt: snapshot?.checkedAt || null,
    counts: queue.counts,
    monitorSummary: snapshot?.summary || null,
    expectedProfitPerSaleTotal: expectedMonthly,
    actions,
  };
}

/* ── WING 작업 브리지 ─────────────────────────────────────────────────────
 * Worker 출구 IP가 쿠팡 허용 IP와 달라 Worker에서 직접 등록이 막히므로(403),
 * 허용 IP의 PC/서버 스크립트(tools/wing-register.mjs 등)가 승인 건을 가져가 등록하고
 * 결과(WING 상품ID)를 보고한다. 두 엔드포인트 모두 관리자 토큰이 반드시 필요하다.
 */
export async function listWingJobs(env = {}) {
  const queue = await listRegisterQueue(env, { status: "approved", limit: 50, sort: "oldest" });
  const jobs = [];
  for (const item of queue.items) {
    const econ =
      item.recommendedPrice && item.wholesalePrice
        ? calculateUnitEconomics({
            salePrice: item.recommendedPrice,
            wholesalePrice: item.wholesalePrice,
            shippingFee: item.shippingFee ?? 0,
            coupangFeeRate: feeRateForCategory(item.category || item.title),
          })
        : null;
    // 마지막 안전장치: 부가세 포함 역마진이면 작업으로 내보내지 않는다.
    if (econ && econ.netProfit <= 0) continue;
    jobs.push({
      id: item.id,
      source: item.source,
      itemNo: item.itemNo,
      title: item.displayTitle || item.title,
      salePrice: item.recommendedPrice,
      wholesalePrice: item.wholesalePrice,
      shippingFee: item.shippingFee,
      imageUrl: item.imageUrl,
      sourceUrl: item.sourceUrl,
      category: item.category,
      netProfit: econ?.netProfit ?? null,
    });
  }
  return { ok: true, jobs, count: jobs.length };
}

export async function reportWingJob(env = {}, body = {}) {
  const id = String(body.id || "").trim();
  if (!id) return { ok: false, status: 400, error: "id가 필요합니다." };
  if (body.ok === true) {
    const result = await patchRegisterItem(env, id, {
      status: "registered",
      wingProductId: body.wingProductId,
      wingUrl: body.wingUrl,
      note: "WING 브리지 등록 완료",
    });
    return { ok: true, item: result.item };
  }
  const result = await patchRegisterItem(env, id, {
    status: "hold",
    note: ("WING 등록 실패: " + String(body.error || "사유 미상")).slice(0, 500),
  });
  return { ok: true, item: result.item };
}
