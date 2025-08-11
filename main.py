# main.py
import os
import json
import time
import uuid
import asyncio
import random
from typing import Dict, Any

import socketio
import redis
from redis.commands.json.path import Path
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from dotenv import load_dotenv
from faker import Faker

# AI + fixes modules (you already have)
from fixes import SAFE_FIXES
from ai_decider import ai_decide_fix, decide_fix
import google.generativeai as genai
from google import genai as genai_client_lib

load_dotenv()
# configure Gemini (your existing config)
genai.configure(api_key=os.getenv("GEMINI_API_KEY"))
MODEL_NAME = os.getenv("GEMINI_MODEL", "gemini-2.0-flash")

# Redis client (use URL if available)
REDIS_URL = os.getenv("REDIS_URL")
if REDIS_URL:
    redis_client = redis.from_url(REDIS_URL, decode_responses=True)
else:
    redis_client = redis.Redis(
        host=os.getenv("REDIS_HOST", "localhost"),
        port=int(os.getenv("REDIS_PORT", 6379)),
        password=os.getenv("REDIS_PASSWORD", None),
        decode_responses=True,
    )

# Stream and index names
STREAM_KEY = "incidents_stream"
STREAM_GROUP = "incidents_group"   # optional for consumer groups later
INDEX_NAME = "incident_idx"

# Socket.IO ASGI
sio = socketio.AsyncServer(async_mode="asgi", cors_allowed_origins="*")
app = FastAPI()
sio_app = socketio.ASGIApp(sio, other_asgi_app=app)

# mount if needed (uvicorn uses sio_app)
app.mount("/socket.io", sio_app)  # not needed when using sio_app as ASGI app export

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # restrict in prod
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

faker = Faker()
SEVERITIES = ["Critical", "High", "Medium", "Low"]

# -------------------------
# Helper: Gemini summarizer
# -------------------------
gemini_client = genai_client_lib.Client()  # you already had this

def ask_gemini_summary(description: str, severity: str) -> Dict[str, str]:
    prompt = (
        f"Incident description: '''{description}'''\n"
        f"Severity: {severity}\n"
        "Return JSON with two fields: summary (one sentence) and suggestion (one sentence)."
        " Example: {\"summary\":\"...\",\"suggestion\":\"...\"}"
    )
    try:
        model = genai.GenerativeModel(MODEL_NAME)
        resp = model.generate_content(prompt)
        text = resp.text.strip()
        parsed = json.loads(text)
        return {
            "summary": parsed.get("summary", "").strip(),
            "suggestion": parsed.get("suggestion", "").strip(),
        }
    except Exception:
        # fallback: simple heuristics
        summary = f"{severity} - {description}"
        suggestion = "Investigate logs and take corrective action."
        return {"summary": summary, "suggestion": suggestion}

# -------------------------
# Create & persist incidents
# -------------------------
def create_incident_obj(severity: str, description: str) -> Dict[str, Any]:
    # Get AI-generated fields (non-blocking call could be used; keep simple sync here)
    ai = ask_gemini_summary(description, severity)
    incident = {
        "severity": severity,
        "description": description,
        "summary": ai.get("summary", ""),
        "suggestion": ai.get("suggestion", ""),
        "status": "Open",
        "timestamp": int(time.time() * 1000),
        "fix_history": [],
    }
    return incident

def persist_incident(incident: Dict[str, Any]) -> str:
    key = f"incident:{incident['timestamp']}:{uuid.uuid4().hex}"
    # store JSON doc
    redis_client.json().set(key, Path.root_path(), incident)
    # append to stream for replay/processing, store reference to key
    # stream entry fields must be strings, so serialize minimal
    entry = {
        "key": key,
        "severity": incident["severity"],
        "timestamp": str(incident["timestamp"]),
        "description": incident["description"],
    }
    redis_client.xadd(STREAM_KEY, entry)
    return key

# -------------------------
# Autofix runner (AI-driven)
# -------------------------
async def try_autofix(key: str):
    try:
        print(f"[AUTO] Starting autofix for {key}")
        obj = redis_client.json().get(key)
        if not obj:
            return
        decision = decide_fix(obj)  # returns {'action':..., 'parameters': {...}}
        print(f"[AUTO] Decision for {key}: {decision}")
        action = decision.get("action")
        params = decision.get("parameters", {}) or {}
        print(f"[AUTO] Action for {key}: {action}")
        print(f"[AUTO] Parameters for {key}: {params}")
        if not action or action not in SAFE_FIXES:
            await sio.emit("autofix_log", {"key": key, "action": None, "message": "no safe action"})
            return
        print(f"[AUTO] Action for {key}: {action}")
        params["redis_client"] = redis_client

        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, SAFE_FIXES[action], params)
        print(f"[AUTO] Result for {key}: {result}")
        fix_entry = {
            "timestamp": int(time.time() * 1000),
            "action": action,
            "result": result,
        }
        print(f"[AUTO] Fix entry for {key}: {fix_entry}")
        obj = redis_client.json().get(key) or obj
        history = obj.get("fix_history", [])
        history.append(fix_entry)
        obj["fix_history"] = history
        obj["status"] = "Resolved"
        # persist update (JSON)
        redis_client.json().set(key, Path.root_path(), obj)
        print(f"[AUTO] Updated object for {key}: {obj}")    
        # append update to stream for audit
        redis_client.xadd(STREAM_KEY, {"key": key, "action": "autofix", "timestamp": str(int(time.time() * 1000))})
        print(f"[AUTO] Emitting autofix log for {key}")
        await sio.emit("autofix_log", {"key": key, "fix": fix_entry})
        await sio.emit("fixed", {"key": key, **obj})
    except Exception as e:
        print(f"[AUTO] Error for {key}: {e}")
        await sio.emit("autofix_log", {"key": key, "action": "error", "error": str(e)})

