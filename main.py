import json
import os
import asyncio
import socketio
import redis
from redis.commands.json.path import Path
from fastapi import FastAPI, HTTPException, Request
from google.generativeai import configure, GenerativeModel
from google import genai

from dotenv import load_dotenv
from faker import Faker
import random
import time
from fastapi.middleware.cors import CORSMiddleware
# from fixes import SAFE_FIXES

# Load environment variables
load_dotenv()
configure(api_key=os.getenv("GEMINI_API_KEY"))

gemini_client = genai.Client()
# Redis client
redis_client = redis.Redis(
    host=os.getenv("REDIS_HOST", "localhost"),
    port=int(os.getenv("REDIS_PORT", 6379)),
    password=os.getenv("REDIS_PASSWORD", None),
    decode_responses=True
)

# Socket.IO server (ASGI mode)
sio = socketio.AsyncServer(async_mode="asgi", cors_allowed_origins="*")
app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

socket_app = socketio.ASGIApp(sio)
app.mount("/socket.io", socket_app)

SEVERITIES = ["Critical", "High", "Medium", "Low"]

def get_summary_and_suggestion(description, severity):
    prompt = (
        f"Incident description: '''{description}'''\n"
        f"Severity: {severity}\n"
        "Return JSON with two fields: summary (one sentence) and suggestion (one sentence)."
        " Example output:\n"
        '{"summary":"...","suggestion":"..."}'
    )

    response = gemini_client.models.generate_content(
        model="gemini-2.0-flash",
        contents=prompt
    )
    text = response.text.strip()
    # If gemini returns JSON, parse it; otherwise, fall back to plaintext heuristics.
    try:
        parsed = json.loads(text)
        return {
            "summary": parsed.get("summary", "").strip(),
            "suggestion": parsed.get("suggestion", "").strip(),
        }
    except Exception:
        # try to split lines
        lines = [l.strip() for l in text.splitlines() if l.strip()]
        summary = lines[0] if lines else text
        suggestion = lines[1] if len(lines) > 1 else ""
        return {"summary": summary, "suggestion": suggestion}

# create incident and store as RedisJSON
def create_and_store_incident(severity, description):
    # Simple rule-based summary and suggestion
    summary = f"This incident is classified as {severity}. Details: {description}"
    suggestion_map = {
        "Low": "Monitor the situation and verify if further action is needed.",
        "Medium": "Investigate the affected service and plan mitigation.",
        "High": "Take immediate action to prevent escalation.",
        "Critical": "Escalate to incident response team and execute emergency protocols."
    }
    suggestion = suggestion_map.get(severity, "No suggestion available.")

    incident = {
        "severity": severity,
        "description": description,
        "summary": summary,
        "suggestion": suggestion,
        "status": "Open",
        "timestamp": int(time.time() * 1000)
    }

    key = f"incident:{incident['timestamp']}"
    redis_client.json().set(key, "$", incident)  # Store as JSON in Redis
    return key, incident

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
    "Service {service} has restarted unexpectedly {count} times today."
]   

def generate_incident():
    template = random.choice(INCIDENT_TEMPLATES)
    incident_text = template.format(
        service=random.choice(["AuthAPI", "UserService", "BillingService", "InventoryService"]),
        server=f"server-{random.randint(1,5)}",
        ip=f"192.168.{random.randint(0,255)}.{random.randint(0,255)}",
        latency=random.randint(500, 3000),
        minutes=random.randint(5, 60),
        user=random.choice(["admin", "john_doe", "service_account"]),
        days=random.randint(1, 10),
        count=random.randint(1, 5)
    )
    return incident_text

async def generator_loop():
    await asyncio.sleep(1)
    while True:
        await asyncio.sleep(50)
        severity = random.choices(SEVERITIES, weights=[0.1, 0.2, 0.4, 0.3])[0]
        description = generate_incident()
        key, incident = create_and_store_incident(severity, description)
        # emit to connected clients
        await sio.emit("alert", {"key": key, **incident})
        print("[INCIDENT GENERATED]", key, incident)
        await asyncio.sleep(random.randint(3, 6))


@app.on_event("startup")
async def startup():
    # ensure index exists (attempt create if not)
    try:
        redis_client.execute_command(
            "FT.CREATE", "incident_idx", "ON", "JSON", "PREFIX", "1", "incident:", "SCHEMA",
            "$.severity", "AS", "severity", "TAG",
            "$.description", "AS", "description", "TEXT",
            "$.status", "AS", "status", "TAG",
            "$.timestamp", "AS", "timestamp", "NUMERIC"
        )
    except redis.ResponseError:
        # index probably exists — ignore
        pass
    asyncio.create_task(generator_loop())

# API: get last N incidents (sorted by timestamp desc)
@app.get("/incidents")
def get_incidents(limit: int = 50):
    # search for all, sorted by timestamp desc
    try:
        res = redis_client.execute_command("FT.SEARCH", "incident_idx", "*", "SORTBY", "timestamp", "DESC", "LIMIT", "0", str(limit))
        # FT.SEARCH returns array: [total, docid1, fields..., docid2, fields...]
        return parse_redisearch_results(res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

def parse_redisearch_results(raw):
    # raw[0] = total, then pairs (id, kv-list)
    if not raw or raw[0] == 0:
        return []
    docs = []
    i = 1
    while i < len(raw):
        docid = raw[i]; i += 1
        fields = raw[i]; i += 1
        # redis-py returns nested arrays; for JSON ON, fields is a dict-style list
        # fields might be: ['$','{...}'] depending on version; easier: use JSON.GET
        try:
            obj = redis_client.json().get(docid)
            if obj:
                docs.append({"key": docid, **obj})
        except Exception:
            pass
    return docs

# API: search - either by severity or a free text q
@app.get("/search")
def search(q: str = None, severity: str = None, limit: int = 50):
    if severity:
        qstr = f"@severity:{{{severity}}}"
        if q:
            qstr += f" @description:{q}"
    elif q:
        # text search on description
        qstr = f"@description:{q}"
    else:
        qstr = "*"
    try:
        res = redis_client.execute_command("FT.SEARCH", "incident_idx", qstr, "SORTBY", "timestamp", "DESC", "LIMIT", "0", str(limit))
        return parse_redisearch_results(res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

# API: fix (mark resolved) – emit "fixed" event
@app.post("/fix/{key}")
async def fix_incident(key: str):
    # key is incident:<ts>
    try:
        obj = redis_client.json().get(key)
        if not obj:
            raise HTTPException(status_code=404, detail="incident not found")
        obj["status"] = "Resolved"
        redis_client.json().set(key, Path.root_path(), obj)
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
        await sio.emit("status_update", {"key": key, **obj})
        return {"ok": True, "key": key, "status": new_status}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
        
# health
@app.get("/")
def root():
    return {"status": "ok"}

def search_raw(severity: str = None, q: str = None):
    query = "*"
    if severity:
        query = f"@severity:{{{severity}}}"
    if q:
        query += f" @description:{q}"
    return redis_client.ft("incident_idx").search(query).docs
