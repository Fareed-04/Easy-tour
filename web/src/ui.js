// Tiny DOM helpers. Text always goes in as text, never as HTML.
export function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") n.className = v;
    else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k.nodeType ? k : document.createTextNode(String(k)));
  return n;
}

export function icon(name) {
  const paths = {
    plus: "M12 5v14M5 12h14",
    back: "M15 18l-6-6 6-6",
    camera: "M4 8h3l2-3h6l2 3h3v11H4zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    photos: "M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5M15 9.5a1.5 1.5 0 1 0 0-.01",
    sphere: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
    cube: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5",
    link: "M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1",
    eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    share: "M12 3v12M7 8l5-5 5 5M5 14v6h14v-6",
    edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
    play: "M7 4l13 8-13 8z",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    pin: "M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12zM12 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
    star: "M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z",
  };
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "ic"); svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", paths[name] || ""); svg.append(p);
  return svg;
}

let toastTimer = 0;
export function toast(msg) {
  let t = document.querySelector(".toast");
  if (!t) { t = el("div", { class: "toast", role: "status" }); document.body.append(t); }
  t.textContent = msg; t.classList.add("on");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 3200);
}

// Bottom sheet with a list of choices; resolves with the chosen value or null.
export function sheet(title, items) {
  return new Promise((resolve) => {
    const close = (v) => { back.classList.remove("on"); setTimeout(() => back.remove(), 200); resolve(v); };
    const list = el("div", { class: "sheet-list" }, items.map((it) =>
      el("button", { class: "sheet-item" + (it.danger ? " danger" : ""), onclick: () => close(it.value) },
        it.icon ? el("span", { class: "sheet-ic" }, icon(it.icon)) : null,
        el("span", { class: "sheet-txt" }, el("b", {}, it.label), it.note ? el("small", {}, it.note) : null))));
    const panel = el("div", { class: "sheet", role: "dialog", "aria-label": title }, el("div", { class: "sheet-grip" }), el("h3", {}, title), list,
      el("button", { class: "btn ghost wide", onclick: () => close(null) }, "Cancel"));
    const back = el("div", { class: "sheet-back", onclick: (e) => { if (e.target === back) close(null); } }, panel);
    document.body.append(back);
    requestAnimationFrame(() => back.classList.add("on"));
  });
}

export function prompt(title, value = "", placeholder = "") {
  return new Promise((resolve) => {
    const input = el("input", { class: "field", value, placeholder, maxlength: "80" });
    const close = (v) => { back.classList.remove("on"); setTimeout(() => back.remove(), 200); resolve(v); };
    const form = el("form", { class: "sheet", onsubmit: (e) => { e.preventDefault(); close(input.value.trim() || null); } },
      el("div", { class: "sheet-grip" }), el("h3", {}, title), input,
      el("div", { class: "row gap" }, el("button", { type: "button", class: "btn ghost", onclick: () => close(null) }, "Cancel"), el("button", { class: "btn" }, "Save")));
    const back = el("div", { class: "sheet-back", onclick: (e) => { if (e.target === back) close(null); } }, form);
    document.body.append(back);
    requestAnimationFrame(() => { back.classList.add("on"); input.focus(); input.select(); });
  });
}

export function confirmBox(title, text, yes = "Delete") {
  return sheet(title, [{ label: yes, note: text, value: true, danger: true, icon: "trash" }]);
}

export const fmtPct = (x) => `${Math.round(x * 100)}%`;
