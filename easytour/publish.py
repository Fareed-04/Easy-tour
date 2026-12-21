"""Publishing: one folder layout for every host.

    <slug>/index.html          the player (reads current.json)
    <slug>/current.json        {"version": n}   short cache, written LAST
    <slug>/v<n>/tour.json      rooms, links, captions, theme
    <slug>/v<n>/<room>/...     tiles, fallback image, preview
    <slug>/v<n>/assets/...     logo, floor plan, dollhouse mesh

Every publish writes a new v<n>, then flips current.json, so visitors never
see a half-written tour and rolling back is one small write. Files under v<n>
never change, so they are cached for a year ("immutable").

Targets: a local folder (upload it anywhere), Cloudflare R2 through its S3
API with the user's own keys, or Vercel. A Vercel deployment is atomic by
itself, so each tour is deployed as its own static site with no v<n> folders.
"""
from __future__ import annotations

import json
import mimetypes
import os
import re
import shutil
import hashlib
import time
import urllib.error
import urllib.parse
import urllib.request

IMMUTABLE = "public, max-age=31536000, immutable"
SHORT = "public, max-age=60"


def slugify(name):
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return s[:60] or "tour"


def _files(root):
    for d, _, fs in os.walk(root):
        for f in fs:
            p = os.path.join(d, f)
            yield p, os.path.relpath(p, root).replace(os.sep, "/")


class FolderTarget:
    def __init__(self, root):
        self.root = root

    def current_version(self, slug):
        p = os.path.join(self.root, slug, "current.json")
        if os.path.exists(p):
            with open(p) as f:
                return int(json.load(f).get("version", 0))
        return 0

    def put(self, key, path_or_bytes, cache):
        dst = os.path.join(self.root, *key.split("/"))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if isinstance(path_or_bytes, (bytes, bytearray)):
            with open(dst, "wb") as f:
                f.write(path_or_bytes)
        else:
            shutil.copyfile(path_or_bytes, dst)

    def url(self, slug):
        return os.path.join(self.root, slug, "index.html")


class R2Target:
    """Cloudflare R2 (S3-compatible). Needs boto3 and the user's own keys."""

    def __init__(self, account_id, access_key, secret_key, bucket, public_base):
        import boto3  # only needed for R2
        self.s3 = boto3.client("s3", endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
                               aws_access_key_id=access_key, aws_secret_access_key=secret_key, region_name="auto")
        self.bucket = bucket
        self.public_base = public_base.rstrip("/")

    def current_version(self, slug):
        try:
            obj = self.s3.get_object(Bucket=self.bucket, Key=f"{slug}/current.json")
            return int(json.loads(obj["Body"].read()).get("version", 0))
        except Exception:
            return 0

    def put(self, key, path_or_bytes, cache):
        ctype = mimetypes.guess_type(key)[0] or "application/octet-stream"
        extra = {"ContentType": ctype, "CacheControl": cache}
        if isinstance(path_or_bytes, (bytes, bytearray)):
            self.s3.put_object(Bucket=self.bucket, Key=key, Body=path_or_bytes, **extra)
        else:
            self.s3.upload_file(path_or_bytes, self.bucket, key, ExtraArgs=extra)

    def url(self, slug):
        return f"{self.public_base}/{slug}/index.html"



# ------------------------------------------------------------------ Vercel --

class VercelError(Exception):
    pass


class VercelTarget:
    """Deploys a staged tour as a static Vercel site: upload each file once
    (Vercel skips files it already has, matched by SHA-1), then create a
    production deployment that lists them. The project is created on the
    first publish and its <project>.vercel.app address stays the same."""

    API = "https://api.vercel.com"

    def __init__(self, token, team_id=""):
        self.token = token.strip()
        self.team = team_id.strip()

    def _q(self, path):
        return self.API + path + (("&" if "?" in path else "?") + "teamId=" + urllib.parse.quote(self.team) if self.team else "")

    def _req(self, method, path, body=None, headers=None, timeout=120):
        h = {"Authorization": f"Bearer {self.token}"}
        h.update(headers or {})
        data = body
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(self._q(path), data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read()).get("error", {}).get("message")
            except Exception:
                msg = None
            if e.code in (401, 403):
                raise VercelError("Vercel didn't accept the token. Make a new one at vercel.com/account/tokens and paste it in Settings.")
            raise VercelError(msg or f"Vercel answered {e.code}")
        except urllib.error.URLError as e:
            raise VercelError(f"Couldn't reach Vercel ({e.reason}). Check the internet connection.")

    def deploy(self, staging_dir, project, progress=None):
        files = list(_files(staging_dir))
        listing = [None] * len(files)

        def up(i):
            p, rel = files[i]
            with open(p, "rb") as f:
                data = f.read()
            sha = hashlib.sha1(data).hexdigest()
            self._req("POST", "/v2/files", data, {"Content-Type": "application/octet-stream",
                                                   "x-vercel-digest": sha, "Content-Length": str(len(data))})
            listing[i] = {"file": rel, "sha": sha, "size": len(data)}

        from concurrent.futures import ThreadPoolExecutor, as_completed
        with ThreadPoolExecutor(max_workers=8) as pool:  # tiles are many small files
            for done, fut in enumerate(as_completed([pool.submit(up, i) for i in range(len(files))]), 1):
                fut.result()
                if progress and done % 20 == 0:
                    progress(int(90 * done / len(files)), f"Uploading {done} of {len(files)} files")
        body = {"name": project, "project": project, "target": "production", "files": listing,
                "projectSettings": {"framework": None, "buildCommand": None, "installCommand": None,
                                    "outputDirectory": None}}
        d = self._req("POST", "/v13/deployments?skipAutoDetectionConfirmation=1&forceNew=1", body)
        dep_id = d.get("id")
        for _ in range(120):  # static sites are usually ready in seconds
            state = d.get("readyState") or d.get("status")
            if state == "READY":
                break
            if state in ("ERROR", "CANCELED"):
                raise VercelError((d.get("errorMessage") or "Vercel couldn't finish the deployment."))
            if progress:
                progress(95, "Vercel is putting the tour online")
            time.sleep(2)
            d = self._req("GET", f"/v13/deployments/{dep_id}")
        else:
            raise VercelError("Vercel is taking unusually long. Check the deployment on vercel.com.")
        alias = [a for a in (d.get("alias") or []) if a.endswith(".vercel.app")]
        host = sorted(alias, key=len)[0] if alias else d.get("url")
        return {"url": f"https://{host}/", "files": len(listing), "deployment": dep_id}


def vercel_project_name(slug):
    """Vercel project names: lowercase letters, digits and - . _ up to 100."""
    name = re.sub(r"[^a-z0-9._-]+", "-", ("tour-" + slug).lower()).strip("-.")
    return name[:100]
def publish(staging_dir, slug, target, progress=None):
    """Upload a staged tour (v-less layout: index.html, tour.json, rooms...)."""
    n = target.current_version(slug) + 1
    files = [(p, r) for p, r in _files(staging_dir) if r != "index.html"]
    for i, (p, rel) in enumerate(files):
        target.put(f"{slug}/v{n}/{rel}", p, IMMUTABLE)
        if progress and i % 25 == 0:
            progress(int(100 * i / max(1, len(files))), f"Uploading {i} of {len(files)} files")
    target.put(f"{slug}/index.html", os.path.join(staging_dir, "index.html"), SHORT)
    target.put(f"{slug}/current.json", json.dumps({"version": n}).encode(), SHORT)  # flip last
    return {"version": n, "url": target.url(slug), "files": len(files) + 2}
