"""Room storage backends: Upstash/Vercel KV Redis (shared serverless) + SQLite (local / /tmp fallback)."""

from __future__ import annotations

import json
import os
import queue
import random
import sqlite3
import threading
import time
import uuid
from typing import Any

import requests

from split_engine import compute_room_summary, expand_multi_qty_items, to_decimal

ROOM_TTL_SECONDS = 86400  # 24 hours


def _default_sqlite_path() -> str:
    env_path = os.environ.get("SPLITSNAP_DB_PATH")
    if env_path:
        return env_path
    if os.environ.get("VERCEL"):
        return "/tmp/splitsnap.db"
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "splitsnap.db")


class BaseRoomStore:
    """Shared room lifecycle & mutation logic across SQLite and Redis backends."""

    storage_mode = "base"

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._subscribers: dict[str, list[queue.Queue[str]]] = {}

    def _code_exists(self, code: str) -> bool:
        raise NotImplementedError

    def _load_room(self, code: str) -> dict[str, Any] | None:
        raise NotImplementedError

    def _save_room(self, room: dict[str, Any]) -> None:
        raise NotImplementedError

    def _with_room_lock(self, code: str, fn: Any) -> Any:
        with self._lock:
            return fn()

    def _generate_unique_code(self) -> str:
        for _ in range(100):
            code = f"{random.randint(1000, 9999)}"
            if not self._code_exists(code):
                return code
        raise RuntimeError("No available 4-digit room codes")

    def _notify(self, code: str, summary: dict[str, Any]) -> None:
        payload = json.dumps(summary)
        with self._lock:
            listeners = list(self._subscribers.get(code, []))
        for q in listeners:
            try:
                q.put_nowait(payload)
            except queue.Full:
                pass

    def subscribe(self, code: str) -> queue.Queue[str]:
        q: queue.Queue[str] = queue.Queue(maxsize=32)
        with self._lock:
            self._subscribers.setdefault(code, []).append(q)
        return q

    def unsubscribe(self, code: str, q: queue.Queue[str]) -> None:
        with self._lock:
            subs = self._subscribers.get(code, [])
            if q in subs:
                subs.remove(q)

    def create_room(self, payload: dict[str, Any]) -> tuple[dict[str, Any], str]:
        """Create a new splitting room and return (computed_summary, host_member_id)."""
        host_upi = str(payload.get("host_upi") or "").strip()
        if not host_upi or "@" not in host_upi:
            raise ValueError("Please enter a valid UPI ID (e.g. name@okicici).")

        host_name = str(payload.get("host_name") or "").strip() or "Host"
        merchant_name = str(payload.get("merchant_name") or "").strip()
        tax_split_mode = str(payload.get("tax_split_mode") or "equal")
        if tax_split_mode not in ("equal", "proportional"):
            tax_split_mode = "equal"

        raw_items = payload.get("items") or []
        if not raw_items:
            raise ValueError("Please add at least one item from the bill.")

        items: list[dict[str, Any]] = []
        for idx, it in enumerate(raw_items):
            name = str(it.get("name") or "").strip()
            price = float(to_decimal(it.get("price", 0)))
            try:
                qty = max(1, min(30, int(it.get("qty", 1) or 1)))
            except Exception:
                qty = 1
            if not name or price <= 0:
                continue
            items.append(
                {
                    "id": str(it.get("id") or f"item_{idx + 1}_{uuid.uuid4().hex[:4]}"),
                    "name": name,
                    "qty": qty,
                    "price": price,
                    "split_among": None,
                    "claims": {},
                }
            )

        if not items:
            raise ValueError("Items must have a name and a price greater than ₹0.")

        for idx, it in enumerate(items):
            it["id"] = f"item_{idx + 1}_{uuid.uuid4().hex[:4]}"

        host_member_id = f"m_{uuid.uuid4().hex[:8]}"
        include_host = bool(payload.get("host_participating", True))
        members: list[dict[str, Any]] = []
        if include_host:
            members.append(
                {
                    "id": host_member_id,
                    "name": host_name,
                    "is_host": True,
                    "payment_status": "paid_upi",
                    "paid_at": time.time(),
                }
            )

        with self._lock:
            code = self._generate_unique_code()
            room = {
                "code": code,
                "version": 1,
                "created_at": time.time(),
                "host_token": uuid.uuid4().hex,
                "host_member_id": host_member_id,
                "host_upi": host_upi,
                "host_name": host_name,
                "merchant_name": merchant_name,
                "tax_split_mode": tax_split_mode,
                "cgst": float(to_decimal(payload.get("cgst", 0))),
                "sgst": float(to_decimal(payload.get("sgst", 0))),
                "service_charge": float(to_decimal(payload.get("service_charge", 0))),
                "other_tax": float(to_decimal(payload.get("other_tax", 0))),
                "discount": float(to_decimal(payload.get("discount", 0))),
                "items": items,
                "members": members,
            }
            self._save_room(room)
        return compute_room_summary(room), host_member_id

    def get_room(self, code: str) -> dict[str, Any] | None:
        room = self._load_room(code)
        if not room:
            return None
        return compute_room_summary(room)

    def join_room(self, code: str, name: str) -> tuple[dict[str, Any], dict[str, Any]]:
        clean_name = (name or "").strip()
        if not clean_name:
            raise ValueError("Please enter your name to join the room.")
        if len(clean_name) > 32:
            clean_name = clean_name[:32]

        def mutate() -> tuple[dict[str, Any], dict[str, Any]]:
            room = self._load_room(code)
            if not room:
                raise KeyError("Room not found. Check the 4-digit code.")
            member = {
                "id": f"m_{uuid.uuid4().hex[:8]}",
                "name": clean_name,
                "is_host": False,
                "payment_status": "pending",
                "paid_at": None,
            }
            room["members"].append(member)
            room["version"] = int(room.get("version", 0)) + 1
            self._save_room(room)
            return compute_room_summary(room), member

        summary, member = self._with_room_lock(code, mutate)
        self._notify(code, summary)
        return summary, member

    def toggle_claim(
        self,
        code: str,
        item_id: str,
        member_id: str,
        action: str = "toggle",
        units: int | None = None,
        split_among: int | None = None,
    ) -> dict[str, Any]:
        def mutate() -> dict[str, Any]:
            room = self._load_room(code)
            if not room:
                raise KeyError("Room not found.")
            if not any(m["id"] == member_id for m in room["members"]):
                raise ValueError("Member not found in this room.")

            target = next((it for it in room["items"] if it["id"] == item_id), None)
            if not target:
                raise KeyError("Item not found.")

            claims = target.setdefault("claims", {})
            current = int(claims.get(member_id, 0) or 0)

            if action == "set_split":
                if split_among is not None and split_among >= 2:
                    target["split_among"] = int(split_among)
                    if current == 0:
                        claims[member_id] = 1
                else:
                    target["split_among"] = None
            elif action == "set_units" and units is not None:
                if units <= 0:
                    claims.pop(member_id, None)
                else:
                    claims[member_id] = min(int(units), 20)
            else:
                if current > 0:
                    claims.pop(member_id, None)
                else:
                    claims[member_id] = 1

            room["version"] = int(room.get("version", 0)) + 1
            self._save_room(room)
            return compute_room_summary(room)

        summary = self._with_room_lock(code, mutate)
        self._notify(code, summary)
        return summary

    def update_payment_status(self, code: str, member_id: str, status: str) -> dict[str, Any]:
        if status not in ("pending", "paid_upi", "paid_cash"):
            raise ValueError("Invalid payment status.")

        def mutate() -> dict[str, Any]:
            room = self._load_room(code)
            if not room:
                raise KeyError("Room not found.")
            member = next((m for m in room["members"] if m["id"] == member_id), None)
            if not member:
                raise KeyError("Member not found.")
            member["payment_status"] = status
            member["paid_at"] = time.time() if status != "pending" else None
            room["version"] = int(room.get("version", 0)) + 1
            self._save_room(room)
            return compute_room_summary(room)

        summary = self._with_room_lock(code, mutate)
        self._notify(code, summary)
        return summary

    def update_room_settings(self, code: str, payload: dict[str, Any]) -> dict[str, Any]:
        def mutate() -> dict[str, Any]:
            room = self._load_room(code)
            if not room:
                raise KeyError("Room not found.")

            if "tax_split_mode" in payload and payload["tax_split_mode"] in ("equal", "proportional"):
                room["tax_split_mode"] = payload["tax_split_mode"]
            if "merchant_name" in payload:
                room["merchant_name"] = str(payload["merchant_name"] or "").strip()
            if "host_upi" in payload and "@" in str(payload["host_upi"]):
                room["host_upi"] = str(payload["host_upi"]).strip()

            for field in ("cgst", "sgst", "service_charge", "other_tax", "discount"):
                if field in payload:
                    room[field] = float(to_decimal(payload[field]))

            if "add_item" in payload and isinstance(payload["add_item"], dict):
                it = payload["add_item"]
                name = str(it.get("name") or "").strip()
                price = float(to_decimal(it.get("price", 0)))
                try:
                    qty = max(1, min(30, int(it.get("qty", 1) or 1)))
                except Exception:
                    qty = 1
                if name and price > 0:
                    room["items"].append(
                        {
                            "id": f"item_{len(room['items']) + 1}_{uuid.uuid4().hex[:4]}",
                            "name": name,
                            "qty": qty,
                            "price": price,
                            "split_among": None,
                            "claims": {},
                        }
                    )

            if "remove_item_id" in payload:
                rid = payload["remove_item_id"]
                room["items"] = [it for it in room["items"] if it["id"] != rid]

            room["version"] = int(room.get("version", 0)) + 1
            self._save_room(room)
            return compute_room_summary(room)

        summary = self._with_room_lock(code, mutate)
        self._notify(code, summary)
        return summary


