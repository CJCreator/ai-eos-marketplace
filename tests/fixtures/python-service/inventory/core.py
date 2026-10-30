"""Inventory domain logic: stock records and pricing rules."""

from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal

BULK_THRESHOLD = 10
BULK_DISCOUNT = Decimal("0.10")


@dataclass
class Item:
    sku: str
    name: str
    unit_price: Decimal
    quantity: int = 0


@dataclass
class Inventory:
    items: dict = field(default_factory=dict)

    def add(self, item: Item) -> None:
        if not item.sku:
            raise ValueError("sku is required")
        if item.unit_price < 0:
            raise ValueError("unit_price must not be negative")
        if item.quantity < 0:
            raise ValueError("quantity must not be negative")
        self.items[item.sku] = item

    def remove(self, sku: str) -> bool:
        return self.items.pop(sku, None) is not None

    def get(self, sku: str):
        return self.items.get(sku)


def line_total(unit_price: Decimal, quantity: int) -> Decimal:
    """Price for a quantity, with a 10% bulk discount at BULK_THRESHOLD units or more."""
    if quantity < 0:
        raise ValueError("quantity must not be negative")
    total = unit_price * quantity
    if quantity >= BULK_THRESHOLD:
        total = total * (Decimal("1") - BULK_DISCOUNT)
    return total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def stock_value(inventory: Inventory) -> Decimal:
    """Total value of all stock at unit price (no discounts)."""
    total = sum((i.unit_price * i.quantity for i in inventory.items.values()), Decimal("0"))
    return total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
