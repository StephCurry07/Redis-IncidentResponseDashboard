# fixes.py
import os
import time
import shutil
from typing import Dict, Any
from redis import Redis

# optional: accept redis client if you need to operate on Redis
def cleanup_tmp_files(params: Dict[str, Any]):
    path = params.get("path", "/tmp/demo_incident")
    os.makedirs(path, exist_ok=True)
    removed = 0
    for fname in os.listdir(path):
        fpath = os.path.join(path, fname)
        try:
            if os.path.isfile(fpath) or os.path.islink(fpath):
                os.remove(fpath); removed += 1
            elif os.path.isdir(fpath):
                shutil.rmtree(fpath); removed += 1
        except Exception:
            pass
    return {"action": "cleanup_tmp_files", "outcome": f"removed {removed} entries", "path": path}

def reset_error_counter(params: Dict[str, Any]):
    # expects redis_client passed in params if needed
    redis_client: Redis = params.get("redis_client")
    if redis_client:
        redis_client.set("error_count", 0)
    return {"action": "reset_error_counter", "outcome": "error_count reset"}

def restart_demo_service(params: Dict[str, Any]):
    # demo restart: you should run a process named demo_service.py locally
    # This is a safe demo: we don't run 'pkill' unless you want to.
    # We'll simulate a restart
    time.sleep(1)
    return {"action": "restart_demo_service", "outcome": "simulated restart"}

def clear_job_queue(params: Dict[str, Any]):
    redis_client: Redis = params.get("redis_client")
    if redis_client:
        redis_client.delete("job_queue")
    return {"action": "clear_job_queue", "outcome": "job_queue cleared"}

SAFE_FIXES = {
    "cleanup_tmp_files": cleanup_tmp_files,
    "reset_error_counter": reset_error_counter,
    "restart_demo_service": restart_demo_service,
    "clear_job_queue": clear_job_queue,
}
