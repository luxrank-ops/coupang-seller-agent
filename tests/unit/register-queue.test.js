import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.js";
import {
  clearMemoryRegisterQueue,
  enqueueRegisterItem,
  handleRegisterQueue,
  RegisterQueueDurableObject,
} from "../../src/registerQueue.js";

const request = (path, init, env) =>
  worker.fetch(new Request("https://app.example" + path, init), env || {});
const post = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const patch = (body) => ({
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function fakeKv() {
  const map = new Map();
  return {
    map,
    async list({ prefix = "", cursor } = {}) {
      if (cursor) return { keys: [], list_complete: true };
      const keys = [...map.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: null };
    },
    async get(key, type) {
      const raw = map.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

function fakeDoNamespace() {
  const storage = new Map();
  const state = {
    storage: {
      async list({ prefix = "" } = {}) {
        return new Map(
          [...storage.entries()].filter(([key]) => key.startsWith(prefix)),
        );
      },
      async get(key) {
        return storage.get(key);
      },
      async put(key, value) {
        storage.set(key, value);
      },
      async delete(key) {
        storage.delete(key);
      },
    },
  };
  const instance = new RegisterQueueDurableObject(state);
  const stub = {
    async fetch(url, init) {
      return instance.fetch(new Request(url, init));
    },
  };
  return {
    storage,
    idFromName: (name) => "id:" + name,
    get: () => stub,
  };
}

const baseItem = (overrides = {}) => ({
  source: "domemae",
  itemNo: "68052934",
  title: "수납바구니 패브릭 뚜껑형 빨래정리함",
  wholesalePrice: 2070,
  shippingFee: 3000,
  minOrder: 1,
  stock: 1800,
  imageUrl: "https://cdn1.domeggook.com/upload/item/test.png",
  sourceUrl: "https://domeme.domeggook.com/s/68052934",
  category: "수납",
  ...overrides,
});

beforeEach(() => {
  clearMemoryRegisterQueue();
});

test("GET empty queue returns zero counts and reports memory fallback without KV", async () => {
  const response = await request("/api/register-queue");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.deepEqual(data.items, []);
  assert.equal(data.counts.queued, 0);
  assert.equal(data.counts.registered, 0);
  assert.equal(data.counts.total, 0);
  assert.equal(data.storage, "memory");
});

test("POST enqueues a valid product with defaults, computed price/profit and history", async () => {
  const response = await request("/api/register-queue", post(baseItem()));
  assert.equal(response.status, 201);
  const data = await response.json();
  assert.equal(data.ok, true);
  const item = data.item;
  assert.match(item.id, /^rq_/);
  assert.equal(item.source, "domemae");
  assert.equal(item.itemNo, "68052934");
  assert.equal(item.status, "queued");
  assert.equal(item.originTag, "search");
  assert.equal(item.trendScope, null);
  assert.equal(item.trendRank, null);
  assert.equal(item.displayTitle, item.title);
  // 30% 목표마진·수수료 10.8% 계산: (2070+3000)/(1-0.108-0.3)=8564 → 100원 올림 8,600원
  assert.equal(item.recommendedPrice, 8600);
  assert.equal(item.expectedProfit, 8600 - Math.round(8600 * 0.108) - 5070);
  assert.deepEqual(item.warnings, []);
  assert.equal(item.history.length, 1);
  assert.equal(item.history[0].action, "created");
  assert.equal(item.history[0].to, "queued");
  assert.equal(typeof item.createdAt, "string");
  assert.equal(item.createdAt, item.updatedAt);
  assert.equal(data.storage, "memory");
});

test("POST rejects missing or malformed required fields with 400", async () => {
  const cases = [
    baseItem({ source: "unknown" }),
    baseItem({ itemNo: "" }),
    baseItem({ title: "" }),
    baseItem({ wholesalePrice: 0 }),
    baseItem({ wholesalePrice: -10 }),
    baseItem({ sourceUrl: "http://insecure.example/item" }),
    baseItem({ sourceUrl: "" }),
  ];
  for (const body of cases) {
    const response = await request("/api/register-queue", post(body));
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.equal(data.ok, false);
  }
});

test("POST blocks duplicate source+itemNo while an active item exists (409 with existing)", async () => {
  const first = await request("/api/register-queue", post(baseItem()));
  assert.equal(first.status, 201);
  const created = (await first.json()).item;

  const second = await request("/api/register-queue", post(baseItem({ title: "다른 이름" })));
  assert.equal(second.status, 409);
  const data = await second.json();
  assert.equal(data.code, "DUPLICATE");
  assert.equal(data.detail.existing.id, created.id);
});

test("POST allows the same item again after it was cancelled", async () => {
  const first = await request("/api/register-queue", post(baseItem()));
  const created = (await first.json()).item;
  const cancelled = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "cancelled" }),
  );
  assert.equal(cancelled.status, 200);

  const again = await request("/api/register-queue", post(baseItem()));
  assert.equal(again.status, 201);
  const data = await again.json();
  assert.notEqual(data.item.id, created.id);
});

test("POST blocks loss-making items via isLoss/blockRegistration flag or marketPrice assessment", async () => {
  const flagged = await request(
    "/api/register-queue",
    post(baseItem({ isLoss: true })),
  );
  assert.equal(flagged.status, 400);
  assert.equal((await flagged.json()).code, "LOSS_BLOCKED");

  const blocked = await request(
    "/api/register-queue",
    post(baseItem({ itemNo: "11111111", blockRegistration: true })),
  );
  assert.equal(blocked.status, 400);
  assert.equal((await blocked.json()).code, "LOSS_BLOCKED");

  // 쿠팡 최저가 5,000원 → 4,900원 판매 시 수수료·원가 합계가 더 커서 역마진
  const assessed = await request(
    "/api/register-queue",
    post(baseItem({ itemNo: "22222222", marketPrice: 5000 })),
  );
  assert.equal(assessed.status, 400);
  const data = await assessed.json();
  assert.equal(data.code, "LOSS_BLOCKED");
  assert.equal(data.detail.assessment.isLoss, true);

  const list = await (await request("/api/register-queue")).json();
  assert.equal(list.counts.total, 0);
});

test("POST auto-holds items with unknown stock/MOQ/KC flag and records warnings", async () => {
  const response = await request(
    "/api/register-queue",
    post(
      baseItem({
        source: "domesin",
        itemNo: "DSA123",
        stock: null,
        minOrder: null,
        kcRequired: true,
      }),
    ),
  );
  assert.equal(response.status, 201);
  const item = (await response.json()).item;
  assert.equal(item.status, "hold");
  assert.ok(item.warnings.includes("재고 미확인"));
  assert.ok(item.warnings.includes("최소주문수량 미확인"));
  assert.ok(item.warnings.includes("KC 인증 확인 필요"));
  assert.equal(item.history[0].to, "hold");
  assert.ok(item.history[0].note.includes("재고 미확인"));

  // 재고만 미확인(도매의신 등) → hold + warning
  const stockOnly = await request(
    "/api/register-queue",
    post(
      baseItem({
        source: "domesin",
        itemNo: "DSA124",
        stock: null,
        shippingFee: 0,
      }),
    ),
  );
  const item2 = (await stockOnly.json()).item;
  assert.equal(item2.status, "hold");
  assert.deepEqual(item2.warnings, ["재고 미확인"]);
});

test("POST stores trending fields and GET filters by origin=trending with counts", async () => {
  const env = { REGISTER_QUEUE_KV: fakeKv() };
  await enqueueRegisterItem(
    env,
    baseItem({
      itemNo: "T1",
      originTag: "trending",
      trendScope: "도매매 인기상품순",
      trendRank: 3,
    }),
    new Date("2026-12-23T01:00:01.000Z"),
  );
  await enqueueRegisterItem(
    env,
    baseItem({ itemNo: "S1" }),
    new Date("2026-12-23T01:00:02.000Z"),
  );
  await enqueueRegisterItem(
    env,
    baseItem({
      source: "domeggook",
      itemNo: "T2",
      originTag: "trending",
      trendScope: "도매꾹 인기상품순",
      trendRank: 7,
    }),
    new Date("2026-12-23T01:00:03.000Z"),
  );

  const trending = await (
    await request("/api/register-queue?origin=trending", undefined, env)
  ).json();
  assert.equal(trending.ok, true);
  assert.equal(trending.total, 2);
  assert.ok(trending.items.every((item) => item.originTag === "trending"));
  assert.equal(trending.items[0].trendRank, 7); // 최신순(같은 급등끼리)
  assert.equal(trending.items[0].trendScope, "도매꾹 인기상품순");
  assert.equal(trending.counts.total, 3);
  assert.equal(trending.counts.trending, 2);
  assert.equal(trending.storage, "kv");
  assert.equal(env.REGISTER_QUEUE_KV.map.size, 3);
  assert.ok([...env.REGISTER_QUEUE_KV.map.keys()].every((key) => key.startsWith("regq:item:")));

  const unknownOrigin = await request("/api/register-queue?origin=other", undefined, env);
  assert.equal(unknownOrigin.status, 400);
});

test("GET default sort puts trending first, supports newest/oldest and status/source filters", async () => {
  const env = {};
  const now = (seconds) => new Date(Date.UTC(2026, 11, 23, 0, 0, seconds));
  const normal = await enqueueRegisterItem(env, baseItem({ source: "domeggook", itemNo: "N1" }), now(1));
  const trending = await enqueueRegisterItem(
    env,
    baseItem({ source: "domemae", itemNo: "TR1", originTag: "trending", trendRank: 1 }),
    now(2),
  );
  const latest = await enqueueRegisterItem(env, baseItem({ source: "domemae", itemNo: "N2" }), now(3));

  const sorted = await (await request("/api/register-queue")).json();
  assert.equal(sorted.items[0].id, trending.item.id);
  assert.equal(sorted.items[1].id, latest.item.id);
  assert.equal(sorted.items[2].id, normal.item.id);

  const newest = await (await request("/api/register-queue?sort=newest")).json();
  assert.equal(newest.items[0].id, latest.item.id);
  assert.equal(newest.items[2].id, normal.item.id);

  const oldest = await (await request("/api/register-queue?sort=oldest")).json();
  assert.equal(oldest.items[0].id, normal.item.id);

  const bySource = await (await request("/api/register-queue?source=domeggook")).json();
  assert.equal(bySource.total, 1);
  assert.equal(bySource.items[0].id, normal.item.id);
  assert.equal(bySource.counts.total, 3);

  const limited = await (await request("/api/register-queue?limit=1")).json();
  assert.equal(limited.items.length, 1);
  assert.equal(limited.total, 3);

  const badStatus = await request("/api/register-queue?status=nope");
  assert.equal(badStatus.status, 400);
});

test("PATCH validates transitions, records history and requires WING ID for registered", async () => {
  const created = (
    await (await request("/api/register-queue", post(baseItem()))).json()
  ).item;

  // queued → registered 는 승인을 건너뛰므로 거부
  const skipped = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "registered", wingProductId: "123" }),
  );
  assert.equal(skipped.status, 400);
  assert.equal((await skipped.json()).code, "INVALID_TRANSITION");

  const badStatus = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "done" }),
  );
  assert.equal(badStatus.status, 400);
  assert.equal((await badStatus.json()).code, "INVALID_STATUS");

  const held = await request(`/api/register-queue/${created.id}`, patch({ status: "hold" }));
  assert.equal(held.status, 200);
  const heldItem = (await held.json()).item;
  assert.equal(heldItem.status, "hold");
  assert.equal(heldItem.history.at(-1).from, "queued");

  const requeued = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "queued" }),
  );
  assert.equal((await requeued.json()).item.status, "queued");

  const approved = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "approved" }),
  );
  assert.equal((await approved.json()).item.status, "approved");

  // WING 상품ID 없이 등록완료 불가
  const noWingId = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "registered" }),
  );
  assert.equal(noWingId.status, 400);
  assert.equal((await noWingId.json()).code, "WING_ID_REQUIRED");

  const registered = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "registered", wingProductId: "9876543210", wingUrl: "https://wing.coupang.com/p/9876543210" }),
  );
  const registeredData = await registered.json();
  assert.equal(registered.status, 200);
  assert.equal(registeredData.item.status, "registered");
  assert.equal(registeredData.item.wingProductId, "9876543210");
  assert.equal(registeredData.item.wingUrl, "https://wing.coupang.com/p/9876543210");

  const history = registeredData.item.history;
  assert.equal(history.length, 5);
  assert.deepEqual(
    history.map((entry) => entry.to),
    ["queued", "hold", "queued", "approved", "registered"],
  );
  assert.equal(history.at(-1).action, "status");

  // 등록완료는 종착 상태
  const back = await request(`/api/register-queue/${created.id}`, patch({ status: "queued" }));
  assert.equal(back.status, 400);
  assert.equal((await back.json()).code, "INVALID_TRANSITION");
});

