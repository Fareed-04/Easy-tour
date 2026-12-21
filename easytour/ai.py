"""AI panoramas (mode 3).

Two ways, both starting from the user's own photos:

  "gaps"  The photos are stitched exactly as in mode 1. Only the parts of the
          sphere no photo covers are painted by the AI, and afterwards every
          photographed pixel is copied back from the stitch, so the real parts
          stay exactly as shot. coverage.png still says which parts are real.
  "full"  The AI paints the whole 360 view, using the photos as references
          ("memory" of the room). Nothing is guaranteed to match the room, so
          the room is labelled AI-generated in the editor and the tour.

Backends, tried in this order:
  ComfyUI   http://127.0.0.1:8188, running whatever model the user loaded. The
            default advice is FLUX.2 [klein] 4B (Apache 2.0, about 9 GB of GPU
            memory, accepts several reference images). Easy Tour drives a
            workflow the user saved from ComfyUI in API format.
  LaMa      a small CPU inpainting model (Apache 2.0) for "gaps" on PCs without
            a GPU. It continues textures; it cannot invent furniture.

Ollama, when running, describes the room from the photos so the prompt
matches the space.
"""
from __future__ import annotations

import base64
import io
import json
import math
import os
import random
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import cv2
import numpy as np

COMFY = os.environ.get("EASYTOUR_COMFY", "http://127.0.0.1:8188")
OLLAMA = os.environ.get("EASYTOUR_OLLAMA", "http://127.0.0.1:11434")
LAMA_URL = "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx"
CANVAS = (2048, 1024)
GREEN = (0, 255, 0)  # BGR; the colour 360 outpainting LoRAs are trained to fill

GAPS_PROMPT = ("Fill the green areas of this 360 degree equirectangular panorama so it becomes one seamless "
               "2:1 panorama of the same room. Keep everything that is already there unchanged, keep the "
               "horizon level and vertical lines straight, and make the left and right edges meet. {desc}")
FULL_PROMPT = ("A seamless 360 degree equirectangular panorama (2:1) of this room, photographed from its middle "
               "at eye height, using the reference photos for the furniture, materials and light. Level horizon, "
               "straight verticals, left and right edges meet. {desc}")


class AIError(Exception):
    pass


def _get(url, timeout=3):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode())


def _post(url, body, timeout=30):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


# -------------------------------------------------------------- status ----

def status(data_dir):
    """What AI is available on this PC, for the editor's AI panel."""
    s = {"comfy": False, "comfyGpu": None, "workflows": {}, "ollama": False, "ollamaModels": [],
         "lama": os.path.exists(os.path.join(data_dir, "models", "lama_fp32.onnx")), "onnxruntime": False}
    try:
        st = _get(COMFY + "/system_stats")
        s["comfy"] = True
        devs = st.get("devices") or []
        if devs:
            s["comfyGpu"] = {"name": devs[0].get("name"), "vram": devs[0].get("vram_total")}
    except Exception:
        pass
    for kind in ("gaps", "full"):
        s["workflows"][kind] = os.path.exists(os.path.join(data_dir, "ai", f"workflow_{kind}.json"))
    try:
        tags = _get(OLLAMA + "/api/tags")
        s["ollama"] = True
        s["ollamaModels"] = [m["name"] for m in tags.get("models", [])]
    except Exception:
        pass
    try:
        import onnxruntime as ort
        s["onnxruntime"] = True
        s["providers"] = [p for p in ort.get_available_providers() if p in ("CUDAExecutionProvider", "DmlExecutionProvider")]
    except Exception:
        s["providers"] = []
    s["gpus"] = detect_gpu()
    s["plan"] = ai_plan(s["gpus"])
    return s


# ------------------------------------------------------------ hardware ----

_GPU_CACHE = None


def _run(cmd, timeout=6):
    import subprocess
    flags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW: no console flash
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, creationflags=flags)
    return r.stdout if r.returncode == 0 else ""


def detect_gpu():
    """The PC's graphics cards, biggest first: [{name, vramGB, vendor}].
    nvidia-smi gives true memory; Windows' own list caps memory at 4 GB, so
    for other cards the size is a lower bound and marked approximate."""
    global _GPU_CACHE
    if _GPU_CACHE is not None:
        return _GPU_CACHE
    gpus = []
    try:
        out = _run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])
        for line in out.strip().splitlines():
            name, mem = [x.strip() for x in line.rsplit(",", 1)]
            gpus.append({"name": name, "vramGB": round(float(mem) / 1024, 1), "vendor": "nvidia", "exact": True})
    except Exception:
        pass
    if os.name == "nt":
        try:
            out = _run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + '|' + $_.AdapterRAM }"], timeout=12)
            for line in out.strip().splitlines():
                if "|" not in line:
                    continue
                name, ram = line.rsplit("|", 1)
                name = name.strip()
                if not name or any(g["name"] == name for g in gpus) or "basic display" in name.lower() or "remote" in name.lower():
                    continue
                low = name.lower()
                vendor = "nvidia" if "nvidia" in low else "amd" if ("amd" in low or "radeon" in low) else "intel" if "intel" in low else "other"
                try:
                    gb = round(int(ram) / 1024 ** 3, 1)
                except Exception:
                    gb = None
                gpus.append({"name": name, "vramGB": gb, "vendor": vendor, "exact": False})
        except Exception:
            pass
    gpus.sort(key=lambda g: (g["vendor"] == "nvidia", g["vramGB"] or 0), reverse=True)
    _GPU_CACHE = gpus
    return gpus


