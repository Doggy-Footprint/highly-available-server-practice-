from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from app.cart import repository, schemas


async def add_item(session: AsyncSession, user_id: int, product_id: int, qty: int) -> None:
    await repository.upsert_cart_item(session, user_id, product_id, qty)


async def get_cart(
    session: AsyncSession,
    user_id: int,
    cursor: int | None = None,
    size: int = 20,
) -> schemas.CartResponse:
    limit = min(max(size, 1), repository.MAX_CART_LIMIT)
    rows = await repository.list_cart_items(session, user_id, cursor, limit)
    items = [
        schemas.CartItemView(
            product_id=product.id, name=product.name, price=product.price, qty=cart_item.qty
        )
        for cart_item, product in rows
    ]
    next_cursor = items[-1].product_id if len(items) == limit else None
    return schemas.CartResponse(
        user_id=user_id,
        item_count=len(items),
        size=limit,
        next_cursor=next_cursor,
        items=items,
    )
