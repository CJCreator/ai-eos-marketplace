import unittest
from decimal import Decimal

from inventory.core import Inventory, Item, line_total, stock_value


class LineTotalTests(unittest.TestCase):
    def test_no_discount_below_threshold(self):
        self.assertEqual(line_total(Decimal("2.50"), 9), Decimal("22.50"))

    def test_bulk_discount_at_threshold(self):
        self.assertEqual(line_total(Decimal("2.50"), 10), Decimal("22.50"))

    def test_rounds_half_up(self):
        self.assertEqual(line_total(Decimal("0.335"), 1), Decimal("0.34"))

    def test_negative_quantity_rejected(self):
        with self.assertRaises(ValueError):
            line_total(Decimal("1"), -1)


class InventoryTests(unittest.TestCase):
    def test_add_and_value(self):
        inv = Inventory()
        inv.add(Item("A", "Apple", Decimal("1.10"), 3))
        inv.add(Item("B", "Bolt", Decimal("0.25"), 8))
        self.assertEqual(stock_value(inv), Decimal("5.30"))

    def test_rejects_negative_price(self):
        with self.assertRaises(ValueError):
            Inventory().add(Item("X", "Bad", Decimal("-1")))

    def test_remove(self):
        inv = Inventory()
        inv.add(Item("A", "Apple", Decimal("1"), 1))
        self.assertTrue(inv.remove("A"))
        self.assertFalse(inv.remove("A"))


if __name__ == "__main__":
    unittest.main()