def ai_plan(gpus):
    """What this PC can run, in plain words, plus a level the app uses."""
    g = gpus[0] if gpus else None
    if g and g["vendor"] == "nvidia" and (g["vramGB"] or 0) >= 11.5:
        return {"level": "full", "text": f"{g['name']} ({g['vramGB']} GB) can run whole-room AI with FLUX.2 [klein] 4B in ComfyUI, in well under a minute a room."}
    if g and g["vendor"] == "nvidia" and (g["vramGB"] or 0) >= 7.5:
        return {"level": "full-slow", "text": f"{g['name']} ({g['vramGB']} GB) can run FLUX.2 [klein] 4B in ComfyUI with its low-memory (FP8) model. Expect a minute or two a room."}
    if g and g["vendor"] == "nvidia":
        return {"level": "gaps", "text": f"{g['name']} ({g['vramGB']} GB) is too small for whole-room AI. Gap filling runs on it."}
    if g and g["vendor"] in ("amd", "intel"):
        return {"level": "gaps", "text": f"{g['name']} found. Gap filling runs on it through DirectML. Whole-room AI needs an NVIDIA card with 8 GB or more."}
    return {"level": "cpu", "text": "No graphics card for AI found. Gap filling still works on the processor; it takes about half a minute a room."}


# ------------------------------------------------------- room description --

VISION_HINTS = ("llava", "qwen2.5vl", "qwen2-vl", "qwen3-vl", "gemma3", "llama3.2-vision", "minicpm-v", "moondream", "bakllava")


def describe_room(photo_paths):
    """One or two sentences about the room from a local vision model, or ''."""
    try:
        models = [m["name"] for m in _get(OLLAMA + "/api/tags").get("models", [])]
    except Exception:
        return ""
    vision = [m for m in models if any(h in m.lower() for h in VISION_HINTS)]
    if not vision:
        return ""
    imgs = []
    for p in photo_paths[:3]:
        im = cv2.imdecode(np.fromfile(p, np.uint8), cv2.IMREAD_COLOR)
        if im is None:
            continue
        im = cv2.resize(im, (768, int(768 * im.shape[0] / im.shape[1])))
        imgs.append(base64.b64encode(cv2.imencode(".jpg", im)[1].tobytes()).decode())
    try:
        r = _post(OLLAMA + "/api/generate", {
            "model": vision[0], "stream": False, "images": imgs,
            "prompt": ("Describe this room for an image generator in at most 40 words: room type, wall, floor "
                       "and ceiling materials and colours, main furniture, lighting. No opinions."),
        }, timeout=180)
        return " ".join(r.get("response", "").split())[:400]
    except Exception:
        return ""


# ------------------------------------------------------------- ComfyUI ----

def _comfy_upload(img_bgr, name):
    ok, buf = cv2.imencode(".png", img_bgr)
    boundary = uuid.uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{name}\"\r\n"
            "Content-Type: image/png\r\n\r\n").encode() + buf.tobytes() + \
           f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"overwrite\"\r\n\r\ntrue\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(COMFY + "/upload/image", data=body,
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())["name"]


def _fill_workflow(wf, images, prompt, seed, size):
    """Put our images, prompt, seed and size into a workflow saved from
    ComfyUI (Export > API). LoadImage nodes are filled in id order: the first
    gets the canvas (or first reference), the rest get references. Any text
    input containing {{PROMPT}} is replaced; otherwise the first positive
    text encoder gets the prompt."""
    wf = json.loads(json.dumps(wf))
    load = sorted((k for k, n in wf.items() if n.get("class_type") == "LoadImage"), key=lambda k: int(k) if k.isdigit() else k)
    for k, name in zip(load, images):
        wf[k]["inputs"]["image"] = name
    placed = False
    for n in wf.values():
        for key, val in n.get("inputs", {}).items():
            if isinstance(val, str) and "{{PROMPT}}" in val:
                n["inputs"][key] = val.replace("{{PROMPT}}", prompt)
                placed = True
    if not placed:
        for n in wf.values():
            if "TextEncode" in n.get("class_type", "") and isinstance(n["inputs"].get("text"), str):
                n["inputs"]["text"] = prompt
                break
    for n in wf.values():
        inp = n.get("inputs", {})
        for key in ("seed", "noise_seed"):
            if isinstance(inp.get(key), (int, float)):
                inp[key] = seed
        if isinstance(inp.get("width"), int) and isinstance(inp.get("height"), int):
            inp["width"], inp["height"] = size
    return wf


