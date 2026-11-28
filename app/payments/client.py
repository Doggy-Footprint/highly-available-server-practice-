from __future__ import annotations

import httpx

from app.core.config import get_settings

_client: httpx.AsyncClient | None = None


def _get_client() -> httpx.AsyncClient:
    """모듈 단위 httpx.AsyncClient를 지연 생성해 커넥션 풀을 재사용한다."""
    global _client
    if _client is None:
        _client = httpx.AsyncClient(timeout=None)
    return _client


async def pay(order_id: int, amount: float) -> dict[str, str]:
    settings = get_settings()
    url = f"{settings.mockpg_url}/pay"
    payload = {"order_id": order_id, "amount": amount}
    client = _get_client()

    # INTENDED-ISSUE: P2-07
    # 실패(502)면 백오프도, 시도 상한도, timeout 도 없이 즉시 다시 던진다. mockpg
    # FAIL_RATE 를 높이면 재시도가 겹쳐 유효 QPS 가 폭증, 결제 경로가 스스로 과부하된다.
    # fix 에서 timeout + 지수 백오프 + 시도 상한 + 서킷 브레이커.
    while True:
        resp = await client.post(url, json=payload)
        if resp.status_code == 200:
            data = resp.json()
            return {"status": str(data["status"]), "pg_tx_id": str(data["pg_tx_id"])}
