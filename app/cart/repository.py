from __future__ import annotations

from collections.abc import Sequence

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import CartItem, Product


async def upsert_cart_item(session: AsyncSession, user_id: int, product_id: int, qty: int) -> None:
    existing = await session.get(CartItem, (user_id, product_id))
    if existing is None:
        session.add(CartItem(user_id=user_id, product_id=product_id, qty=qty))
    else:
        existing.qty += qty
    await session.commit()


MAX_CART_LIMIT = 100


async def get_cart_items(session: AsyncSession, user_id: int) -> Sequence[tuple[CartItem, Product]]:
    # 주문 생성 플로우(create_order_from_cart) 전용: 장바구니 전체를 담아 온 순서로 읽는다.
    # INTENDED-ISSUE: P2-03
    # 카트를 "담은 순서"로 반환한다. §1 스키마의 cart_items 엔 담은 시각 컬럼이 없으므로
    # ctid(물리 삽입 순서)로 그 순서를 표현한다 — 실험 장치임을 명시해 둔다.
    # 이 순서가 문제인 이유: 주문 생성이 반환 순서 그대로 재고 락을 잡는데(orders/service),
    # ORDER BY 없이 두면 PG 가 PK(user_id, product_id) 인덱스 순서(= product_id 정렬)로
    # 돌려줘 사실상 "PK 정렬 후 잠금"(= P2-03 의 fix 상태)이 되어 deadlock 이 아예 성립
    # 하지 않는다. 담은 순서를 유지해야 교차 카트의 락 순서가 실제로 엇갈린다.
    # (한계: upsert 로 qty 가 갱신되면 새 튜플로 ctid 가 바뀌어 순서가 흐트러진다 —
    #  재현 시나리오는 새로 담은 카트를 쓴다.)
    stmt = (
        select(CartItem, Product)
        .join(Product, Product.id == CartItem.product_id)
        .where(CartItem.user_id == user_id)
        .order_by(text("cart_items.ctid"))
    )
    return (await session.execute(stmt)).tuples().all()


async def list_cart_items(
    session: AsyncSession,
    user_id: int,
    cursor: int | None = None,
    size: int = 20,
) -> Sequence[tuple[CartItem, Product]]:
    """장바구니 목록을 product_id keyset 페이지네이션(상한 MAX_CART_LIMIT)으로 조회한다."""
    limit = min(max(size, 1), MAX_CART_LIMIT)
    stmt = (
        select(CartItem, Product)
        .join(Product, Product.id == CartItem.product_id)
        .where(CartItem.user_id == user_id)
    )
    if cursor is not None:
        stmt = stmt.where(CartItem.product_id > cursor)
    stmt = stmt.order_by(CartItem.product_id.asc()).limit(limit)
    return (await session.execute(stmt)).tuples().all()
