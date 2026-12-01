from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import func, insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models import Order, OrderItem, OrderStatus, Payment, PaymentStatus, Product

_BULK_INSERT_CHUNK_SIZE = 5000


async def create_order(
    session: AsyncSession, user_id: int, total_amount: Decimal = Decimal(0)
) -> Order:
    order = Order(user_id=user_id, status=OrderStatus.PENDING, total_amount=total_amount)
    session.add(order)
    await session.flush()
    return order


async def decrement_stock(session: AsyncSession, product_id: int, qty: int) -> None:
    # 재고 차감 한 건. 호출부(service)가 카트 순서대로 이걸 반복하면서 상품 로우 락을
    # 임의 순서로 잡는다 — P2-03 의 소재다.
    await session.execute(
        update(Product).where(Product.id == product_id).values(stock=Product.stock - qty)
    )


async def add_order_items(session: AsyncSession, items: Sequence[dict[str, Any]]) -> None:
    for start in range(0, len(items), _BULK_INSERT_CHUNK_SIZE):
        await session.execute(
            insert(OrderItem).values(items[start : start + _BULK_INSERT_CHUNK_SIZE])
        )


async def create_payment(
    session: AsyncSession, order_id: int, status: PaymentStatus, pg_tx_id: str | None
) -> None:
    session.add(Payment(order_id=order_id, status=status, pg_tx_id=pg_tx_id))


async def get_order(session: AsyncSession, order_id: int) -> Order | None:
    stmt = (
        select(Order)
        .where(Order.id == order_id)
        .options(selectinload(Order.items).selectinload(OrderItem.product))
    )
    return (await session.scalars(stmt)).first()


async def transition_order_status(
    session: AsyncSession,
    order_id: int,
    from_status: OrderStatus,
    to_status: OrderStatus,
) -> bool:
    """허용된 이전 상태(from_status)일 때만 목표 상태로 전이한다."""
    stmt = (
        update(Order)
        .where(Order.id == order_id, Order.status == from_status)
        .values(status=to_status)
        .returning(Order.id)
    )
    return (await session.scalar(stmt)) is not None


MAX_ORDER_LIMIT = 100


async def list_orders_for_user(
    session: AsyncSession,
    user_id: int,
    cursor: int | None = None,
    size: int = 20,
) -> Sequence[Order]:
    """유저 주문을 id 내림차순 keyset 페이지네이션(상한 MAX_ORDER_LIMIT)으로 조회한다."""
    limit = min(max(size, 1), MAX_ORDER_LIMIT)
    stmt = select(Order).where(Order.user_id == user_id)
    if cursor is not None:
        stmt = stmt.where(Order.id < cursor)
    stmt = (
        stmt.order_by(Order.id.desc())
        .limit(limit)
        .options(selectinload(Order.items).selectinload(OrderItem.product))
    )
    return (await session.scalars(stmt)).all()


async def ranking_realtime(
    session: AsyncSession, since: datetime, limit: int
) -> Sequence[tuple[int, str, int]]:
    # INTENDED-ISSUE: P2-09
    # 요청마다 orders x order_items 를 상품별로 GROUP BY 해서 실시간 랭킹을 만든다.
    # 인덱스 없는 orders.created_at 필터 + 대량 집계라, 주문 트래픽과 동시에 돌면
    # OLTP(주문 경로)를 간섭한다. fix 에서 Redis sorted set 집계(또는 배치 테이블/replica 격리).
    sold = func.sum(OrderItem.qty).label("sold")
    stmt = (
        select(Product.id, Product.name, sold)
        .join(OrderItem, OrderItem.product_id == Product.id)
        .join(Order, Order.id == OrderItem.order_id)
        .where(Order.status != OrderStatus.FAILED, Order.created_at >= since)
        .group_by(Product.id, Product.name)
        .order_by(sold.desc())
        .limit(limit)
    )
    rows = (await session.execute(stmt)).all()
    return [(int(r[0]), str(r[1]), int(r[2])) for r in rows]
