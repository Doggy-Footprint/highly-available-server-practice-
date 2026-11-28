// p1-05.js — 상품 목록(GET /products)의 매 요청 COUNT(*) 병목을 재현/검증.
//
// 심은 지점: app/products/repository.py `count_products()` (INTENDED-ISSUE: P1-05)
//   매 목록 요청마다 `_filtered(q, category_id)` 전체에 대해 `SELECT count(*)`를 실행한다.
//   특히 필터 없는 전체 목록에서는 20만 건 전체를 스캔(Execution Time ~36ms, shared hit ~12,000)해
//   실제 keyset SELECT(<1ms)보다 수십 배 비싼 비용을 매 요청 지불한다.
//
// 트래픽 구성:
//   - 60% 전체 목록 (GET /products?size=20 또는 cursor=...)
//   - 30% 카테고리 필터 목록 (GET /products?category=1..50&size=20)
//   - 10% 키워드 검색 (GET /products?q=...&size=20)
//
// 실행:
//   make load S=p1-05 PROFILE=target N=3

import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const PROFILE = __ENV.PROFILE || 'smoke';

const HTTP_TIMEOUT = '60s';

const EXECUTORS = {
  smoke: { executor: 'constant-vus', vus: 10, duration: '1m', gracefulStop: '30s' },
  target: { executor: 'constant-vus', vus: 50, duration: '2m', gracefulStop: '60s' },
};

export const options = {
  scenarios: {
    p1_05: Object.assign({ exec: 'p1_05' }, EXECUTORS[PROFILE] || EXECUTORS.smoke),
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const KEYWORDS = ['이어폰', '키보드', '모니터', '마우스', '충전기', '백팩', '텀블러', '스탠드'];

function randint(a, b) {
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

const fullListDuration = new Trend('full_list_duration', true);
const categoryListDuration = new Trend('category_list_duration', true);
const searchListDuration = new Trend('search_list_duration', true);
const errors = new Counter('list_errors');

export function p1_05() {
  const r = Math.random();
  let url;
  let kind;

  if (r < 0.6) {
    kind = 'full';
    const useCursor = Math.random() < 0.5;
    url = useCursor
      ? `${BASE}/products?cursor=${randint(0, 180000)}&size=20`
      : `${BASE}/products?size=20`;
  } else if (r < 0.9) {
    kind = 'category';
    url = `${BASE}/products?category=${randint(1, 50)}&size=20`;
  } else {
    kind = 'search';
    const kw = encodeURIComponent(KEYWORDS[randint(0, KEYWORDS.length - 1)]);
    url = `${BASE}/products?q=${kw}&size=20`;
  }

  const res = http.get(url, {
    tags: { action: kind },
    timeout: HTTP_TIMEOUT,
  });

  if (kind === 'full') fullListDuration.add(res.timings.duration);
  else if (kind === 'category') categoryListDuration.add(res.timings.duration);
  else searchListDuration.add(res.timings.duration);

  const ok = check(res, { 'status 200': (resp) => resp.status === 200 });
  if (!ok) errors.add(1);
}

export function setup() {
  console.log(`[p1-05] BASE_URL=${BASE} PROFILE=${PROFILE} — list COUNT(*) bottleneck`);
}
