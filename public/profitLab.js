/* 수익 연구소: 오늘 할 일 · 실질 손익/가격 전략/묶음 · 규정 검사 + AI 등록 패키지 · 공급사 최저가 · 정산 CSV ABC
 * 모든 출력은 textContent 또는 escapeHtml로 넣는다(외부·AI 문자열을 HTML로 실행하지 않음).
 */
import { escapeHtml as esc, safeExternalUrl } from "./lib/products.js";
import { checkListingCompliance } from "./lib/compliance.js";
import { aggregateSettlement, reconcileSettlement } from "./lib/settlement.js";

const TOKEN_KEY = "csa-admin-token";
const $ = (id) => document.getElementById(id);
const won = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? "-" : Number(n).toLocaleString("ko-KR") + "원");

/* ── 관리자 토큰: /api/* 요청에 자동으로 붙인다(설정했을 때만) ── */
export function installTokenFetch() {
  if (window.__csaTokenFetch) return;
  window.__csaTokenFetch = true;
  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const token = localStorage.getItem(TOKEN_KEY);
    const url = typeof input === "string" ? input : input?.url || "";
    const sameOrigin = url.startsWith("/api/") || url.startsWith(location.origin + "/api/");
    if (!token || !sameOrigin) return original(input, init);
    const headers = new Headers(init.headers || (typeof input === "object" ? input.headers : undefined) || {});
    if (!headers.has("X-App-Token")) headers.set("X-App-Token", token);
    return original(input, { ...init, headers });
  };
}

async function api(path, options = {}) {
  const init = options.body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) }
    : {};
  const response = await fetch(path, { ...init, signal: AbortSignal.timeout(options.timeout || 30000) });
  const data = await response.json().catch(() => ({ ok: false, error: "응답을 읽지 못했습니다." }));
  if (!response.ok || data.ok === false) throw new Error(data.error || "요청 실패(HTTP " + response.status + ")");
  return data;
}

function setStatus(id, text, kind = "") {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className = "lab-status" + (kind ? " " + kind : "");
}

/* ── 오늘 할 일 ── */
async function loadDailyActions() {
  setStatus("labActionsStatus", "불러오는 중…");
  try {
    const data = await api("/api/daily-actions");
    const list = $("labActions");
    list.innerHTML = "";
    if (!data.actions.length) {
      list.innerHTML = "<li class=\"lab-empty\">지금 처리할 일이 없습니다. 급등 상품에서 후보를 담아 보세요.</li>";
    }
    for (const action of data.actions) {
      const li = document.createElement("li");
      li.className = "lab-action lab-p" + (action.priority >= 90 ? "1" : action.priority >= 60 ? "2" : "3");
      li.innerHTML = `<strong>${esc(action.title)}</strong><span>${esc(action.detail || "")}</span>`;
      list.append(li);
    }
    setStatus(
      "labActionsStatus",
      data.lastAutopilotAt
        ? "자동 점검 마지막 실행: " + new Date(data.lastAutopilotAt).toLocaleString("ko-KR")
        : "자동 점검 기록이 아직 없습니다(Cron 실행 후 표시).",
    );
  } catch (error) {
    setStatus("labActionsStatus", error.message, "error");
  }
}

/* ── 손익 시뮬레이터 ── */
function readProfitForm() {
  const v = (id) => $(id)?.value?.trim() ?? "";
  const pct = (id) => (v(id) === "" ? undefined : Number(v(id)) / 100);
  const body = {
    name: v("labName"),
    category: v("labCategory"),
    wholesalePrice: v("labWholesale"),
    shippingFee: v("labShipping") || 0,
    salePrice: v("labSale") || undefined,
    competitorPrice: v("labCompetitor") || undefined,
    adRate: pct("labAd") ?? 0,
    returnRate: pct("labReturn") ?? 0,
    returnCost: v("labReturnCost") || 0,
    packagingCost: v("labPack") || 0,
    vatMode: v("labVat") || "general",
    targetMarginRate: v("labTarget") || 20,
    minMarginRate: v("labMin") || 8,
    monthlyGoal: v("labGoal") || undefined,
  };
  if (v("labFee") !== "") body.coupangFeeRate = Number(v("labFee")) / 100;
  return body;
}

function renderEconomics(e, title) {
  if (!e) return "";
  return `<div class="lab-econ"><h4>${esc(title)}</h4><dl>
    <dt>판매가</dt><dd>${won(e.salePrice)}</dd>
    <dt>쿠팡 수수료(부가세 포함)</dt><dd>${won(e.coupangFee)} · ${(e.coupangFeeRate * 100).toFixed(1)}%</dd>
    <dt>광고비</dt><dd>${won(e.adCost)}</dd>
    <dt>반품 손실(기대값)</dt><dd>${won(e.returnLoss)}</dd>
    <dt>납부 부가세</dt><dd>${won(e.vat)}</dd>
    <dt>원가+배송+포장</dt><dd>${won(e.goodsCost)}</dd>
    <dt>순이익</dt><dd class="${e.netProfit > 0 ? "pos" : "neg"}"><strong>${won(e.netProfit)} (${e.marginRate}%)</strong></dd>
    <dt>손익분기 광고비율</dt><dd>${e.breakEvenAdRate}% · ROAS ${e.breakEvenRoas ? e.breakEvenRoas + "%" : "-"}</dd>
  </dl></div>`;
}