class SqliteRoomStore(BaseRoomStore):
    """SQLite-backed room store for local hosting or single-instance fallback."""

    def __init__(self, db_path: str | None = None) -> None:
        super().__init__()
        self.db_path = db_path or _default_sqlite_path()
        self.storage_mode = "sqlite_ephemeral" if os.environ.get("VERCEL") else "sqlite_local"
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=5.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS rooms (
                        code TEXT PRIMARY KEY,
                        data TEXT NOT NULL,
                        updated_at REAL NOT NULL
                    )
                    """
                )
                conn.commit()
            finally:
                conn.close()

    def _code_exists(self, code: str) -> bool:
        conn = self._connect()
        try:
            row = conn.execute("SELECT 1 FROM rooms WHERE code = ?", (code,)).fetchone()
            return bool(row)
        finally:
            conn.close()

    def _load_room(self, code: str) -> dict[str, Any] | None:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("SELECT data FROM rooms WHERE code = ?", (code,)).fetchone()
                return json.loads(row["data"]) if row else None
            finally:
                conn.close()

    def _save_room(self, room: dict[str, Any]) -> None:
        conn = self._connect()
        try:
            conn.execute(
                "INSERT OR REPLACE INTO rooms (code, data, updated_at) VALUES (?, ?, ?)",
                (room["code"], json.dumps(room), time.time()),
            )
            conn.commit()
        finally:
            conn.close()


class UpstashRoomStore(BaseRoomStore):
    """Shared Redis REST store (Upstash / Vercel KV) for multi-instance Vercel serverless."""

    storage_mode = "redis"

    def __init__(self, rest_url: str, rest_token: str) -> None:
        super().__init__()
        self.rest_url = rest_url.rstrip("/")
        self.headers = {
            "Authorization": f"Bearer {rest_token}",
            "Content-Type": "application/json",
        }
        self._local = threading.local()

    def _get_session(self) -> requests.Session:
        sess = getattr(self._local, "session", None)
        if sess is None:
            sess = requests.Session()
            sess.headers.update(self.headers)
            self._local.session = sess
        return sess

    def _cmd(self, *parts: Any) -> Any:
        resp = self._get_session().post(
            self.rest_url,
            json=list(parts),
            timeout=6,
        )
        resp.raise_for_status()
        data = resp.json()
        if isinstance(data, dict) and data.get("error"):
            raise RuntimeError(data["error"])
        return data.get("result")

    def _key(self, code: str) -> str:
        return f"splitsnap:room:{code}"

    def _lock_key(self, code: str) -> str:
        return f"splitsnap:lock:{code}"

    def _code_exists(self, code: str) -> bool:
        return bool(self._cmd("EXISTS", self._key(code)))

    def _load_room(self, code: str) -> dict[str, Any] | None:
        raw = self._cmd("GET", self._key(code))
        if not raw:
            return None
        return json.loads(raw)

    def _save_room(self, room: dict[str, Any]) -> None:
        self._cmd("SET", self._key(room["code"]), json.dumps(room), "EX", ROOM_TTL_SECONDS)

    def _with_room_lock(self, code: str, fn: Any) -> Any:
        token = uuid.uuid4().hex
        lkey = self._lock_key(code)
        acquired = False
        for _ in range(15):
            res = self._cmd("SET", lkey, token, "NX", "PX", 3000)
            if res == "OK":
                acquired = True
                break
            time.sleep(0.05)
        try:
            with self._lock:
                return fn()
        finally:
            if acquired:
                try:
                    if self._cmd("GET", lkey) == token:
                        self._cmd("DEL", lkey)
                except Exception:
                    pass


# Backwards-compatible alias for tests & imports
RoomStore = SqliteRoomStore


def create_room_store() -> BaseRoomStore:
    """Select Upstash/Vercel KV Redis if configured, otherwise SQLite."""
    rest_url = os.environ.get("KV_REST_API_URL") or os.environ.get("UPSTASH_REDIS_REST_URL") or ""
    rest_token = os.environ.get("KV_REST_API_TOKEN") or os.environ.get("UPSTASH_REDIS_REST_TOKEN") or ""
    if rest_url.strip() and rest_token.strip():
        return UpstashRoomStore(rest_url=rest_url.strip(), rest_token=rest_token.strip())
    return SqliteRoomStore()
