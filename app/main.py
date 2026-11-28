from __future__ import annotations

from fastapi import FastAPI

from app.auth.router import router as auth_router
from app.cart.router import router as cart_router
from app.core.config import get_settings
from app.core.metrics import setup_metrics
from app.deals.router import router as deals_router
from app.orders.router import rankings_router
from app.orders.router import router as orders_router
from app.products.router import main_router
from app.products.router import router as products_router

settings = get_settings()

app = FastAPI(title="FlashMart", version="0.0.0")

setup_metrics(app)

app.include_router(auth_router)
app.include_router(products_router)
app.include_router(main_router)
app.include_router(deals_router)
app.include_router(cart_router)
app.include_router(orders_router)
app.include_router(rankings_router)


@app.get("/")
async def root() -> dict[str, str]:
    return {"app": settings.app_name, "instance": settings.instance_id}
