"""Publishing: one folder layout for every host.

    <slug>/index.html          the player (reads current.json)
    <slug>/current.json        {"version": n}   short cache, written LAST
    <slug>/v<n>/tour.json      rooms, links, captions, theme
    <slug>/v<n>/<room>/...     tiles, fallback image, preview
    <slug>/v<n>/assets/...     logo, floor plan, dollhouse mesh

Every publish writes a new v<n>, then flips current.json, so visitors never
see a half-written tour and rolling back is one small write. Files under v<n>
never change, so they are cached for a year ("immutable").

Targets: a local folder (upload it anywhere) or Cloudflare R2 through its S3
API with the user's own keys.
"""
from __future__ import annotations

import json
import mimetypes
import os
import re
import shutil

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
