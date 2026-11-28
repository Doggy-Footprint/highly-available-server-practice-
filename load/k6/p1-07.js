// p1-07.js — DB 트랜잭션 내부에서 외부 결제 API 호출 시 커넥션 풀 고갈 재현/검증.
//
// 심은 지점: app/orders/service.py `create_order_from_cart()` (INTENDED-ISSUE: P1-07)
//   `async with session.begin():` 안에서 `get_order_for_update()`(SELECT ... FOR UPDATE)로
//   DB 커넥션과 주문 로우 락을 점유한 채 `await payment_client.pay()`(LATENCY_MS=800)를 호출한다.
//   P1-06 fix(httpx.AsyncClient) 이후 이벤트 루프는 블로킹되지 않지만, DB 커넥션 풀(인스턴스당
//   기본 pool_size=5 + max_overflow=10 = 15)이 외부 결제 지연 동안 고갈되어 주문 처리량이
//   풀 크기/지연에 묶이고, 같은 DB 풀을 쓰는 무관한 GET /products 까지 커넥션 대기로 지연된다.
//
// 시나리오 (동시 실행):
//   - orders   : 200 VU (target) — setup()에서 미리 생성한 유저 토큰으로 POST /orders 반복
//   - products : 10 VU (target)  — 무관한 GET /products?cursor=...&size=20 반복
//   (setup()에서 signup/login/cart_add를 사전 완료해 P1-10 bcrypt CPU 블로킹 노이즈를 분리)
//
// 실행:
//   MOCKPG_LATENCY_MS=800 make up N=3
//   make load S=p1-07 PROFILE=target N=3

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const PROFILE = __ENV.PROFILE || 'smoke';

const HTTP_TIMEOUT = '60s';
const NORMAL_PRODUCT_MAX = 199980;

const CONFIG = {
  smoke: { orderVus: 20, productVus: 5, duration: '30s' },
  target: { orderVus: 200, productVus: 10, duration: '1m' },
};
const cfg = CONFIG[PROFILE] || CONFIG.smoke;

export const options = {
  setupTimeout: '180s',
  scenarios: {
    orders: {
      executor: 'constant-vus',
      exec: 'runOrders',
      vus: cfg.orderVus,
      duration: cfg.duration,
      gracefulStop: '35s',
    },
    products: {
      executor: 'constant-vus',
      exec: 'runProducts',
      vus: cfg.productVus,
      duration: cfg.duration,
      gracefulStop: '35s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const orderDuration = new Trend('order_duration', true);
const productsGetDuration = new Trend('products_get_duration', true);
const orderErrors = new Counter('order_errors');
const order5xx = new Counter('order_5xx');
const productsErrors = new Counter('products_errors');

function randint(a, b) {
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

export function setup() {
  console.log(
    `[p1-07] BASE_URL=${BASE} PROFILE=${PROFILE} orders=${cfg.orderVus}vu products=${cfg.productVus}vu duration=${cfg.duration}`,
  );
  const tokens = [];
  const batchSize = 15;
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  for (let start = 0; start < cfg.orderVus; start += batchSize) {
    const end = Math.min(start + batchSize, cfg.orderVus);
    const credsList = [];
    const signupReqs = [];
    for (let i = start; i < end; i++) {
      const creds = { email: `p107-${runId}-${i}@flashmart.test`, password: 'p107-pw' };
      credsList.push(creds);
      signupReqs.push({
        method: 'POST',
        url: `${BASE}/auth/signup`,
        body: JSON.stringify(creds),
        params: { headers: { 'Content-Type': 'application/json' }, tags: { action: 'setup_signup' }, timeout: HTTP_TIMEOUT },
      });
    }
    http.batch(signupReqs);

    const loginReqs = credsList.map((creds) => ({
      method: 'POST',
      url: `${BASE}/auth/login`,
      body: JSON.stringify(creds),
      params: { headers: { 'Content-Type': 'application/json' }, tags: { action: 'setup_login' }, timeout: HTTP_TIMEOUT },
    }));
    const loginResps = http.batch(loginReqs);

    const batchTokens = [];
    const cartReqs = [];
    for (const r of loginResps) {
      if (r.status === 200) {
        const tok = r.json('token');
        batchTokens.push(tok);
        cartReqs.push({
          method: 'POST',
          url: `${BASE}/cart/items`,
          body: JSON.stringify({ product_id: randint(1, NORMAL_PRODUCT_MAX), qty: 1 }),
          params: {
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
            tags: { action: 'setup_cart' },
            timeout: HTTP_TIMEOUT,
          },
        });
      }
    }
    const cartResps = http.batch(cartReqs);
    for (let j = 0; j < cartResps.length; j++) {
      if (cartResps[j].status === 200 || cartResps[j].status === 201) {
        tokens.push(batchTokens[j]);
      }
    }
  }
  console.log(`[p1-07] setup prepared ${tokens.length}/${cfg.orderVus} users with cart`);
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

export function runProducts() {
  const res = http.get(`${BASE}/products?cursor=${randint(0, 180000)}&size=20`, {
    tags: { action: 'products_get' },
    timeout: HTTP_TIMEOUT,
  });
  productsGetDuration.add(res.timings.duration);
  const ok = check(res, { 'products 200': (r) => r.status === 200 });
  if (!ok) productsErrors.add(1);
  sleep(0.05);
}
