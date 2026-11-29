# 빌드 컨텍스트는 저장소 루트다 (compose 의 `context: ..`).
FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

WORKDIR /srv

# uv.lock 에 고정된 버전으로만 설치한다 (--frozen).
# pyproject 의 `>=` 범위로 매번 최신을 집으면, 몇 달 뒤 재빌드한 이미지의 수치를
# 오늘 수치와 나란히 놓을 수 없다. 이 저장소의 실험은 전/후 비교가 전부이므로
# 라이브러리 버전은 측정 조건의 일부다. 의존성을 올릴 때는 uv.lock 을 갱신해 커밋한다.
COPY pyproject.toml uv.lock /srv/
RUN uv sync --frozen --no-install-project

ENV PATH="/srv/.venv/bin:$PATH"

COPY alembic.ini /srv/
COPY app /srv/app
COPY migrations /srv/migrations
COPY seed /srv/seed

EXPOSE 8000

ENV UVICORN_WORKERS=2

# P1-09 fix: 컨테이너당 1.0 vCPU / 512MiB 프로파일에서 멀티 워커(기본 2)로 기동한다.
# exec 로 PID 1 을 uvicorn 에 넘겨 향후 시그널 전달(P2-08)이 가능하도록 유지한다.
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers ${UVICORN_WORKERS}"]