async function runSimulation(event) {
  event?.preventDefault();
  setStatus("labProfitStatus", "계산 중…");
  try {
    const data = await api("/api/profit/simulate", { body: readProfitForm() });
    const r = data.recommendation;
    const label = { undercut: "최저가 공략", hold: "가격 유지(차별화)", skip: "경쟁 불가", no_competitor: "목표 마진가" }[r.strategy] || r.strategy;
    let html = `<div class="lab-reco lab-${esc(r.strategy)}"><strong>${esc(label)}${r.price ? " · " + won(r.price) : ""}</strong><span>${esc(r.reason)}</span>
      <span>최소 마진가 ${won(r.floorPrice)} · 목표 마진가 ${won(r.targetPrice)}</span></div>`;
    html += renderEconomics(data.economics, "입력한 판매가 기준");
    if (r.economics) html += renderEconomics(r.economics, "추천가 기준");
    if (data.goal) html += `<p class="lab-goal">월 목표 달성: 한 달 ${data.goal.monthly.toLocaleString("ko-KR")}개(하루 약 ${data.goal.daily}개) 판매 필요</p>`;
    if (data.bundles?.length) {
      html += `<h4>묶음 구성(목표 마진 기준)</h4><table class="lab-table"><thead><tr><th>구성</th><th>판매가</th><th>개당</th><th>건당 이익</th><th>마진</th></tr></thead><tbody>`;
      for (const b of data.bundles)
        html += `<tr><td>${b.quantity}개</td><td>${won(b.price)}</td><td>${won(b.unitPrice)}</td><td>${won(b.netProfit)}</td><td>${b.marginRate ?? "-"}%</td></tr>`;
      html += "</tbody></table>";
    }
    $("labProfitResult").innerHTML = html;
    setStatus("labProfitStatus", data.note);
  } catch (error) {
    setStatus("labProfitStatus", error.message, "error");
  }
}

/* ── 규정 검사 + AI 등록 패키지 ── */
function renderFindings(findings) {
  if (!findings.length) return "<p class=\"lab-ok\">문제 표현이 발견되지 않았습니다.</p>";
  return "<ul class=\"lab-findings\">" + findings.map((f) =>
    `<li class="${f.severity}"><b>${f.severity === "block" ? "차단" : "주의"}</b> '${esc(f.match)}' — ${esc(f.message)}${f.suggestion ? " → " + esc(f.suggestion) : ""}</li>`).join("") + "</ul>";
}

function runCompliance(event) {
  event?.preventDefault();
  const result = checkListingCompliance({
    title: $("labTitle").value,
    description: $("labDesc").value,
    category: $("labCategory").value || $("labTitle").value,
  });
  $("labComplianceResult").innerHTML =
    `<p>점수 <strong>${result.score}</strong>/100${result.health ? " · 건강기능식품 규칙 적용" : ""}${result.blocked ? " · <span class=\"neg\">등록 전 수정 필요</span>" : ""}</p>` +
    renderFindings(result.findings);
}

async function runListingPack() {
  setStatus("labPackStatus", "상위 AI 모델로 등록 패키지를 만드는 중…(최대 1분)");
  try {
    const data = await api("/api/ai/listing-pack", {
      body: { name: $("labTitle").value, description: $("labDesc").value, category: $("labCategory").value },
      timeout: 90000,
    });
    if (data.mode !== "ai") {
      setStatus("labPackStatus", data.note, "error");
      return;
    }
    const p = data.pack;
    let html = "<h4>상품명 후보</h4><ol>" + p.titles.map((t) =>
      `<li>${esc(t.title)} <small>(${t.blocked ? "차단" : t.score + "점"})</small></li>`).join("") + "</ol>";
    html += "<h4>검색어</h4><p>" + p.searchTags.map(esc).join(", ") + "</p>";
    html += "<h4>핵심 장점</h4><ul>" + p.sellingPoints.map((s) => `<li>${esc(s)}</li>`).join("") + "</ul>";
    if (p.detailSections.length) html += "<h4>상세페이지 구성</h4>" + p.detailSections.map((s) => `<p><b>${esc(s.heading)}</b><br>${esc(s.body)}</p>`).join("");
    if (p.faq.length) html += "<h4>FAQ</h4>" + p.faq.map((f) => `<p><b>Q. ${esc(f.q)}</b><br>A. ${esc(f.a)}</p>`).join("");
    if (p.checkBeforeSale.length) html += "<h4>판매 전 확인</h4><ul>" + p.checkBeforeSale.map((s) => `<li>${esc(s)}</li>`).join("") + "</ul>";
    html += "<h4>규정 검사</h4>" + renderFindings(p.compliance.findings);
    $("labPackResult").innerHTML = html;
    setStatus("labPackStatus", `${data.provider} · ${data.model} — ${data.note}`);
  } catch (error) {
    setStatus("labPackStatus", error.message, "error");
  }
}

