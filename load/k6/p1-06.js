// p1-06.js — 결제 외부 API 동기 호출(requests)로 인한 이벤트 루프 블로킹 재현/검증.
//
// 심은 지점: app/payments/client.py `pay()` (INTENDED-ISSUE: P1-06)
//   async 핸들러(POST /orders) 내부에서 동기 `requests.post()`로 mockpg를 호출한다.
//   mockpg 응답이 지연(LATENCY_MS=800)되는 동안 워커(uvicorn 단일 이벤트 루프) 전체가
//   멈추므로, 결제가 진행 중인 워커로 들어온 무관한 `GET /products` 요청까지 함께 지연된다.
//
// 시나리오 (동시 실행):
//   - orders   : 50 VU (target) — 유저당 1회 장바구니 적재 후 POST /orders 반복
//   - products : 10 VU (target) — 무관한 GET /products?size=20 반복
//
// 실행:
//   MOCKPG_LATENCY_MS=800 make up N=3
//   make load S=p1-06 PROFILE=target N=3

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const PROFILE = __ENV.PROFILE || 'smoke';

const HTTP_TIMEOUT = '60s';
const NORMAL_PRODUCT_MAX = 199980;

const CONFIG = {
  smoke: { orderVus: 10, productVus: 5, duration: '30s' },
  target: { orderVus: 50, productVus: 10, duration: '1m' },
};
const cfg = CONFIG[PROFILE] || CONFIG.smoke;

export const options = {
  scenarios: {
    orders: {
      executor: 'constant-vus',
      exec: 'runOrders',
      vus: cfg.orderVus,
      duration: cfg.duration,
      gracefulStop: '30s',
    },
    products: {
      executor: 'constant-vus',
      exec: 'runProducts',
      vus: cfg.productVus,
      duration: cfg.duration,
      gracefulStop: '30s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const orderDuration = new Trend('order_duration', true);
const productsGetDuration = new Trend('products_get_duration', true);
const orderErrors = new Counter('order_errors');
const productsErrors = new Counter('products_errors');

function randint(a, b) {
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

// VU 로컬 상태 (orders 시나리오 전용)
let token = null;
let cartReady = false;

function ensureOrderUser() {
  if (token === null) {
    const suffix = `${Date.now()}-${__VU}-${Math.floor(Math.random() * 1e9)}`;
    const creds = { email: `p106-${suffix}@flashmart.test`, password: 'p106-pw' };
    const sRes = http.post(`${BASE}/auth/signup`, JSON.stringify(creds), {
      headers: { 'Content-Type': 'application/json' },
      tags: { action: 'signup' },
      timeout: HTTP_TIMEOUT,
    });
    check(sRes, { 'signup 201': (r) => r.status === 201 });

    const lRes = http.post(`${BASE}/auth/login`, JSON.stringify(creds), {
      headers: { 'Content-Type': 'application/json' },
      tags: { action: 'login' },
      timeout: HTTP_TIMEOUT,
    });
    if (lRes.status === 200) {
      token = lRes.json('token');
    }
  }
  if (token !== null && !cartReady) {
    const cRes = http.post(
      `${BASE}/cart/items`,
      JSON.stringify({ product_id: randint(1, NORMAL_PRODUCT_MAX), qty: 1 }),
      {
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        tags: { action: 'cart_add' },
        timeout: HTTP_TIMEOUT,
      },
    );
    if (cRes.status === 200 || cRes.status === 201) {
      cartReady = true;
    }
  }
}

export function runOrders() {
  ensureOrderUser();
  if (!token || !cartReady) return;

  const res = http.post(`${BASE}/orders`, null, {
    headers: { Authorization: `Bearer ${token}` },
    tags: { action: 'order' },
    timeout: HTTP_TIMEOUT,
  });
  orderDuration.add(res.timings.duration);
  const ok = check(res, { 'order 201': (r) => r.status === 201 });
  if (!ok) orderErrors.add(1);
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

export function setup() {
  console.log(
    `[p1-06] BASE_URL=${BASE} PROFILE=${PROFILE} orders=${cfg.orderVus}vu products=${cfg.productVus}vu duration=${cfg.duration}`,
  );
}
