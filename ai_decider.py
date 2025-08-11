# ai_decider.py
import json
import google.generativeai as genai
from typing import Dict, Any, Optional

# ensure genai.configure(...) is called once in your main app (you have this)
MODEL_NAME = "gemini-2.0-flash"  # or env var

# returns dict: {"action": "cleanup_tmp_files", "parameters": { ... }} or {"action": None}
def ai_decide_fix(incident: Dict[str, Any]) -> Dict[str, Any]:
    allowed = ["cleanup_tmp_files", "reset_error_counter", "restart_demo_service", "clear_job_queue"]

    prompt = f"""
You are an incident triage assistant. Given the incident JSON below, choose the single best action
from this exact whitelist: {allowed}

Return JSON with two keys:
- "action": one of the whitelist values or null if none is appropriate
- "parameters": an object with parameters for that action (may be empty)

Incident:
{json.dumps(incident)}

Respond ONLY with valid JSON, e.g.:
{{"action":"cleanup_tmp_files","parameters":{{"path":"/tmp/demo_incident"}}}}
"""

    try:
        model = genai.GenerativeModel(MODEL_NAME)
        resp = model.generate_content(prompt)
        text = resp.text.strip()
        # try robust parse
        parsed = json.loads(text)
        action = parsed.get("action")
        params = parsed.get("parameters", {}) if isinstance(parsed.get("parameters", {}), dict) else {}
        if action not in allowed:
            return {"action": None, "parameters": {}}
        return {"action": action, "parameters": params}
    except Exception:
        # fallback: no auto-fix
        return {"action": None, "parameters": {}}

def decide_fix(incident):
    severity = incident.get("severity", "")
    desc = incident.get("description", "").lower()

    # Example rules
    if severity in ("Critical", "High"):
        if "restart" in desc or "service" in desc:
            return {"action": "restart_demo_service", "parameters": {}}
        elif "error" in desc:
            return {"action": "reset_error_counter", "parameters": {}}
        else:
            return {"action": "cleanup_tmp_files", "parameters": {}}

    # Default: do nothing
    return {"action": None, "parameters": {}}
