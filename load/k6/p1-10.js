// p1-10.js — 로그인 bcrypt(cost 12) 이벤트 루프 CPU 블로킹 재현/검증.
//
// 심은 지점: app/auth/service.py `login()` (INTENDED-ISSUE: P1-10)
//   async 핸들러(POST /auth/login) 내부에서 동기 `bcrypt.checkpw()`를 이벤트 루프 위에서
//   직접 실행한다. cost 12 검증은 ~300ms+ CPU 바운드이므로, 100 VU 로그인 스파이크 시
//   워커의 이벤트 루프가 그 시간만큼 멈춰 무관한 `GET /products` 요청까지 함께 지연된다.
//
// 시나리오 (동시 실행):
//   - login    : 100 VU (target) — setup()에서 준비한 유효 계정으로 POST /auth/login 반복
//                (유효 계정 사용으로 401 예외 경로의 P1-12 세션 누수 노이즈 차단)
//   - products : 10 VU (target)  — 무관한 GET /products?cursor=...&size=20 반복
//
// 실행:
//   make up N=3
//   make load S=p1-10 PROFILE=target N=3

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://nginx';
const PROFILE = __ENV.PROFILE || 'smoke';

const HTTP_TIMEOUT = '60s';
const POOL_USERS = 60;

const CONFIG = {
  smoke: { loginVus: 20, productVus: 5, duration: '30s' },
  target: { loginVus: 100, productVus: 10, duration: '1m' },
};
const cfg = CONFIG[PROFILE] || CONFIG.smoke;

export const options = {
  setupTimeout: '120s',
  scenarios: {
    login: {
      executor: 'constant-vus',
      exec: 'runLogin',
      vus: cfg.loginVus,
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

const loginDuration = new Trend('login_duration', true);
const productsGetDuration = new Trend('products_get_duration', true);
const loginErrors = new Counter('login_errors');
const productsErrors = new Counter('products_errors');

function randint(a, b) {
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

export function setup() {
  console.log(
    `[p1-10] BASE_URL=${BASE} PROFILE=${PROFILE} login=${cfg.loginVus}vu products=${cfg.productVus}vu duration=${cfg.duration}`,
  );
  const accounts = [];
  const batchSize = 6;
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  for (let start = 0; start < POOL_USERS; start += batchSize) {
    const end = Math.min(start + batchSize, POOL_USERS);
    const credsList = [];
    const reqs = [];
    for (let i = start; i < end; i++) {
      const creds = { email: `p110-${runId}-${i}@flashmart.test`, password: 'p110-password' };
      credsList.push(creds);
      reqs.push({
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
    const resps = http.batch(reqs);
    for (let j = 0; j < resps.length; j++) {
      if (resps[j].status === 201) {
        accounts.push(credsList[j]);
      }
    }
  }

  console.log(`[p1-10] setup prepared ${accounts.length}/${POOL_USERS} accounts`);
  if (accounts.length !== POOL_USERS) {
    throw new Error(`setup failed: prepared ${accounts.length}/${POOL_USERS}`);
  }
  return { accounts };
}

export function runLogin(data) {
  const creds = data.accounts[(__VU - 1) % data.accounts.length];
  const res = http.post(`${BASE}/auth/login`, JSON.stringify(creds), {
    headers: { 'Content-Type': 'application/json' },
    tags: { action: 'login' },
    timeout: HTTP_TIMEOUT,
  });
  loginDuration.add(res.timings.duration);
  const ok = check(res, { 'login 200': (r) => r.status === 200 });
  if (!ok) loginErrors.add(1);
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
