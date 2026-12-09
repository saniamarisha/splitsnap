"""Unit & integration tests for SplitSnap split engine, receipt parser, API, and QR tables."""

from __future__ import annotations

import base64
import io
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from unittest.mock import MagicMock, patch

import app as flask_app
from receipt_parser import ParsedReceipt, ReceiptItem, parse_receipt_text, parse_receipt_with_gemini_schema
from split_engine import compute_room_summary, expand_multi_qty_items
from storage import RoomStore, UpstashRoomStore, create_room_store


class SplitEngineTests(unittest.TestCase):
    def test_expand_multi_qty_and_exact_paise(self) -> None:
        items = expand_multi_qty_items([{"name": "Masala Dosa", "qty": 3, "price": 100.0}])
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["name"], "Masala Dosa")
        self.assertEqual(items[0]["qty"], 1)
        self.assertEqual(items[0]["price"], 100.0)

    def test_multi_qty_unit_picking_in_room(self) -> None:
        room = {
            "code": "5555",
            "version": 1,
            "host_upi": "sania@okicici",
            "host_name": "Sania",
            "tax_split_mode": "equal",
            "cgst": 0.0,
            "sgst": 0.0,
            "service_charge": 0.0,
            "other_tax": 0.0,
            "discount": 0.0,
            "items": [
                {
                    "id": "i1",
                    "name": "Butter Naan",
                    "qty": 4,
                    "price": 240.0,
                    "split_among": None,
                    "claims": {"m1": 2, "m2": 1},
                }
            ],
            "members": [
                {"id": "m1", "name": "Sania", "is_host": True, "payment_status": "paid_upi"},
                {"id": "m2", "name": "Sarah", "is_host": False, "payment_status": "pending"},
            ],
        }
        summary = compute_room_summary(room)
        m_map = {m["id"]: m for m in summary["members"]}
        self.assertEqual(m_map["m1"]["total_payable"], 120.0)
        self.assertEqual(m_map["m2"]["total_payable"], 60.0)
        self.assertEqual(summary["summary"]["unclaimed_items_amount"], 60.0)
        self.assertEqual(summary["items"][0]["unclaimed_slots"], 1)

    def test_single_qty_split_among_n_and_shared_claims(self) -> None:
        room = {
            "code": "4829",
            "version": 1,
            "host_upi": "sania@okicici",
            "host_name": "Sania",
            "merchant_name": "Bistro",
            "tax_split_mode": "equal",
            "cgst": 15.0,
            "sgst": 15.0,
            "service_charge": 0.0,
            "other_tax": 0.0,
            "discount": 0.0,
            "items": [
                {
                    "id": "i1",
                    "name": "Paneer Tikka",
                    "qty": 1,
                    "price": 300.0,
                    "split_among": 3,  # qty=1 explicitly split ÷ 3
                    "claims": {"m1": 1, "m2": 1},
                },
                {
                    "id": "i2",
                    "name": "Cold Coffee",
                    "qty": 1,
                    "price": 180.0,
                    "split_among": None,  # auto-split among claimers
                    "claims": {"m1": 1, "m2": 1},
                },
            ],
            "members": [
                {"id": "m1", "name": "Sania", "is_host": True, "payment_status": "paid_upi"},
                {"id": "m2", "name": "Sarah", "is_host": False, "payment_status": "pending"},
                {"id": "m3", "name": "Senona", "is_host": False, "payment_status": "pending"},
            ],
        }
        summary = compute_room_summary(room)
        # Paneer Tikka is 300 / 3 = 100 each for m1, m2, and 100 unclaimed!
        # Cold Coffee is 180 / 2 = 90 each for m1, m2
        # Taxes = 30 split equally across 3 people = 10 each
        m_map = {m["id"]: m for m in summary["members"]}
        self.assertEqual(m_map["m1"]["items_subtotal"], 190.0)
        self.assertEqual(m_map["m1"]["tax_share"], 10.0)
        self.assertEqual(m_map["m1"]["total_payable"], 200.0)
        self.assertEqual(m_map["m2"]["total_payable"], 200.0)
        self.assertEqual(m_map["m3"]["items_subtotal"], 0.0)
        self.assertEqual(m_map["m3"]["tax_share"], 10.0)
        self.assertEqual(m_map["m3"]["total_payable"], 10.0)
        self.assertEqual(summary["summary"]["unclaimed_items_amount"], 100.0)
        self.assertEqual(summary["summary"]["grand_total"], 510.0)
        self.assertIn("upi://pay?pa=sania@okicici", m_map["m2"]["upi_link"])
        self.assertIn("am=200.00", m_map["m2"]["upi_link"])

    def test_proportional_tax_split_exact_sum(self) -> None:
        room = {
            "code": "1111",
            "version": 1,
            "host_upi": "host@ybl",
            "host_name": "Host",
            "tax_split_mode": "proportional",
            "cgst": 25.0,
            "sgst": 25.0,
            "service_charge": 0.0,
            "other_tax": 0.0,
            "discount": 0.0,
            "items": [
                {"id": "i1", "name": "Pasta", "qty": 1, "price": 300.0, "claims": {"m1": 1}},
                {"id": "i2", "name": "Tea", "qty": 1, "price": 100.0, "claims": {"m2": 1}},
            ],
            "members": [
                {"id": "m1", "name": "A", "is_host": True, "payment_status": "paid_upi"},
                {"id": "m2", "name": "B", "is_host": False, "payment_status": "pending"},
            ],
        }
        summary = compute_room_summary(room)
        m_map = {m["id"]: m for m in summary["members"]}
        # 300/400 * 50 = 37.50, 100/400 * 50 = 12.50
        self.assertEqual(m_map["m1"]["tax_share"], 37.5)
        self.assertEqual(m_map["m2"]["tax_share"], 12.5)
        self.assertEqual(summary["summary"]["total_claimed"], 450.0)


