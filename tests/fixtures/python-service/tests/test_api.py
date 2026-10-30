import json
import unittest
from wsgiref.util import setup_testing_defaults

from inventory.api import create_app, demo_inventory


def call(app, path):
    environ = {}
    setup_testing_defaults(environ)
    environ["PATH_INFO"] = path
    captured = {}

    def start_response(status, headers):
        captured["status"] = status

    body = b"".join(app(environ, start_response))
    return captured["status"], json.loads(body)


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.app = create_app(demo_inventory())

    def test_lists_items(self):
        status, body = call(self.app, "/items")
        self.assertEqual(status, "200 OK")
        self.assertEqual(len(body["items"]), 2)

    def test_quote_applies_bulk_discount(self):
        status, body = call(self.app, "/quote/W-1/10")
        self.assertEqual(status, "200 OK")
        self.assertEqual(body["total"], "22.50")

    def test_unknown_sku(self):
        status, _ = call(self.app, "/quote/NOPE/1")
        self.assertEqual(status, "404 Not Found")


if __name__ == "__main__":
    unittest.main()
