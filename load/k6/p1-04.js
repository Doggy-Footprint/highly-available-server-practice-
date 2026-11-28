// p1-04.js — 상품 목록(GET /products)의 OFFSET 페이지네이션 병목을 재현/검증.
//
// 심은 지점: app/products/repository.py `search_products()` (INTENDED-ISSUE: P1-04)
//   `stmt = _filtered(q, category_id).order_by(Product.id).limit(size).offset(page * size)`
//   깊은 페이지(page 5000~9500, offset 100,000~190,000)를 요청하면 앞의 행을 모두 스캔해
//   버리므로 페이지 깊이에 비례해 응답 시간과 DB CPU/버퍼 읽기가 선형 증가한다.
//
// 비교 구조:
//   - 얕은 페이지(50%): page=0..5 (또는 cursor 미지정) -> shallow_duration
//   - 깊은 페이지(50%): Before(MODE=offset) page=5000..9500 / After(MODE=cursor) cursor=100000..190000 -> deep_duration
//   - 두 경로 모두 P1-05(count_products)가 동일하게 1회 동반되므로 shallow vs deep 격차가 순수 OFFSET 비용.
//
// 실행:
//   Before: make load S=p1-04 PROFILE=target N=3
//   After:  K6_ENV="-e MODE=cursor" ... (또는 p1-04.js MODE=cursor)

import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const PROFILE = __ENV.PROFILE || 'smoke';
const MODE = __ENV.MODE || 'offset'; // 'offset' | 'cursor'

const HTTP_TIMEOUT = '60s';

const EXECUTORS = {
  smoke: { executor: 'constant-vus', vus: 10, duration: '1m', gracefulStop: '30s' },
  target: { executor: 'constant-vus', vus: 50, duration: '2m', gracefulStop: '60s' },
};

export const options = {
  scenarios: {
    p1_04: Object.assign({ exec: 'p1_04' }, EXECUTORS[PROFILE] || EXECUTORS.smoke),
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function randint(a, b) {
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

const shallowDuration = new Trend('shallow_duration', true);
const deepDuration = new Trend('deep_duration', true);
const errors = new Counter('list_errors');

export function p1_04() {
  const isDeep = Math.random() < 0.5;
  let url;
  let cursorVal = null;

  if (MODE === 'cursor') {
    if (isDeep) {
      cursorVal = randint(100000, 190000);
      url = `${BASE}/products?cursor=${cursorVal}&size=20`;
    } else {
      url = `${BASE}/products?size=20`;
    }
  } else {
    const page = isDeep ? randint(5000, 9500) : randint(0, 5);
    url = `${BASE}/products?page=${page}&size=20`;
  }

  const res = http.get(url, {
    tags: { action: isDeep ? 'deep' : 'shallow', mode: MODE },
    timeout: HTTP_TIMEOUT,
  });

  (isDeep ? deepDuration : shallowDuration).add(res.timings.duration);

  const checks = { 'status 200': (r) => r.status === 200 };
  if (MODE === 'cursor' && isDeep) {
    checks['cursor respected'] = (r) => {
      if (r.status !== 200) return false;
      const body = r.json();
      return body.items && body.items.length > 0 && body.items[0].id > cursorVal;
    };
  }
  const ok = check(res, checks);
  if (!ok) errors.add(1);
}

export function setup() {
  console.log(
    `[p1-04] BASE_URL=${BASE} PROFILE=${PROFILE} MODE=${MODE} — shallow vs deep(5000~9500 / cursor 100k~190k)`
  );
}