class ReceiptParserTests(unittest.TestCase):
    def test_parse_indian_restaurant_receipt(self) -> None:
        sample_ocr = """
        SPICE GARDEN RESTAURANT
        GSTIN: 29ABCDE1234F1Z5
        Bill No: 4092  Date: 28/11/2026
        2 x Butter Naan         120.00
        Paneer Butter Masala 1 280.00 280.00
        Fresh Lime Soda          90.00
        Sub Total               490.00
        CGST @2.5%               12.25
        SGST @2.5%               12.25
        Service Charge 5%        24.50
        Grand Total             539.00
        Thank You Visit Again
        """
        parsed = parse_receipt_text(sample_ocr)
        self.assertEqual(parsed["merchant_name"], "SPICE GARDEN RESTAURANT")
        # Each menu line listed once without repeating by quantity
        self.assertEqual(len(parsed["items"]), 3)
        self.assertEqual(parsed["items"][0]["name"], "Butter Naan")
        self.assertEqual(parsed["items"][0]["price"], 120.0)
        self.assertEqual(parsed["items"][1]["name"], "Paneer Butter Masala")
        self.assertEqual(parsed["cgst"], 12.25)
        self.assertEqual(parsed["sgst"], 12.25)
        self.assertEqual(parsed["service_charge"], 24.5)

    def test_parse_messy_ocr_with_serials_flags_and_wrapped_lines(self) -> None:
        messy_ocr = """
        CAFE NOIR
        1. Chicken 65               240,00 T
        2. Veg Hakka Noodles  2.00  160.00  320.00 *
        3. Fresh Watermelon Juice
           1  120.00  120.00
        4. Garlic Naan  2 Nos       120/-
        5. Cold Coffee  F180.00
        Sub Total                   980.00
        CGST 2.5%                    24.50
        SGST 2.5%                    24.50
        Grand Total                1029.00
        """
        parsed = parse_receipt_text(messy_ocr)
        # 5 distinct menu rows, never duplicated by qty
        self.assertEqual(len(parsed["items"]), 5)
        self.assertEqual(parsed["items"][0]["name"], "Chicken 65")
        self.assertEqual(parsed["items"][0]["price"], 240.0)
        self.assertEqual(parsed["items"][1]["name"], "Veg Hakka Noodles")
        self.assertEqual(parsed["items"][1]["price"], 320.0)
        self.assertEqual(parsed["items"][2]["name"], "Fresh Watermelon Juice")
        self.assertEqual(parsed["items"][3]["name"], "Garlic Naan")
        self.assertEqual(parsed["items"][3]["price"], 120.0)
        self.assertEqual(parsed["items"][4]["name"], "Cold Coffee")
        self.assertEqual(parsed["items"][4]["price"], 180.0)
        self.assertEqual(parsed["cgst"], 24.5)
        self.assertEqual(parsed["sgst"], 24.5)

    def test_parse_ascending_serial_numbers_without_dots(self) -> None:
        ocr = """
        HOTEL SAGAR
        1 Masala Dosa 110.00
        2 Idli Vada 85.00
        3 Filter Coffee 60.00
        Total 255.00
        """
        parsed = parse_receipt_text(ocr)
        self.assertEqual(len(parsed["items"]), 3)
        self.assertEqual(parsed["items"][0]["name"], "Masala Dosa")
        self.assertEqual(parsed["items"][1]["name"], "Idli Vada")
        self.assertEqual(parsed["items"][2]["name"], "Filter Coffee")

    def test_parse_column_split_and_dotted_leaders(self) -> None:
        column_ocr = """
        BISTRO HUB
        TAX INVOICE 4092
        Margherita Pizza
        Cold Brew
        Garlic Bread
        340.00
        180.00
        140.00
        """
        parsed = parse_receipt_text(column_ocr)
        self.assertEqual(len(parsed["items"]), 3)
        self.assertEqual(parsed["cgst"], 0.0)
        dotted_ocr = "Paneer Tikka......320.00\nMasala Chai.....60.00"
        dotted = parse_receipt_text(dotted_ocr)
        self.assertEqual(len(dotted["items"]), 2)
        self.assertEqual(dotted["items"][0]["price"], 320.0)

    def test_parse_ocr_dropped_decimal_and_oo_prices(self) -> None:
        ocr = """
        CAFE TEST
        Paneer Tikka   320.OO
        Cold Coffee    180 00
        Pasta Alfredo  39000
        Sub Total      890.00
        """
        parsed = parse_receipt_text(ocr)
        self.assertEqual(len(parsed["items"]), 3)
        self.assertEqual(parsed["items"][0]["price"], 320.0)
        self.assertEqual(parsed["items"][1]["price"], 180.0)
        self.assertEqual(parsed["items"][2]["price"], 390.0)

    def test_parse_noisy_thermal_tokens_and_service_charue(self) -> None:
        ocr = """
        Papad                     3%     75.00
        Aerated Water             2%     §0.00
        Premium Whisky            4 §    106.00
        Service Charue 810.00 : + 201.10
        """
        parsed = parse_receipt_text(ocr)
        names = [it["name"] for it in parsed["items"]]
        self.assertIn("Papad", names)
        self.assertIn("Aerated Water", names)
        self.assertIn("Premium Whisky", names)
        self.assertEqual(parsed["service_charge"], 201.1)

    def test_parse_dot_zero_c_and_wrapped_tail_names(self) -> None:
        ocr = """
        CAFE BITES
        Chaat 230.00 460.0C
        The OG Cold 194.00 582.0C
        Coffee
        Iced Hazelnut 194.00 194.0C
        Latte
        Filter Coffee 1 95.00 95.0C
        CEST@2.5 2.5% 113.58
        SGST@2.5 2.5% 113.58
        Grand Total 4770.00
        """
        parsed = parse_receipt_text(ocr)
        self.assertEqual(len(parsed["items"]), 4)
        self.assertEqual(parsed["items"][0]["price"], 460.0)
        self.assertEqual(parsed["items"][1]["name"], "The OG Cold Coffee")
        self.assertEqual(parsed["items"][1]["price"], 582.0)
        self.assertEqual(parsed["items"][2]["name"], "Iced Hazelnut Latte")
        self.assertEqual(parsed["items"][3]["price"], 95.0)
        self.assertEqual(parsed["cgst"], 113.58)
        self.assertEqual(parsed["sgst"], 113.58)


class ApiFlowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_db = tempfile.NamedTemporaryFile(delete=False, suffix=".db")
        self.tmp_db.close()
        flask_app.store = RoomStore(db_path=self.tmp_db.name)
        self.client = flask_app.app.test_client()

    def tearDown(self) -> None:
        try:
            os.unlink(self.tmp_db.name)
        except OSError:
            pass

    def test_full_room_lifecycle(self) -> None:
        # 1. Host creates room
        resp = self.client.post(
            "/api/rooms",
            json={
                "host_upi": "sania@okaxis",
                "host_name": "Sania",
                "host_participating": True,
                "merchant_name": "Cafe Aroma",
                "tax_split_mode": "equal",
                "cgst": 10,
                "sgst": 10,
                "items": [
                    {"name": "Pizza", "qty": 1, "price": 400},
                    {"name": "Iced Tea", "qty": 1, "price": 120},
                ],
            },
        )
        self.assertEqual(resp.status_code, 201)
        data = resp.get_json()
        code = data["room"]["code"]
        self.assertRegex(code, r"^\d{4}$")
        host_id = data["host_member_id"]
        pizza_id = data["room"]["items"][0]["id"]
        tea_id = data["room"]["items"][1]["id"]

        # 2. Guest joins via 4-digit code
        join_resp = self.client.post(f"/api/rooms/{code}/join", json={"name": "Sarah"})
        self.assertEqual(join_resp.status_code, 201)
        guest_id = join_resp.get_json()["member"]["id"]

        # 3. Host claims Pizza (÷ 2 with Sarah), Sarah claims Pizza and Iced Tea
        self.client.post(f"/api/rooms/{code}/claim", json={"item_id": pizza_id, "member_id": host_id, "action": "set_split", "split_among": 2})
        self.client.post(f"/api/rooms/{code}/claim", json={"item_id": pizza_id, "member_id": guest_id, "action": "toggle"})
        claim_resp = self.client.post(f"/api/rooms/{code}/claim", json={"item_id": tea_id, "member_id": guest_id, "action": "toggle"})
        room = claim_resp.get_json()["room"]

        # Sarah owes 200 (half pizza) + 120 (tea) + 10 (half of 20 GST) = 330.00
        sarah = next(m for m in room["members"] if m["id"] == guest_id)
        self.assertEqual(sarah["total_payable"], 330.0)
        self.assertEqual(room["summary"]["unclaimed_item_count"], 0)

        # 4. Guest marks Paid via UPI
        pay_resp = self.client.post(f"/api/rooms/{code}/pay", json={"member_id": guest_id, "status": "paid_upi"})
        self.assertEqual(pay_resp.status_code, 200)
        updated_room = pay_resp.get_json()["room"]
        self.assertEqual(updated_room["summary"]["paid_count"], 2)

        # 5. Conditional polling returns unchanged when version matches
        v = updated_room["version"]
        poll_same = self.client.get(f"/api/rooms/{code}?v={v}")
        self.assertEqual(poll_same.status_code, 200)
        self.assertTrue(poll_same.get_json()["unchanged"])