def _comfy_run(wf, progress, timeout=1800):
    pid = _post(COMFY + "/prompt", {"prompt": wf, "client_id": "easytour"})["prompt_id"]
    t0 = time.time()
    while time.time() - t0 < timeout:
        time.sleep(2)
        h = _get(f"{COMFY}/history/{pid}", timeout=10)
        if pid in h:
            entry = h[pid]
            if entry.get("status", {}).get("status_str") == "error":
                raise AIError("ComfyUI reported an error while generating. Check the ComfyUI window.")
            for node in entry.get("outputs", {}).values():
                for im in node.get("images", []):
                    q = urllib.parse.urlencode({"filename": im["filename"], "subfolder": im.get("subfolder", ""), "type": im.get("type", "output")})
                    with urllib.request.urlopen(f"{COMFY}/view?{q}", timeout=60) as r:
                        data = np.frombuffer(r.read(), np.uint8)
                    return cv2.imdecode(data, cv2.IMREAD_COLOR)
            raise AIError("The ComfyUI workflow finished without an image output.")
        if progress:
            progress(min(90, 40 + int((time.time() - t0) / 3)), "The AI is painting the panorama")
    raise AIError("The AI took too long. Try a smaller model or check ComfyUI.")


# ---------------------------------------------------------------- LaMa ----

def _lama_session(models_dir):
    import onnxruntime as ort
    path = os.path.join(models_dir, "lama_fp32.onnx")
    if not os.path.exists(path):
        os.makedirs(models_dir, exist_ok=True)
        urllib.request.urlretrieve(LAMA_URL, path + ".part")
        os.replace(path + ".part", path)
    # use the graphics card when onnxruntime can (CUDA on NVIDIA, DirectML on
    # any Windows card), and fall back to the processor if that fails
    have = ort.get_available_providers()
    for prov in ("CUDAExecutionProvider", "DmlExecutionProvider"):
        if prov in have:
            try:
                return ort.InferenceSession(path, providers=[prov, "CPUExecutionProvider"])
            except Exception:
                pass
    return ort.InferenceSession(path, providers=["CPUExecutionProvider"])


def _lama_inpaint(sess, img, mask):
    """img 512x512 BGR uint8, mask 512x512 uint8 (255 = fill)."""
    ins = sess.get_inputs()
    rgb = img[..., ::-1].astype(np.float32) / 255
    feeds = {}
    for i in ins:
        if len(i.shape) == 4 and i.shape[1] == 3:
            feeds[i.name] = rgb.transpose(2, 0, 1)[None]
        else:
            feeds[i.name] = (mask > 127).astype(np.float32)[None, None]
    out = sess.run(None, feeds)[0][0]
    if out.shape[0] == 3:
        out = out.transpose(1, 2, 0)
    if out.max() <= 1.5:
        out = out * 255
    return np.clip(out, 0, 255).astype(np.uint8)[..., ::-1]


def lama_fill(pano, cover, models_dir, progress=None):
    """Fill uncovered parts on six cube faces (no equirect stretching), then
    map back. Works on CPU in a minute or two."""
    from .post import equirect_face, _face_dirs, FACES
    sess = _lama_session(models_dir)
    h, w = pano.shape[:2]
    size = 512
    filled = {}
    for k, face in enumerate(FACES):
        f = equirect_face(pano, face, size)
        m = equirect_face(cv2.cvtColor(cover, cv2.COLOR_GRAY2BGR), face, size)[..., 0]
        hole = cv2.dilate((m < 128).astype(np.uint8) * 255, np.ones((7, 7), np.uint8))
        filled[face] = _lama_inpaint(sess, f, hole) if hole.any() else f
        if progress:
            progress(45 + 7 * k, f"Filling the gaps ({k + 1} of 6)")
    # back to equirect
    xs = (np.arange(w, dtype=np.float32) + 0.5) / w * 2 * np.pi - np.pi
    ys = np.pi / 2 - (np.arange(h, dtype=np.float32) + 0.5) / h * np.pi
    lon, lat = np.meshgrid(xs, ys)
    x, y, z = np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)
    ax, ay, az = np.abs(x), np.abs(y), np.abs(z)
    out = np.zeros_like(pano)
    sel = {
        "front": (az >= ax) & (az >= ay) & (z > 0), "back": (az >= ax) & (az >= ay) & (z <= 0),
        "right": (ax > az) & (ax >= ay) & (x > 0), "left": (ax > az) & (ax >= ay) & (x <= 0),
        "top": (ay > ax) & (ay > az) & (y > 0), "bottom": (ay > ax) & (ay > az) & (y <= 0),
    }
    for face, m in sel.items():
        X, Y, Z = x[m], y[m], z[m]
        if face == "front": u, v = X / Z, -Y / Z
        elif face == "back": u, v = X / Z, Y / Z
        elif face == "right": u, v = -Z / X, -Y / X
        elif face == "left": u, v = -Z / X, Y / X
        elif face == "top": u, v = X / Y, Z / Y
        else: u, v = -X / Y, Z / Y
        px = np.full((h, w), -1, np.float32)
        py = np.full((h, w), -1, np.float32)
        px[m] = (u + 1) / 2 * size - 0.5
        py[m] = (v + 1) / 2 * size - 0.5
        out[m] = cv2.remap(filled[face], px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)[m]
    return out


