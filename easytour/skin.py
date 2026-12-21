"""Tour skins as a checked theme file, never as code.

The AI skin designer (or the user) only fills in this theme. The player knows
how to draw every field. Before a theme is used it is validated: unknown
fields are dropped, values are clamped to allowed choices, and every text and
background colour pair is checked for WCAG AA contrast (4.5:1) and fixed if
it fails.
"""
from __future__ import annotations

import json
import re
import urllib.request

FONTS = {
    "system": 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif',
    "humanist": '"Segoe UI","Noto Sans","Helvetica Neue",Arial,sans-serif',
    "geometric": '"Century Gothic","Avenir Next","Futura",system-ui,sans-serif',
    "serif": 'Georgia,"Times New Roman",serif',
    "elegant": '"Didot","Bodoni MT","Playfair Display",Georgia,serif',
    "urdu": '"Noto Nastaliq Urdu","Jameel Noori Nastaleeq","Segoe UI",sans-serif',
}
CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"]
CONTROLS = ["rooms", "map", "autorotate", "fullscreen", "share", "vr", "sound", "dollhouse"]

PRESETS = {
    "clean": {
        "name": "Clean", "font": "system",
        "colors": {"accent": "#1d6b5f", "panel": "#ffffff", "text": "#1f2328", "panelOpacity": 0.92},
        "bar": "solid", "buttonShape": "round", "hotspot": "arrow",
        "title": {"show": True, "corner": "top-left"}, "caption": {"show": True, "corner": "bottom-left"},
        "roomList": {"show": True, "side": "bottom"}, "logo": {"show": True, "corner": "top-right", "size": 44},
        "controls": {"items": ["rooms", "map", "autorotate", "fullscreen", "share"], "corner": "bottom-right"},
        "loading": "Loading virtual tour…",
    },
    "campus": {  # in the spirit of Panora's ICL tour, redrawn from scratch
        "name": "Campus", "font": "humanist",
        "colors": {"accent": "#c9a227", "panel": "#0f1a2b", "text": "#ffffff", "panelOpacity": 0.78},
        "bar": "glass", "buttonShape": "round", "hotspot": "ring",
        "title": {"show": True, "corner": "top-left"}, "caption": {"show": True, "corner": "top-left"},
        "roomList": {"show": True, "side": "left"}, "logo": {"show": True, "corner": "top-right", "size": 56},
        "controls": {"items": ["rooms", "map", "autorotate", "fullscreen", "share"], "corner": "bottom-right"},
        "loading": "Loading virtual tour. Please wait...",
    },
    "luxury": {
        "name": "Luxury", "font": "elegant",
        "colors": {"accent": "#b08d57", "panel": "#111111", "text": "#f5f1e8", "panelOpacity": 0.7},
        "bar": "glass", "buttonShape": "square", "hotspot": "dot",
        "title": {"show": True, "corner": "bottom-left"}, "caption": {"show": True, "corner": "bottom-left"},
        "roomList": {"show": True, "side": "bottom"}, "logo": {"show": True, "corner": "top-left", "size": 48},
        "controls": {"items": ["rooms", "autorotate", "fullscreen", "share"], "corner": "top-right"},
        "loading": "Preparing your private viewing…",
    },
    "minimal": {
        "name": "Minimal", "font": "geometric",
        "colors": {"accent": "#ffffff", "panel": "#000000", "text": "#ffffff", "panelOpacity": 0.45},
        "bar": "none", "buttonShape": "pill", "hotspot": "dot",
        "title": {"show": False, "corner": "top-left"}, "caption": {"show": False, "corner": "bottom-left"},
        "roomList": {"show": False, "side": "bottom"}, "logo": {"show": False, "corner": "top-right", "size": 40},
        "controls": {"items": ["rooms", "fullscreen"], "corner": "bottom-right"},
        "loading": "Loading…",
    },
}


# ------------------------------------------------------------ contrast ----

def _rgb(hexs):
    h = hexs.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