/* ── 공급사 최저가 비교 ── */
async function runSupplierCompare(event) {
  event?.preventDefault();
  const q = $("labSupplierQ").value.trim();
  if (q.length < 2) return setStatus("labSupplierStatus", "검색어를 2자 이상 입력하세요.", "error");
  setStatus("labSupplierStatus", "도매꾹·도매매·도매의신을 동시에 찾는 중…");
  try {
    const params = new URLSearchParams({ q, name: $("labName").value || q });
    if ($("labWholesale").value) params.set("wholesalePrice", $("labWholesale").value);
    if ($("labShipping").value) params.set("shippingFee", $("labShipping").value);
    const data = await api("/api/supplier-compare?" + params);
    const rows = data.results.map((c) =>
      `<tr><td><a href="${esc(safeExternalUrl(c.url) || "#")}" target="_blank" rel="noopener noreferrer">${esc(c.name)}</a></td><td>${esc(c.sourceName)}</td><td>${won(c.landedCost)}</td><td>${c.savingVsReference === null ? "-" : won(c.savingVsReference)}</td><td>${Math.round(c.similarity * 100)}%</td></tr>`).join("");
    $("labSupplierResult").innerHTML = rows
      ? `<table class="lab-table"><thead><tr><th>상품</th><th>소싱처</th><th>배송비 포함 원가</th><th>현재 대비 절감</th><th>유사도</th></tr></thead><tbody>${rows}</tbody></table>`
      : "<p class=\"lab-empty\">같은 규격의 후보를 찾지 못했습니다.</p>";
    setStatus("labSupplierStatus", data.note);
  } catch (error) {
    setStatus("labSupplierStatus", error.message, "error");
  }
}

/* ── 정산 CSV ABC (브라우저 안에서만 처리) ── */
function parseCostTable(text) {
  const costs = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const [key, cost, ship] = line.split(/[,\t]/).map((s) => s?.trim());
    if (key && Number.isFinite(Number(cost))) costs[key] = { unitCost: Number(cost), shippingPerOrder: Number(ship) || 0 };
  }
  return costs;
}

async function runSettlement() {
  const file = $("labCsv").files?.[0];
  if (!file) return setStatus("labCsvStatus", "WING에서 받은 CSV 파일을 선택하세요.", "error");
  try {
    const aggregate = aggregateSettlement(await file.text());
    if (!aggregate.ok) return setStatus("labCsvStatus", aggregate.error, "error");
    const list = reconcileSettlement(aggregate, parseCostTable($("labCosts").value));
    $("labCsvResult").innerHTML = `<table class="lab-table"><thead><tr><th>등급</th><th>상품</th><th>순판매</th><th>정산</th><th>실이익</th><th>반품률</th><th>다음 행동</th></tr></thead><tbody>` +
      list.map((s) => `<tr><td><b>${esc(s.grade)}</b></td><td>${esc(s.name || s.sku)}</td><td>${s.netQty}</td><td>${won(s.payout)}</td><td class="${(s.profit ?? 0) >= 0 ? "pos" : "neg"}">${won(s.profit)}</td><td>${s.returnRate ?? "-"}%</td><td>${esc(s.action)}</td></tr>`).join("") +
      "</tbody></table>";
    setStatus("labCsvStatus", `${list.length}개 상품 분석 · 파일은 서버로 보내지 않았습니다.`);
  } catch (error) {
    setStatus("labCsvStatus", error.message, "error");
  }
}

let wired = false;
export function initProfitLab() {
  installTokenFetch();
  if (wired || !$("profitLabView")) return;
  wired = true;
  const tokenInput = $("labToken");
  tokenInput.value = localStorage.getItem(TOKEN_KEY) || "";
  $("labTokenSave").addEventListener("click", () => {
    const value = tokenInput.value.trim();
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
    setStatus("labTokenStatus", value ? "이 브라우저에 저장했습니다." : "토큰을 지웠습니다.");
  });
  $("labActionsRefresh").addEventListener("click", loadDailyActions);
  $("labProfitForm").addEventListener("submit", runSimulation);
  $("labComplianceBtn").addEventListener("click", runCompliance);
  $("labPackBtn").addEventListener("click", runListingPack);
  $("labSupplierForm").addEventListener("submit", runSupplierCompare);
  $("labCsvBtn").addEventListener("click", runSettlement);
}

export function showProfitLab() {
  initProfitLab();
  loadDailyActions();
}
