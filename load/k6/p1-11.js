// p1-11.js — 목록 응답 크기 무제한(LIMIT 없음) 재현/검증 (GET /orders · GET /cart).
//
// 심은 지점:
//   - app/orders/repository.py `list_orders_for_user()` (INTENDED-ISSUE: P1-11)
//     LIMIT 없이 유저의 전체 주문을 조회·직렬화한다 (seed 헤비 유저 user1..200은 ~3,000건).
//   - app/cart/repository.py `get_cart_items()` (INTENDED-ISSUE: P1-11)
//     LIMIT 없이 유저의 전체 장바구니를 조회·직렬화한다.
//
// 노이즈 분리:
//   - P1-02(N+1)는 이미 수정(selectinload)되었으므로 순수 무LIMIT 대량 조회·직렬화 비용만 측정.
//   - setup()에서 로그인 및 헤비 카트(1,000개 상품) 적재를 완료해 측정 중 bcrypt(P1-10) 간섭 제거.
//
// 시나리오 (동시 실행):
//   - orders_mix : 헤비 유저(3,000건, 30%) + 일반 유저(49건, 70%) 혼합 GET /orders
//   - cart_heavy : 장바구니 1,000개 보유 유저 GET /cart
//
// 실행:
//   make up N=3
//   make load S=p1-11 PROFILE=target N=3

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://nginx';
const PROFILE = __ENV.PROFILE || 'smoke';

const HTTP_TIMEOUT = '90s';
const HEAVY_USER_COUNT = 20;   // user1..user20 (각 3,000+ 주문)
const NORMAL_USER_START = 301; // user301..user320 (각 ~49 주문)
const NORMAL_USER_COUNT = 20;
const HEAVY_CART_ITEMS = 1000;

const CONFIG = {
  smoke: { ordersVus: 6, cartVus: 2, duration: '20s' },
  target: { ordersVus: 15, cartVus: 5, duration: '1m' },
};
const cfg = CONFIG[PROFILE] || CONFIG.smoke;

