"""Minimal WSGI API over the inventory (standard library only)."""

import json
from decimal import Decimal

from .core import Inventory, Item, line_total


def _json(start_response, status, payload):
    body = json.dumps(payload, default=str).encode("utf-8")
    start_response(status, [("Content-Type", "application/json"), ("Content-Length", str(len(body)))])
    return [body]


def create_app(inventory=None):
    inventory = inventory or Inventory()

    def app(environ, start_response):
        method = environ.get("REQUEST_METHOD", "GET")
        path = environ.get("PATH_INFO", "/")
        if method == "GET" and path == "/items":
            items = [
                {"sku": i.sku, "name": i.name, "unit_price": str(i.unit_price), "quantity": i.quantity}
                for i in inventory.items.values()
            ]
            return _json(start_response, "200 OK", {"items": items})
        if method == "GET" and path.startswith("/quote/"):
            parts = path.split("/")
            if len(parts) != 4 or not parts[3].isdigit():
                return _json(start_response, "400 Bad Request", {"error": "use /quote/<sku>/<quantity>"})
            item = inventory.get(parts[2])
            if item is None:
                return _json(start_response, "404 Not Found", {"error": "unknown sku"})
            return _json(start_response, "200 OK", {"sku": item.sku, "total": str(line_total(item.unit_price, int(parts[3])))})
        return _json(start_response, "404 Not Found", {"error": "not found"})

    return app


def demo_inventory():
    inv = Inventory()
    inv.add(Item("W-1", "Widget", Decimal("2.50"), 40))
    inv.add(Item("G-7", "Gadget", Decimal("19.99"), 3))
    return inv