# -------------------------
# Generator (demo incidents)
# -------------------------
INCIDENT_TEMPLATES = [
    "Database connection failure detected on {service}.",
    "High CPU usage (>90%) on server {server}.",
    "Unauthorized login attempt detected from IP {ip}.",
    "Payment gateway {service} returned multiple errors in the last 5 minutes.",
    "Service {service} latency has exceeded {latency}ms threshold.",
    "Disk space on {server} below 5%.",
    "Email service {service} failed to send messages for the past {minutes} minutes.",
    "Multiple failed login attempts detected for user {user}.",
    "SSL certificate for {service} expires in less than {days} days.",
    "Service {service} has restarted unexpectedly {count} times today.",
]

def generate_incident_text():
    template = random.choice(INCIDENT_TEMPLATES)
    return template.format(
        service=random.choice(["AuthAPI", "UserService", "BillingService", "InventoryService"]),
        server=f"server-{random.randint(1,5)}",
        ip=f"192.168.{random.randint(0,255)}.{random.randint(0,255)}",
        latency=random.randint(500, 3000),
        minutes=random.randint(5, 60),
        user=random.choice(["admin", "john_doe", "service_account"]),
        days=random.randint(1, 10),
        count=random.randint(1, 5),
    )

async def generator_loop():
    await asyncio.sleep(1)
    while True:
        await asyncio.sleep(10)
        severity = random.choices(SEVERITIES, weights=[0.1, 0.2, 0.4, 0.3])[0]
        description = generate_incident_text()
        incident = create_incident_obj(severity, description)
        key = persist_incident(incident)
        # emit immediately (stream listener will also pick it up; direct emit gives lower latency)
        await sio.emit("alert", {"key": key, **incident})
        # schedule async autofix for high/critical
        if incident["severity"] in ("Critical", "High"):
            asyncio.create_task(try_autofix(key))
        print("[INCIDENT GENERATED]", key, incident)

# -------------------------
# RediSearch index ensure
# -------------------------
def ensure_index():
    try:
        redis_client.execute_command(
            "FT.CREATE", INDEX_NAME,
            "ON", "JSON",
            "PREFIX", "1", "incident:",
            "SCHEMA",
            "$.severity", "AS", "severity", "TAG",
            "$.description", "AS", "description", "TEXT",
            "$.status", "AS", "status", "TAG",
            "$.timestamp", "AS", "timestamp", "NUMERIC"
        )
    except redis.ResponseError:
        pass

# -------------------------
# API: search, incidents, replay, fix, update_status
# -------------------------
def parse_redisearch_results(raw):
    if not raw or raw[0] == 0:
        return []
    docs = []
    i = 1
    while i < len(raw):
        docid = raw[i]; i += 1
        _fields = raw[i]; i += 1
        try:
            obj = redis_client.json().get(docid)
            if obj:
                docs.append({"key": docid, **obj})
        except Exception:
            pass
    return docs

@app.get("/incidents")
def get_incidents(limit: int = 50):
    try:
        res = redis_client.execute_command("FT.SEARCH", INDEX_NAME, "*", "SORTBY", "timestamp", "DESC", "LIMIT", "0", str(limit))
        return parse_redisearch_results(res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/search")
def search_incidents(
    q: str = "*",
    severity: str | None = None,
    status: str | None = None,
    limit: int = 50
):
    try:
        query_parts = []

        if severity:
            query_parts.append(f"@severity:{{{severity}}}")
        if status:
            query_parts.append(f"@status:{{{status}}}")
        if q and q != "*":
            query_parts.append(f"@description:{q}")

        search_str = " ".join(query_parts) if query_parts else "*"

        res = redis_client.execute_command(
            "FT.SEARCH",
            INDEX_NAME,
            search_str,
            "SORTBY", "timestamp", "DESC",
            "LIMIT", "0", str(limit)
        )
        return parse_redisearch_results(res)

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/fix/{key}")
async def fix_incident(key: str):
    try:
        obj = redis_client.json().get(key)
        if not obj:
            raise HTTPException(status_code=404, detail="incident not found")
        # run the existing fix flow (simple: mark Resolved)
        obj["status"] = "Resolved"
        # append fix_history entry
        fix_entry = {"timestamp": int(time.time()*1000), "action": "manual_fix", "result": "marked resolved"}
        history = obj.get("fix_history", [])
        history.append(fix_entry)
        obj["fix_history"] = history
        redis_client.json().set(key, Path.root_path(), obj)
        redis_client.xadd(STREAM_KEY, {"key": key, "action": "manual_fix", "timestamp": str(int(time.time()*1000))})
        await sio.emit("fixed", {"key": key, **obj})
        return {"ok": True, "key": key}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/update_status/{key}")
async def update_status(key: str, request: Request):
    data = await request.json()
    new_status = data.get("status")
    if not new_status:
        raise HTTPException(status_code=400, detail="Missing status field")
    try:
        obj = redis_client.json().get(key)
        if not obj:
            raise HTTPException(status_code=404, detail="Incident not found")
        obj["status"] = new_status
        redis_client.json().set(key, Path.root_path(), obj)
        redis_client.xadd(STREAM_KEY, {"key": key, "action": f"status:{new_status}", "timestamp": str(int(time.time()*1000))})
        await sio.emit("status_update", {"key": key, **obj})
        return {"ok": True, "key": key, "status": new_status}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/")
def root():
    return {"status": "ok"}

# -------------------------
# Startup tasks
# -------------------------
@app.on_event("startup")
async def startup():
    ensure_index()
    asyncio.create_task(generator_loop())
    print("Backend started. Generating incidents.")