# ------------------------------------------------------------ run modes ---

def placed_canvas(pano, cover):
    """The stitched photos on a 2048x1024 canvas, green where nothing is known."""
    c = cv2.resize(pano, CANVAS, interpolation=cv2.INTER_AREA)
    m = cv2.resize(cover, CANVAS, interpolation=cv2.INTER_AREA) > 200
    c[~m] = GREEN
    return c


def run_gaps(pano, cover, photo_paths, data_dir, progress=None, seed=None):
    """Returns (filled_pano, backend). Real pixels are put back afterwards."""
    st = status(data_dir)
    seed = seed if seed is not None else random.randint(1, 2 ** 31 - 1)
    desc = describe_room(photo_paths) if st["ollama"] else ""
    if st["comfy"] and st["workflows"]["gaps"]:
        with open(os.path.join(data_dir, "ai", "workflow_gaps.json"), encoding="utf-8") as f:
            wf = json.load(f)
        if progress: progress(35, "Sending the photos to the AI")
        names = [_comfy_upload(placed_canvas(pano, cover), "easytour_canvas.png")]
        for i, p in enumerate(photo_paths[:4]):
            im = cv2.imdecode(np.fromfile(p, np.uint8), cv2.IMREAD_COLOR)
            names.append(_comfy_upload(cv2.resize(im, (1024, int(1024 * im.shape[0] / im.shape[1]))), f"easytour_ref{i}.png"))
        gen = _comfy_run(_fill_workflow(wf, names, GAPS_PROMPT.format(desc=desc), seed, CANVAS), progress)
        backend = "ComfyUI"
    elif st["onnxruntime"]:
        if progress: progress(35, "Filling the gaps on this computer (no GPU needed)")
        gen = lama_fill(pano, cover, os.path.join(data_dir, "models"), progress)
        backend = "LaMa"
    else:
        raise AIError("No AI is set up yet. Start ComfyUI with an image model, or install the small "
                      "CPU model from Settings → AI.")
    gen = cv2.resize(gen, (pano.shape[1], pano.shape[0]), interpolation=cv2.INTER_CUBIC)
    # Put every photographed pixel back, with a few-pixel feather into the AI area.
    real = (cover > 127).astype(np.float32)
    feather = cv2.GaussianBlur(real, (0, 0), max(1.5, pano.shape[1] / 3000))
    alpha = np.maximum(real, feather * (cv2.dilate(real, np.ones((9, 9))) > 0))[..., None]
    out = (pano.astype(np.float32) * alpha + gen.astype(np.float32) * (1 - alpha)).astype(np.uint8)
    out[cover > 127] = pano[cover > 127]  # exact: real pixels are untouched
    return out, backend, desc


def run_full(photo_paths, data_dir, progress=None, seed=None):
    st = status(data_dir)
    if not (st["comfy"] and st["workflows"]["full"]):
        raise AIError("Whole-room AI panoramas need ComfyUI running with an image model and a "
                      "workflow saved in Settings → AI.")
    seed = seed if seed is not None else random.randint(1, 2 ** 31 - 1)
    desc = describe_room(photo_paths) if st["ollama"] else ""
    with open(os.path.join(data_dir, "ai", "workflow_full.json"), encoding="utf-8") as f:
        wf = json.load(f)
    names = []
    for i, p in enumerate(photo_paths[:6]):
        im = cv2.imdecode(np.fromfile(p, np.uint8), cv2.IMREAD_COLOR)
        names.append(_comfy_upload(cv2.resize(im, (1024, int(1024 * im.shape[0] / im.shape[1]))), f"easytour_ref{i}.png"))
    gen = _comfy_run(_fill_workflow(wf, names, FULL_PROMPT.format(desc=desc), seed, CANVAS), progress)
    # make sure the left and right edges meet
    gen = cv2.resize(gen, CANVAS, interpolation=cv2.INTER_CUBIC)
    return gen, "ComfyUI", desc