export const options = {
  setupTimeout: '180s',
  scenarios: {
    orders_mix: {
      executor: 'constant-vus',
      exec: 'runOrdersMix',
      vus: cfg.ordersVus,
      duration: cfg.duration,
      gracefulStop: '30s',
    },
    cart_heavy: {
      executor: 'constant-vus',
      exec: 'runCartHeavy',
      vus: cfg.cartVus,
      duration: cfg.duration,
      gracefulStop: '30s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const ordersHeavyDuration = new Trend('orders_heavy_duration', true);
const ordersHeavyBytes = new Trend('orders_heavy_bytes');
const ordersNormalDuration = new Trend('orders_normal_duration', true);
const ordersNormalBytes = new Trend('orders_normal_bytes');
const cartHeavyDuration = new Trend('cart_heavy_duration', true);
const cartHeavyBytes = new Trend('cart_heavy_bytes');
const ordersErrors = new Counter('orders_errors');
const cartErrors = new Counter('cart_errors');

function batchLogin(emails, password) {
  const tokens = [];
  const batchSize = 10;
  for (let start = 0; start < emails.length; start += batchSize) {
    const slice = emails.slice(start, start + batchSize);
    const reqs = slice.map((email) => ({
      method: 'POST',
      url: `${BASE}/auth/login`,
      body: JSON.stringify({ email, password }),
      params: {
        headers: { 'Content-Type': 'application/json' },
        tags: { action: 'setup_login' },
        timeout: HTTP_TIMEOUT,
      },
    }));
    const resps = http.batch(reqs);
    for (const r of resps) {
      if (r.status === 200) {
        tokens.push(r.json('token'));
      }
    }
  }
  return tokens;
}

export function setup() {
  console.log(
    `[p1-11] BASE_URL=${BASE} PROFILE=${PROFILE} ordersVus=${cfg.ordersVus} cartVus=${cfg.cartVus} duration=${cfg.duration}`,
  );

  const heavyEmails = [];
  for (let i = 1; i <= HEAVY_USER_COUNT; i++) {
    heavyEmails.push(`user${i}@flashmart.test`);
  }
  const normalEmails = [];
  for (let i = 0; i < NORMAL_USER_COUNT; i++) {
    normalEmails.push(`user${NORMAL_USER_START + i}@flashmart.test`);
  }

  const heavyTokens = batchLogin(heavyEmails, 'flashmart-pw');
  const normalTokens = batchLogin(normalEmails, 'flashmart-pw');
  if (heavyTokens.length !== HEAVY_USER_COUNT || normalTokens.length !== NORMAL_USER_COUNT) {
    throw new Error(
      `setup login failed: heavy=${heavyTokens.length}/${HEAVY_USER_COUNT} normal=${normalTokens.length}/${NORMAL_USER_COUNT}`,
    );
  }

  // 헤비 카트 유저 생성 및 1,000개 상품 적재 (seed 교차 카트 201..1200 오염 방지 위해 신규 유저 사용)
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const cartCreds = { email: `p111-cart-${runId}@flashmart.test`, password: 'p111-password' };
  const signupRes = http.post(`${BASE}/auth/signup`, JSON.stringify(cartCreds), {
    headers: { 'Content-Type': 'application/json' },
    tags: { action: 'setup_signup' },
    timeout: HTTP_TIMEOUT,
  });
  if (signupRes.status !== 201) {
    throw new Error(`setup cart signup failed: status=${signupRes.status}`);
  }
  const cartLoginRes = http.post(`${BASE}/auth/login`, JSON.stringify(cartCreds), {
    headers: { 'Content-Type': 'application/json' },
    tags: { action: 'setup_login' },
    timeout: HTTP_TIMEOUT,
  });
  if (cartLoginRes.status !== 200) {
    throw new Error(`setup cart login failed: status=${cartLoginRes.status}`);
  }
  const cartToken = cartLoginRes.json('token');

  // 10개씩 배치로 1,000개 서로 다른 상품 적재
  const batchSize = 10;
  for (let start = 1; start <= HEAVY_CART_ITEMS; start += batchSize) {
    const end = Math.min(start + batchSize - 1, HEAVY_CART_ITEMS);
    const reqs = [];
    for (let pid = start; pid <= end; pid++) {
      reqs.push({
        method: 'POST',
        url: `${BASE}/cart/items`,
        body: JSON.stringify({ product_id: pid, qty: 1 }),
        params: {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cartToken}`,
          },
          tags: { action: 'setup_cart_add' },
          timeout: HTTP_TIMEOUT,
        },
      });
    }
    const resps = http.batch(reqs);
    for (const r of resps) {
      if (r.status !== 201) {
        throw new Error(`setup cart add failed: status=${r.status}`);
      }
    }
  }

  console.log(
    `[p1-11] setup done: heavyOrders=${heavyTokens.length}, normalOrders=${normalTokens.length}, heavyCartItems=${HEAVY_CART_ITEMS}`,
  );
  return { heavyTokens, normalTokens, cartToken };
}

export function runOrdersMix(data) {
  const isHeavy = Math.random() < 0.3;
  const pool = isHeavy ? data.heavyTokens : data.normalTokens;
  const token = pool[Math.floor(Math.random() * pool.length)];

  const res = http.get(`${BASE}/orders`, {
    headers: { Authorization: `Bearer ${token}` },
    tags: { action: isHeavy ? 'orders_heavy' : 'orders_normal' },
    timeout: HTTP_TIMEOUT,
  });

  const bodyBytes = res.body ? res.body.length : 0;
  const ok = check(res, { 'orders 200': (r) => r.status === 200 });
  if (!ok) {
    ordersErrors.add(1);
  } else if (isHeavy) {
    ordersHeavyDuration.add(res.timings.duration);
    ordersHeavyBytes.add(bodyBytes);
  } else {
    ordersNormalDuration.add(res.timings.duration);
    ordersNormalBytes.add(bodyBytes);
  }
  sleep(0.05);
}

export function runCartHeavy(data) {
  const res = http.get(`${BASE}/cart`, {
    headers: { Authorization: `Bearer ${data.cartToken}` },
    tags: { action: 'cart_heavy' },
    timeout: HTTP_TIMEOUT,
  });

  const bodyBytes = res.body ? res.body.length : 0;
  const ok = check(res, { 'cart 200': (r) => r.status === 200 });
  if (!ok) {
    cartErrors.add(1);
  } else {
    cartHeavyDuration.add(res.timings.duration);
    cartHeavyBytes.add(bodyBytes);
  }
  sleep(0.05);
}
