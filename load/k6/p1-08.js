// p1-08.js — 주문 생성 시 order_items 루프 INSERT + 건별 commit 비용 재현/검증.
//
// 심은 지점: app/orders/service.py `create_order_from_cart()` (INTENDED-ISSUE: P1-08)
//   장바구니 아이템을 루프로 순회하며 아이템 1건마다 `add_order_item()` 후 `await session.commit()`을
//   호출한다. 아이템 10개 주문 1건당 `INSERT INTO order_items` 왕복 10회 + `COMMIT` 10회
//   (헤더 생성·총액 갱신 커밋 포함 총 12회 커밋)가 발생한다.
//
// 노이즈 분리:
//   - setup()에서 유저 생성/로그인/10개 상품 장바구니 적재를 미리 완료해 bcrypt(P1-10) 간섭 제거.
//   - VU i마다 겹치지 않는 10개 상품(product_id = i*10+1 .. i*10+10)을 순서대로 담아
//     P2-03(교차 장바구니 락 순서 데드락) 간섭 없이 순수 P1-08 비용만 측정.
//   - MOCKPG_LATENCY_MS=0(기본값)으로 결제 지연(P1-06/07) 영향 배제.
//
// 실행:
//   make up N=3
//   make load S=p1-08 PROFILE=target N=3

import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://nginx';
const PROFILE = __ENV.PROFILE || 'smoke';

const HTTP_TIMEOUT = '60s';
const ITEMS_PER_ORDER = 10;

const CONFIG = {
  smoke: { vus: 10, duration: '30s' },
  target: { vus: 40, duration: '1m' },
};
const cfg = CONFIG[PROFILE] || CONFIG.smoke;

export const options = {
  setupTimeout: '180s',
  scenarios: {
    orders: {
      executor: 'constant-vus',
      exec: 'runOrders',
      vus: cfg.vus,
      duration: cfg.duration,
      gracefulStop: '30s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const orderDuration = new Trend('order_duration', true);
const orderErrors = new Counter('order_errors');
const order5xx = new Counter('order_5xx');

export function setup() {
  console.log(
    `[p1-08] BASE_URL=${BASE} PROFILE=${PROFILE} vus=${cfg.vus} items=${ITEMS_PER_ORDER} duration=${cfg.duration}`,
  );
  const tokens = [];
  const batchSize = 15;
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  for (let start = 0; start < cfg.vus; start += batchSize) {
    const end = Math.min(start + batchSize, cfg.vus);
    const credsList = [];
    const signupReqs = [];
    for (let i = start; i < end; i++) {
      const creds = { email: `p108-${runId}-${i}@flashmart.test`, password: 'p108-pw' };
      credsList.push(creds);
      signupReqs.push({
        method: 'POST',
        url: `${BASE}/auth/signup`,
        body: JSON.stringify(creds),
        params: {
          headers: { 'Content-Type': 'application/json' },
          tags: { action: 'setup_signup' },
          timeout: HTTP_TIMEOUT,
        },
      });
    }
    http.batch(signupReqs);

    const loginReqs = credsList.map((creds) => ({
      method: 'POST',
      url: `${BASE}/auth/login`,
      body: JSON.stringify(creds),
      params: {
        headers: { 'Content-Type': 'application/json' },
        tags: { action: 'setup_login' },
        timeout: HTTP_TIMEOUT,
      },
    }));
    const loginResps = http.batch(loginReqs);

    const batchTokens = [];
    for (let j = 0; j < loginResps.length; j++) {
      if (loginResps[j].status === 200) {
        batchTokens.push({ idx: start + j, token: loginResps[j].json('token') });
      }
    }

    // 유저별로 겹치지 않는 10개 상품을 순차 라운드로 적재한다.
    const okCounts = new Array(batchTokens.length).fill(0);
    for (let k = 0; k < ITEMS_PER_ORDER; k++) {
      const cartReqs = batchTokens.map((u) => ({
        method: 'POST',
        url: `${BASE}/cart/items`,
        body: JSON.stringify({ product_id: u.idx * ITEMS_PER_ORDER + k + 1, qty: 1 }),
        params: {
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${u.token}` },
          tags: { action: 'setup_cart' },
          timeout: HTTP_TIMEOUT,
        },
      }));
      const cartResps = http.batch(cartReqs);
      for (let j = 0; j < cartResps.length; j++) {
        if (cartResps[j].status === 200 || cartResps[j].status === 201) {
          okCounts[j] += 1;
        }
      }
    }

    for (let j = 0; j < batchTokens.length; j++) {
      if (okCounts[j] === ITEMS_PER_ORDER) {
        tokens.push(batchTokens[j].token);
      }
    }
  }

  console.log(`[p1-08] setup prepared ${tokens.length}/${cfg.vus} users (${ITEMS_PER_ORDER} items each)`);
  if (tokens.length !== cfg.vus) {
    throw new Error(`setup failed: prepared ${tokens.length}/${cfg.vus}`);
  }
  return { tokens };
}

export function runOrders(data) {
  const token = data.tokens[(__VU - 1) % data.tokens.length];
  if (!token) return;

  const res = http.post(`${BASE}/orders`, null, {
    headers: { Authorization: `Bearer ${token}` },
    tags: { action: 'order' },
    timeout: HTTP_TIMEOUT,
  });
  orderDuration.add(res.timings.duration);
  const ok = check(res, { 'order 201': (r) => r.status === 201 });
  if (!ok) {
    orderErrors.add(1);
    if (res.status >= 500 || res.status === 0) order5xx.add(1);
  }
}