class VercelCompatibilityTests(unittest.TestCase):
    def test_vercel_entrypoint_and_static_routes(self) -> None:
        from api import index as vercel_entry

        client = vercel_entry.app.test_client()
        self.assertEqual(client.get("/").status_code, 200)
        self.assertEqual(client.get("/static/css/app.css").status_code, 200)
        self.assertEqual(client.get("/static/js/app.js").status_code, 200)
        health = client.get("/api/health").get_json()
        self.assertTrue(health["ok"])

    def test_create_room_store_selects_redis_when_configured(self) -> None:
        with patch.dict(
            os.environ,
            {
                "UPSTASH_REDIS_REST_URL": "https://example.upstash.io",
                "UPSTASH_REDIS_REST_TOKEN": "secret-token",
            },
            clear=False,
        ):
            s = create_room_store()
            self.assertIsInstance(s, UpstashRoomStore)
            self.assertEqual(s.storage_mode, "redis")

    def test_upstash_room_store_roundtrip(self) -> None:
        fake_kv: dict[str, str] = {}

        def fake_cmd(self_store, *parts):
            op = parts[0]
            if op == "EXISTS":
                return 1 if parts[1] in fake_kv else 0
            if op == "GET":
                return fake_kv.get(parts[1])
            if op == "SET":
                if "NX" in parts and parts[1] in fake_kv:
                    return None
                fake_kv[parts[1]] = parts[2]
                return "OK"
            if op == "DEL":
                fake_kv.pop(parts[1], None)
                return 1
            return None

        with patch.object(UpstashRoomStore, "_cmd", fake_cmd):
            s = UpstashRoomStore("https://example.upstash.io", "tok")
            summary, host_id = s.create_room(
                {
                    "host_upi": "sania@okicici",
                    "host_name": "Sania",
                    "items": [{"name": "Dosa", "qty": 1, "price": 120}],
                }
            )
            code = summary["code"]
            joined, member = s.join_room(code, "Sarah")
            self.assertEqual(joined["summary"]["headcount"], 2)
            claimed = s.toggle_claim(code, summary["items"][0]["id"], member["id"])
            self.assertEqual(claimed["members"][1]["total_payable"], 120.0)


class GeminiReceiptEndpointTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = flask_app.app.test_client()

    def test_parse_receipt_returns_503_when_key_missing_or_fails(self) -> None:
        sample_b64 = base64.b64encode(b"fake-image-bytes").decode()
        with patch.dict(os.environ, {"GEMINI_API_KEY": ""}, clear=False):
            resp = self.client.post(
                "/api/parse-receipt",
                json={"image": f"data:image/jpeg;base64,{sample_b64}"},
            )
            self.assertEqual(resp.status_code, 503)
            self.assertIn("error", resp.get_json())

    def test_parse_receipt_returns_200_with_pydantic_schema(self) -> None:
        mocked = ParsedReceipt(
            items=[
                ReceiptItem(
                    raw_name="LHRI MRGH TND",
                    clean_name="Lahori Murgh Tandoori",
                    quantity=1,
                    unit_price=180.0,
                    total_price=180.0,
                ),
                ReceiptItem(
                    raw_name="VEG PLTR PNR",
                    clean_name="Veg Platter Paneer",
                    quantity=2,
                    unit_price=150.0,
                    total_price=300.0,
                ),
            ],
            subtotal=480.0,
            discount=0.0,
            cgst=12.0,
            sgst=12.0,
            service_charge=48.0,
            grand_total=552.0,
        )
        with patch("app.parse_receipt_with_gemini_schema", return_value=mocked):
            resp = self.client.post(
                "/api/parse-receipt",
                data={"file": (io.BytesIO(b"fake-jpg"), "bill.jpg")},
                content_type="multipart/form-data",
            )
            self.assertEqual(resp.status_code, 200)
            payload = resp.get_json()
            self.assertEqual(len(payload["items"]), 2)
            self.assertEqual(payload["items"][0]["clean_name"], "Lahori Murgh Tandoori")
            self.assertEqual(payload["grand_total"], 552.0)

    def test_gemini_schema_uses_high_resolution_and_thinking_for_hydrogen(self) -> None:
        from google.genai import types

        mocked = ParsedReceipt(
            items=[
                ReceiptItem(
                    raw_name="PNR TKA",
                    clean_name="Paneer Tikka",
                    quantity=1,
                    unit_price=320.0,
                    total_price=320.0,
                )
            ],
            subtotal=320.0,
            discount=0.0,
            cgst=8.0,
            sgst=8.0,
            service_charge=0.0,
            grand_total=336.0,
        )
        fake_response = MagicMock()
        fake_response.parsed = mocked
        fake_client = MagicMock()
        fake_client.models.generate_content.return_value = fake_response

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False), patch(
            "google.genai.Client", return_value=fake_client
        ):
            result = parse_receipt_with_gemini_schema(b"fake-jpg", mime_type="image/jpeg")

        self.assertEqual(result.items[0].clean_name, "Paneer Tikka")
        call_kwargs = fake_client.models.generate_content.call_args.kwargs
        self.assertEqual(call_kwargs["model"], "gemini-4-hydrogen")
        cfg = call_kwargs["config"]
        self.assertEqual(cfg.media_resolution, types.MediaResolution.MEDIA_RESOLUTION_HIGH)
        self.assertEqual(cfg.thinking_config.thinking_level, types.ThinkingLevel.HIGH)
        self.assertTrue(cfg.system_instruction)

    def test_gemini_schema_falls_back_to_flash_when_hydrogen_fails(self) -> None:
        mocked = ParsedReceipt(
            items=[
                ReceiptItem(
                    raw_name="MSLA DOSA",
                    clean_name="Masala Dosa",
                    quantity=1,
                    unit_price=120.0,
                    total_price=120.0,
                )
            ],
            subtotal=120.0,
            discount=0.0,
            cgst=3.0,
            sgst=3.0,
            service_charge=0.0,
            grand_total=126.0,
        )
        fake_response = MagicMock()
        fake_response.parsed = mocked
        fake_client = MagicMock()
        fake_client.models.generate_content.side_effect = [
            RuntimeError("503 UNAVAILABLE"),
            fake_response,
        ]

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False), patch(
            "google.genai.Client", return_value=fake_client
        ):
            result = parse_receipt_with_gemini_schema(b"fake-jpg", mime_type="image/jpeg")

        self.assertEqual(result.items[0].clean_name, "Masala Dosa")
        calls = fake_client.models.generate_content.call_args_list
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].kwargs["model"], "gemini-4-hydrogen")
        self.assertEqual(calls[1].kwargs["model"], "gemini-2.5-flash")
        self.assertIsNone(calls[1].kwargs["config"].thinking_config)


if __name__ == "__main__":
    unittest.main()