test("PATCH updates displayTitle, recommendedPrice, note and recomputes profit", async () => {
  const created = (
    await (await request("/api/register-queue", post(baseItem()))).json()
  ).item;
  const response = await request(
    `/api/register-queue/${created.id}`,
    patch({
      displayTitle: "빨래정리 끝! 뚜껑형 패브릭 수납바구니",
      recommendedPrice: 9900,
      note: "피클 승인 대기",
    }),
  );
  assert.equal(response.status, 200);
  const item = (await response.json()).item;
  assert.equal(item.displayTitle, "빨래정리 끝! 뚜껑형 패브릭 수납바구니");
  assert.equal(item.recommendedPrice, 9900);
  assert.equal(item.expectedProfit, 9900 - Math.round(9900 * 0.108) - 5070);
  assert.equal(item.note, "피클 승인 대기");
  assert.equal(item.history.at(-1).action, "update");
  assert.ok(item.history.at(-1).changes.includes("recommendedPrice"));

  const invalid = await request(
    `/api/register-queue/${created.id}`,
    patch({ wingUrl: "http://wing.coupang.com" }),
  );
  assert.equal(invalid.status, 400);

  const missing = await request(`/api/register-queue/rq_missing`, patch({ status: "hold" }));
  assert.equal(missing.status, 404);
});

