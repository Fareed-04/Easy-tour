/* Easy Tour 360 viewer: a small WebGL viewer for equirectangular panoramas.
 * No dependencies. Used by the editor and by exported tours.
 *
 *   const v = new EasyViewer(element, { onPick(yaw, pitch) {}, onHotspotClick(h) {} });
 *   await v.load(imageUrl, { yaw, pitch, fov }, coverageUrl);
 *   v.setHotspots([{ id, yaw, pitch, label }], { editable, labelFor(h), onMove(h, yaw, pitch) });
 *
 * Angles are degrees. yaw 0 is the centre of the panorama image, positive to
 * the right; pitch positive is up; fov is the vertical field of view.
 */
(function () {
  "use strict";
  const VS = `#version 300 es
in vec2 p; out vec2 ndc;
void main() { ndc = p; gl_Position = vec4(p, 0.0, 1.0); }`;
  const FS = `#version 300 es
precision highp float;
in vec2 ndc; out vec4 color;
uniform sampler2D pano; uniform sampler2D mask;
uniform float yaw, pitch, tanHalf, aspect, showMask, hasMask;
const float PI = 3.14159265358979;
void main() {
  vec3 d = normalize(vec3(ndc.x * tanHalf * aspect, ndc.y * tanHalf, 1.0));
  float cp = cos(pitch), sp = sin(pitch);
  d = vec3(d.x, d.y * cp + d.z * sp, -d.y * sp + d.z * cp);
  float cy = cos(yaw), sy = sin(yaw);
  d = vec3(d.x * cy + d.z * sy, d.y, -d.x * sy + d.z * cy);
  float lon = atan(d.x, d.z);
  float lat = asin(clamp(d.y, -1.0, 1.0));
  vec2 uv = vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
  // Gradients from a coordinate with no jump at the back seam, so mipmapping
  // does not draw a line where the panorama wraps around.
  vec2 uv2 = vec2(fract(uv.x + 0.5), uv.y);
  vec2 dx = dFdx(uv), dy = dFdy(uv), dx2 = dFdx(uv2), dy2 = dFdy(uv2);
  if (abs(dx2.x) + abs(dy2.x) < abs(dx.x) + abs(dy.x)) { dx = dx2; dy = dy2; }
  vec4 c = textureGrad(pano, uv, dx, dy);
  if (showMask > 0.5 && hasMask > 0.5) {
    float m = texture(mask, uv).r;
    float stripe = step(0.5, fract((gl_FragCoord.x + gl_FragCoord.y) / 18.0));
    vec3 tint = mix(vec3(0.95, 0.35, 0.3), vec3(0.75, 0.2, 0.2), stripe);
    c.rgb = mix(mix(c.rgb, tint, 0.55), c.rgb, step(0.5, m));
  }
  color = c;
}`;

  const D2R = Math.PI / 180;

  class EasyViewer {
    constructor(el, opts = {}) {
      this.el = el;
      this.opts = opts;
      this.yaw = 0; this.pitch = 0; this.fov = 75;
      this.hotspots = []; this.hsOpts = {}; this.hsEls = new Map();
      this.showMask = false; this.hasMask = false;
      el.classList.add("ev-root");
      this.canvas = document.createElement("canvas");
      this.canvas.className = "ev-canvas";
      this.layer = document.createElement("div");
      this.layer.className = "ev-layer";
      el.append(this.canvas, this.layer);
      const gl = this.canvas.getContext("webgl2", { antialias: false, alpha: false });
      if (!gl) {
        el.insertAdjacentHTML("beforeend",
          '<div class="ev-error">This browser cannot show 360 photos (WebGL 2 is off). Please use an up-to-date Chrome, Edge, Firefox or Safari.</div>');
        this.gl = null;
        return;
      }
      this.gl = gl;
      this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      this._initGL();
      this._bindInput();
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(el);
      this._resize();
    }

    _initGL() {
      const gl = this.gl;
      const sh = (type, src) => {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      gl.useProgram(prog);
      this.prog = prog;
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, "p");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      this.u = {};
      for (const n of ["pano", "mask", "yaw", "pitch", "tanHalf", "aspect", "showMask", "hasMask"])
        this.u[n] = gl.getUniformLocation(prog, n);
      gl.uniform1i(this.u.pano, 0);
      gl.uniform1i(this.u.mask, 1);
      this.tex = gl.createTexture();
      this.maskTex = gl.createTexture();
    }

    _upload(tex, img, mip) {
      const gl = this.gl;
      let src = img;
      if (img.width > this.maxTex) {  // older phones: shrink to what the GPU allows
        const c = document.createElement("canvas");
        c.width = this.maxTex; c.height = Math.round(this.maxTex * img.height / img.width);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        src = c;
      }
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (mip) {
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        const ext = gl.getExtension("EXT_texture_filter_anisotropic");
        if (ext) gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, 8);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
    }

    static loadImage(url) {
      return new Promise((res, rej) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => res(img);
        img.onerror = () => rej(new Error("Could not load " + url.slice(0, 80)));
        img.src = url;
      });
    }

    async load(url, view, maskUrl) {
      if (!this.gl) return;
      this.el.classList.add("ev-loading");
      const token = (this._token = {});
      const [img, mask] = await Promise.all([
        EasyViewer.loadImage(url),
        maskUrl ? EasyViewer.loadImage(maskUrl).catch(() => null) : Promise.resolve(null),
      ]);
      if (token !== this._token) return;  // a newer load started
      this._upload(this.tex, img, true);
      this.hasMask = !!mask;
      if (mask) this._upload(this.maskTex, mask, false);
      if (view) this.lookAt(view.yaw, view.pitch, view.fov || 75);
      this.el.classList.remove("ev-loading");
      this.loaded = true;
      this.render();
    }

    lookAt(yaw, pitch, fov) {
      this.yaw = yaw;
      this.pitch = Math.max(-89, Math.min(89, pitch));
      if (fov) this.fov = Math.max(30, Math.min(110, fov));
      this.render();
    }

    getView() {
      let y = ((this.yaw + 180) % 360 + 360) % 360 - 180;
      return { yaw: +y.toFixed(2), pitch: +this.pitch.toFixed(2), fov: +this.fov.toFixed(1) };
    }

    setShowMask(on) { this.showMask = on; this.render(); }

    setHotspots(list, opts = {}) {
      this.hotspots = list || [];
      this.hsOpts = opts;
      this.layer.innerHTML = "";
      this.hsEls.clear();
      for (const h of this.hotspots) {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "ev-hotspot ev-" + (h.kind || "link") + (opts.editable ? " ev-editable" : "") + (h.auto ? " ev-auto" : "");
        const arrow = document.createElement("span");
        arrow.className = "ev-arrow";
        const label = document.createElement("span");
        label.className = "ev-label";
        label.textContent = opts.labelFor ? opts.labelFor(h) : (h.label || "");
        el.append(arrow, label);
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          if (el._dragged) { el._dragged = false; return; }
          this.opts.onHotspotClick && this.opts.onHotspotClick(h);
        });
        if (opts.editable) this._makeDraggable(el, h);
        this.layer.appendChild(el);
        this.hsEls.set(h, el);
      }
      this._placeHotspots();
    }

    _makeDraggable(el, h) {
      el.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        const start = [e.clientX, e.clientY];
        let moved = false;
        const move = (ev) => {
          if (!moved && Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) < 4) return;
          moved = true;
          const r = this.el.getBoundingClientRect();
          const yp = this.screenToYawPitch(ev.clientX - r.left, ev.clientY - r.top);
          h.yaw = yp.yaw; h.pitch = yp.pitch;
          this._placeHotspots();
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          if (moved) {
            el._dragged = true;
            this.hsOpts.onMove && this.hsOpts.onMove(h, h.yaw, h.pitch);
          }
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      });
    }

    _project(yaw, pitch) {
      const lon = yaw * D2R, lat = pitch * D2R;
      let x = Math.cos(lat) * Math.sin(lon), y = Math.sin(lat), z = Math.cos(lat) * Math.cos(lon);
      const cy = Math.cos(this.yaw * D2R), sy = Math.sin(this.yaw * D2R);
      [x, z] = [x * cy - z * sy, x * sy + z * cy];
      const cp = Math.cos(this.pitch * D2R), sp = Math.sin(this.pitch * D2R);
      [y, z] = [y * cp - z * sp, y * sp + z * cp];
      if (z <= 0.01) return null;
      const t = Math.tan(this.fov * D2R / 2), w = this.el.clientWidth, hgt = this.el.clientHeight;
      const sx = x / (z * t * (w / hgt)), syy = y / (z * t);
      return [(sx + 1) / 2 * w, (1 - syy) / 2 * hgt];
    }

    screenToYawPitch(px, py) {
      const w = this.el.clientWidth, h = this.el.clientHeight;
      const t = Math.tan(this.fov * D2R / 2);
      let x = (px / w * 2 - 1) * t * (w / h), y = (1 - py / h * 2) * t, z = 1;
      const cp = Math.cos(this.pitch * D2R), sp = Math.sin(this.pitch * D2R);
      [y, z] = [y * cp + z * sp, -y * sp + z * cp];
      const cy = Math.cos(this.yaw * D2R), sy = Math.sin(this.yaw * D2R);
      [x, z] = [x * cy + z * sy, -x * sy + z * cy];
      const n = Math.hypot(x, y, z);
      return { yaw: Math.atan2(x, z) / D2R, pitch: Math.asin(y / n) / D2R };
    }

    _placeHotspots() {
      for (const [h, el] of this.hsEls) {
        const p = this._project(h.yaw, h.pitch);
        if (!p) { el.style.display = "none"; continue; }
        el.style.display = "";
        el.style.transform = `translate(${p[0]}px, ${p[1]}px)`;
      }
    }

    _bindInput() {
      const c = this.el;
      let drag = null, pinch = null;
      const pointers = new Map();
      c.addEventListener("pointerdown", (e) => {
        if (e.target.closest(".ev-hotspot")) return;
        c.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, [e.clientX, e.clientY]);
        if (pointers.size === 2) {
          const [a, b] = [...pointers.values()];
          pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), fov: this.fov };
          drag = null;
        } else {
          drag = { x: e.clientX, y: e.clientY, yaw: this.yaw, pitch: this.pitch, moved: false };
        }
        this._stopSpin && this._stopSpin();
      });
      c.addEventListener("pointermove", (e) => {
        if (!pointers.has(e.pointerId)) return;
        pointers.set(e.pointerId, [e.clientX, e.clientY]);
        if (pinch && pointers.size === 2) {
          const [a, b] = [...pointers.values()];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          this.lookAt(this.yaw, this.pitch, pinch.fov * pinch.d / d);
          return;
        }
        if (!drag) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        const k = this.fov / c.clientHeight;
        this.lookAt(drag.yaw - dx * k, drag.pitch + dy * k);
      });
      const end = (e) => {
        pointers.delete(e.pointerId);
        if (pointers.size < 2) pinch = null;
        if (drag && !drag.moved && e.type === "pointerup" && this.opts.onPick) {
          const r = c.getBoundingClientRect();
          const yp = this.screenToYawPitch(e.clientX - r.left, e.clientY - r.top);
          this.opts.onPick(yp.yaw, yp.pitch);
        }
        drag = null;
      };
      c.addEventListener("pointerup", end);
      c.addEventListener("pointercancel", end);
      c.addEventListener("wheel", (e) => {
        e.preventDefault();
        this.lookAt(this.yaw, this.pitch, this.fov * Math.exp(e.deltaY * 0.001));
      }, { passive: false });
      c.tabIndex = 0;
      c.addEventListener("keydown", (e) => {
        const step = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[e.key];
        if (step) { e.preventDefault(); this.lookAt(this.yaw + step[0], this.pitch + step[1]); }
        if (e.key === "+" || e.key === "=") this.lookAt(this.yaw, this.pitch, this.fov - 5);
        if (e.key === "-") this.lookAt(this.yaw, this.pitch, this.fov + 5);
      });
    }

    autoSpin(on) {
      if (!on) { this._stopSpin && this._stopSpin(); return; }
      let last = performance.now(), run = true;
      this._stopSpin = () => { run = false; };
      const tick = (t) => {
        if (!run) return;
        this.lookAt(this.yaw + (t - last) * 0.004, this.pitch);
        last = t;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    _resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.max(1, Math.round(this.el.clientWidth * dpr));
      this.canvas.height = Math.max(1, Math.round(this.el.clientHeight * dpr));
      this.render();
    }

    render() {
      if (this._raf || !this.gl) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        const gl = this.gl;
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
        if (this.loaded) {
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex);
          gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
          gl.uniform1f(this.u.yaw, this.yaw * D2R);
          gl.uniform1f(this.u.pitch, this.pitch * D2R);
          gl.uniform1f(this.u.tanHalf, Math.tan(this.fov * D2R / 2));
          gl.uniform1f(this.u.aspect, this.canvas.width / this.canvas.height);
          gl.uniform1f(this.u.showMask, this.showMask ? 1 : 0);
          gl.uniform1f(this.u.hasMask, this.hasMask ? 1 : 0);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        } else {
          gl.clearColor(0.1, 0.1, 0.12, 1); gl.clear(gl.COLOR_BUFFER_BIT);
        }
        this._placeHotspots();
      });
    }
  }

  EasyViewer.CSS = `
.ev-root{position:relative;overflow:hidden;background:#16171b;touch-action:none;user-select:none;-webkit-user-select:none;cursor:grab;outline:none}
.ev-root:active{cursor:grabbing}
.ev-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;transition:opacity .35s}
.ev-loading .ev-canvas{opacity:.25}
.ev-layer{position:absolute;inset:0;pointer-events:none}
.ev-hotspot{position:absolute;left:0;top:0;pointer-events:auto;border:0;background:none;padding:0;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:6px;margin:-22px 0 0 -22px;width:44px;font:inherit}
.ev-arrow{width:44px;height:44px;border-radius:50%;background:rgba(255,255,255,.92);box-shadow:0 4px 16px rgba(0,0,0,.35);display:block;position:relative;transition:transform .15s}
.ev-arrow::after{content:"";position:absolute;left:50%;top:50%;width:12px;height:12px;border-top:4px solid #1d6b5f;border-right:4px solid #1d6b5f;transform:translate(-50%,-30%) rotate(-45deg)}
.ev-hotspot:hover .ev-arrow{transform:scale(1.12)}
.ev-label{white-space:nowrap;background:rgba(20,22,26,.82);color:#fff;font-size:13px;padding:4px 10px;border-radius:999px;pointer-events:none}
.ev-editable .ev-arrow{cursor:move;outline:3px dashed rgba(255,255,255,.7);outline-offset:3px}
.ev-error{position:absolute;inset:0;display:grid;place-items:center;color:#fff;padding:24px;text-align:center}
`;
  if (typeof document !== "undefined" && !document.getElementById("ev-style")) {
    const s = document.createElement("style");
    s.id = "ev-style"; s.textContent = EasyViewer.CSS;
    document.head.appendChild(s);
  }
  window.EasyViewer = EasyViewer;
})();
