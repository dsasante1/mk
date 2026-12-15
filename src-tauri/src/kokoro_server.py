# mk's Kokoro helper: one long-lived process that keeps the model loaded.
#
# mk runs it as `python -c <this file> MODEL VOICES` with the Python that has
# kokoro-onnx installed, and talks to it in JSON, one object per line:
#
#   {"op": "voices"}                                     -> {"voices": [...], "default": "af_heart"}
#   {"op": "say", "text": "...", "voice": "af_heart",
#    "output": "/tmp/x.wav"}                             -> {"ok": true}
#
# Any failure is {"error": "..."}. The protocol is the one every `server`
# engine in mk speaks (see `engines.rs`), so this file is also a worked example
# for adding another engine.
#
# Listing voices only reads the voices file, so Settings opens quickly. The
# model loads on a thread from the start, so it is usually ready by the time
# the first sentence is wanted.

import json
import os
import sys
import threading
import wave

# The protocol owns the real stdout. Anything a library prints, from Python or
# from C, goes to stderr instead, where mk keeps the last lines for errors.
proto = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr

MODEL, VOICES = sys.argv[1], sys.argv[2]

# Kokoro's voice names start with a language letter and a sex letter.
LANGS = {"a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "h": "hi", "i": "it", "j": "ja", "p": "pt-br", "z": "cmn"}
DEFAULT = "af_heart"

state = {}
ready = threading.Event()


def load():
    try:
        from kokoro_onnx import Kokoro

        state["kokoro"] = Kokoro(MODEL, VOICES)
    except BaseException as e:  # noqa: BLE001 - reported on the first `say`
        state["error"] = f"{type(e).__name__}: {e}"
    ready.set()


threading.Thread(target=load, daemon=True).start()


def voices():
    import numpy as np

    with np.load(VOICES) as z:
        names = sorted(z.files)
    return {"voices": names, "default": DEFAULT if DEFAULT in names else (names[0] if names else None)}


def say(req):
    text, voice, output = req.get("text", ""), req.get("voice", ""), req.get("output", "")
    if not text.strip():
        return {"error": "nothing to say"}
    if not output:
        return {"error": "no output file"}
    ready.wait()
    if "error" in state:
        return {"error": state["error"]}
    import numpy as np

    voice = voice or DEFAULT
    lang = LANGS.get(voice[:1], "en-us")
    samples, rate = state["kokoro"].create(text, voice=voice, speed=1.0, lang=lang)
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
    with wave.open(output, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(rate))
        w.writeframes(pcm)
    return {"ok": True}


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
        op = req.get("op")
        if op == "voices":
            res = voices()
        elif op == "say":
            res = say(req)
        else:
            res = {"error": f"unknown op {op!r}"}
    except Exception as e:  # noqa: BLE001 - one bad request must not end the helper
        res = {"error": f"{type(e).__name__}: {e}"}
    proto.write(json.dumps(res) + "\n")