test("DELETE removes queued/cancelled/rejected items only and 404s unknown ids", async () => {
  const a = (await (await request("/api/register-queue", post(baseItem({ itemNo: "A1" })))).json()).item;
  const b = (await (await request("/api/register-queue", post(baseItem({ itemNo: "B1" })))).json()).item;
  const c = (await (await request("/api/register-queue", post(baseItem({ itemNo: "C1" })))).json()).item;

  // queued → 삭제 가능
  const delA = await request(`/api/register-queue/${a.id}`, { method: "DELETE" });
  assert.equal(delA.status, 200);
  assert.equal((await delA.json()).deleted, a.id);

  // hold → 취소 → 삭제 가능
  await request(`/api/register-queue/${b.id}`, patch({ status: "hold" }));
  const blocked = await request(`/api/register-queue/${b.id}`, { method: "DELETE" });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, "DELETE_BLOCKED");
  await request(`/api/register-queue/${b.id}`, patch({ status: "cancelled" }));
  const delB = await request(`/api/register-queue/${b.id}`, { method: "DELETE" });
  assert.equal(delB.status, 200);

  // approved → 삭제 불가
  await request(`/api/register-queue/${c.id}`, patch({ status: "approved" }));
  const delC = await request(`/api/register-queue/${c.id}`, { method: "DELETE" });
  assert.equal(delC.status, 409);

  const missing = await request("/api/register-queue/rq_nope", { method: "DELETE" });
  assert.equal(missing.status, 404);

  const list = await (await request("/api/register-queue")).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, c.id);
});

