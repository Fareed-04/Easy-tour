"""Easy Tour local web app.

Run:  python -m easytour   (or double-click "Start Easy Tour.bat" on Windows)
Then open http://127.0.0.1:5173

Four ways to make a room:
  photos   - stitch the photos you have; uncovered areas are only blurred
  guided   - the phone app guides every shot with its motion sensors / AR
  ai       - the photos are stitched, then local AI fills only the gaps
             ("gaps") or paints the whole room from them ("full")
  scan     - import a LiDAR scan from the 3D Model Anything iPhone app:
             measured floor plan, dollhouse, and 360 rooms at known spots
plus "360" for a finished photo from a 360 camera.
"""
from __future__ import annotations

import base64
import io
import json
import math
import os
import queue
import re
import shutil
import tempfile
import threading
import time
import traceback
import uuid
import zipfile

import cv2
import numpy as np
from flask import Flask, Response, abort, jsonify, request, send_file, send_from_directory
from werkzeug.utils import secure_filename

from . import ai, capture, grade as grading, post, publish as publishing, scan, skin, stitcher

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOME = os.environ.get("EASYTOUR_HOME", os.path.join(ROOT, "data"))
DATA = os.environ.get("EASYTOUR_DATA", os.path.join(HOME, "tours"))
STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
PHOTO_EXT = {".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff", ".bmp", ".heic", ".heif"}
LAN_PORT = int(os.environ.get("EASYTOUR_LAN_PORT", "5174"))
MODES = ("photos", "360", "guided", "ai", "scan")

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 4 * 1024 * 1024 * 1024  # scans with photos can be large
_lock = threading.RLock()
_queue: "queue.Queue" = queue.Queue()
devices = capture.DeviceTable(os.path.join(HOME, "devices.json"))


def _path(*p):
    return os.path.join(HOME, *p)


# ------------------------------------------------------------- storage -----

def _id():
    return uuid.uuid4().hex[:10]


def _safe(i):
    if not re.fullmatch(r"[0-9a-f]{10}", i or ""):
        abort(404)
    return i


def _tour_dir(tid):
    return os.path.join(DATA, _safe(tid))


def _scene_dir(tid, sid):
    return os.path.join(_tour_dir(tid), "scenes", _safe(sid))


def _load(tid):
    path = os.path.join(_tour_dir(tid), "tour.json")
    if not os.path.exists(path):
        abort(404)
    with open(path, encoding="utf-8") as f:
        t = json.load(f)
    t.setdefault("theme", skin.validate({"preset": "clean"})[0])
    t.setdefault("plan", None)
    t.setdefault("dollhouse", None)
    t.setdefault("logo", None)
    t.setdefault("published", None)
    t.setdefault("jobs", {})
    for s in t["scenes"]:
        _scene_defaults(s)
    return t


def _scene_defaults(s):
    s.setdefault("mode", "photos")
    s.setdefault("info", [])
    s.setdefault("caption", "")
    s.setdefault("look", {"grade": dict(grading.DEFAULT, enabled=True), "autoBlurFaces": False,
                          "blur": [], "nadir": {"enabled": False, "size": 22, "bg": "#ffffff"}})
    s.setdefault("map", None)
    s.setdefault("quality", None)
    s.setdefault("ai", None)
    return s


