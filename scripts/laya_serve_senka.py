"""laya-serve, with Senka's fine-tuned checkpoint in place of `typed-decisions`.

    python scripts/laya_serve_senka.py        (run by scripts/laya-start.ps1)

Stock `laya-serve` (laya.serve) only knows the three published checkpoints and
builds its Router from the environment with no way to name a local one. The
Router itself takes `models={name: path}`, and `create_app` takes a Router, so
this builds one with the fine-tuned checkpoint registered as `typed-decisions`
-- a name Senka never asked for before -- and serves it with the stock app.
Everything else (/health, /v1/systemone, auth, limits) is laya.serve's own.

The checkpoint: LAYA_SENKA_CHECKPOINT, default ~/.claude/laya/senka-klass
(docs/laya.md says how it was trained). A missing checkpoint is a startup
failure, not a fallback: stock typed-decisions answers the same question near
chance and leans hard, so silently serving it under this name would route
every turn on a model nobody measured. With the server down, Senka routes on
keywords alone and says so on the route line.
"""
import os
import sys

from laya import serve
from laya.router import Router

CHECKPOINT_FILES = ("rl_agent_config.json", "model.safetensors", "encoder/config.json", "tokenizer/tokenizer.json")


def checkpoint_dir() -> str:
    path = os.environ.get("LAYA_SENKA_CHECKPOINT") or os.path.join(os.path.expanduser("~"), ".claude", "laya", "senka-klass")
    missing = [f for f in CHECKPOINT_FILES if not os.path.exists(os.path.join(path, f))]
    if missing:
        sys.exit("laya_serve_senka: fine-tuned checkpoint incomplete at %s (missing %s) -- not starting" % (path, ", ".join(missing)))
    return path


NAME = "typed-decisions"


def main() -> None:
    import uvicorn

    path = checkpoint_dir()
    serve._apply_thread_limit()
    router = Router(device=os.environ.get("LAYA_DEVICE") or None, models={NAME: path})

    # Serve this one checkpoint and nothing else. A request without `model`
    # (scripts/laya-decide.ps1, any other client) would otherwise auto-route and
    # lazily load a stock checkpoint, which changes /health's `loaded` and gets a
    # healthy server killed by the keepalive. Refused instead: laya.serve turns
    # the ValueError into a 422 that names the fix.
    load = router.load

    def only_ours(name):
        if name != NAME:
            raise ValueError("this server serves only the Senka checkpoint; send model=%s" % NAME)
        return load(name)

    router.load = only_ours
    # Only the checkpoint Senka asks for: the other two would hold ~4 GB of GPU for nothing.
    router.preload([NAME])

    app = serve.create_app(router)

    # Positive identity for laya-start.ps1: "which server is this?" answered by
    # the server, not inferred from what happens to be loaded.
    @app.get("/senka")
    def senka():
        return {"checkpoint": path, "name": NAME}

    print("laya_serve_senka: serving %s as %s" % (path, NAME), flush=True)
    uvicorn.run(
        app,
        host=os.environ.get("LAYA_HOST", "127.0.0.1"),
        port=serve._resolve_port(),
        log_level=os.environ.get("LAYA_LOG_LEVEL", "info"),
    )


if __name__ == "__main__":
    main()