test("REGISTER_QUEUE_TOKEN guards write APIs and (when configured) the GET list too", async () => {
  const guarded = { REGISTER_QUEUE_TOKEN: "secret-queue-token" };
  const denied = await request("/api/register-queue", post(baseItem()), guarded);
  assert.equal(denied.status, 401);

  const allowed = await worker.fetch(
    new Request("https://app.example/api/register-queue", {
      ...post(baseItem()),
      headers: {
        "Content-Type": "application/json",
        "X-Register-Queue-Token": "secret-queue-token",
      },
    }),
    guarded,
  );
  assert.equal(allowed.status, 201);
  const created = (await allowed.json()).item;

  const patchDenied = await request(
    `/api/register-queue/${created.id}`,
    patch({ status: "hold" }),
    guarded,
  );
  assert.equal(patchDenied.status, 401);

  const patchAllowed = await worker.fetch(
    new Request(`https://app.example/api/register-queue/${created.id}`, {
      ...patch({ status: "hold" }),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-queue-token",
      },
    }),
    guarded,
  );
  assert.equal(patchAllowed.status, 200);

  // 토큰을 설정했다면 공급가·이익이 담긴 목록 조회도 토큰이 있어야 한다.
  const deniedGet = await request("/api/register-queue", undefined, guarded);
  assert.equal(deniedGet.status, 401);
  const allowedGet = await request(
    "/api/register-queue",
    { headers: { "X-Register-Queue-Token": "secret-queue-token" } },
    guarded,
  );
  assert.equal(allowedGet.status, 200);
});