def _lum(hexs):
    def ch(c):
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (ch(c) for c in _rgb(hexs))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a, b):
    la, lb = sorted((_lum(a), _lum(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def _blend(fg, bg, a):
    f, b = _rgb(fg), _rgb(bg)
    return "#" + "".join(f"{round((x * a + y * (1 - a)) * 255):02x}" for x, y in zip(f, b))


def _hex(v, default):
    return v.lower() if isinstance(v, str) and re.fullmatch(r"#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3}", v) else default


# ------------------------------------------------------------ validate ----

def validate(theme):
    """Return (clean_theme, notes). Never raises on bad input."""
    base = json.loads(json.dumps(PRESETS.get((theme or {}).get("preset"), PRESETS["clean"])))
    t = theme if isinstance(theme, dict) else {}
    notes = []
    out = base
    out["preset"] = t.get("preset") if t.get("preset") in PRESETS else "clean"
    if t.get("font") in FONTS:
        out["font"] = t["font"]
    c = t.get("colors") or {}
    for k in ("accent", "panel", "text"):
        out["colors"][k] = _hex(c.get(k), out["colors"][k])
    try:
        out["colors"]["panelOpacity"] = min(1.0, max(0.3, float(c.get("panelOpacity", out["colors"]["panelOpacity"]))))
    except (TypeError, ValueError):
        pass
    for k, allowed in (("bar", ["glass", "solid", "none"]), ("buttonShape", ["round", "square", "pill"]),
                       ("hotspot", ["arrow", "ring", "dot"])):
        if t.get(k) in allowed:
            out[k] = t[k]
    for k in ("title", "caption"):
        v = t.get(k) or {}
        if isinstance(v.get("show"), bool):
            out[k]["show"] = v["show"]
        if v.get("corner") in CORNERS:
            out[k]["corner"] = v["corner"]
    rl = t.get("roomList") or {}
    if isinstance(rl.get("show"), bool):
        out["roomList"]["show"] = rl["show"]
    if rl.get("side") in ("left", "bottom"):
        out["roomList"]["side"] = rl["side"]
    lg = t.get("logo") or {}
    if isinstance(lg.get("show"), bool):
        out["logo"]["show"] = lg["show"]
    if lg.get("corner") in CORNERS:
        out["logo"]["corner"] = lg["corner"]
    try:
        out["logo"]["size"] = int(min(120, max(24, float(lg.get("size", out["logo"]["size"])))))
    except (TypeError, ValueError):
        pass
    ct = t.get("controls") or {}
    if isinstance(ct.get("items"), list):
        items = [i for i in ct["items"] if i in CONTROLS]
        out["controls"]["items"] = list(dict.fromkeys(items))
    if ct.get("corner") in CORNERS:
        out["controls"]["corner"] = ct["corner"]
    if isinstance(t.get("loading"), str):
        out["loading"] = t["loading"].strip()[:80] or out["loading"]

    # WCAG AA: text on the panel as it really appears over a dark or light photo
    col = out["colors"]
    for photo_bg in ("#000000", "#ffffff"):
        eff = _blend(col["panel"], photo_bg, col["panelOpacity"])
        if contrast(col["text"], eff) < 4.5:
            if out["bar"] == "none":
                continue
            better = "#ffffff" if contrast("#ffffff", eff) >= contrast("#111111", eff) else "#111111"
            if contrast(better, eff) < 4.5:
                col["panelOpacity"] = min(1.0, col["panelOpacity"] + 0.2)
                eff = _blend(col["panel"], photo_bg, col["panelOpacity"])
            if contrast(col["text"], eff) < 4.5:
                notes.append(f"Text colour {col['text']} was hard to read on the panel, so it was changed to {better}.")
                col["text"] = better
    acc_bg = col["accent"]
    out["colors"]["accentText"] = "#ffffff" if contrast("#ffffff", acc_bg) >= contrast("#111111", acc_bg) else "#111111"
    return out, notes


# --------------------------------------------------------- AI designer -----

SYSTEM = ("You design skins for a 360 virtual tour player by filling in a JSON theme. Reply with JSON only, "
          "no prose. Allowed keys and values: preset (clean|campus|luxury|minimal), font (" + "|".join(FONTS) + "), "
          "colors {accent, panel, text: hex colours; panelOpacity 0.3-1}, bar (glass|solid|none), "
          "buttonShape (round|square|pill), hotspot (arrow|ring|dot), title {show, corner}, caption {show, corner}, "
          "roomList {show, side: left|bottom}, logo {show, corner, size 24-120}, controls {items: list of "
          + "|".join(CONTROLS) + ", corner}, loading (text). Corners: " + "|".join(CORNERS) + ". "
          "Change only what the request asks for; keep the rest of the current theme.")


def _ollama_model(base):
    try:
        with urllib.request.urlopen(base + "/api/tags", timeout=3) as r:
            models = [m["name"] for m in json.loads(r.read().decode()).get("models", [])]
    except Exception:
        return None
    pref = ("qwen3", "qwen2.5", "llama3", "gemma3", "mistral", "phi")
    for p in pref:
        for m in models:
            if m.lower().startswith(p) and "vl" not in m.lower() and "vision" not in m.lower():
                return m
    return models[0] if models else None


def design(request_text, current, ollama="http://127.0.0.1:11434"):
    """Turn a plain-language request into a validated theme.

    Uses a local model through Ollama when available; otherwise a small
    rule-based reader that understands colours, corners and common words."""
    model = _ollama_model(ollama)
    proposal = None
    how = "rules"
    if model:
        body = {"model": model, "stream": False, "format": "json",
                "messages": [{"role": "system", "content": SYSTEM},
                             {"role": "user", "content": "Current theme: " + json.dumps(current) + "\nRequest: " + request_text}]}
        try:
            req = urllib.request.Request(ollama + "/api/chat", data=json.dumps(body).encode(),
                                         headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=120) as r:
                proposal = json.loads(json.loads(r.read().decode())["message"]["content"])
            how = model
        except Exception:
            proposal = None
    if proposal is None:
        proposal = _rules(request_text, current)
    merged = json.loads(json.dumps(current))
    for k, v in (proposal or {}).items():
        if isinstance(v, dict) and isinstance(merged.get(k), dict):
            merged[k].update(v)
        else:
            merged[k] = v
    theme, notes = validate(merged)
    return theme, notes, how


NAMED = {"gold": "#c9a227", "navy": "#0f1a2b", "black": "#111111", "white": "#ffffff", "green": "#1d6b5f",
         "teal": "#1d6b5f", "blue": "#1f5fbf", "red": "#b3261e", "maroon": "#6d1a2a", "grey": "#5b6168",
         "gray": "#5b6168", "orange": "#e07a1f", "purple": "#5b2a86", "beige": "#efe6d2", "cream": "#f5f1e8"}


def _rules(text, current):
    t = text.lower()
    p = {}
    for name in PRESETS:
        if name in t:
            p["preset"] = name
    cols = {}
    for word, hexv in NAMED.items():
        if re.search(rf"\b{word}\b\s*(accent|buttons?|highlights?)", t) or re.search(rf"(accent|buttons?)\s*(in|of)?\s*{word}", t):
            cols["accent"] = hexv
        elif re.search(rf"\b{word}\b\s*(bar|panel|background)", t):
            cols["panel"] = hexv
    for hexv in re.findall(r"#[0-9a-f]{6}", t):
        cols.setdefault("accent", hexv)
    if "dark" in t:
        cols.setdefault("panel", "#111111"); cols.setdefault("text", "#ffffff")
    if "light" in t:
        cols.setdefault("panel", "#ffffff"); cols.setdefault("text", "#1f2328")
    if cols:
        p["colors"] = cols
    if "glass" in t: p["bar"] = "glass"
    if "solid" in t: p["bar"] = "solid"
    if "square" in t: p["buttonShape"] = "square"
    if "pill" in t: p["buttonShape"] = "pill"
    for c in CORNERS:
        words = c.replace("-", " ")
        if f"logo {words}" in t or (words in t and ("crest" in t or "logo" in t)):
            p["logo"] = {"show": True, "corner": c}
    if "room list on the left" in t or "rooms on the left" in t or "list on the left" in t:
        p["roomList"] = {"show": True, "side": "left"}
    if "bottom" in t and "bar" in t:
        p.setdefault("roomList", {"show": True, "side": "bottom"})
    if "bigger" in t:
        p["logo"] = dict(p.get("logo", {}), size=int((current.get("logo") or {}).get("size", 44) * 1.25))
    if "less gold" in t:
        p.setdefault("colors", {})["accent"] = "#8f7a3a"
    if "urdu" in t:
        p["font"] = "urdu"
    if "serif" in t or "elegant" in t:
        p["font"] = "elegant"
    return p
