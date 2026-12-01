from __future__ import annotations

import asyncio
import secrets
from concurrent.futures import ThreadPoolExecutor

import bcrypt
from fastapi import Depends, Header, HTTPException, status
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import repository
from app.core.deps import get_db
from app.core.redis import get_redis
from app.models import User

_SESSION_KEY_PREFIX = "session:"
_SESSION_TTL_SECONDS = 60 * 60 * 24
# 워커당 2개 스레드로 제한해 1.0 vCPU 컨테이너의 스레드 경합과 CFS 스로틀링을 완화한다.
_HASH_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="bcrypt")


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt(rounds=12)).decode()


def verify_password(password: str, pw_hash: str) -> bool:
    return bcrypt.checkpw(password.encode(), pw_hash.encode())


async def signup(session: AsyncSession, email: str, password: str) -> User:
    loop = asyncio.get_running_loop()
    pw_hash = await loop.run_in_executor(_HASH_EXECUTOR, hash_password, password)
    return await repository.create_user(session, email, pw_hash)


async def login(session: AsyncSession, redis: Redis, email: str, password: str) -> str:
    user = await repository.get_user_by_email(session, email)
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid credentials")
    user_id = user.id
    pw_hash = user.pw_hash
    # 읽기 전용 트랜잭션을 bcrypt 실행 전에 반환해 100 VU 스파이크 시 DB 커넥션 풀 점유를 막는다.
    await session.rollback()

    loop = asyncio.get_running_loop()
    if not await loop.run_in_executor(_HASH_EXECUTOR, verify_password, password, pw_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid credentials")
    token = secrets.token_urlsafe(32)
    await redis.set(f"{_SESSION_KEY_PREFIX}{token}", user_id, ex=_SESSION_TTL_SECONDS)
    return token


async def get_current_user(
    authorization: str | None = Header(default=None),
    session: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
) -> User:
    if authorization is None or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="missing token")
    token = authorization.removeprefix("Bearer ")
    user_id = await redis.get(f"{_SESSION_KEY_PREFIX}{token}")
    if user_id is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unknown token")
    user = await repository.get_user(session, int(user_id))
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unknown user")
    return user
