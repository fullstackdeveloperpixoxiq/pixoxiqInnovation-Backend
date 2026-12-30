"""PIXOXIQ kiosk face recognition on the factory network.

The tablet sends a few pictures and the backend's one-time ticket. The answer is sealed: the tablet
can only pass it on, and the backend decides whether anyone is signed in. Pictures and templates
are kept in memory only; nothing is written to disk and no attendance is recorded."""
import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import threading
import time
import urllib.request
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import FastAPI, HTTPException, Request
from starlette.concurrency import run_in_threadpool
from starlette.middleware.cors import CORSMiddleware

from engine import MODEL_VERSION, Engine, Refused, match

log = logging.getLogger("uvicorn.error")
HERE = Path(__file__).resolve().parent
if (HERE / ".env").exists():
    for line in (HERE / ".env").read_text("utf-8").splitlines():
        name, sep, value = line.partition("=")
        if sep and not line.lstrip().startswith("#"):
            os.environ.setdefault(name.strip(), value.strip())

KEY = bytes.fromhex(os.environ.get("FACE_SERVICE_KEY", ""))
if len(KEY) != 32:
    raise SystemExit("FACE_SERVICE_KEY must be 64 hex characters, the same as on the backend (see .env.example)")
BACKEND = os.environ.get("BACKEND_URL", "").rstrip("/")
if not BACKEND.startswith(("https://", "http://localhost", "http://127.0.0.1")):
    raise SystemExit("BACKEND_URL must start with https://")
number = lambda name, default: int(os.environ.get(name) or default)
FRAMES = number("FRAMES", 3)
SYNC_SECONDS = number("SYNC_SECONDS", 30)
TABLET = {"frames": FRAMES, "side": number("FRAME_SIDE", 640), "gapMs": number("FRAME_GAP_MS", 60)}
MAX_BODY = 6_000_000
CLOCK_SKEW = 300  # this computer's clock may be off; the backend enforces the real time limit


# ---------- Sealed messages (AES-256-GCM, same format as the backend's faceService.js) ----------

def seal(purpose, data):
    iv = secrets.token_bytes(12)
    return base64.urlsafe_b64encode(iv + AESGCM(KEY).encrypt(iv, json.dumps(data).encode(), purpose.encode())).decode().rstrip("=")


def unseal(purpose, text):
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
        return json.loads(AESGCM(KEY).decrypt(raw[:12], raw[12:], purpose.encode()))
    except (InvalidTag, ValueError, TypeError):
        return None


# ---------- Employees (memory only) ----------

class People:
    """Everyone enrolled, as one matrix: comparing a face with all of them is a single multiplication"""

    def __init__(self):
        self.version, self.rows, self.matrix, self.limits = None, [], np.zeros((0, 128), np.float32), {}

    def load(self, data):
        if data["model"] != MODEL_VERSION:
            raise ValueError(f"the backend uses face model {data['model']}, this service {MODEL_VERSION}")
        rows = data["people"]
        matrix = np.array([np.frombuffer(base64.b64decode(r["t"]), "<f4") for r in rows], np.float32).reshape(-1, 128)
        fresh = People()
        fresh.version, fresh.rows, fresh.matrix, fresh.limits = data["version"], rows, matrix, data["limits"]
        return fresh


people = People()


def sync():
    """Fetches the templates when something changed. Raises when the backend cannot be reached."""
    global people
    token = hmac.new(KEY, b"face-service-sync", hashlib.sha256).hexdigest()
    request = urllib.request.Request(f"{BACKEND}/api/face-service/templates?version={people.version or ''}", headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(request, timeout=30) as response:
        sealed = json.load(response)["data"]["sealed"]
    data = unseal("templates", sealed)
    if data is None:
        raise ValueError("the backend uses a different FACE_SERVICE_KEY")
    if not data.get("unchanged"):
        people = people.load(data)
        log.info("[face] %d employee(s) loaded", len(people.rows))


def keep_synced(stop):
    failing = False
    while not stop.is_set():
        try:
            sync()
            if failing:
                log.info("[face] backend reachable again")
            failing = False
        except Exception as err:  # keep serving with what we have; the backend checks every sign-in anyway
            if not failing:
                log.warning("[face] employees not updated: %s", err)
            failing = True
        stop.wait(SYNC_SECONDS)


# ---------- API ----------

engine = Engine(number("DETECT_SIZE", 640), os.environ.get("ONNX_PROVIDER") or "CPUExecutionProvider")
used = {}  # ticket id -> when it can be forgotten
used_lock = threading.Lock()


def take_ticket(text):
    """The backend gives registered tablets one ticket per attempt; each works once"""
    ticket = unseal("ticket", text)
    now = time.time()
    if not ticket or ticket["exp"] + CLOCK_SKEW < now:
        return None
    with used_lock:
        for old in [k for k, until in used.items() if until < now]:
            del used[old]
        if ticket["id"] in used:
            return None
        used[ticket["id"]] = ticket["exp"] + CLOCK_SKEW
    return ticket["id"]


def recognise(ticket_id, pictures):
    ms, started, known = {}, time.perf_counter(), people
    answer = {"cid": ticket_id}
    try:
        vector = engine.read(pictures, known.limits["liveness"], ms)
        start = time.perf_counter()
        position, score = match(vector, known.rows, known.matrix, known.limits["threshold"], known.limits["margin"])
        ms["match"] = round((time.perf_counter() - start) * 1000, 2)
        answer |= {"id": known.rows[position]["id"], "v": known.rows[position]["v"], "score": round(score, 3)}
    except Refused as refusal:
        answer |= {"reason": refusal.reason, "detail": refusal.detail}
    ms["total"] = round((time.perf_counter() - started) * 1000, 1)
    log.info("[face] %s ms", ms)  # times only: never who, never pictures
    return seal("result", answer | {"ms": ms})


@asynccontextmanager
async def lifespan(_):
    stop = threading.Event()
    threading.Thread(target=keep_synced, args=(stop,), daemon=True).start()
    yield
    stop.set()


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "https://www.pixoxiq.com").split(",")],
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
    max_age=86400,
)


@app.get("/health")
def health():
    return {"ready": people.version is not None, **TABLET}


@app.post("/recognize")
async def recognize(request: Request):
    length = request.headers.get("content-length", "")
    if not length.isdigit() or int(length) > MAX_BODY:
        raise HTTPException(413, "Too large")
    if people.version is None:
        raise HTTPException(503, "Not ready")
    try:
        body = await request.json()
        ticket, pictures = body["ticket"], body["frames"]
        valid = isinstance(ticket, str) and isinstance(pictures, list) and len(pictures) == FRAMES and all(isinstance(p, str) for p in pictures)
    except (ValueError, KeyError, TypeError):
        valid = False
    if not valid:
        raise HTTPException(400, "Bad request")
    ticket_id = take_ticket(ticket)
    if not ticket_id:
        raise HTTPException(401, "Ticket not valid")
    return {"result": await run_in_threadpool(recognise, ticket_id, pictures)}
