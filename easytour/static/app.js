/* Easy Tour editor. Plain JS, talks to the local Flask API. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const api = async (method, url, body) => {
    const opt = { method, headers: {} };
    if (body instanceof FormData) opt.body = body;
    else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers["Content-Type"] = "application/json"; }
    const r = await fetch(url, opt);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || "Something went wrong. Please try again.");
    return data;
  };
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k === "style") n.style.cssText = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) n.append(kid);
    return n;
  };
  let toastTimer;
  const toast = (msg) => {
    const t = $("toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 3400);
  };
  const ready = (s) => s && s.status === "ready" && s.pano;
  const busy = (s) => s && (s.status === "working" || s.status === "waiting");
  const panoUrl = (tid, s, f) => `/media/${tid}/${s.id}/${f}?v=${s.pano ? s.pano.version : 0}`;
  const rid = () => Math.random().toString(16).slice(2, 12);
  const pickFile = (accept) => new Promise((res) => {
    const f = $("hiddenFile"); f.accept = accept; f.value = "";
    f.onchange = () => res(f.files[0] || null); f.click();
  });
  const MODE_LABEL = { photos: "Photos", guided: "Guided capture", ai: "AI completion", scan: "LiDAR scan", "360": "360° photo" };

  let tour = null, current = null, viewer = null, pollTimer = null, picking = null, loadedKey = "";

  // ------------------------------------------------------------- routing --
  window.addEventListener("hashchange", route);
  route();

  function route() {
    const m = location.hash.match(/^#\/tour\/([0-9a-f]{10})/);
    clearTimeout(pollTimer);
    $("barMid").innerHTML = ""; $("barRight").innerHTML = "";
    if (m) openTour(m[1]); else showHome();
  }

  // ---------------------------------------------------------------- home --
  async function showHome() {
    $("editor").hidden = true; $("home").hidden = false;
    document.title = "Easy Tour";
    const tours = await api("GET", "/api/tours");
    $("toursTitle").hidden = !tours.length;
    $("tourGrid").replaceChildren(...tours.map((t) =>
      el("button", { class: "tour-card", type: "button", onclick: () => (location.hash = `#/tour/${t.id}`) },
        el("div", { class: "img", style: t.cover ? `background-image:url("${t.cover}")` : "" }),
        el("div", { class: "meta" }, el("strong", {}, t.name),
          el("span", {}, `${t.rooms} room${t.rooms === 1 ? "" : "s"}${t.published ? " · published" : ""}`)))));
  }

  $("newTour").addEventListener("click", () => { $("newTourName").value = ""; $("newTourDialog").showModal(); });
  $("cancelNewTour").addEventListener("click", () => $("newTourDialog").close());
  $("newTourForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const t = await api("POST", "/api/tours", { name: $("newTourName").value });
    $("newTourDialog").close();
    location.hash = `#/tour/${t.id}`;
  });

  // -------------------------------------------------------------- editor --
  async function openTour(tid) {
    $("home").hidden = true; $("editor").hidden = false;
    try { tour = await api("GET", `/api/tours/${tid}`); }
    catch { toast("That tour could not be found."); location.hash = "#/"; return; }
    document.title = `${tour.name} · Easy Tour`;
    const name = el("input", { class: "tour-name", value: tour.name, "aria-label": "Tour name", maxlength: 80 });
    name.addEventListener("change", async () => { tour = await api("PATCH", `/api/tours/${tour.id}`, { name: name.value }); document.title = `${tour.name} · Easy Tour`; });
    $("barMid").append(name);
    $("barRight").append(
      el("button", { class: "btn", type: "button", onclick: openPreview }, "▶ Preview"),
      el("button", { class: "btn primary", type: "button", onclick: openPublish }, "Share"),
      el("button", { class: "btn subtle danger", type: "button", onclick: deleteTour, title: "Delete this tour" }, "Delete"));
    if (!viewer) {
      viewer = new EasyViewer($("viewer"), {
        onPick: onPick,
        onHotspotClick: (h) => {
          if (picking) return;
          if (h.kind === "info") { setTab("info"); return; }
          if (h.kind === "blur") return;
          if (h.target) selectScene(h.target);
        },
      });
    }
    current = (tour.scenes.find((s) => s.id === (current && current.id)) || tour.scenes[0] || null);
    loadedKey = "";
    renderAll();
    poll();
  }

  function renderAll() {
    renderRooms();
    renderStage();
    renderDetails();
    renderJobs();
  }

  function renderJobs() {
    const jobs = Object.entries(tour.jobs || {});
    const box = $("jobBox");
    box.hidden = !jobs.length;
    box.replaceChildren(...jobs.map(([k, j]) => el("div", { class: "job-row " + j.status },
      el("span", {}, (k === "scan" ? "Scan: " : "Publishing: ") + (j.message || (j.status === "ready" ? "Done" : "Working…"))),
      j.status !== "working" ? el("button", { type: "button", class: "link", onclick: async () => { await api("DELETE", `/api/tours/${tour.id}/jobs/${k}`); await refresh(); renderJobs(); } }, "OK") : null)));
  }

  function renderRooms() {
    $("emptyRooms").hidden = tour.scenes.length > 0;
    $("roomList").replaceChildren(...tour.scenes.map((s) => {
      let state = "";
      if (s.status === "ready") state = s.ai && s.ai.kind === "full" ? "AI room" : `${Math.round(s.pano.coverage * 100)}% photographed`;
      else if (s.status === "error") state = "Couldn't make this room";
      else state = s.status === "waiting" ? "Waiting…" : `Working… ${s.progress}%`;
      const thumb = ready(s)
        ? el("span", { class: "thumb", style: `background-image:url("${panoUrl(tour.id, s, "preview.jpg")}")` })
        : el("span", { class: "thumb" }, s.status === "error" ? "!" : "…");
      return el("li", {}, el("button", { type: "button", class: current && current.id === s.id ? "on" : "", onclick: () => selectScene(s.id) },
        thumb,
        el("span", { style: "min-width:0;flex:1" },
          el("span", { class: "rname" }, s.name, tour.startScene === s.id ? el("span", { class: "start" }, "Start") : null),
          el("span", { class: "rstate" + (s.status === "error" ? " err" : "") }, state),
          busy(s) ? el("span", { class: "mini" }, el("i", { style: `width:${s.progress}%` })) : null)));
    }));
  }

  function selectScene(id) {
    current = tour.scenes.find((s) => s.id === id) || null;
    stopPick();
    renderAll();
  }

  function renderStage() {
    const s = current;
    $("stageEmpty").hidden = !!s;
    $("stageProgress").hidden = !busy(s);
    $("stageError").hidden = !(s && s.status === "error");
    $("toolbar").hidden = !ready(s);
    if (s && busy(s)) {
      $("progressBar").style.width = `${s.progress}%`;
      $("progressMsg").textContent = s.message || "";
      $("progressTitle").textContent = s.status === "waiting" ? "Waiting for the room before it" : "Making your room";
    }
    if (s && s.status === "error") $("errorMsg").textContent = s.error;
    if (ready(s)) {
      const key = s.id + ":" + s.pano.version;
      if (key !== loadedKey) {
        loadedKey = key;
        viewer.load(panoUrl(tour.id, s, "panorama.jpg"), s.initialView, panoUrl(tour.id, s, "coverage.png"))
          .catch(() => toast("The room could not be shown."));
      }
      viewer.setShowMask($("showReal").checked);
      setViewerHotspots();
    } else {
      viewer.setHotspots([]);
      loadedKey = "";
    }
  }

  function setViewerHotspots() {
    const byId = Object.fromEntries(tour.scenes.map((x) => [x.id, x]));
    const list = [
      ...current.hotspots.map((h) => Object.assign(h, { kind: "link" })),
      ...(current.info || []).map((h) => Object.assign(h, { kind: "info" })),
      ...(current.look.blur || []).map((h) => Object.assign(h, { kind: "blur" })),
    ];
    viewer.setHotspots(list, {
      editable: true,
      labelFor: (h) => h.kind === "info" ? (h.title || "Info point")
        : h.kind === "blur" ? "Blur" : (h.label || (byId[h.target] ? byId[h.target].name : "Choose a room")) + (h.auto ? " · placed for you" : ""),
      onMove: (h) => {
        if (h.kind === "link") { h.auto = false; saveScene({ hotspots: clean(current.hotspots) }); }
        else if (h.kind === "info") saveScene({ info: clean(current.info) });
        else lookDirty();
      },
    });
  }
  const clean = (list) => list.map(({ kind, ...rest }) => rest);

  // ------------------------------------------------------------ details --
  function setTab(t) {
    for (const b of $$(".tabs button")) b.classList.toggle("on", b.dataset.tab === t);
    for (const p of $$("#details .tab")) p.hidden = p.dataset.tab !== t;
  }
  for (const b of $$(".tabs button")) b.addEventListener("click", () => setTab(b.dataset.tab));

  function renderDetails() {
    const s = current;
    $("details").hidden = !s;
    if (!s) return;
    if (document.activeElement !== $("roomName")) $("roomName").value = s.name;
    if (document.activeElement !== $("caption")) $("caption").value = s.caption || "";
    $("isStart").checked = tour.startScene === s.id;
    for (const b of $$("#details .seg.fill button")) b.classList.toggle("on", b.dataset.fill === (s.fill || "room"));
    for (const b of $$("#details .seg.lens2 button")) b.classList.toggle("on", b.dataset.lens === (s.lens || "auto"));
    const aiKind = s.mode === "ai" ? ((s.ai && s.ai.kind) || "gaps") : "off";
    for (const b of $$("#details .seg.ai button")) b.classList.toggle("on", b.dataset.ai === aiKind);
    $("aiBox").hidden = s.mode === "360";
    $("fillBox").hidden = s.mode === "360" || aiKind !== "off";
    $("lensBox").hidden = s.mode === "360" || s.mode === "scan" || s.mode === "guided";
    $("aiNote").textContent = s.ai && s.ai.backend
      ? `Made with ${s.ai.backend}${s.ai.kind === "gaps" ? `. ${Math.round((s.ai.real || 0) * 100)}% of this room is your own photos, untouched.` : "."}`
      : "Fill the gaps keeps every photographed pixel exactly as shot and lets AI draw only what's missing. Visitors see a small note in AI rooms.";

    // quality
    const q = s.quality;
    $("quality").hidden = !(ready(s) && q);
    if (ready(s) && q) {
      $("quality").replaceChildren(
        el("div", { class: "q-score q-" + q.label.toLowerCase().replace(/\s/g, "") }, el("b", {}, String(q.score)), el("span", {}, q.label)),
        el("div", { class: "q-text" }, el("strong", {}, MODE_LABEL[s.mode] || "Room"),
          ...(q.tips.length ? q.tips.map((t) => el("p", {}, t)) : [el("p", {}, "Nothing to improve. This room is ready to share.")])));
    }
    const facts = [];
    if (ready(s)) {
      facts.push(el("div", { class: "fact" }, el("b", {}, `${Math.round(s.pano.coverage * 100)}%`), "real photo"));
      facts.push(el("div", { class: "fact" }, el("b", {}, `${(s.pano.width / 1000).toFixed(1)}K`), "wide"));
      if (s.faces) facts.push(el("div", { class: "fact" }, el("b", {}, String(s.faces)), "faces blurred"));
    }
    $("facts").replaceChildren(...facts);
    const note = $("coverNote");
    note.hidden = !(s.message && s.status === "ready");
    note.classList.toggle("warn", !!s.message);
    note.textContent = s.message || "";

    // links
    const others = tour.scenes.filter((x) => x.id !== s.id);
    $("noLinks").hidden = s.hotspots.length > 0;
    $("linkList").replaceChildren(...s.hotspots.map((h) => {
      const sel = el("select", { "aria-label": "Link goes to" },
        el("option", { value: "" }, "Choose a room…"),
        ...others.map((o) => el("option", { value: o.id, selected: o.id === h.target }, o.name)));
      sel.addEventListener("change", () => { h.target = sel.value; saveScene({ hotspots: clean(s.hotspots) }); setViewerHotspots(); });
      return el("li", {}, el("span", { class: "ico" }, "➜"), sel,
        h.auto ? el("span", { class: "tag", title: "Placed for you. Drag the arrow if it's off." }, "auto") : null,
        el("button", { type: "button", title: "Look at this link", onclick: () => viewer.lookAt(h.yaw, h.pitch) }, "Show"),
        el("button", { type: "button", title: "Remove this link", onclick: () => {
          s.hotspots = s.hotspots.filter((x) => x !== h); saveScene({ hotspots: clean(s.hotspots) }); renderDetails(); setViewerHotspots();
        } }, "Remove"));
    }));
    // photos
    $("photoThumbs").replaceChildren(...(s.photos || []).slice(0, 30).map((p) => {
      const isImg = !/\.hei[cf]$/i.test(p);
      return el("div", { class: "ph", title: p, style: isImg ? `background-image:url("/media/${tour.id}/${s.id}/photos/${encodeURIComponent(p)}")` : "" }, isImg ? "" : p.replace(/^\d+_/, ""));
    }));
    renderLook();
    renderInfo();
  }

  // ----------------------------------------------------------- room edits --
  let saveTimer;
  function saveScene(body, delay = 250) {
    const s = current;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => api("PATCH", `/api/tours/${tour.id}/scenes/${s.id}`, body).catch((e) => toast(e.message)), delay);
  }
  $("roomName").addEventListener("change", async () => {
    if (!current) return;
    await api("PATCH", `/api/tours/${tour.id}/scenes/${current.id}`, { name: $("roomName").value });
    await refresh(); renderDetails();
  });
  let spellTimer;
  $("caption").addEventListener("input", () => {
    if (!current) return;
    current.caption = $("caption").value;
    saveScene({ caption: current.caption }, 600);
    clearTimeout(spellTimer);
    spellTimer = setTimeout(() => spell($("caption").value, $("captionSpell")), 700);
  });
  async function spell(text, out) {
    const r = await api("GET", "/api/spell?text=" + encodeURIComponent(text)).catch(() => ({ words: [] }));
    out.replaceChildren(...r.words.slice(0, 4).map((w) => el("span", {}, `“${w.word}”`, w.suggest && w.suggest !== w.word ? ` → ${w.suggest}` : "")));
  }
  $("isStart").addEventListener("change", async () => {
    if (!current) return;
    tour = await api("PATCH", `/api/tours/${tour.id}`, { startScene: $("isStart").checked ? current.id : (tour.scenes.find((x) => x.id !== current.id) || current).id });
    syncCurrent(); renderAll();
  });
  async function remake(url, body, msg) {
    await api("POST", `/api/tours/${tour.id}/scenes/${current.id}/${url}`, body);
    toast(msg);
    await refresh(); renderAll(); poll();
  }
  for (const b of $$("#details .seg.fill button")) b.addEventListener("click", () => {
    if (!ready(current) || (current.fill || "room") === b.dataset.fill) return;
    remake("restitch", { fill: b.dataset.fill }, "Remaking the room…");
  });
  for (const b of $$("#details .seg.lens2 button")) b.addEventListener("click", () => {
    if (!current || (current.lens || "auto") === b.dataset.lens || busy(current)) return;
    remake("restitch", { lens: b.dataset.lens }, "Remaking the room…");
  });
  for (const b of $$("#details .seg.ai button")) b.addEventListener("click", () => {
    if (!current || busy(current)) return;
    const now = current.mode === "ai" ? ((current.ai && current.ai.kind) || "gaps") : "off";
    if (now === b.dataset.ai) return;
    remake("ai", { kind: b.dataset.ai }, b.dataset.ai === "off" ? "Back to your photos only…" : "Asking the AI…");
  });
  $("deleteRoom").addEventListener("click", async () => {
    if (!current || !confirm(`Delete "${current.name}"? Its photos and links will be removed.`)) return;
    await api("DELETE", `/api/tours/${tour.id}/scenes/${current.id}`);
    current = null;
    await refresh();
    current = tour.scenes[0] || null;
    renderAll();
  });
  $("showReal").addEventListener("change", () => viewer.setShowMask($("showReal").checked));
  $("setStart").addEventListener("click", async () => {
    current.initialView = viewer.getView();
    await api("PATCH", `/api/tours/${tour.id}/scenes/${current.id}`, { initialView: current.initialView });
    toast("Visitors will see this view when they enter the room.");
  });
  $("errorRetake").addEventListener("click", () => openAddDialog());

  // ------------------------------------------------------ picking on stage --
  let pendingPick = null;
  const PICK_TEXT = {
    link: "Click the doorway or path that leads to the next room.",
    info: "Click the thing you want to tell visitors about.",
    blur: "Click everything you want blurred. Drag a spot to move it.",
  };
  function startPick(kind) {
    picking = kind;
    $("pickText").textContent = PICK_TEXT[kind];
    $("pickHint").hidden = false;
    for (const b of ["addLink", "addInfo", "addBlur"]) $(b).classList.toggle("on", b === { link: "addLink", info: "addInfo", blur: "addBlur" }[kind]);
    document.querySelector(".stage").classList.add("picking");
  }
  $("addLink").addEventListener("click", () => {
    if (tour.scenes.filter((x) => x.id !== current.id).length === 0) { toast("Add another room first, then link to it."); return; }
    startPick("link");
  });
  $("addInfo").addEventListener("click", () => startPick("info"));
  $("addInfo2").addEventListener("click", () => { if (ready(current)) startPick("info"); });
  $("addBlur").addEventListener("click", () => (picking === "blur" ? stopPick() : startPick("blur")));
  $("cancelPick").addEventListener("click", stopPick);
  function stopPick() {
    picking = null;
    $("pickHint").hidden = true;
    for (const b of ["addLink", "addInfo", "addBlur"]) $(b).classList.remove("on");
    document.querySelector(".stage").classList.remove("picking");
  }
  function onPick(yaw, pitch) {
    if (!picking) return;
    const kind = picking;
    if (kind === "blur") {
      current.look.blur = current.look.blur || [];
      current.look.blur.push({ yaw, pitch, radius: 4 });
      setViewerHotspots(); lookDirty(); renderLook();
      return;
    }
    stopPick();
    if (kind === "info") {
      current.info = current.info || [];
      current.info.push({ id: rid(), yaw, pitch, title: "", text: "", url: "" });
      saveScene({ info: clean(current.info) });
      setViewerHotspots(); setTab("info"); renderInfo();
      const last = $$("#infoList input.t").pop(); if (last) last.focus();
      return;
    }
    pendingPick = { yaw, pitch };
    const others = tour.scenes.filter((x) => x.id !== current.id);
    $("targetList").replaceChildren(...others.map((o) => el("button", { type: "button", onclick: () => chooseTarget(o.id) },
      el("span", { class: "thumb", style: ready(o) ? `background-image:url("${panoUrl(tour.id, o, "preview.jpg")}")` : "" }),
      el("span", {}, o.name))));
    $("linkDialog").showModal();
  }
  $("cancelLink").addEventListener("click", () => $("linkDialog").close());
  async function chooseTarget(id) {
    $("linkDialog").close();
    tour = await api("POST", `/api/tours/${tour.id}/scenes/${current.id}/links`,
      { target: id, yaw: pendingPick.yaw, pitch: pendingPick.pitch, returnLink: $("returnLink").checked });
    syncCurrent();
    renderDetails(); setViewerHotspots();
    toast($("returnLink").checked ? "Link added, with a way back. Drag either arrow to adjust it." : "Link added. Drag the arrow to move it.");
  }

  // ------------------------------------------------------------- look tab --
  let luts = [];
  async function loadLuts() {
    luts = await api("GET", "/api/luts").catch(() => []);
    $("gLut").replaceChildren(el("option", { value: "" }, "None"), ...luts.map((l) => el("option", { value: l }, l.replace(/\.cube$/i, ""))));
  }
  loadLuts();
  function renderLook() {
    const s = current; if (!s) return;
    const g = s.look.grade || {};
    $("gAuto").checked = g.auto !== false;
    for (const [id, k] of [["gBright", "brightness"], ["gWarm", "warmth"], ["gPunch", "punch"]]) {
      $(id).value = g[k] || 0; $("o" + id.slice(1)).textContent = (+(g[k] || 0)).toFixed(2);
    }
    $("gLut").value = g.lut || "";
    $("autoFaces").checked = !!s.look.autoBlurFaces;
    $("nadirOn").checked = !!(s.look.nadir && s.look.nadir.enabled);
    $("nadirOn").disabled = !tour.logo;
    $("nadirNote").textContent = tour.logo ? "Covers the tripod or your feet with your logo." : "Covers the tripod or your feet. Add a logo in Design first.";
    const n = (s.look.blur || []).length;
    $("blurCount").textContent = n ? `${n} blurred spot${n === 1 ? "" : "s"}. Drag one to move it. ` : "Use Blur under the room to hide number plates, photos or anything private.";
    if (n) $("blurCount").append(el("button", { type: "button", class: "link", onclick: () => { s.look.blur = []; setViewerHotspots(); lookDirty(); renderLook(); } }, "Remove all"));
  }
  function readLook() {
    const s = current;
    return {
      grade: { auto: $("gAuto").checked, brightness: +$("gBright").value, warmth: +$("gWarm").value, punch: +$("gPunch").value, lut: $("gLut").value || null },
      autoBlurFaces: $("autoFaces").checked,
      blur: (s.look.blur || []).map(({ yaw, pitch, radius }) => ({ yaw, pitch, radius })),
      nadir: Object.assign({}, s.look.nadir || {}, { enabled: $("nadirOn").checked }),
    };
  }
  function lookDirty() { $("applyLook").classList.add("pulse"); }
  for (const id of ["gBright", "gWarm", "gPunch"]) $(id).addEventListener("input", () => { $("o" + id.slice(1)).textContent = (+$(id).value).toFixed(2); lookDirty(); });
  for (const id of ["gAuto", "gLut", "autoFaces", "nadirOn"]) $(id).addEventListener("change", lookDirty);
  $("applyLook").addEventListener("click", async () => {
    if (!current || busy(current)) return;
    $("applyLook").classList.remove("pulse");
    await api("PATCH", `/api/tours/${tour.id}/scenes/${current.id}`, { look: readLook(), apply: true });
    toast("Applying the new look…");
    await refresh(); renderAll(); poll();
  });
  $("matchRooms").addEventListener("click", async () => {
    try { await api("POST", `/api/tours/${tour.id}/match`); toast("Evening out brightness across all rooms…"); await refresh(); renderAll(); poll(); }
    catch (e) { toast(e.message); }
  });
  $("lutUpload").addEventListener("click", async () => {
    const f = await pickFile(".cube"); if (!f) return;
    const fd = new FormData(); fd.append("file", f);
    try { luts = await api("POST", "/api/luts", fd); await loadLuts(); $("gLut").value = f.name.replace(/[^A-Za-z0-9_.-]/g, "_"); lookDirty(); }
    catch (e) { toast(e.message); }
  });

  // ------------------------------------------------------------- info tab --
  function renderInfo() {
    const s = current; if (!s) return;
    const list = s.info || [];
    $("infoList").replaceChildren(...list.map((i) => {
      const t = el("input", { class: "t", value: i.title || "", placeholder: "Title, e.g. Bosch oven", maxlength: 80 });
      const d = el("textarea", { rows: 3, placeholder: "What visitors should know", maxlength: 1000 }); d.value = i.text || "";
      const u = el("input", { value: i.url || "", placeholder: "Link (optional) https://…", maxlength: 300 });
      const sp = el("span", { class: "spell" });
      const upd = () => { i.title = t.value; i.text = d.value; i.url = u.value; saveScene({ info: clean(list) }, 600); };
      t.addEventListener("input", upd); u.addEventListener("input", upd);
      d.addEventListener("input", () => { upd(); clearTimeout(spellTimer); spellTimer = setTimeout(() => spell(t.value + " " + d.value, sp), 700); });
      t.addEventListener("change", setViewerHotspots);
      return el("li", {}, t, d, u, sp, el("div", { class: "row" },
        el("button", { type: "button", class: "link", onclick: () => viewer.lookAt(i.yaw, i.pitch) }, "Show"),
        el("button", { type: "button", class: "link danger", onclick: () => { s.info = list.filter((x) => x !== i); saveScene({ info: clean(s.info) }); renderInfo(); setViewerHotspots(); } }, "Remove")));
    }));
  }

  // ----------------------------------------------------------- add room --
  let mode = "photos", files = [], lens = "auto", aiKind = "gaps", scanFile = null, capture = null, capTimer = null;
  for (const b of $$("#addDialog .seg.lens button")) b.addEventListener("click", () => {
    lens = b.dataset.lens;
    for (const x of $$("#addDialog .seg.lens button")) x.classList.toggle("on", x === b);
  });
  for (const b of $$("#addDialog .seg.aikind button")) b.addEventListener("click", () => {
    aiKind = b.dataset.ai;
    for (const x of $$("#addDialog .seg.aikind button")) x.classList.toggle("on", x === b);
    renderPicked();
  });
  $("addRoom").addEventListener("click", () => openAddDialog());
  function openAddDialog() {
    files = []; scanFile = null; $("newRoomName").value = ""; $("addError").hidden = true;
    setMode("photos"); renderPicked();
    $("addDialog").showModal();
  }
  for (const b of $$("#addDialog .methods button")) b.addEventListener("click", () => setMode(b.dataset.mode));
  $("mode360").addEventListener("click", () => setMode("360"));
  function setMode(m) {
    mode = m;
    for (const b of $$("#addDialog .methods button")) { b.classList.toggle("on", b.dataset.mode === m); b.setAttribute("aria-checked", b.dataset.mode === m); }
    $("mode360").classList.toggle("on", m === "360");
    $("paneFiles").hidden = !["photos", "ai", "360"].includes(m);
    $("paneGuided").hidden = m !== "guided";
    $("paneScan").hidden = m !== "scan";
    $("fileInput").multiple = m !== "360";
    $("lensRow").hidden = !(m === "photos" || m === "ai");
    $("aiRow").hidden = m !== "ai";
    $("tips").hidden = m === "360";
    $("dropTitle").textContent = m === "360" ? "Drop your 360° photo here" : "Drop your photos here";
    $("submitAdd").hidden = m === "guided";
    $("submitAdd").textContent = m === "scan" ? "Import scan" : "Make room";
    if (m === "360") files = files.slice(0, 1);
    if (m === "guided") startCapture(); else stopCapture();
    renderPicked();
  }
  $("cancelAdd").addEventListener("click", () => { stopCapture(); $("addDialog").close(); });
  $("addDialog").addEventListener("close", stopCapture);
  $("fileInput").addEventListener("change", () => { addFiles($("fileInput").files); $("fileInput").value = ""; });
  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); addFiles(e.dataTransfer.files); });
  function addFiles(list) {
    const imgs = [...list].filter((f) => /^image\//.test(f.type) || /\.(hei[cf]|jpe?g|png|webp|tiff?)$/i.test(f.name));
    files = mode === "360" ? imgs.slice(0, 1) : files.concat(imgs);
    renderPicked();
  }
  const dropScan = $("dropScan");
  $("scanInput").addEventListener("change", () => { scanFile = $("scanInput").files[0] || null; renderPicked(); });
  dropScan.addEventListener("dragover", (e) => { e.preventDefault(); dropScan.classList.add("over"); });
  dropScan.addEventListener("dragleave", () => dropScan.classList.remove("over"));
  dropScan.addEventListener("drop", (e) => { e.preventDefault(); dropScan.classList.remove("over"); scanFile = [...e.dataTransfer.files].find((f) => /\.zip$/i.test(f.name)) || null; renderPicked(); });
  function need() { return mode === "360" ? 1 : mode === "ai" && aiKind === "full" ? 1 : 2; }
  function renderPicked() {
    if (mode === "scan") {
      $("submitAdd").disabled = !scanFile;
      $("scanSub").textContent = scanFile ? `${scanFile.name} (${(scanFile.size / 1e6).toFixed(1)} MB)` : "In 3D Model Anything, open the room, tap Share, and send the .zip to this computer.";
      return;
    }
    const n = need();
    $("submitAdd").disabled = files.length < n;
    $("dropSub").textContent = files.length
      ? `${files.length} photo${files.length === 1 ? "" : "s"} chosen${files.length < n ? `, add at least ${n - files.length} more` : ""}`
      : "or click to choose them";
    $("pickThumbs").replaceChildren(...files.map((f, i) => {
      const canShow = !/\.hei[cf]$/i.test(f.name);
      const d = el("div", { class: "ph", title: f.name }, canShow ? "" : f.name,
        el("button", { type: "button", "aria-label": `Remove ${f.name}`, onclick: () => { files.splice(i, 1); renderPicked(); } }, "×"));
      if (canShow) { const u = URL.createObjectURL(f); d.style.backgroundImage = `url("${u}")`; }
      return d;
    }));
  }
  $("submitAdd").addEventListener("click", async () => {
    $("submitAdd").disabled = true;
    const label = $("submitAdd").textContent;
    $("submitAdd").textContent = "Uploading…";
    try {
      if (mode === "scan") {
        const fd = new FormData(); fd.append("file", scanFile, scanFile.name);
        await api("POST", `/api/tours/${tour.id}/scan`, fd);
        $("addDialog").close();
        toast("Reading the scan. Rooms appear as they're ready.");
        await refresh(); renderAll(); poll(true);
      } else {
        const fd = new FormData();
        fd.append("name", $("newRoomName").value);
        fd.append("mode", mode);
        fd.append("lens", lens);
        fd.append("ai", aiKind);
        for (const f of files) fd.append("photos", f, f.name);
        const s = await api("POST", `/api/tours/${tour.id}/scenes`, fd);
        $("addDialog").close();
        await refresh();
        selectScene(s.id);
        poll();
      }
    } catch (e) {
      $("addError").textContent = e.message; $("addError").hidden = false;
    } finally {
      $("submitAdd").textContent = label;
      renderPicked();
    }
  });

  async function startCapture() {
    $("qrBox").replaceChildren(el("div", { class: "spinner dark" }));
    $("captureUrl").textContent = ""; $("captureState").textContent = "";
    try {
      capture = await api("POST", `/api/tours/${tour.id}/capture`, { name: $("newRoomName").value });
    } catch (e) { $("captureState").textContent = e.message; return; }
    const box = $("qrBox");
    if (capture.qr) { box.innerHTML = capture.qr; } else box.replaceChildren(el("p", { class: "muted small" }, "Type the address below on your phone."));
    $("captureUrl").textContent = capture.url;
    $("captureState").textContent = "Waiting for your phone…";
    clearInterval(capTimer);
    capTimer = setInterval(async () => {
      if (!capture) return;
      const st = await api("GET", `/api/tours/${tour.id}/capture/${capture.token}`).catch(() => null);
      if (!st) return;
      if (st.finished) {
        stopCapture(); $("addDialog").close();
        await refresh(); selectScene(st.finished); poll();
        toast("Your phone's room arrived. Making it now.");
      } else if (st.shots) $("captureState").textContent = `${st.shots} photo${st.shots === 1 ? "" : "s"} received from your phone…`;
    }, 1500);
  }
  function stopCapture() { clearInterval(capTimer); capTimer = null; capture = null; }

  // ------------------------------------------------------------ syncing --
  function syncCurrent() {
    if (current) current = tour.scenes.find((s) => s.id === current.id) || null;
  }
  async function refresh() {
    const keepId = current && current.id;
    const keep = current ? { hotspots: current.hotspots, info: current.info, blur: current.look.blur } : null;
    tour = await api("GET", `/api/tours/${tour.id}`);
    syncCurrent();
    if (current && keepId === current.id && keep) { current.hotspots = keep.hotspots; current.info = keep.info; current.look.blur = keep.blur; }
    renderRooms();
  }
  async function poll(force) {
    clearTimeout(pollTimer);
    if (!tour) return;
    const working = tour.scenes.some(busy) || Object.values(tour.jobs || {}).some((j) => j.status === "working");
    if (!working && !force) return;
    pollTimer = setTimeout(async () => {
      const before = current && current.status + current.progress;
      const n = tour.scenes.length;
      await refresh();
      if (!current && tour.scenes.length) current = tour.scenes[0];
      renderStage(); renderJobs();
      if (!current || current.status + current.progress !== before || tour.scenes.length !== n) renderDetails();
      poll();
    }, 1200);
  }

  // ------------------------------------------------------------ preview --
  function openPreview() {
    if (!tour.scenes.some(ready)) { toast("Make at least one room first."); return; }
    const room = current && ready(current) ? `#room=${current.id}` : "";
    $("previewFrame").src = `/play/${tour.id}/?t=${Date.now()}${room}`;
    $("preview").hidden = false;
  }
  $("closePreview").addEventListener("click", () => { $("preview").hidden = true; $("previewFrame").src = "about:blank"; });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("preview").hidden) $("closePreview").click(); });

  // ------------------------------------------------------------- design --
  let presets = null, designTimer;
  $("openDesign").addEventListener("click", openDesign);
  async function openDesign() {
    if (!presets) presets = await api("GET", "/api/presets");
    $("presetList").replaceChildren(...Object.entries(presets).map(([k, p]) => el("button", { type: "button", "data-k": k, class: "preset" + (tour.theme.preset === k ? " on" : ""), onclick: () => setTheme(Object.assign(JSON.parse(JSON.stringify(p)), { preset: k })) },
      el("span", { class: "sw", style: `background:${p.colors.panel};color:${p.colors.text};border-color:${p.colors.accent}` }, el("i", { style: `background:${p.colors.accent}` }), "Aa"),
      el("span", {}, p.name))));
    fillDesign();
    $("designNotes").textContent = "";
    $("designDialog").showModal();
    refreshDesignFrame();
  }
  function fillDesign() {
    const t = tour.theme;
    $("dAccent").value = t.colors.accent; $("dPanel").value = t.colors.panel; $("dText").value = t.colors.text;
    $("dOpacity").value = t.colors.panelOpacity; $("dFont").value = t.font; $("dHotspot").value = t.hotspot;
    $("dBar").value = t.bar; $("dShape").value = t.buttonShape; $("dLogoCorner").value = t.logo.corner;
    $("dRooms").value = t.roomList.show ? t.roomList.side : "hide";
    $("logoImg").hidden = !tour.logo; $("logoRemove").hidden = !tour.logo;
    if (tour.logo) $("logoImg").src = `/media/${tour.id}/brand/${tour.logo}?v=${Date.now()}`;
    for (const b of $$("#presetList .preset")) b.classList.toggle("on", b.dataset.k === t.preset);
  }
  async function setTheme(theme) {
    const r = await api("PATCH", `/api/tours/${tour.id}`, { theme });
    tour.theme = r.theme;
    if (r.notes && r.notes.length) $("designNotes").textContent = r.notes.join(" ");
    fillDesign(); refreshDesignFrame();
  }
  function readDesign() {
    const t = JSON.parse(JSON.stringify(tour.theme));
    t.colors.accent = $("dAccent").value; t.colors.panel = $("dPanel").value; t.colors.text = $("dText").value;
    t.colors.panelOpacity = +$("dOpacity").value; t.font = $("dFont").value; t.hotspot = $("dHotspot").value;
    t.bar = $("dBar").value; t.buttonShape = $("dShape").value; t.logo.corner = $("dLogoCorner").value;
    if ($("dRooms").value === "hide") t.roomList.show = false; else { t.roomList.show = true; t.roomList.side = $("dRooms").value; }
    return t;
  }
  for (const id of ["dAccent", "dPanel", "dText", "dOpacity", "dFont", "dHotspot", "dBar", "dShape", "dLogoCorner", "dRooms"])
    $(id).addEventListener("change", () => { clearTimeout(designTimer); designTimer = setTimeout(() => setTheme(readDesign()), 150); });
  $("designGo").addEventListener("click", async () => {
    const text = $("designText").value.trim(); if (!text) return;
    $("designGo").disabled = true; $("designNotes").textContent = "Designing…";
    try {
      const r = await api("POST", `/api/tours/${tour.id}/design`, { text });
      await setTheme(r.theme);
      $("designNotes").textContent = (r.notes.join(" ") || "Done.") + (r.how === "rules" ? "" : ` (${r.how})`);
    } catch (e) { $("designNotes").textContent = e.message; }
    $("designGo").disabled = false;
  });
  $("designText").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("designGo").click(); } });
  function refreshDesignFrame() {
    if (!tour.scenes.some(ready)) { $("designFrame").srcdoc = "<p style='font:14px system-ui;color:#666;padding:20px'>Make a room to see the player here.</p>"; return; }
    $("designFrame").removeAttribute("srcdoc");
    $("designFrame").src = `/play/${tour.id}/?t=${Date.now()}`;
  }
  $("logoUpload").addEventListener("click", async () => {
    const f = await pickFile("image/png,image/jpeg,image/svg+xml,image/webp"); if (!f) return;
    const fd = new FormData(); fd.append("kind", "logo"); fd.append("file", f);
    try { tour = await api("POST", `/api/tours/${tour.id}/brand`, fd); syncCurrent(); fillDesign(); refreshDesignFrame(); }
    catch (e) { toast(e.message); }
  });
  $("logoRemove").addEventListener("click", async () => { tour = await api("DELETE", `/api/tours/${tour.id}/brand/logo`); syncCurrent(); fillDesign(); refreshDesignFrame(); });
  $("designDone").addEventListener("click", () => $("designDialog").close());

  // ---------------------------------------------------------- floor plan --
  let planPick = null;
  $("openPlan").addEventListener("click", () => { planPick = (current && current.id) || null; renderPlan(); $("planDialog").showModal(); });
  function renderPlan() {
    const p = tour.plan;
    $("planRemove").hidden = !p;
    $("planHelp").textContent = p && p.source === "scan"
      ? "Made from your scan, with real measurements. Rooms from the scan are already placed; pick any other room and click where it is."
      : "Upload a floor plan image, then pick a room on the left and click where it is on the plan.";
    $("planRooms").replaceChildren(...tour.scenes.map((s) => el("button", { type: "button", class: (planPick === s.id ? "on " : "") + (s.map ? "placed" : ""), onclick: () => { planPick = s.id; renderPlan(); } },
      el("span", { class: "dot" }), s.name)));
    const st = $("planStage");
    if (!p) { st.replaceChildren(el("p", { class: "muted" }, "No floor plan yet.")); return; }
    const img = el("img", { src: `/media/${tour.id}/brand/${p.image}?v=${tour.updated}`, alt: "Floor plan", draggable: "false" });
    const wrap = el("div", { class: "plan-img" }, img);
    for (const s of tour.scenes) {
      if (!s.map) continue;
      wrap.append(el("span", { class: "pin" + (s.id === planPick ? " on" : ""), style: `left:${s.map.x * 100}%;top:${s.map.y * 100}%`, title: s.name }, el("i", {}, s.name)));
    }
    wrap.addEventListener("click", async (e) => {
      if (!planPick) { toast("Pick a room on the left first."); return; }
      const r = img.getBoundingClientRect();
      const map = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
      await api("PATCH", `/api/tours/${tour.id}/scenes/${planPick}`, { map });
      await refresh();
      const i = tour.scenes.findIndex((s) => s.id === planPick);
      const next = tour.scenes.slice(i + 1).find((s) => !s.map);
      if (next) planPick = next.id;
      renderPlan();
    });
    st.replaceChildren(wrap);
  }
  $("planUpload").addEventListener("click", async () => {
    const f = await pickFile("image/png,image/jpeg,image/svg+xml,image/webp"); if (!f) return;
    const fd = new FormData(); fd.append("kind", "plan"); fd.append("file", f);
    try { tour = await api("POST", `/api/tours/${tour.id}/brand`, fd); syncCurrent(); renderPlan(); }
    catch (e) { toast(e.message); }
  });
  $("planRemove").addEventListener("click", async () => {
    if (!confirm("Remove the floor plan? Room positions on it are cleared too.")) return;
    tour = await api("DELETE", `/api/tours/${tour.id}/brand/plan`); syncCurrent(); renderPlan();
  });
  $("planDone").addEventListener("click", () => $("planDialog").close());

  // ------------------------------------------------------------- publish --
  let settings = null;
  async function openPublish() {
    settings = await api("GET", "/api/settings");
    const pub = settings.publish || {};
    $("pubTarget").textContent = pub.target === "vercel"
      ? "Puts the tour online as its own Vercel site. Publishing again updates the same link."
      : pub.target === "r2"
      ? `Uploads to your Cloudflare R2 bucket "${(pub.r2 || {}).bucket || "?"}". Each publish is a new version; the link never changes.`
      : `Saves a website folder in ${pub.folder}. Choose Vercel or Cloudflare R2 in Settings to get a public link.`;
    showPublished();
    $("publishDialog").showModal();
  }
  function showPublished() {
    const p = tour.published;
    $("pubUrl").hidden = !p;
    if (p) {
      $("pubUrl").replaceChildren(/^https?:/.test(p.url) ? el("a", { href: p.url, target: "_blank", rel: "noopener" }, p.url) : el("span", {}, p.url),
        el("button", { type: "button", class: "link", onclick: () => navigator.clipboard.writeText(p.url).then(() => toast("Link copied")) }, "Copy"));
    }
    const j = (tour.jobs || {}).publish;
    $("pubState").textContent = j ? j.message : p ? `Version ${p.version}, published ${new Date(p.at * 1000).toLocaleString()}` : "";
    $("pubGo").textContent = p ? "Publish changes" : "Publish";
    $("pubGo").disabled = !!(j && j.status === "working");
  }
  $("openPublish").addEventListener("click", openPublish);
  $("pubGo").addEventListener("click", async () => {
    try {
      await api("POST", `/api/tours/${tour.id}/publish`);
      $("pubGo").disabled = true;
      const t = setInterval(async () => {
        await refresh();
        showPublished(); renderJobs();
        const j = (tour.jobs || {}).publish;
        if (!j || j.status !== "working") clearInterval(t);
      }, 1000);
    } catch (e) { toast(e.message); }
  });
  $("dlGo").addEventListener("click", () => {
    toast("Preparing your tour download…");
    const a = el("a", { href: `/api/tours/${tour.id}/export`, download: "" });
    document.body.append(a); a.click(); a.remove();
  });
  $("pubClose").addEventListener("click", () => $("publishDialog").close());

  // ------------------------------------------------------------- settings --
  let pubTarget = "folder";
  $("openSettings").addEventListener("click", async () => {
    settings = await api("GET", "/api/settings");
    const p = settings.publish || {};
    pubTarget = p.target || "folder";
    $("sFolder").value = p.folder || "";
    const r2 = p.r2 || {};
    $("sAcc").value = r2.account || ""; $("sBucket").value = r2.bucket || ""; $("sKey").value = r2.key || "";
    $("sSecret").value = r2.secret || ""; $("sBase").value = r2.publicBase || "";
    const vc = p.vercel || {};
    $("sVToken").value = vc.token || ""; $("sVTeam").value = vc.team || "";
    $("lanInfo").textContent = `Phones on your Wi-Fi reach Easy Tour at ${settings.lanUrl}. If the phone can't open it, allow Python through Windows Firewall for private networks.`;
    setPubTarget(pubTarget);
    renderAi();
    $("settingsDialog").showModal();
  });
  function setPubTarget(t) {
    pubTarget = t;
    for (const b of $$(".seg.pubtarget button")) b.classList.toggle("on", b.dataset.t === t);
    $("fFolder").hidden = t !== "folder"; $("fR2").hidden = t !== "r2"; $("fVercel").hidden = t !== "vercel";
  }
  for (const b of $$(".seg.pubtarget button")) b.addEventListener("click", () => setPubTarget(b.dataset.t));
  async function renderAi() {
    $("aiStatus").replaceChildren(el("li", {}, "Checking…"));
    const s = await api("GET", "/api/ai/status").catch(() => null);
    if (!s) { $("aiStatus").replaceChildren(el("li", { class: "bad" }, "Could not check.")); return; }
    const row = (ok, text) => el("li", { class: ok ? "ok" : "bad" }, text);
    const g = (s.gpus || [])[0];
    $("aiStatus").replaceChildren(
      row(!!g && s.plan.level !== "cpu", g ? `Graphics card: ${g.name}${g.vramGB ? ` (${g.exact ? "" : "at least "}${g.vramGB} GB)` : ""}` : "No graphics card found, so AI runs on the processor"),
      ...(g ? [el("li", { class: "note" }, s.plan.text)] : []),
      row(s.comfy, s.comfy ? `ComfyUI is running${s.comfyGpu ? ` on ${s.comfyGpu.name}` : ""}` : "ComfyUI isn't running (needed for whole-room AI)"),
      row(s.workflows.gaps, s.workflows.gaps ? "Fill-gaps workflow added" : "No fill-gaps workflow yet"),
      row(s.workflows.full, s.workflows.full ? "Whole-room workflow added" : "No whole-room workflow yet"),
      row(s.lama && s.onnxruntime, s.lama ? "Small gap filler installed (works without a GPU)" : "Small gap filler not installed"),
      row(s.ollama, s.ollama ? `Ollama: ${s.ollamaModels.slice(0, 4).join(", ") || "no models"}` : "Ollama isn't running (optional: describes rooms for the AI and powers Design → Describe it)"));
    $("lamaGo").hidden = s.lama;
  }
  $("lamaGo").addEventListener("click", async () => {
    await api("POST", "/api/ai/lama");
    $("lamaGo").disabled = true;
    const t = setInterval(async () => {
      const st = await api("GET", "/api/ai/lama");
      $("lamaGo").textContent = st.message || "Installing…";
      if (st.status !== "working") { clearInterval(t); $("lamaGo").disabled = false; renderAi(); if (st.status === "error") toast(st.message); }
    }, 1000);
  });
  for (const [id, kind] of [["wfGaps", "gaps"], ["wfFull", "full"]]) $(id).addEventListener("click", async () => {
    const f = await pickFile(".json,application/json"); if (!f) return;
    const fd = new FormData(); fd.append("file", f);
    try { await api("POST", `/api/ai/workflow/${kind}`, fd); toast("Workflow added."); renderAi(); } catch (e) { toast(e.message); }
  });
  $("settingsCancel").addEventListener("click", () => $("settingsDialog").close());
  $("settingsSave").addEventListener("click", async () => {
    await api("PUT", "/api/settings", { publish: { target: pubTarget, folder: $("sFolder").value,
      r2: { account: $("sAcc").value, bucket: $("sBucket").value, key: $("sKey").value, secret: $("sSecret").value, publicBase: $("sBase").value },
      vercel: { token: $("sVToken").value, team: $("sVTeam").value } } });
    $("settingsDialog").close(); toast("Settings saved.");
  });

  async function deleteTour() {
    if (!confirm(`Delete the whole tour "${tour.name}"? This cannot be undone.`)) return;
    await api("DELETE", `/api/tours/${tour.id}`);
    tour = null; current = null;
    location.hash = "#/";
  }
})();