test("route rejects unsupported methods and malformed JSON without leaking internals", async () => {
  const put = await request("/api/register-queue", { method: "PUT" });
  assert.equal(put.status, 405);

  const delCollection = await request("/api/register-queue", { method: "DELETE" });
  assert.equal(delCollection.status, 405);

  const badJson = await request("/api/register-queue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).code, "INVALID_JSON");

  const noContentType = await request("/api/register-queue", {
    method: "POST",
    body: "{}",
  });
  assert.equal(noContentType.status, 415);

  const subPath = await request("/api/register-queue/a/b", { method: "GET" });
  assert.equal(subPath.status, 404);
});

test("Durable Object binding persists items with immediate read-after-write and wins over KV", async () => {
  const namespace = fakeDoNamespace();
  const env = { REGISTER_QUEUE_DO: namespace, REGISTER_QUEUE_KV: fakeKv() };

  const empty = await (await request("/api/register-queue", undefined, env)).json();
  assert.equal(empty.storage, "durable-object");
  assert.equal(empty.counts.total, 0);

  const created = await request("/api/register-queue", post(baseItem()), env);
  assert.equal(created.status, 201);
  const createdData = await created.json();
  assert.equal(createdData.storage, "durable-object");
  const item = createdData.item;

  // 담자마자 같은 요청 흐름에서 최신 목록이 보인다.
  const immediate = await (await request("/api/register-queue", undefined, env)).json();
  assert.equal(immediate.counts.total, 1);
  assert.equal(immediate.items[0].id, item.id);
  assert.ok([...namespace.storage.keys()].every((key) => key.startsWith("item:")));

  const patched = await request(
    `/api/register-queue/${item.id}`,
    patch({ status: "hold", note: "DO 저장 확인" }),
    env,
  );
  assert.equal(patched.status, 200);
  const patchedItem = (await patched.json()).item;
  assert.equal(patchedItem.status, "hold");
  assert.equal(patchedItem.note, "DO 저장 확인");

  const delBlocked = await request(`/api/register-queue/${item.id}`, { method: "DELETE" }, env);
  assert.equal(delBlocked.status, 409);
  const cancelled = await request(
    `/api/register-queue/${item.id}`,
    patch({ status: "cancelled" }),
    env,
  );
  assert.equal(cancelled.status, 200);
  const del = await request(`/api/register-queue/${item.id}`, { method: "DELETE" }, env);
  assert.equal(del.status, 200);
  const after = await (await request("/api/register-queue", undefined, env)).json();
  assert.equal(after.counts.total, 0);

  const missing = await request(`/api/register-queue/${item.id}`, patch({ status: "queued" }), env);
  assert.equal(missing.status, 404);
});

test("handleRegisterQueue decodes ids and round-trips fields through a KV binding", async () => {
  const kv = fakeKv();
  const env = { REGISTER_QUEUE_KV: kv };
  const created = await enqueueRegisterItem(
    env,
    baseItem({ optionsSummary: "색상: 블랙,화이트", returnFee: 10000 }),
  );
  assert.equal(created.storage, "kv");
  const response = await handleRegisterQueue(
    new Request(`https://app.example/api/register-queue/${created.item.id}`),
    env,
    new URL(`https://app.example/api/register-queue/${created.item.id}`),
  );
  assert.equal(response.status, 405);
  const list = await (
    await worker.fetch(new Request("https://app.example/api/register-queue"), env)
  ).json();
  assert.equal(list.items[0].optionsSummary, "색상: 블랙,화이트");
  assert.equal(list.items[0].returnFee, 10000);
  assert.equal(list.items[0].sourceUrl, "https://domeme.domeggook.com/s/68052934");
});
