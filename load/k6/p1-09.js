// p1-09.js — 인프라 스케일아웃(uvicorn 워커 · DB 커넥션 풀 · nginx × app 3대) 한계/성능 측정.
//
// 심은 지점:
//   - deploy/Dockerfile.app:29 (INTENDED-ISSUE: P1-09, uvicorn --workers 미지정 → 단일 워커)
//   - app/core/db.py:14 (INTENDED-ISSUE: P1-09, SQLAlchemy 기본 풀 pool_size=5, max_overflow=10)
//   - Makefile N=1 (단일 app 인스턴스 1.0 vCPU / 512MiB, nginx 없음)
//
// 노이즈 분리:
//   - mixed.js 는 P1-10(bcrypt cost 12 동기 호출)과 미인덱스 reviews/order_items seq scan 이
//     혼재하므로, P1-09 인프라 확장 효과를 순수 분리 측정하기 위해 setup() 에서 유저/카트를
//     미리 준비하고 인덱스를 타는 경로만으로 혼합 트래픽을 구성한다:
//       목록(45%) + 검색(10%) + 주문 생성(25%) + 장바구니 조회(15%) + 내 정보(5%)
//   - 각 유저는 서로 겹치지 않는 상품 1개(product_id = i + 1)를 카트에 담아 P2-03(데드락) 배제.
//   - 공식 Phase 1 관문인 mixed.js(PROFILE=target) 도 별도 병행 측정한다.
//
// 실행:
//   N=1 (Before): make up && make load S=p1-09 PROFILE=target
//   N=3 (After):  make up N=3 && make load S=p1-09 PROFILE=target N=3

import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://app:8000';
const PROFILE = __ENV.PROFILE || 'smoke';
const HTTP_TIMEOUT = '30s';
const POOL_USERS = 60;

const NOUNS = [
  '이어폰', '키보드', '모니터', '마우스', '충전기', '백팩', '텀블러', '스탠드', '케이블', '스피커',
  '웹캠', '허브', '의자', '램프', '패드', '커피머신', '청소기', '선풍기', '이불', '프라이팬',
];

const EXECUTORS = {
  smoke: { executor: 'constant-vus', vus: 10, duration: '30s', gracefulStop: '15s' },
  target: {
    executor: 'constant-arrival-rate',
    rate: 300,
    timeUnit: '1s',
    duration: '1m',
    preAllocatedVUs: 100,
    maxVUs: 400,
    gracefulStop: '30s',
  },
  limit: {
    executor: 'ramping-arrival-rate',
    startRate: 50,
    timeUnit: '1s',
    preAllocatedVUs: 100,
    maxVUs: 400,
    stages: [
      { duration: '20s', target: 100 },
      { duration: '20s', target: 200 },
      { duration: '20s', target: 300 },
      { duration: '20s', target: 450 },
      { duration: '10s', target: 0 },
    ],
    gracefulStop: '20s',
  },
};

export const options = {
  setupTimeout: '180s',
  scenarios: {
    p1_09: Object.assign({ exec: 'runMixedClean' }, EXECUTORS[PROFILE] || EXECUTORS.smoke),
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const reqErrors = new Counter('req_errors');
const req5xx = new Counter('req_5xx');

function randint(a, b) {
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

function pick(arr) {
  return arr[randint(0, arr.length - 1)];
}

export function setup() {
  console.log(`[p1-09] BASE_URL=${BASE} PROFILE=${PROFILE} users=${POOL_USERS}`);
  const accounts = [];
  const batchSize = 2;
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  for (let start = 0; start < POOL_USERS; start += batchSize) {
    const end = Math.min(start + batchSize, POOL_USERS);
    const credsList = [];
    const signupReqs = [];
    for (let i = start; i < end; i++) {
      const creds = { email: `p109-${runId}-${i}@flashmart.test`, password: 'p109-pw' };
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

  console.log(`[p1-09] setup prepared ${accounts.length}/${POOL_USERS} accounts`);
  if (accounts.length !== POOL_USERS) {
    throw new Error(`setup failed: prepared ${accounts.length}/${POOL_USERS}`);
  }
  return { accounts };
}

export function runMixedClean(data) {
  const acct = data.accounts[(__VU - 1) % data.accounts.length];
  const r = Math.random() * 100;
  let res;
  let ok;

  if (r < 45) {
    res = http.get(
      `${BASE}/products?category=${randint(1, 50)}&cursor=${randint(0, 190000)}&size=20`,
      { tags: { action: 'list' }, timeout: HTTP_TIMEOUT },
    );
    ok = check(res, { 'list 200': (x) => x.status === 200 });
  } else if (r < 55) {
    res = http.get(
      `${BASE}/products?q=${encodeURIComponent(pick(NOUNS))}&size=20`,
      { tags: { action: 'search' }, timeout: HTTP_TIMEOUT },
    );
    ok = check(res, { 'search 200': (x) => x.status === 200 });
  } else if (r < 80) {
    res = http.post(`${BASE}/orders`, null, {
      headers: { Authorization: `Bearer ${acct.token}` },
      tags: { action: 'order' },
      timeout: HTTP_TIMEOUT,
    });
    ok = check(res, { 'order 201': (x) => x.status === 201 });
  } else if (r < 95) {
    res = http.get(`${BASE}/cart`, {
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

  if (!ok) {
    reqErrors.add(1);
    if (res.status >= 500 || res.status === 0) req5xx.add(1);
  }
}
