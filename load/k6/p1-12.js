// p1-12.js — 예외 경로 DB 세션/커넥션 누수 재현/검증 (app/core/deps.py get_db).
//
// 심은 지점: app/core/deps.py `get_db()` (INTENDED-ISSUE: P1-12)
//   try/finally 나 async with 없이 `yield session` 후 `await session.close()` 를 호출한다.
//   첫 SQL 실행(커넥션 체크아웃) 이후 라우터/서비스에서 예외(HTTPException 등)가 발생하면
//   FastAPI 가 제너레이터 yield 지점으로 예외를 던져 close() 가 건너뛰어지고,
//   체크아웃된 DB 커넥션이 `idle in transaction` 상태로 풀에 반환되지 않고 누수된다.
//
// 시나리오:
//   - 정상 혼합 트래픽 95% (인덱스 경로만 사용해 seq scan 노이즈 분리:
//     목록 40 / 검색 10 / 주문 25 / 장바구니 15 / 내정보 5)
//   - 쿼리 이후 예외 유발 요청 5% (존재하지 않는 상품 3% + 존재하지 않는 주문 2% → 404)
//     (쿼리 전 401 등이 아닌, 반드시 PK SELECT 실행 후 HTTPException(404) 이 발생하는 경로 사용)
//   - target: 40 req/s · 120s (5% = ~2 req/s 누수 → app x3 x 2워커 x 12풀 = 72 커넥션이
//     서서히 고갈·GC 종료 경합을 일으키며 정상 요청까지 QueuePool TimeoutError(500) 로 붕괴)
//
// 실행:
//   make up N=3
//   make load S=p1-12 PROFILE=target N=3

import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://nginx';
const PROFILE = __ENV.PROFILE || 'smoke';

const HTTP_TIMEOUT = '40s';
const POOL_USERS = 40;

const NOUNS = [
  '이어폰', '키보드', '모니터', '마우스', '충전기', '백팩', '텀블러', '스탠드', '케이블', '스피커',
  '웹캠', '허브', '의자', '램프', '패드', '커피머신', '청소기', '선풍기', '이불', '프라이팬',
];

const EXECUTORS = {
  smoke: {
    executor: 'constant-arrival-rate',
    rate: 20,
    timeUnit: '1s',
    duration: '20s',
    preAllocatedVUs: 20,
    maxVUs: 60,
    gracefulStop: '15s',
  },
  target: {
    executor: 'constant-arrival-rate',
    rate: 40,
    timeUnit: '1s',
    duration: '120s',
    preAllocatedVUs: 60,
    maxVUs: 300,
    gracefulStop: '35s',
  },
  limit: {
    executor: 'constant-arrival-rate',
    rate: 200,
    timeUnit: '1s',
    duration: '45s',
    preAllocatedVUs: 100,
    maxVUs: 300,
    gracefulStop: '35s',
  },
};

export const options = {
  setupTimeout: '120s',
  scenarios: {
    p1_12: Object.assign({ exec: 'runMixedWithErrors' }, EXECUTORS[PROFILE] || EXECUTORS.smoke),
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const normalDuration = new Trend('normal_duration', true);
const normalRequests = new Counter('normal_requests');
const normal5xx = new Counter('normal_5xx');
const normalOtherErrors = new Counter('normal_other_errors');
const injected404Ok = new Counter('injected_404_ok');
const injected5xx = new Counter('injected_5xx');

function randint(a, b) {
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

function pick(arr) {
  return arr[randint(0, arr.length - 1)];
}

export function setup() {
  console.log(`[p1-12] BASE_URL=${BASE} PROFILE=${PROFILE} users=${POOL_USERS}`);
  const accounts = [];
  const batchSize = 6;
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  for (let start = 0; start < POOL_USERS; start += batchSize) {
    const end = Math.min(start + batchSize, POOL_USERS);
    const credsList = [];
    const signupReqs = [];
    for (let i = start; i < end; i++) {
      const creds = { email: `p112-${runId}-${i}@flashmart.test`, password: 'p112-pw' };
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

    const cartReqs = batchTokens.map((u) => ({
      method: 'POST',
      url: `${BASE}/cart/items`,
      body: JSON.stringify({ product_id: u.idx + 1, qty: 1 }),
      params: {
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${u.token}` },
        tags: { action: 'setup_cart' },
        timeout: HTTP_TIMEOUT,
      },
    }));
    const cartResps = http.batch(cartReqs);

    for (let j = 0; j < batchTokens.length; j++) {
      if (cartResps[j].status === 200 || cartResps[j].status === 201) {
        accounts.push({ token: batchTokens[j].token });
      }
    }
  }

  console.log(`[p1-12] setup prepared ${accounts.length}/${POOL_USERS} accounts`);
  if (accounts.length !== POOL_USERS) {
    throw new Error(`setup failed: prepared ${accounts.length}/${POOL_USERS}`);
  }
  return { accounts };
}

export function runMixedWithErrors(data) {
  const acct = data.accounts[(__VU - 1) % data.accounts.length];
  const r = Math.random() * 100;

  if (r < 95) {
    normalRequests.add(1);
    let res;
    let ok;

    if (r < 40) {
      res = http.get(
        `${BASE}/products?category=${randint(1, 50)}&cursor=${randint(0, 190000)}&size=20`,
        { tags: { action: 'list' }, timeout: HTTP_TIMEOUT },
      );
      ok = check(res, { 'list 200': (x) => x.status === 200 });
    } else if (r < 50) {
      res = http.get(
        `${BASE}/products?q=${encodeURIComponent(pick(NOUNS))}&size=20`,
        { tags: { action: 'search' }, timeout: HTTP_TIMEOUT },
      );
      ok = check(res, { 'search 200': (x) => x.status === 200 });
    } else if (r < 75) {
      res = http.post(`${BASE}/orders`, null, {
        headers: { Authorization: `Bearer ${acct.token}` },
        tags: { action: 'order' },
        timeout: HTTP_TIMEOUT,
      });
      ok = check(res, { 'order 201': (x) => x.status === 201 });
    } else if (r < 90) {
      res = http.get(`${BASE}/cart?size=20`, {
        headers: { Authorization: `Bearer ${acct.token}` },
        tags: { action: 'cart' },
        timeout: HTTP_TIMEOUT,
      });
      ok = check(res, { 'cart 200': (x) => x.status === 200 });
    } else {
      res = http.get(`${BASE}/auth/me`, {
        headers: { Authorization: `Bearer ${acct.token}` },
        tags: { action: 'me' },
        timeout: HTTP_TIMEOUT,
      });
      ok = check(res, { 'me 200': (x) => x.status === 200 });
    }

    normalDuration.add(res.timings.duration);
    if (!ok) {
      if (res.status >= 500 || res.status === 0) {
        normal5xx.add(1);
      } else {
        normalOtherErrors.add(1);
      }
    }
  } else {
    // 5% 쿼리 이후 예외 경로 (404 HTTPException) → get_db() 세션 누수 유발
    let res;
    if (r < 98) {
      res = http.get(`${BASE}/products/999999999`, {
        tags: { action: 'err_product_404' },
        timeout: HTTP_TIMEOUT,
      });
    } else {
      res = http.get(`${BASE}/orders/999999999`, {
        headers: { Authorization: `Bearer ${acct.token}` },
        tags: { action: 'err_order_404' },
        timeout: HTTP_TIMEOUT,
      });
    }
    const ok = check(res, { 'injected 404': (x) => x.status === 404 });
    if (ok) {
      injected404Ok.add(1);
    } else {
      injected5xx.add(1);
    }
  }
}