def _save(tour):
    d = _tour_dir(tour["id"])
    os.makedirs(d, exist_ok=True)
    tour["updated"] = time.time()
    tmp = os.path.join(d, "tour.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(tour, f, indent=1)
    os.replace(tmp, os.path.join(d, "tour.json"))


def _scene(tour, sid):
    for s in tour["scenes"]:
        if s["id"] == sid:
            return s
    abort(404)


def _update_scene(tid, sid, **fields):
    with _lock:
        tour = _load(tid)
        for s in tour["scenes"]:
            if s["id"] == sid:
                for k, v in fields.items():
                    if isinstance(v, dict) and isinstance(s.get(k), dict) and k in ("pano",):
                        s[k].update(v)
                    else:
                        s[k] = v
        _save(tour)


def _set_tour_job(tid, key, **fields):
    with _lock:
        tour = _load(tid)
        if fields.get("done"):
            tour["jobs"].pop(key, None)
        else:
            tour["jobs"][key] = fields
        _save(tour)


def _settings():
    p = _path("settings.json")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return {"publish": {"target": "folder", "folder": _path("published")}}


def _err(msg, code=400):
    return jsonify({"error": msg}), code


# --------------------------------------------------------------- worker ----
# One room at a time: an 8K stitch can use several GB of memory.

def _worker():
    while True:
        fn, args = _queue.get()
        try:
            fn(*args)
        except Exception:  # pragma: no cover
            traceback.print_exc()
        finally:
            _queue.task_done()


threading.Thread(target=_worker, daemon=True).start()


def _enqueue(fn, *args):
    _queue.put((fn, args))


def _photos(tid, sid):
    d = os.path.join(_scene_dir(tid, sid), "photos")
    return sorted(os.path.join(d, p) for p in os.listdir(d)) if os.path.isdir(d) else []


def _quality(coverage, width, dropped, n_photos, overlap, ai_kind=None):
    """A simple, honest score for the editor, with the one tip that helps most."""
    tips = []
    score = 60 * min(1.0, coverage / 0.97) if ai_kind != "full" else 45
    score += 20 if width >= 8000 else 15 if width >= 6000 else 10 if width >= 4000 else 5
    score += 10 if not dropped else 0
    score += 10 if overlap else 0
    if ai_kind == "full":
        tips.append("This room was painted by AI from your photos. Buyers should see real photos: take a full set when you can.")
    elif coverage < 0.6:
        tips.append("Most of the room has no photo. Use Guided capture on your phone, or add 6 to 8 photos turning on one spot.")
    elif coverage < 0.95:
        tips.append("Some areas have no photo. Add a photo pointing up and one pointing down to close the ceiling and floor.")
    if dropped:
        tips.append(f"{len(dropped)} photo(s) didn't match and were left out. Retake them overlapping the next photo by a third.")
    if not overlap and n_photos >= 2 and ai_kind != "full":
        tips.append("Your photos don't overlap, so they were placed around you by guesswork.")
    if width < 4000:
        tips.append("For a sharper room, take a few more photos so each one overlaps the next by about a third.")
    score = int(round(max(0, min(100, score))))
    label = "Excellent" if score >= 90 else "Good" if score >= 75 else "Fair" if score >= 55 else "Needs work"
    return {"score": score, "label": label, "tips": tips[:3]}


def _run_scene(tid, sid, stage="all"):
    """stage: all (stitch, AI, finish), ai (AI then finish), post (finish only)."""
    try:
        tour = _load(tid)
        s = _scene(tour, sid)
    except Exception:
        return  # deleted while queued
    scene_dir = _scene_dir(tid, sid)
    out = os.path.join(scene_dir, "pano")
    os.makedirs(out, exist_ok=True)
    photos = _photos(tid, sid)

    def progress(pct, msg):
        _update_scene(tid, sid, status="working", progress=int(pct), message=msg)

    try:
        progress(1, "Starting")
        mode = s.get("mode", "photos")
        result = {}
        if stage == "all":
            if mode == "360":
                r = stitcher.import_equirect(photos[0], out)
                os.replace(os.path.join(out, "panorama.jpg"), os.path.join(out, "stitched.jpg"))
                result = dict(width=r.width, height=r.height, coverage=r.coverage, hfov=0, dropped=[],
                              overlap=True, yaw=0.0, lon0=0.0)
            elif mode == "ai" and (s.get("ai") or {}).get("kind") == "full":
                result = dict(width=0, height=0, coverage=0.0, hfov=0, dropped=[], overlap=True, yaw=0.0, lon0=0.0)
            else:
                kw = {}
                pri = os.path.join(scene_dir, "priors.json")
                if os.path.exists(pri):
                    with open(pri, encoding="utf-8") as f:
                        P = json.load(f)
                    kw = dict(priors=[np.array(r, np.float64) for r in P["rotations"]],
                              hfov_prior=P.get("hfov"), focals=P.get("focals"),
                              raw_orientation=bool(P.get("rawOrientation")))
                r = stitcher.stitch(photos, out, fill=s.get("fill", "room"), lens=s.get("lens", "auto"),
                                    progress=lambda p, m: progress(p * 0.7, m), **kw)
                os.replace(os.path.join(out, "panorama.jpg"), os.path.join(out, "stitched.jpg"))
                result = dict(width=r.width, height=r.height, coverage=r.coverage, hfov=r.hfov_deg,
                              dropped=list(r.dropped), overlap=bool(getattr(r, "overlap", True)),
                              yaw=r.center_yaw_deg, lon0=math.degrees(getattr(r, "lon0", 0.0) or 0.0),
                              solved=getattr(r, "solved_hfov", None))
                if kw and result.get("solved") and os.path.exists(pri):
                    with open(pri, encoding="utf-8") as f:
                        P = json.load(f)
                    if P.get("model"):
                        devices.record(P["model"], P.get("lens"), result["solved"])
        # ----- AI step (only for AI rooms)
        ai_info = s.get("ai")
        if mode == "ai" and stage in ("all", "ai"):
            kind = (ai_info or {}).get("kind", "gaps")
            if kind == "full":
                progress(10, "Asking the AI to paint the room from your photos")
                gen, backend, desc = ai.run_full(photos, HOME, progress=lambda p, m: progress(10 + p * 0.6, m))
                cv2.imencode(".jpg", gen, [cv2.IMWRITE_JPEG_QUALITY, 94])[1].tofile(os.path.join(out, "raw.jpg"))
                cover = np.zeros((gen.shape[0] // 4, gen.shape[1] // 4), np.uint8)
                cv2.imwrite(os.path.join(out, "coverage.png"), cover)
                result.update(width=gen.shape[1], height=gen.shape[0], coverage=0.0)
                ai_info = {"kind": "full", "backend": backend, "description": desc, "real": 0.0}
            else:
                pano = cv2.imdecode(np.fromfile(os.path.join(out, "stitched.jpg"), np.uint8), cv2.IMREAD_COLOR)
                cover = cv2.imread(os.path.join(out, "coverage.png"), cv2.IMREAD_GRAYSCALE)
                cover = cv2.resize(cover, (pano.shape[1], pano.shape[0]), interpolation=cv2.INTER_LINEAR)
                progress(72, "Filling only the gaps between your photos")
                filled, backend, desc = ai.run_gaps(pano, cover, photos, HOME,
                                                    progress=lambda p, m: progress(72 + p * 0.1, m))
                cv2.imencode(".jpg", filled, [cv2.IMWRITE_JPEG_QUALITY, 94])[1].tofile(os.path.join(out, "raw.jpg"))
                real = float((cover > 127).mean())
                ai_info = {"kind": "gaps", "backend": backend, "description": desc, "real": round(real, 4)}
        elif stage == "all":
            shutil.copyfile(os.path.join(out, "stitched.jpg"), os.path.join(out, "raw.jpg"))
        # ----- finishing: grade, privacy blur, nadir logo, tiles
        tour = _load(tid)
        s = _scene(tour, sid)
        look = json.loads(json.dumps(s["look"]))
        settings = {"grade": look.get("grade"), "blur": look.get("blur"), "autoBlurFaces": look.get("autoBlurFaces"),
                    "nadir": dict(look.get("nadir") or {}, logo=os.path.basename(tour.get("logo") or ""))}
        res = post.postprocess(out, settings, _path("models"), os.path.join(_tour_dir(tid), "brand"),
                               _path("luts"), progress=lambda m: progress(88, m))
        fields = dict(status="ready", progress=100, error="", ai=ai_info)
        if stage == "all":
            note = ""
            if mode not in ("360", "ai") and not result.get("overlap", True):
                note = ("Your photos don't share any part of the room, so they were placed evenly around you "
                        "in the order you chose them, and the gaps between them are left empty. To fill the gaps, "
                        "add photos taken in between, each overlapping the one before by about a third.")
            if result.get("dropped"):
                names = [os.path.basename(p)[4:] for p in photos]
                note = ("These photos did not overlap with the others and were left out: "
                        + ", ".join(names[i] for i in result["dropped"]))
            fields["message"] = note
            fields["pano"] = {"width": result["width"], "height": result["height"],
                              "coverage": round(result["coverage"], 4), "hfov": round(result.get("hfov") or 0, 1),
                              "lon0": round(result.get("lon0") or 0.0, 3), "version": int(time.time()),
                              "tiles": res["tiles"]}
            if not s.get("viewSet"):
                fields["initialView"] = {"yaw": round(result.get("yaw") or 0.0, 2), "pitch": 0, "fov": 75}
            fields["quality"] = _quality(result["coverage"], result["width"], result.get("dropped"), len(photos),
                                         result.get("overlap", True), (ai_info or {}).get("kind"))
        else:
            fields["message"] = ""
            p = dict(s.get("pano") or {})
            p.update(version=int(time.time()), tiles=res["tiles"])
            if ai_info and ai_info.get("kind") == "full":
                img_h, img_w = cv2.imread(os.path.join(out, "raw.jpg"), cv2.IMREAD_REDUCED_GRAYSCALE_8).shape[:2]
                p.update(width=img_w * 8, height=img_h * 8, coverage=0.0)
            fields["pano"] = p
            if stage == "ai":
                fields["quality"] = _quality(p.get("coverage", 0), p.get("width", 0), [], len(photos), True,
                                             (ai_info or {}).get("kind"))
        if res.get("faces") is not None:
            fields["faces"] = len(res["faces"])
        with _lock:
            tour = _load(tid)
            s = _scene(tour, sid)
            if "pano" in fields and stage != "all":
                s["pano"] = fields.pop("pano")
            s.update(fields)
            _save(tour)
        _after_scene_ready(tid, sid)
    except (stitcher.StitchError, ai.AIError, scan.ScanError) as e:
        _update_scene(tid, sid, status="error", progress=0, error=str(e), message="")
    except Exception as e:  # pragma: no cover
        traceback.print_exc()
        _update_scene(tid, sid, status="error", progress=0, message="",
                      error=f"Something went wrong while making this room ({type(e).__name__}: {e}).")


def _after_scene_ready(tid, sid):
    """Scanned rooms know where they are, so their links are placed for you."""
    with _lock:
        tour = _load(tid)
        s = _scene(tour, sid)
        if s.get("mode") != "scan" or not s.get("scanPos"):
            return
        floor_y = (tour.get("dollhouse") or {}).get("floorY")
        ready = [x for x in tour["scenes"] if x.get("mode") == "scan" and x.get("status") == "ready" and x.get("scanPos")]
        for a in ready:
            for b in ready:
                if a is b:
                    continue
                if math.dist(a["scanPos"], b["scanPos"]) > 9:
                    continue
                if any(h["target"] == b["id"] for h in a["hotspots"]):
                    continue
                yaw, pitch = scan.link_yaw_pitch(np.array(a["scanPos"]), np.array(b["scanPos"]),
                                                 a["pano"].get("lon0", 0.0), floor_y)
                a["hotspots"].append({"id": _id(), "yaw": yaw, "pitch": max(-60.0, pitch), "target": b["id"],
                                      "label": "", "auto": True})
        _save(tour)


# ------------------------------------------------------------------ pages --

@app.before_request
def _lan_guard():
    """The phone server (https, local network) only serves the capture page."""
    if request.environ.get("SERVER_PORT") == str(LAN_PORT):
        p = request.path
        if not (p.startswith("/capture/") or p.startswith("/api/capture/") or p in ("/static/capture.js", "/static/capture.css")):
            abort(404)


@app.get("/")
def index():
    return send_from_directory(STATIC, "index.html")


@app.get("/static/<path:p>")
def static_files(p):
    resp = send_from_directory(STATIC, p)
    resp.headers["Cache-Control"] = "no-cache"
    return resp


# ------------------------------------------------------------------ tours --

@app.get("/api/tours")
def list_tours():
    tours = []
    if os.path.isdir(DATA):
        for tid in os.listdir(DATA):
            p = os.path.join(DATA, tid, "tour.json")
            if os.path.exists(p):
                with open(p, encoding="utf-8") as f:
                    t = json.load(f)
                cover = next((s for s in t["scenes"] if s.get("status") == "ready"), None)
                tours.append({"id": t["id"], "name": t["name"], "updated": t.get("updated", 0),
                              "rooms": len(t["scenes"]), "published": (t.get("published") or {}).get("url"),
                              "cover": f"/media/{t['id']}/{cover['id']}/preview.jpg?v={cover['pano']['version']}" if cover else None})
    tours.sort(key=lambda t: -t["updated"])
    return jsonify(tours)


@app.post("/api/tours")
def create_tour():
    name = (request.json or {}).get("name", "").strip() or "My home"
    tour = {"id": _id(), "name": name[:80], "created": time.time(), "startScene": None, "scenes": [],
            "theme": skin.validate({"preset": "clean"})[0]}
    with _lock:
        _save(tour)
    return jsonify(_load(tour["id"]))


@app.get("/api/tours/<tid>")
def get_tour(tid):
    return jsonify(_load(tid))


@app.patch("/api/tours/<tid>")
def patch_tour(tid):
    body = request.json or {}
    notes = []
    with _lock:
        tour = _load(tid)
        if "name" in body:
            tour["name"] = str(body["name"]).strip()[:80] or tour["name"]
        if "startScene" in body:
            tour["startScene"] = body["startScene"]
        if "order" in body:
            order = {sid: i for i, sid in enumerate(body["order"])}
            tour["scenes"].sort(key=lambda s: order.get(s["id"], 1e9))
        if "theme" in body:
            tour["theme"], notes = skin.validate(body["theme"])
        if "description" in body:
            tour["description"] = str(body["description"])[:600]
        _save(tour)
    out = dict(tour)
    out["notes"] = notes
    return jsonify(out)


@app.delete("/api/tours/<tid>")
def delete_tour(tid):
    with _lock:
        _load(tid)
        shutil.rmtree(_tour_dir(tid), ignore_errors=True)
    return jsonify({"ok": True})


@app.post("/api/tours/<tid>/design")
def design_theme(tid):
    text = str((request.json or {}).get("text", "")).strip()[:500]
    if not text:
        return _err("Describe the look you want, for example \"navy and gold, logo top right\".")
    tour = _load(tid)
    theme, notes, how = skin.design(text, tour["theme"], ai.OLLAMA)
    return jsonify({"theme": theme, "notes": notes, "how": how})


@app.get("/api/presets")
def presets():
    return jsonify({k: skin.validate(dict(v, preset=k))[0] for k, v in skin.PRESETS.items()})


@app.post("/api/tours/<tid>/brand")
def upload_brand(tid):
    """Logo (shown in the player and used for the floor patch) or a floor plan image."""
    kind = request.form.get("kind", "logo")
    f = request.files.get("file")
    if not f or not f.filename:
        return _err("Choose a file.")
    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in (".png", ".jpg", ".jpeg", ".svg", ".webp"):
        return _err("Use a PNG, JPG or SVG file.")
    d = os.path.join(_tour_dir(tid), "brand")
    os.makedirs(d, exist_ok=True)
    with _lock:
        tour = _load(tid)
        name = f"{kind}{ext}"
        for old in os.listdir(d):
            if old.startswith(kind + "."):
                os.remove(os.path.join(d, old))
        f.save(os.path.join(d, name))
        if kind == "logo":
            if ext == ".svg":
                tour["logo"] = name  # shown in the player; the floor patch needs a bitmap
            else:
                tour["logo"] = name
        elif kind == "plan":
            w = h = None
            if ext != ".svg":
                im = cv2.imdecode(np.fromfile(os.path.join(d, name), np.uint8), cv2.IMREAD_COLOR)
                if im is None:
                    return _err("That image could not be read.")
                h, w = im.shape[:2]
            else:
                m = re.search(rb'viewBox="[\d.\s-]+?([\d.]+)\s+([\d.]+)"', open(os.path.join(d, name), "rb").read(4000))
                w, h = (float(m.group(1)), float(m.group(2))) if m else (1000, 1000)
            tour["plan"] = {"image": name, "width": w, "height": h, "source": "upload"}
        else:
            return _err("Unknown file kind.")
        _save(tour)
    return jsonify(tour)


@app.delete("/api/tours/<tid>/brand/<kind>")
def delete_brand(tid, kind):
    with _lock:
        tour = _load(tid)
        if kind == "logo":
            tour["logo"] = None
        elif kind == "plan":
            tour["plan"] = None
            for s in tour["scenes"]:
                s["map"] = None
        _save(tour)
    return jsonify(tour)


@app.get("/media/<tid>/brand/<name>")
def media_brand(tid, name):
    return send_from_directory(os.path.join(_tour_dir(tid), "brand"), secure_filename(name))


@app.get("/api/tours/<tid>/plan.svg")
def plan_svg(tid):
    """The floor plan with the room markers where you placed them."""
    tour = _load(tid)
    if not tour.get("plan"):
        abort(404)
    return send_from_directory(os.path.join(_tour_dir(tid), "brand"), tour["plan"]["image"])


# ----------------------------------------------------------------- scenes --

def _new_scene(tour, name, mode, **extra):
    sid = _id()
    s = {"id": sid, "name": (name or "").strip()[:60] or f"Room {len(tour['scenes']) + 1}", "mode": mode,
         "fill": "room", "lens": "auto", "photos": [], "status": "waiting", "progress": 0, "message": "Queued",
         "error": "", "pano": None, "initialView": {"yaw": 0, "pitch": 0, "fov": 75}, "hotspots": []}
    s.update(extra)
    _scene_defaults(s)
    tour["scenes"].append(s)
    if not tour.get("startScene"):
        tour["startScene"] = sid
    return s


@app.post("/api/tours/<tid>/scenes")
def add_scene(tid):
    mode = request.form.get("mode", "photos")
    if mode not in ("photos", "360", "ai"):
        return _err("Unknown way of making a room.")
    fill = request.form.get("fill", "room")
    if fill not in ("room", "blur", "plain"):
        fill = "room"
    lens = request.form.get("lens", "auto")
    ai_kind = request.form.get("ai", "gaps")
    if lens not in ("auto", "1x", "0.5x"):
        lens = "auto"
    files = [f for f in request.files.getlist("photos") if f and f.filename]
    if mode == "360":
        if len(files) != 1:
            return _err("Please choose one 360 photo.")
    elif mode == "ai" and ai_kind == "full":
        if len(files) < 1:
            return _err("Please add at least 1 photo of the room.")
    elif len(files) < 2:
        return _err("Please add at least 2 photos of the room.")
    for f in files:
        if os.path.splitext(f.filename)[1].lower() not in PHOTO_EXT:
            return _err(f"{f.filename} is not a photo we can use (use JPG, PNG or HEIC).")
    with _lock:
        tour = _load(tid)
        s = _new_scene(tour, request.form.get("name"), mode, fill=fill, lens=lens,
                       ai={"kind": ai_kind} if mode == "ai" else None)
        photos_dir = os.path.join(_scene_dir(tid, s["id"]), "photos")
        os.makedirs(photos_dir, exist_ok=True)
        for i, f in enumerate(files):
            fn = f"{i:03d}_" + (secure_filename(f.filename) or f"photo{i}.jpg")
            f.save(os.path.join(photos_dir, fn))
            s["photos"].append(fn)
        _save(tour)
    _enqueue(_run_scene, tid, s["id"], "all")
    return jsonify(s)


@app.patch("/api/tours/<tid>/scenes/<sid>")
def patch_scene(tid, sid):
    body = request.json or {}
    rerun = False
    with _lock:
        tour = _load(tid)
        s = _scene(tour, sid)
        if "name" in body:
            s["name"] = str(body["name"]).strip()[:60] or s["name"]
        if "caption" in body:
            s["caption"] = str(body["caption"]).strip()[:300]
        if "initialView" in body:
            v = body["initialView"]
            s["initialView"] = {"yaw": float(v["yaw"]), "pitch": float(v["pitch"]), "fov": float(v.get("fov", 75))}
            s["viewSet"] = True
        if "hotspots" in body:
            hs = []
            for h in body["hotspots"]:
                hs.append({"id": str(h.get("id") or _id())[:16], "yaw": float(h["yaw"]), "pitch": float(h["pitch"]),
                           "target": str(h.get("target") or ""), "label": str(h.get("label") or "")[:60],
                           "auto": bool(h.get("auto", False))})
            s["hotspots"] = hs
        if "info" in body:
            info = []
            for h in body["info"]:
                url = str(h.get("url") or "").strip()[:300]
                if url and not re.match(r"^https?://", url):
                    url = ""
                info.append({"id": str(h.get("id") or _id())[:16], "yaw": float(h["yaw"]), "pitch": float(h["pitch"]),
                             "title": str(h.get("title") or "")[:80], "text": str(h.get("text") or "")[:1000],
                             "url": url})
            s["info"] = info
        if "map" in body:
            m = body["map"]
            s["map"] = None if m is None else {"x": min(1, max(0, float(m["x"]))), "y": min(1, max(0, float(m["y"])))}
        if "look" in body:
            lk = body["look"]
            g = dict(s["look"]["grade"])
            for k in ("brightness", "warmth", "punch", "match"):
                if k in (lk.get("grade") or {}):
                    g[k] = float(np.clip(float(lk["grade"][k]), -2 if k == "brightness" else -1, 2 if k == "match" else 2 if k == "brightness" else 1))
            for k in ("auto", "enabled"):
                if k in (lk.get("grade") or {}):
                    g[k] = bool(lk["grade"][k])
            if "lut" in (lk.get("grade") or {}):
                g["lut"] = secure_filename(lk["grade"]["lut"] or "") or None
            s["look"]["grade"] = g
            if "autoBlurFaces" in lk:
                s["look"]["autoBlurFaces"] = bool(lk["autoBlurFaces"])
            if "blur" in lk:
                s["look"]["blur"] = [{"yaw": float(b["yaw"]), "pitch": float(b["pitch"]),
                                      "radius": float(min(30, max(0.5, float(b.get("radius", 4)))))} for b in lk["blur"]][:200]
            if "nadir" in lk:
                n = lk["nadir"]
                s["look"]["nadir"] = {"enabled": bool(n.get("enabled")), "size": float(min(40, max(8, float(n.get("size", 22))))),
                                      "bg": n.get("bg") if re.fullmatch(r"#[0-9a-fA-F]{6}", str(n.get("bg", ""))) else "#ffffff"}
            rerun = bool(body.get("apply", True)) and s.get("status") == "ready"
            if rerun:
                s.update(status="waiting", progress=0, message="Queued")
        _save(tour)
    if rerun:
        _enqueue(_run_scene, tid, sid, "post")
    return jsonify(s)


@app.post("/api/tours/<tid>/scenes/<sid>/links")
def add_link(tid, sid):
    """Add a link and, when the other room has none back, a return link
    placed where the way back most likely is."""
    body = request.json or {}
    target = str(body.get("target") or "")
    yaw, pitch = float(body["yaw"]), float(body["pitch"])
    with _lock:
        tour = _load(tid)
        a = _scene(tour, sid)
        b = _scene(tour, target)
        a["hotspots"].append({"id": _id(), "yaw": yaw, "pitch": pitch, "target": target, "label": "", "auto": False})
        if body.get("returnLink", True) and not any(h["target"] == sid for h in b["hotspots"]):
            if a.get("scanPos") and b.get("scanPos"):
                ry, rp = scan.link_yaw_pitch(np.array(b["scanPos"]), np.array(a["scanPos"]),
                                             (b.get("pano") or {}).get("lon0", 0.0),
                                             (tour.get("dollhouse") or {}).get("floorY"))
            elif a.get("mode") == "guided" and b.get("mode") == "guided":
                # guided rooms share compass north, so the way back is opposite
                la, lb = (a.get("pano") or {}).get("lon0", 0.0), (b.get("pano") or {}).get("lon0", 0.0)
                ry, rp = ((yaw + la + 180 - lb + 180) % 360) - 180, pitch
            else:
                ry, rp = ((yaw + 180 + 180) % 360) - 180, pitch
            b["hotspots"].append({"id": _id(), "yaw": round(ry, 2), "pitch": round(rp, 2), "target": sid,
                                  "label": "", "auto": True})
        _save(tour)
    return jsonify(tour)


@app.post("/api/tours/<tid>/scenes/<sid>/restitch")
def restitch(tid, sid):
    body = request.json or {}
    with _lock:
        tour = _load(tid)
        s = _scene(tour, sid)
        if body.get("fill") in ("room", "blur", "plain"):
            s["fill"] = body["fill"]
        if body.get("lens") in ("auto", "1x", "0.5x"):
            s["lens"] = body["lens"]
        s.update(status="waiting", progress=0, message="Queued", error="")
        _save(tour)
    _enqueue(_run_scene, tid, sid, "all")
    return jsonify(s)


@app.post("/api/tours/<tid>/scenes/<sid>/ai")
def scene_ai(tid, sid):
    """Turn AI on (gaps/full) or off for an existing room."""
    kind = (request.json or {}).get("kind", "gaps")
    with _lock:
        tour = _load(tid)
        s = _scene(tour, sid)
        if s.get("mode") in ("360",):
            return _err("A 360 photo has no gaps to fill.")
        stitched = os.path.join(_scene_dir(tid, sid), "pano", "stitched.jpg")
        if kind == "off":
            if s.get("mode") == "ai":
                s["mode"] = s.get("baseMode", "photos")
            s["ai"] = None
            stage = "all"
        elif kind in ("gaps", "full"):
            if s.get("mode") != "ai":
                s["baseMode"] = s.get("mode")
            s["mode"] = "ai"
            s["ai"] = {"kind": kind}
            stage = "ai" if kind == "full" or os.path.exists(stitched) else "all"
        else:
            return _err("Unknown AI option.")
        s.update(status="waiting", progress=0, message="Queued", error="")
        _save(tour)
    if kind == "off" and os.path.exists(stitched):
        shutil.copyfile(stitched, os.path.join(_scene_dir(tid, sid), "pano", "raw.jpg"))
        stage = "post"
    _enqueue(_run_scene, tid, sid, stage)
    return jsonify(s)


@app.delete("/api/tours/<tid>/scenes/<sid>")
def delete_scene(tid, sid):
    with _lock:
        tour = _load(tid)
        _scene(tour, sid)
        tour["scenes"] = [s for s in tour["scenes"] if s["id"] != sid]
        for s in tour["scenes"]:
            s["hotspots"] = [h for h in s["hotspots"] if h["target"] != sid]
        if tour.get("startScene") == sid:
            tour["startScene"] = tour["scenes"][0]["id"] if tour["scenes"] else None
        _save(tour)
    shutil.rmtree(_scene_dir(tid, sid), ignore_errors=True)
    return jsonify({"ok": True})


PANO_FILES = {"panorama.jpg", "preview.jpg", "coverage.png", "fallback.jpg", "stitched.jpg"}


@app.get("/media/<tid>/<sid>/<name>")
def media(tid, sid, name):
    if name not in PANO_FILES:
        abort(404)
    return send_from_directory(os.path.join(_scene_dir(tid, sid), "pano"), name)


@app.get("/media/<tid>/<sid>/tiles/<name>")
def media_tile(tid, sid, name):
    return send_from_directory(os.path.join(_scene_dir(tid, sid), "pano", "tiles"), secure_filename(name))


@app.get("/media/<tid>/<sid>/photos/<name>")
def media_photo(tid, sid, name):
    return send_from_directory(os.path.join(_scene_dir(tid, sid), "photos"), secure_filename(name))


@app.post("/api/tours/<tid>/match")
def match_rooms(tid):
    """Even out brightness from room to room, then refinish every room."""
    tour = _load(tid)
    ready = [s for s in tour["scenes"] if s.get("status") == "ready"]
    if len(ready) < 2:
        return _err("Make at least two rooms first.")
    stats = []
    for s in ready:
        raw = os.path.join(_scene_dir(tid, s["id"]), "pano", "raw.jpg")
        img = cv2.imread(raw, cv2.IMREAD_REDUCED_COLOR_4)
        stats.append(grading.analyse(img))
    gains = grading.match_gains(stats)
    with _lock:
        tour = _load(tid)
        for s, g in zip(ready, gains):
            sc = _scene(tour, s["id"])
            sc["look"]["grade"]["match"] = round(g, 3)
            sc.update(status="waiting", progress=0, message="Queued")
        _save(tour)
    for s in ready:
        _enqueue(_run_scene, tid, s["id"], "post")
    return jsonify({"gains": gains})


@app.get("/api/spell")
def spell():
    """Words in captions and info text that look misspelled."""
    text = request.args.get("text", "")[:3000]
    try:
        from spellchecker import SpellChecker
    except Exception:
        return jsonify({"words": []})
    sc = _spell()
    words = re.findall(r"[A-Za-z][a-z']{2,}", text)
    bad = []
    for w in sc.unknown([w.lower() for w in words if not w[0].isupper() or w.lower() == w]):
        bad.append({"word": w, "suggest": (sc.correction(w) or "")})
    return jsonify({"words": bad[:20]})


_spell_cache = {}


def _spell():
    if "sc" not in _spell_cache:
        from spellchecker import SpellChecker
        sc = SpellChecker()
        sc.word_frequency.load_words(["ensuite", "en-suite", "lounge", "foyer", "patio", "kitchenette", "walkway",
                                      "marla", "kanal", "sqft", "wifi", "lobby", "atrium", "duplex", "penthouse"])
        _spell_cache["sc"] = sc
    return _spell_cache["sc"]


# ---------------------------------------------------------------- guided ---

def _captures():
    p = _path("captures.json")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return {}


def _save_captures(c):
    os.makedirs(HOME, exist_ok=True)
    tmp = _path("captures.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(c, f)
    os.replace(tmp, _path("captures.json"))


def _cap(token):
    if not re.fullmatch(r"[0-9a-f]{24}", token or ""):
        abort(404)
    c = _captures().get(token)
    if not c or c["expires"] < time.time():
        abort(404)
    return c


def _cap_dir(token):
    return _path("captures", token)


def _qr_svg(text):
    try:
        import qrcode
        import qrcode.image.svg
    except Exception:
        return None
    img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=10, border=2)
    buf = io.BytesIO()
    img.save(buf)
    return buf.getvalue().decode()


@app.post("/api/tours/<tid>/capture")
def new_capture(tid):
    tour = _load(tid)
    name = str((request.json or {}).get("name") or "").strip()[:60]
    with _lock:
        caps = {k: v for k, v in _captures().items() if v["expires"] > time.time()}
        token = capture.new_token()
        caps[token] = {"tid": tid, "room": name, "created": time.time(), "expires": time.time() + 6 * 3600, "shots": {}}
        _save_captures(caps)
    os.makedirs(_cap_dir(token), exist_ok=True)
    url = f"https://{capture.lan_ip()}:{LAN_PORT}/capture/{token}"
    return jsonify({"token": token, "url": url, "qr": _qr_svg(url), "tour": tour["name"]})


@app.get("/api/tours/<tid>/capture/<token>")
def capture_status(tid, token):
    c = _cap(token)
    return jsonify({"shots": len(c["shots"]), "finished": c.get("scene")})


@app.get("/capture/<token>")
def capture_page(token):
    _cap(token)
    return send_from_directory(STATIC, "capture.html")


@app.get("/api/capture/<token>/info")
def capture_info(token):
    c = _cap(token)
    tour = _load(c["tid"])
    return jsonify({"tour": tour["name"], "room": c.get("room", "")})


@app.get("/api/capture/<token>/plan")
def capture_plan(token):
    _cap(token)
    lens = request.args.get("lens", "ultrawide")
    lens = lens if lens in capture.LENSES else "ultrawide"
    model = request.args.get("model", "unknown")[:80]
    L = capture.LENSES[lens]
    h, v = L["short"], L["long"]  # phone held upright
    known = devices.lookup(model, lens)
    if known:
        h = known["h_fov"]
        v = math.degrees(2 * math.atan(math.tan(math.radians(h / 2)) * L["long"] / L["short"]
                                       * math.tan(math.radians(L["short"] / 2)) / math.tan(math.radians(L["short"] / 2))))
        v = math.degrees(2 * math.atan(math.tan(math.radians(h / 2)) * math.tan(math.radians(L["long"] / 2))
                                       / math.tan(math.radians(L["short"] / 2))))
    plan = capture.plan_shots(h, v)
    plan["pivotTolerance"] = round(capture.pivot_tolerance(), 4)
    plan["measured"] = bool(known)
    return jsonify({"plan": plan})


@app.post("/api/capture/<token>/shot")
def capture_shot(token):
    _cap(token)
    f = request.files.get("photo")
    try:
        idx = int(request.form.get("index", "-1"))
        R = json.loads(request.form.get("rotation") or "null")
        R = np.array(R, np.float64)
        assert R.shape == (3, 3) and np.isfinite(R).all()
    except Exception:
        return _err("Bad shot data.")
    if not f or idx < 0 or idx > 999:
        return _err("No photo.")
    d = _cap_dir(token)
    os.makedirs(d, exist_ok=True)
    f.save(os.path.join(d, f"shot_{idx:03d}.jpg"))
    meta = {"rotation": R.tolist()}
    for k in ("target", "position", "pivot"):
        try:
            meta[k] = json.loads(request.form.get(k) or "null")
        except Exception:
            meta[k] = None
    meta["mode"] = request.form.get("mode", "sensors")
    with _lock:
        caps = _captures()
        caps[token]["shots"][str(idx)] = meta
        _save_captures(caps)
    return jsonify({"ok": True, "count": len(caps[token]["shots"])})


@app.delete("/api/capture/<token>/shot/<int:idx>")
def capture_unshot(token, idx):
    with _lock:
        caps = _captures()
        _cap(token)
        caps[token]["shots"].pop(str(idx), None)
        _save_captures(caps)
    p = os.path.join(_cap_dir(token), f"shot_{idx:03d}.jpg")
    if os.path.exists(p):
        os.remove(p)
    return jsonify({"ok": True})


def _capture_inputs(token):
    c = _cap(token)
    keys = sorted(c["shots"], key=int)
    paths = [os.path.join(_cap_dir(token), f"shot_{int(k):03d}.jpg") for k in keys]
    keep = [(p, c["shots"][k]) for p, k in zip(paths, keys) if os.path.exists(p)]
    return c, [p for p, _ in keep], [m["rotation"] for _, m in keep]


@app.post("/api/capture/<token>/preview")
def capture_preview(token):
    body = request.json or {}
    c, paths, rots = _capture_inputs(token)
    if len(paths) < 2:
        return _err("Take at least 2 photos first.")
    out = os.path.join(_cap_dir(token), "preview")
    try:
        r = stitcher.stitch(paths, out, fill="plain", max_width=2048,
                            priors=[np.array(x) for x in rots], hfov_prior=float(body.get("hfov") or 56.8))
    except stitcher.StitchError as e:
        return _err(str(e))
    return jsonify({"preview": f"/api/capture/{token}/preview.jpg?v={int(time.time())}", "coverage": r.coverage})


@app.get("/api/capture/<token>/preview.jpg")
def capture_preview_img(token):
    _cap(token)
    return send_from_directory(os.path.join(_cap_dir(token), "preview"), "panorama.jpg")


@app.post("/api/capture/<token>/finish")
def capture_finish(token):
    body = request.json or {}
    c, paths, rots = _capture_inputs(token)
    if len(paths) < 2:
        return _err("Take at least 2 photos first.")
    tid = c["tid"]
    with _lock:
        tour = _load(tid)
        s = _new_scene(tour, body.get("name") or c.get("room"), "guided")
        sd = _scene_dir(tid, s["id"])
        os.makedirs(os.path.join(sd, "photos"), exist_ok=True)
        for i, p in enumerate(paths):
            fn = f"{i:03d}_{os.path.basename(p)}"
            shutil.copyfile(p, os.path.join(sd, "photos", fn))
            s["photos"].append(fn)
        with open(os.path.join(sd, "priors.json"), "w", encoding="utf-8") as f:
            json.dump({"rotations": rots, "hfov": float(body.get("hfov") or 56.8),
                       "lens": body.get("lens"), "model": str(body.get("model") or "")[:80],
                       "captureMode": body.get("mode")}, f)
        _save(tour)
        caps = _captures()
        caps[token]["scene"] = s["id"]
        caps[token]["shots"] = {}
        _save_captures(caps)
    for p in paths:
        try:
            os.remove(p)
        except OSError:
            pass
    _enqueue(_run_scene, tid, s["id"], "all")
    return jsonify({"ok": True, "scene": s["id"]})


# ------------------------------------------------------------------ scan ---

@app.post("/api/tours/<tid>/scan")
def import_scan(tid):
    f = request.files.get("file")
    if not f or not f.filename.lower().endswith(".zip"):
        return _err("Choose the .zip you shared from the 3D Model Anything app.")
    _load(tid)
    d = os.path.join(_tour_dir(tid), "scan")
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d)
    zpath = os.path.join(d, "upload.zip")
    f.save(zpath)
    _set_tour_job(tid, "scan", status="working", message="Opening the scan")
    _enqueue(_run_scan, tid, zpath)
    return jsonify({"ok": True})


def _run_scan(tid, zpath):
    d = os.path.dirname(zpath)
    try:
        sessions = scan.unpack(zpath, os.path.join(d, "files"))
        os.remove(zpath)
        layouts, photos, meshes = [], [], []
        for sess in sessions:
            layouts += scan.room_layouts(sess)
            photos += scan.load_photos(sess)
            md = os.path.join(sess, "mesh")
            if os.path.isdir(md):
                for fn in sorted(os.listdir(md)):
                    if fn.endswith(".ply"):
                        col = os.path.join(md, fn[:-4] + "-colors.bin")
                        meshes.append((os.path.join(md, fn), col if os.path.exists(col) else None))
        _set_tour_job(tid, "scan", status="working", message="Finding the 360 spots")
        groups = scan.pano_points(photos)
        floor_ys = [L["floorY"] for L in layouts if L.get("floorY") is not None]
        floor_y = float(np.median(floor_ys)) if floor_ys else None
        brand = os.path.join(_tour_dir(tid), "brand")
        os.makedirs(brand, exist_ok=True)
        plan = None
        svg, bounds = scan.floorplan_svg(layouts, [[g["centre"][0], g["centre"][2]] for g in groups])
        if svg:
            with open(os.path.join(brand, "plan.svg"), "w", encoding="utf-8") as fh:
                fh.write(svg)
            plan = {"image": "plan.svg", "width": bounds["width"], "height": bounds["height"], "source": "scan",
                    "bounds": bounds, "area": round(sum(L["area"] or 0 for L in layouts), 2)}
        doll = None
        if meshes:
            _set_tour_job(tid, "scan", status="working", message="Preparing the dollhouse")
            # one web mesh per scanned room; the player loads them all
            parts = []
            for i, (ply, col) in enumerate(meshes):
                info = scan.mesh_for_web(ply, os.path.join(brand, f"dollhouse-{i}.bin"), col)
                parts.append(dict(info, file=f"dollhouse-{i}.bin"))
            lo = np.min([p["bounds"][0] for p in parts], axis=0).tolist()
            hi = np.max([p["bounds"][1] for p in parts], axis=0).tolist()
            doll = {"parts": parts, "bounds": [lo, hi], "floorY": floor_y}
        with _lock:
            tour = _load(tid)
            if plan:
                tour["plan"] = plan
            if doll:
                tour["dollhouse"] = doll
            new = []
            for gi, g in enumerate(groups):
                s = _new_scene(tour, f"Spot {gi + 1}", "scan", fill="room", lens="auto")
                sd = _scene_dir(tid, s["id"])
                os.makedirs(os.path.join(sd, "photos"), exist_ok=True)
                rots, focals = [], []
                for k, j in enumerate(g["members"]):
                    p = photos[j]
                    fn = f"{k:03d}_{os.path.basename(p['file'])}"
                    shutil.copyfile(p["file"], os.path.join(sd, "photos", fn))
                    s["photos"].append(fn)
                    rots.append(scan.stitch_rotation(p["R_xr"]).tolist())
                    focals.append(float(p["K"][0, 0]))
                with open(os.path.join(sd, "priors.json"), "w", encoding="utf-8") as fh:
                    json.dump({"rotations": rots, "focals": focals, "rawOrientation": True,
                               "hfov": math.degrees(2 * math.atan(photos[g["members"][0]]["w"] / 2 / focals[0]))}, fh)
                s["scanPos"] = [float(x) for x in g["centre"]]
                if plan and plan.get("bounds"):
                    b = plan["bounds"]
                    s["map"] = {"x": (g["centre"][0] - b["minx"]) / (b["maxx"] - b["minx"]),
                                "y": (g["centre"][2] - b["minz"]) / (b["maxz"] - b["minz"])}
                new.append(s["id"])
            tour["scanSummary"] = {"rooms": len(layouts), "photos": len(photos), "spots": len(groups),
                                   "area": plan.get("area") if plan else None}
            _save(tour)
        for sid in new:
            _enqueue(_run_scene, tid, sid, "all")
        msg = "" if groups else ("The scan has no spot with enough photos for a 360 room. The floor plan and "
                                 "dollhouse were added. Take 8 or more photos turning on one spot to add a room.")
        _set_tour_job(tid, "scan", status="ready", message=msg)
    except scan.ScanError as e:
        _set_tour_job(tid, "scan", status="error", message=str(e))
    except Exception as e:  # pragma: no cover
        traceback.print_exc()
        _set_tour_job(tid, "scan", status="error", message=f"The scan could not be read ({type(e).__name__}: {e}).")


@app.delete("/api/tours/<tid>/jobs/<key>")
def clear_job(tid, key):
    _set_tour_job(tid, key, done=True)
    return jsonify({"ok": True})


# -------------------------------------------------------------------- AI ---

@app.get("/api/ai/status")
def ai_status():
    st = ai.status(HOME)
    return jsonify(st)


@app.post("/api/ai/workflow/<kind>")
def ai_workflow(kind):
    if kind not in ("gaps", "full"):
        abort(404)
    f = request.files.get("file")
    try:
        wf = json.load(f)
        assert isinstance(wf, dict) and all(isinstance(v, dict) and "class_type" in v for v in wf.values())
    except Exception:
        return _err("That isn't a ComfyUI workflow in API format. In ComfyUI use Workflow → Export (API).")
    os.makedirs(_path("ai"), exist_ok=True)
    with open(_path("ai", f"workflow_{kind}.json"), "w", encoding="utf-8") as fh:
        json.dump(wf, fh)
    return jsonify(ai.status(HOME))


@app.post("/api/ai/lama")
def ai_install_lama():
    """Download the small CPU gap-filling model (about 200 MB, Apache 2.0)."""
    def job():
        import urllib.request
        os.makedirs(_path("models"), exist_ok=True)
        dst = _path("models", "lama_fp32.onnx")
        tmp = dst + ".part"
        _lama_state.update(status="working", message="Downloading")
        try:
            with urllib.request.urlopen(ai.LAMA_URL, timeout=60) as r, open(tmp, "wb") as fh:
                total = int(r.headers.get("Content-Length") or 0)
                done = 0
                while True:
                    b = r.read(1 << 20)
                    if not b:
                        break
                    fh.write(b)
                    done += len(b)
                    if total:
                        _lama_state["message"] = f"Downloading {done * 100 // total}%"
            os.replace(tmp, dst)
            _lama_state.update(status="ready", message="Installed")
        except Exception as e:
            _lama_state.update(status="error", message=f"Download failed: {e}")
    if _lama_state.get("status") != "working":
        threading.Thread(target=job, daemon=True).start()
    return jsonify(_lama_state)


_lama_state = {"status": "idle", "message": ""}


@app.get("/api/ai/lama")
def ai_lama_state():
    return jsonify(_lama_state)


# ------------------------------------------------------------------ LUTs ---

@app.get("/api/luts")
def list_luts():
    d = _path("luts")
    return jsonify(sorted(f for f in os.listdir(d) if f.lower().endswith(".cube")) if os.path.isdir(d) else [])


@app.post("/api/luts")
def upload_lut():
    f = request.files.get("file")
    if not f or not f.filename.lower().endswith(".cube"):
        return _err("Choose a .cube colour file.")
    os.makedirs(_path("luts"), exist_ok=True)
    name = secure_filename(f.filename)
    p = _path("luts", name)
    f.save(p)
    try:
        grading.load_cube(p)
    except Exception:
        os.remove(p)
        return _err("That .cube file could not be read.")
    return list_luts()


# -------------------------------------------------------------- settings ---

@app.get("/api/settings")
def get_settings():
    s = json.loads(json.dumps(_settings()))
    r2 = (s.get("publish") or {}).get("r2") or {}
    if r2.get("secret"):
        r2["secret"] = "••••••••"
    vc = (s.get("publish") or {}).get("vercel") or {}
    if vc.get("token"):
        vc["token"] = "••••••••"
    s["lanUrl"] = f"https://{capture.lan_ip()}:{LAN_PORT}"
    return jsonify(s)


@app.put("/api/settings")
def put_settings():
    body = request.json or {}
    s = _settings()
    pub = body.get("publish") or {}
    cur = s.setdefault("publish", {})
    if pub.get("target") in ("folder", "r2", "vercel"):
        cur["target"] = pub["target"]
    if isinstance(pub.get("folder"), str) and pub["folder"].strip():
        cur["folder"] = pub["folder"].strip()
    if isinstance(pub.get("r2"), dict):
        r2 = cur.setdefault("r2", {})
        for k in ("account", "key", "bucket", "publicBase"):
            if k in pub["r2"]:
                r2[k] = str(pub["r2"][k]).strip()
        if pub["r2"].get("secret") and "•" not in pub["r2"]["secret"]:
            r2["secret"] = str(pub["r2"]["secret"]).strip()
    if isinstance(pub.get("vercel"), dict):
        vc = cur.setdefault("vercel", {})
        if "team" in pub["vercel"]:
            vc["team"] = str(pub["vercel"]["team"]).strip()
        if pub["vercel"].get("token") and "•" not in pub["vercel"]["token"]:
            vc["token"] = str(pub["vercel"]["token"]).strip()
    os.makedirs(HOME, exist_ok=True)
    with open(_path("settings.json"), "w", encoding="utf-8") as f:
        json.dump(s, f, indent=1)
    return get_settings()


# ------------------------------------------------------------ the player ---

PLAYER_ASSETS = {"player.js", "player.css", "vendor/et-vendor.js", "vendor/et-vendor.css", "vendor/LICENSES.txt"}


def _public_tour(tour):
    ready = [s for s in tour["scenes"] if s.get("status") == "ready" and (s.get("pano") or {}).get("tiles")]
    ids = {s["id"] for s in ready}
    scenes = []
    for s in ready:
        tiles = s["pano"]["tiles"]
        a = s.get("ai") or {}
        scenes.append({
            "id": s["id"], "name": s["name"], "caption": s.get("caption", ""),
            "initialView": s["initialView"],
            "links": [{"id": h["id"], "target": h["target"], "yaw": h["yaw"], "pitch": h["pitch"], "label": h.get("label", "")}
                      for h in s["hotspots"] if h["target"] in ids],
            "info": s.get("info", []),
            "tiles": {"levels": tiles["levels"], "base": tiles["base"], "path": f"rooms/{s['id']}/tiles/"},
            "preview": f"rooms/{s['id']}/preview.jpg", "fallback": f"rooms/{s['id']}/fallback.jpg",
            "map": s.get("map"), "pos": s.get("scanPos"),
            "ai": {"kind": a.get("kind"), "real": a.get("real")} if a.get("kind") else None,
            "coverage": s["pano"].get("coverage"), "lon0": s["pano"].get("lon0", 0.0),
        })
    start = tour.get("startScene") if tour.get("startScene") in ids else (scenes[0]["id"] if scenes else None)
    plan = None
    if tour.get("plan"):
        plan = {"image": "brand/" + tour["plan"]["image"], "width": tour["plan"]["width"], "height": tour["plan"]["height"]}
    doll = None
    if tour.get("dollhouse"):
        doll = {"parts": [{"file": "brand/" + p["file"]} for p in tour["dollhouse"]["parts"]],
                "bounds": tour["dollhouse"]["bounds"], "floorY": tour["dollhouse"].get("floorY")}
    theme = dict(tour["theme"], fontStack=skin.FONTS.get(tour["theme"].get("font"), skin.FONTS["system"]))
    return {"name": tour["name"], "description": tour.get("description", ""), "theme": theme,
            "logo": ("brand/" + tour["logo"]) if tour.get("logo") else None,
            "startScene": start, "scenes": scenes, "plan": plan, "dollhouse": doll,
            "generator": "Easy Tour"}


def _player_html(title):
    with open(os.path.join(STATIC, "player.html"), encoding="utf-8") as f:
        return f.read().replace("{{TITLE}}", _html_escape(title))


@app.get("/play/<tid>/")
def play_index(tid):
    tour = _load(tid)
    return Response(_player_html(tour["name"]), mimetype="text/html")


@app.get("/play/<tid>/tour.json")
def play_tour(tid):
    resp = jsonify(_public_tour(_load(tid)))
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/play/<tid>/current.json")
def play_current(tid):
    abort(404)


@app.get("/play/<tid>/rooms/<sid>/<path:p>")
def play_room(tid, sid, p):
    d = os.path.join(_scene_dir(tid, sid), "pano")
    if p.startswith("tiles/"):
        return send_from_directory(os.path.join(d, "tiles"), secure_filename(p[6:]))
    if p not in ("preview.jpg", "fallback.jpg"):
        abort(404)
    return send_from_directory(d, p)


@app.get("/play/<tid>/brand/<name>")
def play_brand(tid, name):
    return send_from_directory(os.path.join(_tour_dir(tid), "brand"), secure_filename(name))


@app.get("/play/<tid>/<path:p>")
def play_asset(tid, p):
    if p not in PLAYER_ASSETS:
        abort(404)
    resp = send_from_directory(STATIC, p)
    resp.headers["Cache-Control"] = "no-cache"
    return resp


def _build_site(tid, dest, embed=False):
    """Write the tour as a static site: index.html, tour.json, rooms/, brand/,
    player files. embed=True also writes tour-data.js so index.html works when
    opened straight from the disk."""
    tour = _load(tid)
    pub = _public_tour(tour)
    if not pub["scenes"]:
        raise ValueError("Make at least one room first.")
    os.makedirs(dest, exist_ok=True)
    for a in PLAYER_ASSETS:
        os.makedirs(os.path.dirname(os.path.join(dest, a)), exist_ok=True)
        shutil.copyfile(os.path.join(STATIC, a), os.path.join(dest, a))
    for s in pub["scenes"]:
        src = os.path.join(_scene_dir(tid, s["id"]), "pano")
        rd = os.path.join(dest, "rooms", s["id"])
        shutil.copytree(os.path.join(src, "tiles"), os.path.join(rd, "tiles"), dirs_exist_ok=True)
        for fn in ("preview.jpg", "fallback.jpg"):
            shutil.copyfile(os.path.join(src, fn), os.path.join(rd, fn))
    bd = os.path.join(_tour_dir(tid), "brand")
    if os.path.isdir(bd):
        shutil.copytree(bd, os.path.join(dest, "brand"), dirs_exist_ok=True)
    with open(os.path.join(dest, "tour.json"), "w", encoding="utf-8") as f:
        json.dump(pub, f)
    with open(os.path.join(dest, "index.html"), "w", encoding="utf-8") as f:
        f.write(_player_html(tour["name"]))
    if embed:
        def data_uri(path, mime):
            with open(path, "rb") as fh:
                return f"data:{mime};base64," + base64.b64encode(fh.read()).decode()
        emb = json.loads(json.dumps(pub))
        for s in emb["scenes"]:
            s["equirect"] = data_uri(os.path.join(dest, s["fallback"]), "image/jpeg")
            s["preview"] = data_uri(os.path.join(dest, s["preview"]), "image/jpeg")
        if emb.get("plan"):
            ext = os.path.splitext(emb["plan"]["image"])[1].lower()
            mime = {".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp"}.get(ext, "image/jpeg")
            emb["plan"]["image"] = data_uri(os.path.join(dest, emb["plan"]["image"]), mime)
        if emb.get("logo"):
            ext = os.path.splitext(emb["logo"])[1].lower()
            mime = {".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp"}.get(ext, "image/jpeg")
            emb["logo"] = data_uri(os.path.join(dest, emb["logo"]), mime)
        if emb.get("dollhouse"):
            total = sum(os.path.getsize(os.path.join(dest, p["file"])) for p in emb["dollhouse"]["parts"])
            if total < 40 * 1024 * 1024:
                for p in emb["dollhouse"]["parts"]:
                    p["file"] = data_uri(os.path.join(dest, p["file"]), "application/octet-stream")
        with open(os.path.join(dest, "tour-data.js"), "w", encoding="utf-8") as f:
            f.write("window.EASYTOUR_TOUR = " + json.dumps(emb) + ";\n")
    return pub


@app.get("/api/tours/<tid>/export")
def export(tid):
    tour = _load(tid)
    folder = re.sub(r"[^A-Za-z0-9 _-]", "", tour["name"]).strip() or "tour"
    with tempfile.TemporaryDirectory() as tmp:
        site = os.path.join(tmp, folder)
        try:
            _build_site(tid, site, embed=True)
        except ValueError as e:
            return _err(str(e))
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
            for d, _, fs in os.walk(site):
                for fn in fs:
                    p = os.path.join(d, fn)
                    z.write(p, os.path.relpath(p, tmp).replace(os.sep, "/"),
                            compress_type=zipfile.ZIP_STORED if fn.endswith(".jpg") else zipfile.ZIP_DEFLATED)
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", as_attachment=True, download_name=f"{folder}.zip")


@app.post("/api/tours/<tid>/publish")
def publish_tour(tid):
    tour = _load(tid)
    if not any(s.get("status") == "ready" for s in tour["scenes"]):
        return _err("Make at least one room first.")
    cfg = _settings().get("publish") or {}
    if cfg.get("target") == "r2":
        r2 = cfg.get("r2") or {}
        if not all(r2.get(k) for k in ("account", "key", "secret", "bucket", "publicBase")):
            return _err("Fill in your Cloudflare R2 details in Settings first.")
    if cfg.get("target") == "vercel" and not (cfg.get("vercel") or {}).get("token"):
        return _err("Paste your Vercel token in Settings first.")
    slug = (tour.get("published") or {}).get("slug") or publishing.slugify(tour["name"]) + "-" + tid[:4]
    _set_tour_job(tid, "publish", status="working", message="Preparing")
    threading.Thread(target=_run_publish, args=(tid, slug, cfg), daemon=True).start()
    return jsonify({"ok": True, "slug": slug})


def _run_publish(tid, slug, cfg):
    try:
        if cfg.get("target") == "vercel":
            vc = cfg["vercel"]
            prog = lambda p, m: _set_tour_job(tid, "publish", status="working", message=m)
            with tempfile.TemporaryDirectory() as tmp:
                _build_site(tid, tmp, embed=False)
                res = publishing.VercelTarget(vc["token"], vc.get("team", "")).deploy(
                    tmp, publishing.vercel_project_name(slug), progress=prog)
            with _lock:
                tour = _load(tid)
                n = int((tour.get("published") or {}).get("version") or 0) + 1
                tour["published"] = {"slug": slug, "url": res["url"], "version": n, "at": time.time(), "target": "vercel"}
                _save(tour)
            _set_tour_job(tid, "publish", status="ready", message=f"Live at {res['url']}")
            return
        if cfg.get("target") == "r2":
            r2 = cfg["r2"]
            target = publishing.R2Target(r2["account"], r2["key"], r2["secret"], r2["bucket"], r2["publicBase"])
        else:
            target = publishing.FolderTarget(cfg.get("folder") or _path("published"))
        with tempfile.TemporaryDirectory() as tmp:
            _build_site(tid, tmp, embed=False)
            res = publishing.publish(tmp, slug, target,
                                     progress=lambda p, m: _set_tour_job(tid, "publish", status="working", message=m))
        with _lock:
            tour = _load(tid)
            tour["published"] = {"slug": slug, "url": res["url"], "version": res["version"], "at": time.time(),
                                 "target": cfg.get("target", "folder")}
            _save(tour)
        _set_tour_job(tid, "publish", status="ready", message=f"Published version {res['version']}")
    except Exception as e:
        traceback.print_exc()
        _set_tour_job(tid, "publish", status="error", message=f"Publishing failed: {e}")


def _html_escape(s):
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
             .replace('"', "&quot;").replace("'", "&#39;"))


# ------------------------------------------------------------------ start --

def _resume():
    """Rooms that were half-made when the app closed are made again."""
    if not os.path.isdir(DATA):
        return
    for tid in os.listdir(DATA):
        if not os.path.exists(os.path.join(DATA, tid, "tour.json")):
            continue
        try:
            tour = _load(tid)
        except Exception:
            continue
        for s in tour["scenes"]:
            if s.get("status") in ("waiting", "working"):
                stage = "post" if (s.get("pano") or {}).get("tiles") else "all"
                _enqueue(_run_scene, tid, s["id"], stage)
        if tour.get("jobs"):
            tour["jobs"] = {}
            _save(tour)


def _start_lan_server():
    """https on the local network for the phone (motion sensors and the camera
    need a secure page). Uses a certificate made on this computer."""
    from werkzeug.serving import make_server, make_ssl_devcert
    cert_dir = _path("cert")
    os.makedirs(cert_dir, exist_ok=True)
    base = os.path.join(cert_dir, "easytour")
    if not os.path.exists(base + ".crt"):
        try:
            make_ssl_devcert(base, host="easytour.local")
        except Exception as e:
            print(f"  Phone capture is off: could not make a certificate ({e}).")
            return
    try:
        srv = make_server("0.0.0.0", LAN_PORT, app, threaded=True, ssl_context=(base + ".crt", base + ".key"))
    except OSError as e:
        print(f"  Phone capture is off: port {LAN_PORT} is busy ({e}).")
        return
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print(f"  Phone capture: https://{capture.lan_ip()}:{LAN_PORT}  (same Wi-Fi as this computer)")


def main():
    import webbrowser
    os.makedirs(DATA, exist_ok=True)
    port = int(os.environ.get("EASYTOUR_PORT", "5173"))
    url = f"http://127.0.0.1:{port}"
    print(f"\n  Easy Tour is running at {url}\n  Keep this window open while you use it. Close it to stop.\n")
    _resume()
    if not os.environ.get("EASYTOUR_NO_LAN"):
        _start_lan_server()
    if not os.environ.get("EASYTOUR_NO_BROWSER"):
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    app.run(host="127.0.0.1", port=port, threaded=True)


if __name__ == "__main__":
    main()
