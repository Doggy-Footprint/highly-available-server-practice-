from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal

from fastapi import HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.cart import repository as cart_repo
from app.models import Order, OrderStatus, PaymentStatus, User
from app.orders import repository, schemas
from app.payments import client as payment_client

# 실시간 랭킹 집계 창(P2-09). 최근 이만큼의 주문만 집계한다.
_RANKING_WINDOW = timedelta(days=7)


async def create_order_from_cart(session: AsyncSession, user: User) -> Order:
    rows = await cart_repo.get_cart_items(session, user.id)
    if not rows:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="cart is empty")

    # INTENDED-ISSUE: P2-04
    # 멱등성 장치가 없다. 같은 유저가 같은 카트로 POST /orders 를 두 번(더블클릭/재시도)
    # 보내면 주문이 두 개 생긴다 — 카트를 비우지도, Idempotency-Key 를 확인하지도 않는다.
    # (dup_orders.sql 이 "같은 유저·같은 아이템 구성·수 초 내" 짝으로 이걸 잡는다.)
    # fix 에서 Idempotency-Key 헤더 + unique 제약 + 응답 재생.
    total = sum((product.price * cart_item.qty for cart_item, product in rows), Decimal(0))
    order = await repository.create_order(session, user.id, total)

    # INTENDED-ISSUE: P2-03
    # 재고 차감 락을 카트에 담은 순서(cart repository 가 ctid=삽입 순서로 반환)로
    # 획득한다. 같은 상품 쌍을 반대 순서로 담은 두 카트(seed 의 교차 카트 쌍)가 동시에
    # 주문하면 락 획득 순서가 엇갈려 deadlock 이 난다. (단일 트랜잭션으로 합쳐져 발현)
    # fix 는 PK 정렬 후 잠금.
    for cart_item, product in rows:
        await repository.decrement_stock(session, product.id, cart_item.qty)

    await repository.add_order_items(
        session,
        [
            {
                "order_id": order.id,
                "product_id": product.id,
                "qty": cart_item.qty,
                "unit_price": product.price,
            }
            for cart_item, product in rows
        ],
    )
    await session.commit()

    # 트랜잭션 경계 분리(PENDING -> PAID/FAILED):
    # 외부 결제 대기 동안 DB 커넥션과 락을 점유하지 않는다.
    try:
        result = await payment_client.pay(order.id, float(total))
    except Exception:
        async with session.begin():
            await repository.transition_order_status(
                session, order.id, OrderStatus.PENDING, OrderStatus.FAILED
            )
            await repository.create_payment(session, order.id, PaymentStatus.FAILED, None)
        raise

    async with session.begin():
        transitioned = await repository.transition_order_status(
            session, order.id, OrderStatus.PENDING, OrderStatus.PAID
        )
        if not transitioned:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="invalid order state transition",
            )
        await repository.create_payment(session, order.id, PaymentStatus.PAID, result["pg_tx_id"])

    session.expunge(order)
    order.status = OrderStatus.PAID
    order.total_amount = total
    return order


def _build_order_view(order: Order) -> schemas.OrderView:
    item_views = [
        schemas.OrderItemView(
            product_id=it.product_id,
            name=it.product.name if it.product is not None else "?",
            qty=it.qty,
            unit_price=it.unit_price,
        )
        for it in order.items
    ]
    return schemas.OrderView(
        id=order.id,
        status=order.status,
        total_amount=order.total_amount,
        created_at=order.created_at,
        items=item_views,
    )


async def list_orders(
    session: AsyncSession,
    user: User,
    cursor: int | None = None,
    size: int = 20,
) -> schemas.OrderListResponse:
    limit = min(max(size, 1), repository.MAX_ORDER_LIMIT)
    orders = await repository.list_orders_for_user(session, user.id, cursor, limit)
    views = [_build_order_view(order) for order in orders]
    next_cursor = orders[-1].id if len(orders) == limit else None
    return schemas.OrderListResponse(
        user_id=user.id,
        order_count=len(views),
        size=limit,
        next_cursor=next_cursor,
        orders=views,
    )


async def get_order_detail(
    session: AsyncSession, user: User, order_id: int
) -> schemas.OrderView | None:
    order = await repository.get_order(session, order_id)
    if order is None or order.user_id != user.id:
        return None
    return _build_order_view(order)


async def realtime_ranking(session: AsyncSession, limit: int) -> list[schemas.RankingEntry]:
    since = datetime.now(UTC) - _RANKING_WINDOW
    rows = await repository.ranking_realtime(session, since, limit)
    return [
        schemas.RankingEntry(product_id=pid, name=name, sold_qty=sold) for pid, name, sold in rows
    ]
