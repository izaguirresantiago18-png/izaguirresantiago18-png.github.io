// rx_app/web/static/campo/campo_app.js
// Field walk on the tablet, made to work without signal: every lot's prescription is kept in the tablet,
// the GPS (or a tap on the map) says which check or zone you stand in, you type the plants counted and a
// comment. Counts are saved in the tablet first (CampoDB) and go to the PC by themselves as soon as the PC
// answers (CampoSync: from this page while it is open, from the service worker's background sync when
// Chrome sees signal again). Only IndexedDB is required: GPS, service worker, background sync, persistent
// storage and downloads are optional and degrade with a message (shared-HTML rules in CLAUDE.md).
(function () {
  "use strict";
  const CFG = window.CAMPO;
  const DB = window.CampoDB;
  const SYNC = window.CampoSync;
  const BACKEND = window.CampoBackend.create(CFG.backend);   // the cloud (Supabase), a file to share, or the PC
  const W = BACKEND.words;
  // A count is done once the other side has it: sent to the PC/cloud, or shared as a file (archivo mode).
  const isDone = (r) => (BACKEND.manual ? !!r.exportado_at : !!r.synced);
  const $ = (id) => document.getElementById(id);
  const GOOD_GPS_M = 15;
  const STALE_GPS_MS = 120000;
  const LIST_RESORT_M = 150;
  const AUTO_SYNC_MS = 60000;   // while the app is open and something is waiting, try the PC this often
  const PHOTO_MAX_PX = 1600, PHOTO_QUALITY = 0.8;
  const M2_PER_HA = 10000;
  // Same limits as the server (rx_app/campo/recuentos.py): a count saved here is never refused there.
  const LIMITS = { surcos: [1, 10], metros: [0.5, 100], surco: [0.15, 1.2] };
  // Same as the PC (rx_app/campo/recuentos.py) and the cloud (supabase_seguridad.sql): a count saved here
  // with a fix or a date they refuse would wait in the tablet forever.
  const GPS_BOX = { lat: [-56, -21], lon: [-74, -53] };
  const MIN_TOMADO = "2026-01-01";
  const nf0 = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 });
  const nf1 = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 1 });

  // After saving a count the unit stays put (the next repetition is usually in the same place): the GPS
  // only moves you to another unit if it puts you inside another check, or you walked this far away.
  const HOLD_RELEASE_M = 40;
  const LEGEND_OPEN_MAX = 6;   // dose rows that fit under the map without hiding the count card
  // What is usually counted in each crop, the first one by default. Maize 1/1000 ha = 10 m2 over the row
  // spacing (19,2 m at 0,52 m); soy 1 row of 5 m (1/12). A change is remembered for every lot of that crop.
  const PRESETS = {
    maiz: [{ key: "milesima", surcos: 1 }, { key: "1x10", surcos: 1, metros: 10 }, { key: "2x5", surcos: 2, metros: 5 }],
    soja: [{ key: "1x5", surcos: 1, metros: 5 }, { key: "2x5", surcos: 2, metros: 5 }, { key: "1x10", surcos: 1, metros: 10 }],
  };

  const state = { lot: null, pos: null, posAt: 0, manualUnit: false, hold: null, preset: null, photo: null, watch: null,
    map: null, reach: null, mapMode: "dosis", editing: null, hibrido: null };

  // ------------------------------------------------------------------ helpers --
  function toast(text, kind) {
    const el = $("toast");
    el.textContent = text;
    el.className = "msg campo-toast " + (kind === "error" ? "msg-error" : "msg-warning");
    el.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => (el.hidden = true), kind === "error" ? 8000 : 3500);
  }

  function uuid4() {
    // crypto.randomUUID needs a secure context; getRandomValues works everywhere.
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  function localISO(d) {
    const off = -d.getTimezoneOffset(), sign = off >= 0 ? "+" : "-", pad = (n) => String(Math.abs(n)).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:` +
      `${pad(d.getSeconds())}${sign}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
  }

  function when(iso) { return iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)} ${iso.slice(11, 16)}` : ""; }

  function plantsPerHa(contadas, surcos, metros, surcoM) {
    const area = surcos * metros * surcoM;
    return area > 0 && contadas >= 0 ? contadas / area * M2_PER_HA : null;
  }

  function objectiveLabel(lot) { return lot.cultivo === "maiz" ? "de logro" : "del objetivo"; }

  function kilo(v) { return Math.round(v / 1000) + "k"; }

  function button(text, onClick, secondary) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    if (secondary) b.className = "secondary";
    b.addEventListener("click", onClick);
    return b;
  }

  function lotView() { return !$("view-lote").hidden; }

  // Per-device display choices (theme, map colouring). Some viewers block storage: then they are just not
  // remembered, which is harmless.
  function localGet(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
  }
  function localSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* not remembered: see localGet */ }
  }

  function metresBetween(a, b) {
    const k = Math.PI / 180, x = (b.lon - a.lon) * k * Math.cos((a.lat + b.lat) / 2 * k), y = (b.lat - a.lat) * k;
    return Math.sqrt(x * x + y * y) * 6371000;
  }

  // A short buzz when the GPS moves you into another unit, so you notice without looking at the screen.
  function buzz() {
    try { if (navigator.vibrate) navigator.vibrate(120); } catch (e) { /* no vibration on this device */ }
  }

  // ------------------------------------------------------------------ theme --
  // Black is the Rx app's look; white reads better in full sun. Applied before the first paint by app.html.
  function setTema(tema) {
    const claro = tema === "claro";
    document.documentElement.dataset.tema = claro ? "claro" : "oscuro";
    localSet("campo-tema", claro ? "claro" : "oscuro");
    const b = $("btn-tema"), label = claro ? "Pasar a fondo negro" : "Pasar a fondo blanco";
    b.textContent = claro ? "☾" : "☀";
    b.title = label;
    b.setAttribute("aria-label", label);
  }

  function setMapMode(mode) {
    state.mapMode = window.CampoMap.MODES.includes(mode) ? mode : "dosis";
    localSet("campo-mapa", state.mapMode);
    document.querySelectorAll(".map-mode [data-modo]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.modo === state.mapMode)));
    if (state.map) state.map.setMode(state.mapMode);
    if (state.lot) renderLegend(state.lot);
  }

  function showTab(name) {
    ["avance", "recs"].forEach((n) => {
      const on = n === name;
      $("tab-" + n).classList.toggle("is-on", on);
      $("tab-" + n).setAttribute("aria-selected", String(on));
      $("pane-" + n).hidden = !on;
    });
  }

  // ------------------------------------------------------------- connection --
  // "sin señal" = the tablet has no network at all; "PC fuera de alcance" = network, but the PC did not
  // answer (no internet, PC off, or the app closed on the PC).
  function setNet() {
    const el = $("net");
    let st = "", text = "con señal";
    if (!navigator.onLine) { st = "offline"; text = "sin señal"; }
    else if (state.reach === true) { st = "online"; text = W.ok; }
    else if (state.reach === false) { st = "nopc"; text = W.away; }
    el.dataset.state = st;
    el.textContent = text;
  }

  function reached(ok) {
    state.reach = ok;
    setNet();
  }

  async function refreshPending() {
    const all = await DB.all("recuentos");
    const left = all.filter((r) => !isDone(r));
    const rejected = left.filter((r) => r.error).length;
    // deletions of counts already sent wait too (file: next file; cloud: deleteCount)
    const gone = BACKEND.manual || BACKEND.deleteCount
      ? (await DB.pref("borrados", [])).filter((g) => (BACKEND.manual ? !g.exportado_at : !g.synced)).length : 0;
    const n = left.length + gone;
    const el = $("pending");
    el.dataset.n = n;
    el.textContent = n ? `${n} sin enviar` + (rejected ? ` (${rejected} a revisar)` : "") : W.done;
    // File version: the button itself says how many are waiting.
    el.hidden = !!BACKEND.manual;
    if (BACKEND.manual) $("btn-sync").textContent = n ? `Enviar a la PC (${n})` : "Enviar a la PC";
    return all;
  }

  // ------------------------------------------------------------------- lots --
  // Every lot is kept in the tablet: with the PC in reach, new or re-imported lots are downloaded by
  // themselves, so nothing has to be remembered before leaving for the field.
  async function refreshLots() {
    let list;
    try {
      list = await BACKEND.lots();
    } catch (err) {
      return backendFailed(err);
    }
    reached(true);
    await DB.setPref("lista", list);
    const have = new Map((await DB.all("lotes")).map((l) => [l.id, l.version]));
    for (const l of list) {
      if (have.get(l.id) === l.version) continue;
      try {
        await DB.put("lotes", await BACKEND.lot(l.id));
      } catch (err) {
        return backendFailed(err);
      }
    }
    await DB.setPref("lotes_at", localISO(new Date()));
    return true;
  }

  // Out of reach: say so and carry on with what the tablet has. Not allowed: pair (PC) or log in (cloud).
  function backendFailed(err) {
    if (err instanceof window.CampoBackend.NeedsAuth) askAuth(err.message);
    else reached(false);
    return false;
  }

  // PC: the tablet is not paired, go to the pairing page. Cloud: the session is over; never take the screen
  // away in the middle of a lot, just offer to log in again (the counts keep being saved in the tablet).
  function askAuth(message) {
    if (BACKEND.kind === "pc") { location.href = CFG.scope + "vincular"; return; }
    reached(false);
    const btn = $("btn-relogin");
    if (btn.hidden) toast(message || "Iniciá sesión para enviar los recuentos.", "error");
    btn.hidden = false;
    btn.dataset.message = message || "";
  }

  // The lot list, made for the field (like choosing a mission in a game): the lot you are standing in on top
  // with its briefing (what is missing, Contar / Llegar / Compartir), then thin rows by distance (GPS) or by
  // region. Or the same lots on a map (Lista | Mapa), coloured by crop and state. Search and filter apply to
  // both. Counts as inside the lot (unitCounts).
  async function renderLots() {
    const list = await DB.pref("lista", []);
    const down = new Map((await DB.all("lotes")).map((l) => [l.id, l]));
    const recs = await refreshPending();
    const all = await DB.all("recuentos");
    const at = await DB.pref("lotes_at", null);
    const inTablet = list.length ? list.filter((l) => down.has(l.id)).length : down.size;
    $("lotes-info").textContent = inTablet ? `${inTablet} lotes en la tablet` + (at ? ` · actualizados ${when(at)}` : "") : "";
    const lots = list.length ? list : [...down.values()].map((l) => ({ id: l.id, nombre: l.nombre, region: l.region,
      cultivo: l.cultivo, material: l.material, n_unidades: l.unidades.length, n_contadas: 0 }));
    const box = $("lotes");
    if (!lots.length) {
      box.innerHTML = `<p class="hint">Todavía no hay lotes en la tablet: abrí la recorrida con conexión a ${W.where} (se bajan solos).</p>`;
      return;
    }
    const pos = state.pos && Date.now() - state.posAt < STALE_GPS_MS ? state.pos : null;
    state.listPos = pos;
    const rows = lots.map((l) => lotRow(l, down.get(l.id), all, recs, pos));
    const here = rows.find((r) => r.inside);
    const aqui = $("aqui");
    aqui.hidden = !here;
    if (here) aqui.replaceChildren(...briefing(here, "Estás acá"));
    if (here) aqui.dataset.cultivo = here.l.cultivo;
    const filtro = state.lotFilter || "todos", vista = state.lotVista || "lista";
    document.querySelectorAll("#lotes-filtro [data-f]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.f === filtro)));
    document.querySelectorAll("#lotes-vista [data-v]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === vista)));
    const q = fold($("lotes-q").value);
    const shown = rows.filter((r) => (!q || fold(`${r.l.nombre} ${r.l.region} ${r.l.material}`).includes(q))
      && (filtro === "todos" || (filtro === "completos") === (r.status === "completo")));
    box.hidden = vista === "mapa";
    $("lotes-mapa-box").hidden = vista !== "mapa";
    if (vista === "mapa") { renderLotsMap(shown, pos); return; }
    box.innerHTML = "";
    if (!shown.length) {
      box.innerHTML = '<p class="hint">Ningún lote con ese filtro o esa búsqueda.</p>';
      return;
    }
    const group = (title, items) => {
      const sec = document.createElement("section");
      sec.className = "region";
      sec.innerHTML = "<h2></h2><div class='lot-rows'></div>";
      sec.querySelector("h2").textContent = title;
      items.forEach((r) => sec.querySelector(".lot-rows").appendChild(lotLine(r, !!pos)));
      box.appendChild(sec);
    };
    // By region always. With GPS the closest region first and, inside each, the closest lot first; the
    // distance stays on every row. Without GPS, the regions and lots in the order the PC sends them.
    const rest = shown.filter((r) => r !== here);
    const far = (r) => r.metres ?? Infinity;
    if (pos) rest.sort((a, b) => far(a) - far(b));
    const regions = [];
    rest.forEach((r) => { if (!regions.includes(r.l.region)) regions.push(r.l.region); });
    regions.forEach((region) => group(region, rest.filter((r) => r.l.region === region)));
  }

  function fold(text) { return String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim(); }

  // One lot with its state: sin bajar, sin empezar, en curso, completo (every unit with its repetitions), and
  // what is missing (units short of their repetitions, how many repetitions in all).
  function lotRow(l, downloaded, all, recs, pos) {
    const REPS = window.CampoMap.REPS_TARGET;
    const local = new Set(recs.filter((r) => r.lote_id === l.id).map((r) => r.unidad_id));
    let counted, complete = false, total = 0, short = [], missing = 0;
    if (downloaded) {
      const per = unitCounts(downloaded, all.filter((r) => r.lote_id === l.id));
      counted = downloaded.unidades.filter((u) => per[u.id] > 0).length;
      short = downloaded.unidades.filter((u) => per[u.id] < REPS);
      missing = short.reduce((a, u) => a + REPS - per[u.id], 0);
      complete = downloaded.unidades.length > 0 && !short.length;
      total = Object.values(per).reduce((a, b) => a + b, 0);
    } else {
      counted = Math.max(l.n_contadas || 0, local.size);
    }
    const status = !downloaded ? "sinbajar" : complete ? "completo" : counted ? "curso" : "nuevo";
    const pin = downloaded ? window.CampoMap.place(downloaded) : null;
    const metres = pin && pos ? metresBetween(pos, pin) : null;
    const inside = !!(downloaded && pos && downloaded.contorno && window.CampoMap.contains(downloaded.contorno, pos.lat, pos.lon));
    return { l, downloaded, counted, total, status, metres, inside, pin, short, missing };
  }

  const STATUS_TEXT = { sinbajar: "Sin bajar", nuevo: "Sin empezar", curso: "En curso", completo: "Completo" };

  function distanceText(m) {
    if (m == null) return "";
    return m < 1000 ? `${Math.round(m / 10) * 10} m` : m < 10000 ? `${nf1.format(m / 1000)} km` : `${nf0.format(m / 1000)} km`;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // The briefing of one lot: what it is, how far along, what is missing, and its three actions.
  function briefing(row, kicker) {
    const { l, downloaded, counted, total, status, short, missing, metres } = row;
    const doses = downloaded ? [...new Set(downloaded.unidades.map((u) => u.densidad))].sort((a, b) => a - b) : [];
    const head = el("div", "brief-head");
    head.append(el("span", "hud-k", kicker), el("span", "brief-dist", kicker === "Estás acá" ? "" : distanceText(metres)));
    const meta = `${productName(l.material, l.cultivo)} · ${l.cultivo === "maiz" ? "maíz" : "soja"}` +
      (doses.length ? ` · ${kilo(doses[0])}${doses.length > 1 ? "-" + kilo(doses[doses.length - 1]) : ""} ${downloaded.dens_unidad}` : "");
    const bar = el("div", "brief-bar");
    const n = l.n_unidades || 1;
    bar.append(Object.assign(el("i"), { style: `flex:${counted}` }), Object.assign(el("i", "off"), { style: `flex:${n - counted}` }));
    const todo = status === "sinbajar" ? `Abrí la recorrida con conexión a ${W.where} para bajarlo.`
      : status === "completo" ? `Completo · ${total} recuentos`
        : status === "nuevo" ? `Sin empezar · ${l.n_unidades} unidades, ${window.CampoMap.REPS_TARGET} repeticiones en cada una`
        : short.length === 1 ? `Falta ${short[0].nombre} · ${missing} repetici${missing === 1 ? "ón" : "ones"}`
          : `${counted} de ${l.n_unidades} unidades · faltan ${missing} repeticiones en ${short.length} unidades`;
    const acts = el("div", "brief-acts");
    if (downloaded) {
      acts.appendChild(button(status === "completo" ? "Ver" : "Contar", () => { location.hash = "lote-" + l.id; }));
      addRouteLinks(acts, downloaded);
    }
    return [head, el("div", "brief-name", l.nombre), el("div", "brief-meta", meta), bar, el("div", "brief-todo", todo), acts];
  }

  // A thin row: crop colour, name, state, distance. Tapping it opens the lot.
  function lotLine(row, withDistance) {
    const { l, downloaded, counted, status, metres } = row;
    const line = el(downloaded ? "button" : "div", "lot-line" + (downloaded ? "" : " is-off"));
    if (downloaded) { line.type = "button"; line.addEventListener("click", () => { location.hash = "lote-" + l.id; }); }
    line.dataset.cultivo = l.cultivo;
    const main = el("span", "ll-main");
    const stateText = status === "curso" ? `${counted}/${l.n_unidades} · en curso` : STATUS_TEXT[status].toLowerCase();
    main.append(el("span", "ll-name", l.nombre),
      el("span", "ll-sub", `${productName(l.material, l.cultivo)} · ${stateText}`));
    line.append(main);
    if (status === "completo") line.append(el("span", "ll-tag", "Completo"));
    line.append(el("span", "ll-dist", withDistance ? distanceText(metres) : ""));
    line.dataset.st = status;
    return line;
  }

  // ---- B: every lot on one map, like a strategy game's campaign map ----------------------------------------
  // Crop colour; solid = started or complete, faint = not started. You on it. Tapping a lot shows its briefing.
  const LOT_COLOURS = { soja: "#009D57", maiz: "#005FAE" };
  function renderLotsMap(rows, pos) {
    if (!state.lotsMap) {
      state.lotsMap = L.map($("lotes-mapa"), { zoomControl: false, attributionControl: true, maxZoom: 18 });
      L.control.zoom({ position: "topright" }).addTo(state.lotsMap);
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        { maxZoom: 18, attribution: "Esri World Imagery" }).addTo(state.lotsMap);
      state.lotsLayer = L.layerGroup().addTo(state.lotsMap);
    }
    const map = state.lotsMap;
    map.invalidateSize();   // the box was hidden until now
    renderRegionChips(rows);
    const region = state.lotRegion && rows.some((r) => r.l.region === state.lotRegion) ? state.lotRegion : null;
    state.lotsLayer.clearLayers();
    const pts = [], regionPts = [];
    // the chosen region's lots drawn last, so they sit on top of the faded ones around them
    const ordered = rows.filter((r) => r.pin).sort((a, b) => (a.l.region === region) - (b.l.region === region));
    ordered.forEach((r) => {
      const c = LOT_COLOURS[r.l.cultivo] || LOT_COLOURS.soja;
      const started = r.status === "curso" || r.status === "completo";
      const chosen = r.l.id === state.lotsMapSel;   // the lot whose briefing is open: bigger, blue ring
      const out = region && r.l.region !== region;   // outside the chosen region: light, small, behind
      const m = L.circleMarker([r.pin.lat, r.pin.lon], { radius: chosen ? 16 : out ? 7 : r.status === "completo" ? 13 : 11,
        color: chosen ? "#1a8cff" : "#fff", weight: chosen ? 5 : out ? 1 : started ? 3 : 1.5,
        opacity: out ? 0.35 : 1, fillColor: out ? "#C8C8C8" : c, fillOpacity: out ? 0.3 : started ? 1 : 0.45 });
      if (!out && region) regionPts.push([r.pin.lat, r.pin.lon]);
      m.bindTooltip(r.l.nombre, { direction: "top", offset: [0, -10], className: "lot-tip" });
      m.on("click", () => { state.lotsMapSel = r.l.id; renderLots().catch(() => {}); });
      m.addTo(state.lotsLayer);
      pts.push([r.pin.lat, r.pin.lon]);
    });
    if (pos) {
      L.circleMarker([pos.lat, pos.lon], { radius: 8, color: "#fff", weight: 3, fillColor: "#1a8cff", fillOpacity: 1 }).addTo(state.lotsLayer);
      pts.push([pos.lat, pos.lon]);
    }
    // fit once to everything, and again every time the region changes (to its lots, or back to all)
    const fitKey = region || "*";
    if (pts.length && state.lotsMapFitted !== fitKey) {
      map.fitBounds(regionPts.length ? regionPts : pts, { padding: [40, 40], maxZoom: 13 });
      state.lotsMapFitted = fitKey;
    }
    const sel = state.lotsMapSel && rows.find((r) => r.l.id === state.lotsMapSel);
    if (sel) showMapCard(sel); else $("lotes-mapa-card").hidden = true;
  }

  // Todas + one button per region, on the map. Choosing one brings its lots forward and fades the rest.
  function renderRegionChips(rows) {
    const box = $("lotes-regiones");
    const regions = [];
    rows.forEach((r) => { if (!regions.includes(r.l.region)) regions.push(r.l.region); });
    const current = state.lotRegion || null;
    box.replaceChildren(...[null, ...regions].map((reg) => {
      const b = el("button", null, reg ? regionLabel(reg) : "Todas");
      b.type = "button";
      b.setAttribute("aria-pressed", String(reg === current));
      b.addEventListener("click", () => {
        state.lotRegion = reg;
        localSet("campo-region", reg || "");
        if (reg && state.lotsMapSel && !rows.some((r) => r.l.id === state.lotsMapSel && r.l.region === reg)) state.lotsMapSel = null;
        renderLots().catch(() => {});
      });
      return b;
    }));
  }

  function regionLabel(region) {
    return String(region).toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, sep, c) => sep + c.toUpperCase());   // CÓRDOBA NORTE -> Córdoba Norte
  }

  function showMapCard(row) {
    state.lotsMapSel = row.l.id;
    const card = $("lotes-mapa-card");
    card.replaceChildren(...briefing(row, STATUS_TEXT[row.status]));
    card.dataset.cultivo = row.l.cultivo;
    card.hidden = false;
  }

  // Google Maps from where you are to a point inside the lot, and the same link to send by WhatsApp.
  // A pin on the exact point (maps/search with coordinates), then «Cómo llegar» inside Maps. A directions
  // link (maps/dir) left the routing end to Google, which in the country can land km from the lot (1/12).
  function lotPin(lot) {
    const p = window.CampoMap.place(lot);
    if (!p) return null;
    const coords = `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
    return { coords, url: `https://www.google.com/maps/search/?api=1&query=${coords}` };
  }

  function linkButton(text, href) {
    const a = document.createElement("a");
    a.className = "button secondary";
    a.textContent = text;
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  }

  // The coordinates travel inside both links (the pin and the WhatsApp text): not printed on screen.
  function addRouteLinks(box, lot) {
    const pin = lotPin(lot);
    if (!pin) return;
    const shown = pin.coords.replace(",", ", ");
    box.appendChild(linkButton("Cómo llegar", pin.url));
    box.appendChild(linkButton("Compartir",
      "https://wa.me/?text=" + encodeURIComponent(`Lote ${lot.nombre} (${shown}): ${pin.url}`)));
  }

  // Product names as the brand writes them: soy with STINE (the base says «ST 46EA23»), maize with ST and
  // vip3 in lower case. Anything else (a competitor, a mix) is shown as it came.
  function productName(material, cultivo) {
    const m = String(material || "").trim();
    if (cultivo !== "maiz" && /^\d{2}[A-Z]{2}\d{2}\b/.test(m)) return "STINE " + m;   // a bare soy code: 48EC53
    if (!/^ST\s/i.test(m) || /^STINE\s/i.test(m)) return m;
    const rest = m.replace(/^ST\s+/i, "").replace(/\bVIP3\b/gi, "vip3");
    return (cultivo === "maiz" ? "ST " : "STINE ") + rest;
  }

  // -------------------------------------------------------------------- lot --
  async function openLot(id) {
    let lot = await DB.get("lotes", id);
    if (!lot && await refreshLots()) lot = await DB.get("lotes", id);
    if (!lot) {
      toast(`Ese lote todavía no está en la tablet: abrí la recorrida con conexión a ${W.where}.`, "error");
      location.hash = "";
      return;
    }
    state.lot = lot;
    state.editing = null;
    state.ambientes = window.CampoMap.ambientes(lot);
    state.points = new Map(lot.unidades.map((u) => [u.id, window.CampoMap.unitPoint(u)]));
    state.manualUnit = false;
    state.hold = null;
    state.cardUnit = undefined;
    document.body.dataset.cultivo = lot.cultivo;
    document.body.style.setProperty("--led", getComputedStyle(document.body).getPropertyValue(lot.cultivo === "maiz" ? "--led-maiz" : "--led-soja"));
    $("view-lotes").hidden = true;
    $("view-lote").hidden = false;
    window.scrollTo(0, 0);   // opened from far down the list: start at the map, not half way down the card
    $("lote-nombre").textContent = lot.nombre;
    $("lote-meta").textContent = `${productName(lot.material, lot.cultivo)} · ${lot.region} · Rx en ${lot.dens_unidad}`;
    $("lote-llegar").replaceChildren();
    addRouteLinks($("lote-llegar"), lot);
    $("r-obj-label").textContent = objectiveLabel(lot);
    fillUnits(lot);
    await setFormDefaults(lot);
    if (!state.map) state.map = window.CampoMap.create($("cmap"), { onUnitPick: pickUnit });
    state.map.setMode(state.mapMode);
    state.map.select(null);
    state.map.resize();
    state.map.draw(lot, await countsByUnit(lot));
    state.map.fit();
    renderLegend(lot);
    await renderRecs();
    startGps();
    if (state.pos) onPosition(state.pos);
    else if (!state.manualUnit) showWhere(null);
    compute();
  }

  function fillUnits(lot) {
    const sel = $("f-unidad");
    sel.innerHTML = '<option value="">Elegí la unidad…</option>';
    const sorted = [...lot.unidades].sort((a, b) => (a.tipo === b.tipo ? a.densidad - b.densidad || a.nombre.localeCompare(b.nombre)
      : a.tipo === "check" ? -1 : 1));
    sorted.forEach((u) => {
      const o = document.createElement("option");
      o.value = u.id;
      o.textContent = `${u.nombre} · ${u.tipo === "check" ? "check" : "ambiente"}`;
      sel.appendChild(o);
    });
  }

  // The strip on the map: one block per colour with its short label (dose, % or range). The full sentences
  // stay in the folded legend under the map.
  function renderScale(rows) {
    const box = $("map-scale");
    box.replaceChildren();
    rows.forEach((r) => {
      const seg = document.createElement("div");
      seg.className = "ms-seg";
      const sw = document.createElement("i");
      sw.style.background = r.colour;
      const label = document.createElement("span");
      label.textContent = r.short || "";
      seg.append(sw, label);
      box.appendChild(seg);
    });
    box.hidden = !rows.length;
  }

  // keepFold: redrawn after the counts load or change; the legend stays as the user left it (open or folded).
  function renderLegend(lot, keepFold) {
    const box = $("legend");
    box.innerHTML = "";
    const row = (swatchClass, colour, text) => {
      const div = document.createElement("div");
      div.className = "lg-row";
      const sw = document.createElement("i");
      sw.className = "sw " + swatchClass;
      if (colour) sw.style.background = colour;
      const span = document.createElement("span");
      span.textContent = text;
      div.append(sw, span);
      box.appendChild(div);
    };
    // "Híbrido" only exists for lots that mix hybrids; elsewhere the saved choice falls back to the dose.
    const mixed = window.CampoMap.hasMaterials(lot);
    const shown = state.mapMode === "material" && !mixed ? "dosis" : state.mapMode;
    const btnMat = document.querySelector('.map-mode [data-modo="material"]');
    // A soy lot sown with two planters colours by machine, not by hybrid.
    const machines = lot.unidades.some((u) => u.surco_m);
    if (btnMat) {
      btnMat.hidden = !mixed;
      btnMat.textContent = machines ? "Máquina" : "Híbrido";
      btnMat.title = machines ? "Máquina de cada franja" : "Híbrido de cada franja";
    }
    document.querySelectorAll(".map-mode [data-modo]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.modo === shown)));
    const rows = window.CampoMap.legend(lot, state.mapMode, state.means || {});
    rows.forEach((r) => row("fill", r.colour, r.text));
    renderScale(rows);
    if (state.mapMode === "logro" || state.mapMode === "recuento") {   // counted elsewhere (the PC has it): no mean here to colour it with
      const mine = new Set((state.recs || []).map((r) => r.unidad_id));
      if (lot.unidades.some((u) => ((state.counts || {})[u.id] || 0) > 0 && !mine.has(u.id))) {
        row("fill", window.CampoMap.NODATA, "Contado desde otra tablet (el dato está en la PC)");
      }
    }
    // A lot with many doses would push the count card off the screen: then the legend starts folded.
    const many = rows.length > LEGEND_OPEN_MAX;
    $("legend-sum").textContent = shown === "logro" ? "Referencias: logro del recuento"
      : shown === "recuento" ? "Referencias: plantas logradas (media de los recuentos de esta tablet)"
      : `Referencias: ${rows.length} ${shown === "material" ? (machines ? "máquinas" : "híbridos") : "dosis"}` + (many ? " (tocá para ver)" : "");
    if (!keepFold) $("legend-box").open = !many;
    if (lot.unidades.some((u) => u.tipo === "check")) row("hex", null, "Check: punteado = sin contar, borde blanco = contado; la línea fina de adentro es el núcleo seguro");
    hibridosOf(lot).forEach((h) => row("dot", window.CampoMap.hibridoColour(lot, h), `Recuento en ${h}`));
    row("sel", null, "La unidad donde estás contando");
    row("me", null, "Vos (el círculo es la precisión del GPS)");
  }

  async function setFormDefaults(lot) {
    const surco = await DB.pref("surco-" + lot.id, lot.surco_m);
    $("f-surco").value = surco;
    // Strips with their own row spacing: one spacing for the whole lot would be wrong for half of them.
    $("btn-surco-lote").closest(".backup-row").hidden = lot.unidades.some((u) => u.surco_m);
    renderChips(lot);
    const saved = await DB.pref("muestra-" + cropOf(lot), null);
    if (saved && saved.preset === "otro") {
      $("f-surcos").value = saved.surcos;
      $("f-metros").value = saved.metros;
      setPreset("otro", false);
    } else {
      setPreset(saved && presetOf(lot, saved.preset) ? saved.preset : defaultPreset(lot), false);
    }
    $("f-estadio").value = await DB.pref("estadio-" + lot.id, "");
    clearCount();
  }

  function cropOf(lot) { return lot.cultivo === "maiz" ? "maiz" : "soja"; }
  function presetsOf(lot) { return PRESETS[cropOf(lot)]; }
  function presetOf(lot, key) { return presetsOf(lot).find((p) => p.key === key); }
  function defaultPreset(lot) { return presetsOf(lot)[0].key; }

  function milesimaM(surco) { return surco > 0 ? Math.round(100 / surco) / 10 : null; }

  function presetMetros(p, surco) { return p.key === "milesima" ? milesimaM(surco) : p.metros; }

  function chipLabel(p, surco) {
    const m = presetMetros(p, surco);
    const base = `${p.surcos} surco${p.surcos === 1 ? "" : "s"} × ${m == null ? "—" : String(m).replace(".", ",")} m`;
    return p.key === "milesima" ? `${base} (1/1000 ha)` : base;
  }

  function renderChips(lot) {
    const box = $("muestra-chips");
    box.innerHTML = "";
    const surco = Number($("f-surco").value);
    [...presetsOf(lot), { key: "otro" }].forEach((p) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip secondary";
      b.dataset.preset = p.key;
      b.textContent = p.key === "otro" ? "Otro largo…" : chipLabel(p, surco);
      b.addEventListener("click", () => setPreset(p.key, true));
      box.appendChild(b);
    });
  }

  // Apply a sample choice; "otro" opens the three fields. Remembered per crop on the tablet.
  function setPreset(key, remember) {
    const lot = state.lot;
    const p = presetOf(lot, key);
    state.preset = p ? key : "otro";
    if (p) {
      $("f-surcos").value = p.surcos;
      $("f-metros").value = presetMetros(p, Number($("f-surco").value));
    }
    $("muestra-otro").hidden = state.preset !== "otro";
    document.querySelectorAll("#muestra-chips .chip").forEach((b) => {
      const on = b.dataset.preset === state.preset;
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-pressed", String(on));
    });
    if (remember) rememberSample();
    updateMuestra();
    compute();
  }

  function rememberSample() {
    const lot = state.lot;
    if (!lot || state.editing) return;   // correcting an old count does not change what you count next
    DB.setPref("muestra-" + cropOf(lot), { preset: state.preset, surcos: Number($("f-surcos").value), metros: Number($("f-metros").value) })
      .catch(() => toast("No se pudo recordar la muestra en la tablet: vale solo para este recuento.", "error"));
  }

  // The row spacing changed: 1/1000 ha changes its length, the chips their labels.
  function onSpacing() {
    const lot = state.lot;
    if (!lot) return;
    const surco = Number($("f-surco").value);
    if (state.preset === "milesima") $("f-metros").value = milesimaM(surco);
    document.querySelectorAll("#muestra-chips .chip").forEach((b) => {
      const p = presetOf(lot, b.dataset.preset);
      if (p) b.textContent = chipLabel(p, surco);
    });
    updateMuestra();
    compute();
  }

  // ------------------------------------------------- hybrid of the count (IHF JO) --
  // A lot sown with two hybrids whose limit nobody knows: every count says which one it was taken in.
  // Nothing is picked beforehand and the choice never carries to the next count (30/11: a choice that
  // stayed fixed went into the next unit's counts).
  function hibridosOf(lot) { return (lot && lot.hibridos) || []; }

  function renderHibridos() {
    const hibs = hibridosOf(state.lot), box = $("hib-chips");
    $("paso-hib").hidden = !hibs.length;
    box.replaceChildren();
    hibs.forEach((h) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip hib-chip" + (state.hibrido === h ? " is-on" : "");
      b.setAttribute("aria-pressed", String(state.hibrido === h));
      b.textContent = h;
      const dot = document.createElement("i");
      dot.className = "hib-dot";
      dot.style.background = window.CampoMap.hibridoColour(state.lot, h);
      b.prepend(dot);
      b.addEventListener("click", () => { state.hibrido = h; $("form-error").hidden = true; renderHibridos(); });
      box.appendChild(b);
    });
  }

  function hibridoMissing(lot) {
    const hibs = hibridosOf(lot);
    return hibs.length && !hibs.includes(state.hibrido)
      ? `Elegí el híbrido donde contaste: ${hibs.join(" o ")}.` : null;
  }

  function clearCount() {
    state.hibrido = null;
    renderHibridos();
    ["f-contadas", "f-dobles", "f-fallas", "f-obs"].forEach((id) => ($(id).value = ""));
    state.photo = null;
    $("f-foto").value = "";
    $("f-foto-prev").hidden = true;
    $("form-error").hidden = true;
  }

  // Counts per unit: what the PC already had when the lot was downloaded (or what this tablet sent,
  // whichever is more) plus what is still only in the tablet.
  async function countsByUnit(lot) {
    return unitCounts(lot, await DB.byLote(lot.id));
  }

  function unitCounts(lot, recs) {
    const synced = {}, pending = {};
    recs.forEach((r) => { const b = r.synced ? synced : pending; b[r.unidad_id] = (b[r.unidad_id] || 0) + 1; });
    const counts = {};
    lot.unidades.forEach((u) => (counts[u.id] = Math.max(u.n || 0, synced[u.id] || 0) + (pending[u.id] || 0)));
    return counts;
  }

  // Order of saving: tomado_at has seconds, so two counts in the same second keep their order by saved_ms.
  const byTime = (a, b) => (a.tomado_at === b.tomado_at ? (a.saved_ms || 0) - (b.saved_ms || 0) : a.tomado_at < b.tomado_at ? -1 : 1);

  function mean(vals) { return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null; }

  // CV % of the repetitions, only from MIN_N_FIRME (rx_app/campo/calc.py: with 2 counts the CV is noise).
  const MIN_N_FIRME = 3;
  function cv(vals) {
    if (vals.length < MIN_N_FIRME) return null;
    const m = mean(vals);
    const sd = Math.sqrt(vals.reduce((a, v) => a + (v - m) ** 2, 0) / (vals.length - 1));
    return m ? 100 * sd / m : null;
  }

  function pct(value, target) { return target ? Math.round(100 * value / target) + " %" : "—"; }

  const AMB_ORDER = ["Alta", "Media", "Baja"];

  // Avance: the checks in a table, one row per density of the Rx and one column per ambiente (Alta, Media,
  // Baja) when the Rx says it; one box per hexagon with its repetitions. Then the zones. A box is brighter
  // with 1, 2, 3+ repetitions; tapping it counts there.
  function renderAvance(lot, recs, counts) {
    const box = $("avance");
    box.innerHTML = "";
    const sel = selectedUnit();
    const amb = state.ambientes || new Map();
    const cell = (u, zone) => {
      const n = counts[u.id] || 0;
      const b = document.createElement("button");
      b.type = "button";
      b.className = `av-cell n${Math.min(n, 3)}` + (zone ? " zona" : "") + (sel && sel.id === u.id ? " is-sel" : "");
      b.textContent = zone ? `${kilo(u.densidad)} · ${n}` : String(n);
      b.title = `${u.nombre}: ${n} repetición(es)`;
      b.setAttribute("aria-label", b.title);
      b.addEventListener("click", () => { pickUnit(u); $("form").scrollIntoView({ behavior: "smooth", block: "start" }); });
      return b;
    };
    const label = (title, sub, cls) => {
      const div = document.createElement("div");
      div.className = cls || "av-label";
      div.innerHTML = "<b></b><span></span>";
      div.querySelector("b").textContent = title;
      div.querySelector("span").textContent = sub;
      return div;
    };
    const row = (title, sub, units, zone) => {
      const div = document.createElement("div");
      div.className = "av-row";
      const cells = document.createElement("div");
      cells.className = "av-cells";
      units.forEach((u) => cells.appendChild(cell(u, zone)));
      div.append(label(title, sub), cells);
      box.appendChild(div);
    };
    const byUnit = (u) => recs.filter((r) => r.unidad_id === u.id);
    const doseSub = (units, d) => {
      const m = mean(units.flatMap(byUnit).map((r) => r.pl_ha));
      return m == null ? "sin recuentos" : `${nf0.format(m)} · ${pct(m, d)}`;
    };
    const checks = lot.unidades.filter((u) => u.tipo === "check").sort((a, b) => a.nombre.localeCompare(b.nombre));
    const doses = [...new Set(checks.map((u) => u.densidad))].sort((a, b) => a - b);
    const cols = AMB_ORDER.filter((a) => checks.some((u) => amb.get(u.id) === a));
    if (cols.length && checks.some((u) => !amb.get(u.id))) cols.push(null);   // checks the Rx does not place
    if (cols.length) {
      const grid = document.createElement("div");
      grid.className = "av-table";
      grid.style.gridTemplateColumns = `92px repeat(${cols.length}, minmax(0, 1fr))`;
      grid.appendChild(document.createElement("div"));
      cols.forEach((a) => {
        // how the ambiente is doing overall: mean of each count's % of its own target
        const ratios = checks.filter((u) => (amb.get(u.id) || null) === a).flatMap(byUnit).map((r) => r.pl_ha / r.densidad);
        const m = mean(ratios);
        grid.appendChild(label(a || "Sin ambiente", m == null ? "sin recuentos" : `${Math.round(100 * m)} % del objetivo`, "av-head"));
      });
      doses.forEach((d) => {
        const units = checks.filter((u) => u.densidad === d);
        grid.appendChild(label(kilo(d), doseSub(units, d)));
        cols.forEach((a) => {
          const td = document.createElement("div");
          td.className = "av-cells";
          units.filter((u) => (amb.get(u.id) || null) === a).forEach((u) => td.appendChild(cell(u, false)));
          grid.appendChild(td);
        });
      });
      box.appendChild(grid);
    } else {
      doses.forEach((d) => {
        const units = checks.filter((u) => u.densidad === d);
        row(kilo(d), doseSub(units, d), units, false);
      });
      if (checks.length) {
        const note = document.createElement("p");
        note.className = "hint";
        note.textContent = "La Rx de este lote no indica si los checks son de alta, media o baja.";
        box.appendChild(note);
      }
    }
    const zones = lot.unidades.filter((u) => u.tipo === "zona").sort((a, b) => a.densidad - b.densidad);
    if (zones.length) {
      const m = mean(zones.flatMap(byUnit).map((r) => r.pl_ha));
      row("Zonas", m == null ? "sin recuentos" : `media ${nf0.format(m)}`, zones, true);
    }
  }

  // The unit card: name, target, each repetition already counted there, and their mean, % and CV.
  function renderUnitCard() {
    const lot = state.lot, u = selectedUnit();
    const reps = $("u-reps");
    reps.innerHTML = "";
    if (!lot || !u) {
      $("u-name").textContent = "Elegí dónde contar";
      $("f-unidad-info").textContent = "Pará en el hexágono o tocalo en el mapa";
      $("btn-save").textContent = "Guardar recuento";
      return;
    }
    $("u-name").textContent = u.nombre;
    $("f-unidad-info").textContent = `${u.tipo === "check" ? "Check" : "Ambiente"} · objetivo ${nf0.format(u.densidad)} ${lot.dens_unidad}` +
      (u.surco_m ? ` · surcos a ${String(u.surco_m).replace(".", ",")} m` : "");
    const mine = (state.recs || []).filter((r) => r.unidad_id === u.id).sort(byTime);
    mine.forEach((r, i) => {
      const chip = document.createElement("span");
      chip.className = "rep";
      chip.textContent = `R${i + 1} ${kilo(r.pl_ha)}`;
      chip.title = `${nf0.format(r.pl_ha)} pl/ha · ${r.contadas} plantas`;
      reps.appendChild(chip);
    });
    const next = document.createElement("span");
    next.className = "rep next";
    next.textContent = `R${mine.length + 1} …`;
    reps.appendChild(next);
    const elsewhere = ((state.counts || {})[u.id] || 0) - mine.length;
    if (elsewhere > 0) {   // counted from another tablet, or before this one was reinstalled: the PC has them
      const note = document.createElement("span");
      note.className = "u-stats";
      note.textContent = `${elsewhere} recuento${elsewhere === 1 ? "" : "s"} más en la PC (no están en esta tablet)`;
      reps.appendChild(note);
    }
    if (mine.length) {
      const vals = mine.map((r) => r.pl_ha), m = mean(vals), c = cv(vals);
      const stats = document.createElement("span");
      stats.className = "u-stats";
      const faltan = MIN_N_FIRME - mine.length;   // the counter sees it standing in the check, where it is cheap to fix
      stats.innerHTML = "Media <b></b> · <span class='p'></span>" + (c == null ? "" : " · CV <span class='c'></span>")
        + (faltan > 0 ? ` · faltan ${faltan} para dato firme` : "");
      stats.querySelector("b").textContent = nf0.format(m);
      stats.querySelector(".p").textContent = `${pct(m, u.densidad)} ${lot.cultivo === "maiz" ? "de logro" : "del objetivo"}`;
      if (c != null) stats.querySelector(".c").textContent = c.toFixed(1).replace(".", ",") + " %";
      reps.appendChild(stats);
    }
    $("btn-save").textContent = state.editing ? "Guardar cambios" : `Guardar R${mine.length + 1}`;
  }

  // Step 1 in big letters: how many metres of how many rows to count, and the area that makes.
  function updateMuestra() {
    const surcos = Number($("f-surcos").value), metros = Number($("f-metros").value), surco = Number($("f-surco").value);
    const box = $("muestra-big");
    box.innerHTML = "";
    const add = (tag, text) => { const e = document.createElement(tag); e.textContent = text; box.appendChild(e); return e; };
    if (!(surcos > 0 && metros > 0)) { add("span", "Elegí cuánto vas a contar"); return; }
    add("span", "Contá ");
    add("b", `${String(metros).replace(".", ",")} m`);
    add("span", surcos === 1 ? " de " : " en cada uno de ");
    add("b", `${surcos} surco${surcos === 1 ? "" : "s"}`);
    const area = surcos * metros * surco;
    if (area > 0) add("small", `= ${nf1.format(area)} m² a ${String(surco).replace(".", ",")} m entre surcos`
      + ` · cada planta vale ${nf0.format(10000 / area)} pl/ha`);   // the sample's resolution (B9)
    // the same, one line, next to the keypad (portrait): what to count without scrolling up to step 1
    $("dock-muestra").textContent = surcos > 0 && metros > 0
      ? `En ${String(metros).replace(".", ",")} m de ${surcos} surco${surcos === 1 ? "" : "s"} · ${String(surco).replace(".", ",")} m entre surcos` : "";
    const est = $("f-estadio").value;
    $("mas-sum").textContent = "Estadio, dobles y fallas (opcional)" + (est ? ` · ${est}` : "");
  }

  function onKey(k) {
    const input = $("f-contadas");
    if (k === "C") input.value = "";
    else if (k === "<") input.value = input.value.slice(0, -1);
    else if (input.value.length < 4) input.value = (input.value === "0" ? "" : input.value) + k;
    $("form-error").hidden = true;
    compute();
  }

  async function renderRecs() {
    const lot = state.lot;
    const recs = (await DB.byLote(lot.id)).sort((a, b) => byTime(b, a));
    state.recs = recs;
    const counts = await countsByUnit(lot);
    state.counts = counts;
    const done = lot.unidades.filter((u) => counts[u.id]).length;
    $("lote-avance").textContent = `${done} de ${lot.unidades.length}`;
    $("lote-avance").title = `${done} de ${lot.unidades.length} unidades con recuento`;
    $("lote-bar").style.width = (100 * done / lot.unidades.length) + "%";
    const means = {};
    lot.unidades.forEach((u) => {
      const m = mean(recs.filter((r) => r.unidad_id === u.id).map((r) => r.pl_ha));
      if (m != null) means[u.id] = m;
    });
    state.means = means;   // the "recuento" legend classes come from these
    $("hud-recs").textContent = nf0.format(Object.values(counts).reduce((a, b) => a + b, 0));
    // logro of the lot: mean over the units counted here of their mean against their own target
    const ratios = lot.unidades.filter((u) => means[u.id] != null).map((u) => means[u.id] / u.densidad);
    $("hud-logro").textContent = ratios.length ? Math.round(100 * mean(ratios)) + " %" : "—";
    renderNext();
    state.map.paintCounts(lot, counts, means);
    state.map.drawRecs(lot, recs);
    renderLegend(lot, true);   // the "counted elsewhere" row depends on this lot's counts
    $("recs-n").textContent = recs.length ? `(${recs.length})` : "";
    renderAvance(lot, recs, counts);
    renderUnitCard();
    const ul = $("rec-list");
    ul.innerHTML = recs.length ? "" : '<li class="hint">Todavía no hay recuentos en este lote.</li>';
    recs.forEach((r) => {
      const li = document.createElement("li");
      const obj = r.densidad ? Math.round(100 * r.pl_ha / r.densidad) + " %" : "—";
      li.innerHTML = "<div class='rec-main'><div><span class='amb'></span><b></b> · <span class='v'></span></div><div class='rec-sub'></div><div class='rec-obs'></div></div><span class='st'></span>";
      const amb = state.ambientes.get(r.unidad_id);
      if (amb) li.querySelector(".amb").textContent = amb;
      else li.querySelector(".amb").remove();
      li.querySelector("b").textContent = r.unidad_nombre + (r.hibrido ? " · " + r.hibrido : "");
      li.querySelector(".v").textContent = `${nf0.format(r.pl_ha)} pl/ha · ${obj}`;
      li.querySelector(".rec-sub").textContent = `${when(r.tomado_at)} · ${r.contadas} pl en ${r.surcos}×${String(r.metros).replace(".", ",")} m` +
        (r.estadio ? " · " + r.estadio : "") + (r.has_foto ? " · foto" : "") + (r.lat == null ? " · sin GPS" : "") +
        (r.error ? " · " + r.error : "");
      const obs = li.querySelector(".rec-obs");
      if (r.obs) obs.textContent = "“" + r.obs + "”";
      else obs.remove();
      const st = li.querySelector(".st");
      const done = isDone(r);
      st.textContent = done ? (BACKEND.manual ? "enviado" : "en " + W.where) : r.error ? "revisar" : "en la tablet";
      st.className = "st " + (done ? "ok" : r.error ? "err" : "");
      // A count already sent can be corrected or deleted where the other side takes the change: the file
      // version (next file) and the cloud (deleteCount). The PC-by-WiFi version only before it is sent.
      if (!done || BACKEND.manual || BACKEND.deleteCount) {
        const acts = document.createElement("div");
        acts.className = "rec-acts";
        acts.append(button("Editar", () => startEdit(r).catch((err) => toast(err.message, "error")), true),
          button("Borrar", () => removeRec(r).catch((err) => toast(err.message, "error")), true));
        li.appendChild(acts);
      }
      ul.appendChild(li);
    });
  }

  // A count the PC already has leaves a note (borrados) that goes in the next file, so it is deleted there too.
  async function removeRec(r) {
    if (!window.confirm(`¿Borrar el recuento de ${r.unidad_nombre} de las ${when(r.tomado_at)} (${r.contadas} plantas)?`)) return;
    const sent = !!(r.exportado_at || r.enviado_antes || r.synced);
    if (sent) {
      const gone = await DB.pref("borrados", []);
      gone.push({ uuid: r.uuid, lote_id: r.lote_id, borrado_at: localISO(new Date()), exportado_at: null, synced: false });
      await DB.setPref("borrados", gone);
    }
    await DB.del("recuentos", r.uuid);
    await DB.del("fotos", r.uuid);
    if (state.editing && state.editing.uuid === r.uuid) endEdit();
    toast(!sent ? "Recuento borrado." : BACKEND.manual ? "Recuento borrado. La PC lo borra en el próximo envío."
      : `Recuento borrado. Se borra en ${W.where} cuando haya señal.`);
    await refreshPending();
    await renderRecs();
    askBackgroundSync();
    autoSync();
  }

  // -------------------------------------------------------------------- GPS --
  function startGps() {
    if (state.watch !== null) return;
    if (!("geolocation" in navigator) || !window.isSecureContext) {
      setGps("Sin GPS", "bad", "Falta el ajuste de Chrome (ver la guía). Tocá el hexágono en el mapa o elegí la unidad.");
      return;
    }
    try {
      state.watch = navigator.geolocation.watchPosition(
        (p) => onPosition({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }),
        (err) => {
          if (err.code === 1) setGps("Sin permiso", "bad", "GPS sin permiso: habilitalo para Chrome");
          else setGps("Buscando…", "bad", "Buscando señal GPS");
          if (err.code === 1 && !state.manualUnit) showWhere(null);
        },
        { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
    } catch (err) {
      setGps("No disponible", "bad", "GPS no disponible en este navegador");
    }
  }

  // Short in the status bar (it has to read at a glance); the whole sentence on a long press / hover.
  function setGps(text, kind, long) {
    const el = $("gps");
    el.textContent = text;
    el.title = long || text;
    el.dataset.state = kind || "";
  }

  function onPosition(pos) {
    if (!inRange(pos.lat, GPS_BOX.lat) || !inRange(pos.lon, GPS_BOX.lon)) {   // e.g. 0, 0 before a real fix
      setGps("Buscando…", "bad", "El GPS dio una posición fuera de Argentina: esperando una buena");
      return;
    }
    state.pos = pos;
    state.posAt = Date.now();
    setGps(`±${Math.round(pos.acc)} m`, pos.acc > GOOD_GPS_M ? "bad" : "", `GPS ±${Math.round(pos.acc)} m`);
    // the list re-sorts by distance on the first fix and every LIST_RESORT_M walked or driven, not on every fix
    if (!$("view-lotes").hidden && (!state.listPos || metresBetween(pos, state.listPos) > LIST_RESORT_M)) {
      renderLots().catch(() => {});
    }
    if (!state.lot || !lotView()) return;
    state.map.setMe(pos.lat, pos.lon, pos.acc);
    renderNext();
    if (!state.manualUnit) {
      const hit = window.CampoMap.locate(state.lot, pos.lat, pos.lon);
      const cur = selectedUnit();
      if (gpsMoves(hit, cur, pos)) {
        if (cur) buzz();
        $("f-unidad").value = hit.unidad.id;
        state.hold = null;
      }
      showWhere(hit, pos);
      compute();
    }
  }

  // The GPS picks the unit you stand in, but never drops the one you have (leaving the lot, a jump of the
  // signal) and, right after a save, keeps it unless you walked into another check or well away from it.
  function gpsMoves(hit, cur, pos) {
    if (!hit.unidad) return false;
    if (!cur) return true;
    if (hit.unidad.id === cur.id) return false;
    if (!state.hold || state.hold.id !== cur.id) return true;
    if (hit.unidad.tipo === "check") return true;
    return state.hold.lat != null && metresBetween(pos, state.hold) > HOLD_RELEASE_M;
  }

  // The box above the form: where the GPS puts you, or the unit you chose by hand.
  function showWhere(hit, pos) {
    const el = $("where");
    el.innerHTML = "";
    const text = (t) => el.appendChild(document.createTextNode(t));
    const cur = selectedUnit();
    if (state.editing) {
      el.dataset.state = "edge";
      text(`Corrigiendo el recuento de las ${when(state.editing.tomado_at)}: cambiá lo que haga falta y guardá.`);
      el.appendChild(button("Cancelar", endEdit, true));
      return;
    }
    if (state.manualUnit) {
      el.dataset.state = cur ? "core" : "none";
      text(cur ? "Elegida a mano para este recuento: al guardar vuelve a mandar el GPS." : "Elegí la unidad.");
      if (state.pos) el.appendChild(button("Usar GPS", () => { state.manualUnit = false; state.hold = null; onPosition(state.pos); }, true));
      return;
    }
    if (!hit) {
      el.dataset.state = cur ? "core" : "none";
      text(cur ? "Sin GPS: sigue elegida esta unidad." : "Sin GPS todavía: tocá el hexágono en el mapa o elegí la unidad de la lista.");
      return;
    }
    const acc = pos ? ` · GPS ±${Math.round(pos.acc)} m` : "";
    if (!cur) {
      el.dataset.state = "outside";
      text("Fuera de las unidades de la Rx" + acc + ". Tocá la unidad en el mapa si corresponde.");
      return;
    }
    if (!hit.unidad || hit.unidad.id !== cur.id) {
      // kept on purpose (gpsMoves): say so, and offer the unit the GPS sees, if any
      el.dataset.state = "edge";
      text((hit.unidad ? `El GPS te ubica en ${hit.unidad.nombre}` : "Fuera de las unidades de la Rx") + acc + ` · sigue elegida ${cur.nombre}.`);
      const other = hit.unidad;
      if (other) el.appendChild(button(`Pasar a ${other.nombre}`, () => { state.hold = null; $("f-unidad").value = other.id; onPosition(state.pos); }, true));
      return;
    }
    const u = hit.unidad;
    // The unit's name is already the card's title: this line only says how sure the location is.
    let note = u.tipo === "check" ? "Dentro del hexágono" : "Dentro del ambiente";
    el.dataset.state = "core";
    if (u.tipo === "check" && hit.en_nucleo === false) {
      el.dataset.state = "edge";
      note += " · cerca del borde: entrá unos metros más";
    } else if (u.tipo === "check") {
      note += " · núcleo seguro";
    }
    if (pos && pos.acc > GOOD_GPS_M) { note += " · GPS impreciso"; el.dataset.state = "edge"; }
    text(note + acc);
  }

  function pickUnit(u) {
    state.manualUnit = true;
    state.hold = null;
    $("f-unidad").value = u.id;
    showWhere();
    compute();
    $("f-contadas").focus();
  }

  // ------------------------------------------------------------------- form --
  function selectedUnit() {
    const id = Number($("f-unidad").value);
    return state.lot && state.lot.unidades.find((u) => u.id === id);
  }

  function compute() {
    const lot = state.lot;
    if (!lot) return;
    const u = selectedUnit();
    if ((u && u.id) !== state.cardUnit) {   // the unit changed: its card, the highlighted box and hexagon follow
      state.cardUnit = u && u.id;
      // A strip with its own row spacing (two planters in one lot) sets it: the plants per metre counted
      // there only become pl/ha with that spacing. A count being edited keeps the spacing it was saved with.
      if (u && u.surco_m && !state.editing && Number($("f-surco").value) !== u.surco_m) {
        $("f-surco").value = u.surco_m;
        onSpacing();
      }
      renderUnitCard();
      if (state.recs) renderAvance(lot, state.recs, state.counts || {});
      if (state.map) state.map.select(u ? u.id : null);
    }
    updateMuestra();
    const pl = plantsPerHa(Number($("f-contadas").value), Number($("f-surcos").value), Number($("f-metros").value),
      Number($("f-surco").value));
    const typed = $("f-contadas").value !== "";
    $("r-plha").textContent = typed && pl != null ? nf0.format(pl) : "—";
    $("r-obj").textContent = typed && pl != null && u ? Math.round(100 * pl / u.densidad) + " %" : "—";
  }

  async function onPhoto(ev) {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      state.photo = await compress(file);
      const prev = $("f-foto-prev");
      prev.src = URL.createObjectURL(state.photo);
      prev.hidden = false;
    } catch (err) {
      state.photo = null;
      toast("No se pudo leer la foto: " + err.message, "error");
    }
  }

  function compress(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        const k = Math.min(1, PHOTO_MAX_PX / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * k);
        c.height = Math.round(img.naturalHeight * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        c.toBlob((b) => (b ? resolve(b) : reject(new Error("formato no soportado"))), "image/jpeg", PHOTO_QUALITY);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("formato no soportado")); };
      img.src = url;
    });
  }

  function formError(text) {
    const el = $("form-error");
    el.textContent = text;
    el.hidden = false;
  }

  function inRange(v, [lo, hi]) { return Number.isFinite(v) && v >= lo && v <= hi; }

  async function save(ev) {
    ev.preventDefault();
    if (state.editing) return saveEdit();
    const lot = state.lot, u = selectedUnit();
    const contadas = $("f-contadas").value, surcos = Number($("f-surcos").value), metros = Number($("f-metros").value);
    const surco = Number($("f-surco").value);
    if (!u) return formError("Elegí la unidad donde contaste (tocala en el mapa o en la lista).");
    if (Date.now() < Date.parse(MIN_TOMADO)) {
      return formError("La fecha de la tablet está mal: corregila en Ajustes → Fecha y hora antes de cargar.");
    }
    if (contadas === "" || !Number.isInteger(Number(contadas)) || Number(contadas) < 0) return formError("Cargá las plantas contadas (número entero).");
    if (!Number.isInteger(surcos) || !inRange(surcos, LIMITS.surcos)) return formError("Surcos: entre 1 y 10.");
    if (!inRange(metros, LIMITS.metros)) return formError("Metros: entre 0,5 y 100.");
    if (!inRange(surco, LIMITS.surco)) return formError("Distancia entre surcos: entre 0,15 y 1,2 m.");
    const noHib = hibridoMissing(lot);
    if (noHib) { $("paso-hib").scrollIntoView({ behavior: "smooth", block: "center" }); return formError(noHib); }
    // A fix older than this is not where the count was taken (the GPS may have stopped updating).
    const pos = state.pos && Date.now() - state.posAt < STALE_GPS_MS ? state.pos : null;
    const hit = pos ? window.CampoMap.locate(lot, pos.lat, pos.lon) : { unidad: null, en_nucleo: null };
    const inUnit = !!hit.unidad && hit.unidad.id === u.id;
    const rec = {
      uuid: uuid4(), lote_id: lot.id, unidad_id: u.id, momento: "implantacion", estadio: $("f-estadio").value || null,
      surcos, metros, surco_m: surco, contadas: Number(contadas),
      dobles: $("f-dobles").value === "" ? null : Number($("f-dobles").value),
      fallas: $("f-fallas").value === "" ? null : Number($("f-fallas").value),
      lat: pos ? pos.lat : null, lon: pos ? pos.lon : null, precision_m: pos ? Math.round(pos.acc * 10) / 10 : null,
      unidad_auto: !state.manualUnit && inUnit, en_nucleo: inUnit ? hit.en_nucleo : null,
      obs: $("f-obs").value.trim() || null, tomado_at: localISO(new Date()),
      ...(hibridosOf(lot).length ? { hibrido: state.hibrido } : {}),
      // local only
      pl_ha: plantsPerHa(Number(contadas), surcos, metros, surco), unidad_nombre: u.nombre, densidad: u.densidad,
      has_foto: !!state.photo, synced: false, error: null, saved_ms: Date.now(),
    };
    try {
      await DB.put("recuentos", rec);
      if (state.photo) await DB.put("fotos", { uuid: rec.uuid, blob: state.photo });
      await DB.setPref("surco-" + lot.id, surco);
      await DB.setPref("estadio-" + lot.id, rec.estadio || "");
    } catch (err) {
      return formError("No se pudo guardar en la tablet: " + err.message);
    }
    const n = (await DB.byLote(lot.id)).filter((r) => r.unidad_id === u.id).length;
    toast(`Guardado en la tablet: ${u.nombre}, repetición ${n} · ${nf0.format(rec.pl_ha)} pl/ha`);
    const before = (state.counts || {})[u.id] || 0;
    clearCount();
    rememberSample();
    // Picked by hand: it counts once, then the GPS decides again (1/12: a hand-picked unit that stayed
    // fixed took the counts of the next check). Picked by the GPS: it stays for the next repetition
    // unless you walk into another check or away (gpsMoves).
    state.hold = state.manualUnit ? null : { id: u.id, lat: pos ? pos.lat : null, lon: pos ? pos.lon : null };
    state.manualUnit = false;
    await refreshPending();
    await renderRecs();
    celebrate(lot, u, before);
    if (state.pos) onPosition(state.pos);
    else showWhere(null);
    askBackgroundSync();
    autoSync();
  }

  // ------------------------------------------------------- next unit, banner --
  const REPS = window.CampoMap.REPS_TARGET;
  const COMPASS = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"];
  const NEAR_M = 15;   // closer than this you are there: no line, no arrow

  function bearing(a, b) {
    const k = Math.PI / 180, y = Math.sin((b.lon - a.lon) * k) * Math.cos(b.lat * k);
    const x = Math.cos(a.lat * k) * Math.sin(b.lat * k) - Math.sin(a.lat * k) * Math.cos(b.lat * k) * Math.cos((b.lon - a.lon) * k);
    return (Math.atan2(y, x) / k + 360) % 360;
  }

  // The unit to walk to next: the closest one still short of its repetitions (with GPS), else the first one
  // in the avance order. Tapping the strip picks it, for counting without GPS.
  function nextUnit(lot) {
    const counts = state.counts || {};
    const short = lot.unidades.filter((u) => (counts[u.id] || 0) < REPS && state.points && state.points.get(u.id));
    if (!short.length) return null;
    const pos = state.pos && Date.now() - state.posAt < STALE_GPS_MS ? state.pos : null;
    if (!pos) return { unit: short.sort((a, b) => (a.tipo === b.tipo ? 0 : a.tipo === "check" ? -1 : 1))[0], pos: null };
    const here = window.CampoMap.locate(lot, pos.lat, pos.lon).unidad;
    if (here && short.includes(here)) return { unit: here, pos, metres: 0 };
    const dist = (u) => metresBetween(pos, state.points.get(u.id));
    const unit = short.reduce((a, b) => (dist(b) < dist(a) ? b : a));
    return { unit, pos, metres: dist(unit) };
  }

  function renderNext() {
    const lot = state.lot, box = $("next");
    if (!lot || !state.map) return;
    const found = nextUnit(lot);
    box.hidden = !found;
    if (!found) { state.map.setTarget(null); state.nextId = null; return; }
    const { unit, pos, metres } = found;
    state.nextId = unit.id;
    const have = (state.counts || {})[unit.id] || 0, left = REPS - have;
    $("next-name").textContent = unit.nombre;
    $("next-sub").textContent = left === 1 ? "falta 1 repetición" : `faltan ${left} repeticiones`;
    const there = pos && metres < NEAR_M;
    const to = state.points.get(unit.id);
    const deg = pos && !there ? bearing(pos, to) : null;
    $("next-dir").textContent = there ? "●" : deg == null ? "" : "↑";
    $("next-dir").style.transform = deg == null ? "" : `rotate(${Math.round(deg)}deg)`;
    $("next-m").textContent = !pos ? "sin GPS" : there ? "estás acá"
      : (metres < 1000 ? `${Math.round(metres / 5) * 5} m` : `${nf1.format(metres / 1000)} km`) + ` · ${COMPASS[Math.round(deg / 45) % 8]}`;
    state.map.setTarget(pos && !there ? pos : null, to);
  }

  // A unit that just reached its repetitions, or the whole lot: a big word on the map and a double buzz,
  // so you know without reading. Once per crossing, not on every later count.
  function celebrate(lot, u, before) {
    const counts = state.counts || {};
    const now = counts[u.id] || 0;
    if (!(before < REPS && now >= REPS)) return;
    const all = lot.unidades.every((x) => (counts[x.id] || 0) >= REPS);
    const el = $("map-banner");
    el.textContent = all ? "Lote completo" : `${u.nombre} completa`;
    el.dataset.kind = all ? "lote" : "unidad";
    el.hidden = false;
    clearTimeout(state.bannerT);
    state.bannerT = setTimeout(() => { el.hidden = true; }, all ? 5000 : 2500);
    try { if (navigator.vibrate) navigator.vibrate(all ? [120, 80, 120, 80, 240] : [80, 60, 80]); } catch (e) { /* no vibration */ }
  }

  // ---------------------------------------------------------- correct a count --
  // Load a saved count into the form; saving changes it instead of adding a new one. Where and when it
  // was taken stay; the PC gets the change in the next file (archivo) because it is pending again.
  async function startEdit(r) {
    state.editing = r;
    state.manualUnit = true;
    state.hold = null;
    $("f-unidad").value = r.unidad_id;
    $("f-surco").value = r.surco_m;
    onSpacing();
    const lot = state.lot;
    const p = presetsOf(lot).find((x) => x.surcos === r.surcos && presetMetros(x, r.surco_m) === r.metros);
    if (!p) { $("f-surcos").value = r.surcos; $("f-metros").value = r.metros; }
    setPreset(p ? p.key : "otro", false);
    $("f-contadas").value = r.contadas;
    $("f-dobles").value = r.dobles == null ? "" : r.dobles;
    $("f-fallas").value = r.fallas == null ? "" : r.fallas;
    $("f-obs").value = r.obs || "";
    $("f-estadio").value = r.estadio || "";
    state.hibrido = r.hibrido || null;
    renderHibridos();
    state.photo = null;
    const foto = await DB.get("fotos", r.uuid);
    $("f-foto-prev").hidden = !foto;
    if (foto) $("f-foto-prev").src = URL.createObjectURL(foto.blob);
    showWhere();
    compute();
    renderUnitCard();   // same unit as before: compute() does not redraw the card, and the button must say so
    $("form").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function endEdit() {
    state.editing = null;
    state.manualUnit = false;
    clearCount();
    setFormDefaults(state.lot).catch(() => {});
    renderUnitCard();
    if (state.pos) onPosition(state.pos);
    else showWhere(null);
  }

  async function saveEdit() {
    const r = state.editing, u = selectedUnit();
    const contadas = $("f-contadas").value, surcos = Number($("f-surcos").value), metros = Number($("f-metros").value);
    const surco = Number($("f-surco").value);
    if (!u) return formError("Elegí la unidad de este recuento.");
    if (contadas === "" || !Number.isInteger(Number(contadas)) || Number(contadas) < 0) return formError("Cargá las plantas contadas (número entero).");
    if (!Number.isInteger(surcos) || !inRange(surcos, LIMITS.surcos)) return formError("Surcos: entre 1 y 10.");
    if (!inRange(metros, LIMITS.metros)) return formError("Metros: entre 0,5 y 100.");
    if (!inRange(surco, LIMITS.surco)) return formError("Distancia entre surcos: entre 0,15 y 1,2 m.");
    const noHib = hibridoMissing(state.lot);
    if (noHib) return formError(noHib);
    const moved = u.id !== r.unidad_id;
    Object.assign(r, {
      unidad_id: u.id, unidad_nombre: u.nombre, densidad: u.densidad, estadio: $("f-estadio").value || null,
      surcos, metros, surco_m: surco, contadas: Number(contadas),
      dobles: $("f-dobles").value === "" ? null : Number($("f-dobles").value),
      fallas: $("f-fallas").value === "" ? null : Number($("f-fallas").value),
      obs: $("f-obs").value.trim() || null, pl_ha: plantsPerHa(Number(contadas), surcos, metros, surco),
      ...(hibridosOf(state.lot).length ? { hibrido: state.hibrido } : {}),
      // another unit: whether its GPS fell in that unit's safe core, recomputed from where it was taken
      unidad_auto: moved ? false : r.unidad_auto,
      en_nucleo: moved ? (r.lat != null && u.nucleo ? window.CampoMap.contains(u.nucleo, r.lat, r.lon) : null) : r.en_nucleo,
      has_foto: r.has_foto || !!state.photo, editado_at: localISO(new Date()), error: null,
      // pending again so the change is sent; remember it was sent once, for a later deletion (removeRec)
      enviado_antes: r.enviado_antes || r.exportado_at || (r.synced ? "nube" : null), exportado_at: null, synced: false,
    });
    try {
      await DB.put("recuentos", r);
      if (state.photo) await DB.put("fotos", { uuid: r.uuid, blob: state.photo });
    } catch (err) {
      return formError("No se pudo guardar en la tablet: " + err.message);
    }
    toast(`Recuento corregido: ${u.nombre} · ${nf0.format(r.pl_ha)} pl/ha.` +
      (BACKEND.manual ? " Va a la PC en el próximo envío." : ` Se envía a ${W.where} cuando haya señal.`));
    endEdit();
    await refreshPending();
    await renderRecs();
    askBackgroundSync();
    autoSync();
  }

  // ------------------------------------------------- spacing of the whole lot --
  // 2/12 Bertoni: the lot was counted at the default 0,52 and sown at 0,38; fixing it took one edit per
  // count. Same change as saveEdit (pending again, the PC logs before/after), only surco_m and pl_ha move;
  // metros stay as measured in the field. Counts the backend cannot correct any more are left as they are.
  function editable(r) { return !isDone(r) || BACKEND.manual || !!BACKEND.deleteCount; }

  function parseSpacing(text) {
    const v = Number(String(text || "").trim().replace(",", "."));
    return inRange(v, LIMITS.surco) ? Math.round(v * 100) / 100 : null;
  }

  async function changeLotSpacing() {
    const lot = state.lot;
    const recs = await DB.byLote(lot.id);
    const fmt = (v) => String(v).replace(".", ",");
    const asked = window.prompt("Distancia real entre surcos de este lote, en metros (por ejemplo 0,38):", fmt($("f-surco").value));
    if (asked === null) return;
    const surco = parseSpacing(asked);
    if (surco == null) return toast("Distancia entre surcos: entre 0,15 y 1,2 m.", "error");
    const todo = recs.filter((r) => r.surco_m !== surco);
    const blocked = todo.filter((r) => !editable(r));
    const change = todo.filter(editable);
    if (state.editing) endEdit();
    await DB.setPref("surco-" + lot.id, surco);
    $("f-surco").value = surco;
    onSpacing();
    if (!change.length) {
      return toast(blocked.length ? `${blocked.length === 1 ? "El recuento ya está" : `Los ${blocked.length} recuentos ya están`} en la PC y no se puede${blocked.length === 1 ? "" : "n"} cambiar desde acá.`
        : `Todos los recuentos ya estaban a ${fmt(surco)} m. Los próximos se cargan a ${fmt(surco)} m.`);
    }
    const from = [...new Set(change.map((r) => fmt(r.surco_m)))].join(" / ");
    if (!window.confirm(`¿Pasar ${change.length} recuento${change.length === 1 ? "" : "s"} de ${from} m a ${fmt(surco)} m entre surcos? ` +
      "Las pl/ha se recalculan; las plantas contadas y los metros no cambian.")) return;
    const now = localISO(new Date());
    for (const r of change) {
      Object.assign(r, {
        surco_m: surco, pl_ha: plantsPerHa(r.contadas, r.surcos, r.metros, surco), editado_at: now, error: null,
        enviado_antes: r.enviado_antes || r.exportado_at || (r.synced ? "nube" : null), exportado_at: null, synced: false,
      });
      await DB.put("recuentos", r);
    }
    const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
    toast(`${n(change.length, "recuento pasado", "recuentos pasados")} a ${fmt(surco)} m.` +
      (blocked.length ? ` ${n(blocked.length, "ya estaba en la PC y no se tocó", "ya estaban en la PC y no se tocaron")}.` : "") +
      (BACKEND.manual ? " Van a la PC en el próximo envío." : ` Se envían a ${W.where} cuando haya señal.`));
    await refreshPending();
    await renderRecs();
    askBackgroundSync();
    autoSync();
  }

  // ------------------------------------------------------------------- sync --
  async function syncNow(quiet) {
    if (!navigator.onLine) {
      setNet();
      if (!quiet) toast(`Sin señal: los recuentos quedan en la tablet y se envían solos cuando haya conexión con ${W.where}.`);
      return;
    }
    const btn = $("btn-sync");
    if (!quiet) btn.disabled = true;
    let result;
    try {
      result = await SYNC.run(BACKEND, { retryRejected: !quiet });
    } finally {
      btn.disabled = false;
    }
    if (result.stop === "unreachable") reached(false);
    else if (result.sent || result.bad) reached(true);
    await afterSync(result, quiet);
  }

  // A tablet clock off by more than this gets a warning that stays until it is fixed: the counts keep that time.
  const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

  function clockOffText(skew) {
    const min = Math.round(Math.abs(skew) / 60000);
    const amount = min >= 120 ? `${Math.round(min / 60)} horas` : `${min} minutos`;
    return `El reloj de la tablet está ${amount} ${skew > 0 ? "adelantado" : "atrasado"}: corregilo en Ajustes → ` +
      "Fecha y hora (activá «Fecha y hora automáticas»). Los recuentos se guardan con la hora de la tablet.";
  }

  async function checkClock() {
    if (!BACKEND.clock) return;
    const skew = await BACKEND.clock();
    if (skew == null) return;   // no comparison this time: keep what was shown
    const off = Math.abs(skew) > CLOCK_TOLERANCE_MS;
    $("reloj").hidden = !off;
    if (off) $("reloj").textContent = clockOffText(skew);
  }

  async function afterSync(r, quiet) {
    await refreshPending();
    if (r.stop !== "unreachable" && r.stop !== "unpaired") await checkClock();
    if (state.lot && lotView()) await renderRecs();
    else if (!$("view-lotes").hidden) await renderLots();
    if (r.stop === "unpaired") {
      if (BACKEND.kind === "pc") toast("La tablet no está vinculada: abrí la recorrida con conexión a la PC y cargá el código.", "error");
      else askAuth(r.message);
    } else if (r.bad) toast(`${r.sent} enviados, ${r.bad} con problemas: revisalos en la lista del lote.`, "error");
    else if (r.applied) toast(`${r.applied} corrección${r.applied === 1 ? "" : "es"} hecha${r.applied === 1 ? "" : "s"} en la PC, aplicada${r.applied === 1 ? "" : "s"} en la tablet.`);
    else if (r.sent) toast(`${r.sent} recuento${r.sent === 1 ? "" : "s"} enviado${r.sent === 1 ? "" : "s"} a ${W.where}.`);
    else if (!quiet) toast(r.stop === "unreachable"
      ? `Sin conexión con ${W.where}: los recuentos quedan en la tablet y se envían solos cuando haya conexión.`
      : "No hay recuentos pendientes.");
  }

  // ------------------------------------------------------------------ login (cloud) --
  // Only the cloud version asks for a user: the session stays in the tablet, so in the field (without
  // signal) the app opens straight away; the access token is renewed by itself when there is signal.
  function showLogin(message) {
    $("view-lote").hidden = true;
    $("view-lotes").hidden = true;
    $("view-login").hidden = false;
    const err = $("login-error");
    err.textContent = message || "";
    err.hidden = !message;
    // With lots already in the tablet you can go back and keep counting; they are sent after logging in.
    DB.all("lotes").then((lots) => { $("btn-login-back").hidden = !lots.length; }).catch(() => {});
    $("login-email").focus();
  }

  function leaveLogin() {
    $("view-login").hidden = true;
    route();
  }

  async function doLogin(ev) {
    ev.preventDefault();
    const btn = $("btn-login"), err = $("login-error");
    btn.disabled = true;
    err.hidden = true;
    try {
      if (BACKEND.kind === "archivo") await BACKEND.login($("login-pass").value);
      else await BACKEND.login($("login-email").value.trim(), $("login-pass").value);
      $("login-pass").value = "";
      $("view-login").hidden = true;
      $("btn-relogin").hidden = true;
      await showUser();
      route();
      await connect();
    } catch (e) {
      err.textContent = e instanceof window.CampoBackend.Unreachable
        ? "Sin conexión: para entrar la primera vez hace falta señal." : e.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }

  async function showUser() {
    const who = await BACKEND.user();
    $("who").textContent = who || "";
    $("btn-logout").hidden = !who;
  }

  async function logout() {
    const left = (await DB.all("recuentos")).filter((r) => !isDone(r)).length;
    const warn = left ? `\n\nHay ${left} recuento(s) sin enviar: quedan en la tablet y se envían cuando vuelvas a entrar.` : "";
    if (!window.confirm("¿Cerrar la sesión en esta tablet?" + warn)) return;
    await BACKEND.logout();
    await showUser();
    showLogin();
  }

  function autoSync() {
    if (BACKEND.manual) return;   // archivo mode: the user shares the file when it suits them
    if (document.visibilityState !== "visible") return;
    syncNow(true).catch(() => {});
  }

  // Chrome wakes the service worker when there is signal again, even with the app closed.
  function askBackgroundSync() {
    if (BACKEND.manual) return;
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.ready.then((reg) => reg.sync && reg.sync.register(CFG.syncTag)).catch(() => {});
  }

  async function syncAll() {
    await syncNow(false);
    if (await refreshLots() && !lotView()) await renderLots();
  }

  // ------------------------------------------------------------ archivo mode --
  // The login asks only for the recorrida code that opens the encrypted lots.
  function setupCodeLogin() {
    $("login-email").closest(".field").hidden = true;
    $("login-email").required = false;
    const pass = $("login-pass");
    pass.type = "text";
    pass.autocomplete = "off";
    pass.placeholder = "XXXX-XXXX-XXXX";
    pass.style.textTransform = "uppercase";
    document.querySelector("label[for=login-pass]").textContent = "Clave de la recorrida";
    $("login-hint").textContent = "Cargá una sola vez, con señal, la clave de 12 letras y números que te pasaron. " +
      "Después la app funciona sin señal.";
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  // Counts not shared yet (or all of them again when there is nothing new) as one file, photos included,
  // through Android's share sheet (WhatsApp, Gmail, Drive...) or as a download. The PC imports it with
  // importar_recuentos.bat; importing the same count twice does nothing.
  // The file the PC imports (importar_recuentos.bat): the counts with their photos. .txt because Android's
  // share sheet does not take .json files; the content is JSON all the same.
  // `gone`: counts the PC has that were deleted here, sent as {uuid, borrado: true} so the PC deletes them too.
  async function countsFile(recs, suffix, gone) {
    const out = [];
    for (const r of recs) {
      const row = {};
      SYNC.SEND_FIELDS.forEach((k) => (row[k] = r[k] === undefined ? null : r[k]));
      const foto = await DB.get("fotos", r.uuid);
      if (foto) row.foto_b64 = await blobToBase64(foto.blob);
      out.push(row);
    }
    (gone || []).forEach((g) => out.push({ uuid: g.uuid, lote_id: g.lote_id, borrado: true, borrado_at: g.borrado_at }));
    const stamp = localISO(new Date()).slice(0, 16).replace("T", "_").replace(":", "");
    return new File([JSON.stringify({ tipo: "recorrida_semilla_plantada", version: 1, exportado: localISO(new Date()),
      recuentos: out })], `recuentos_recorrida_${stamp}${suffix}.txt`, { type: "text/plain" });
  }

  function download(file) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function exportToPc() {
    const all = await DB.all("recuentos");
    const allGone = await DB.pref("borrados", []);
    let recs = all.filter((r) => !r.exportado_at);
    let gone = allGone.filter((g) => !g.exportado_at);
    const again = !recs.length && !gone.length;
    if (again) { recs = all; gone = allGone; }
    if (!recs.length && !gone.length) { toast("Todavía no hay recuentos para enviar."); return; }
    const file = await countsFile(recs, "", gone);
    let shared = false;
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: "Recuentos de la recorrida" });
        shared = true;
      }
    } catch (err) {
      if (err && err.name === "AbortError") { toast("No se envió nada."); return; }
    }
    if (!shared) download(file);
    const now = localISO(new Date());
    for (const r of recs) {
      r.exportado_at = r.exportado_at || now;
      await DB.put("recuentos", r);
    }
    gone.forEach((g) => (g.exportado_at = g.exportado_at || now));
    if (gone.length) await DB.setPref("borrados", allGone);
    await refreshPending();
    if (state.lot && lotView()) await renderRecs();
    toast(shared ? `${recs.length + gone.length} cambio(s) listos: guardalos con OneDrive en Recuentos tablet › «1 - Archivos de la tablet» (o mandalos por mail). La PC los importa sola cada 15 minutos.`
      : `Archivo ${file.name} guardado en Descargas de la tablet: subilo con OneDrive a «1 - Archivos de la tablet» o pasalo por cable.` +
        (again ? " (No había nuevos: van todos de nuevo, la PC no los duplica.)" : ""));
  }

  // Every count, photos included, saved in the tablet's Download folder in the format the PC imports: the way
  // out when the share sheet does not work (1/12), by USB cable or uploaded to OneDrive. Marks nothing as sent.
  async function backup() {
    const recs = await DB.all("recuentos");
    if (!recs.length) { toast("Todavía no hay recuentos en la tablet."); return; }
    const file = await countsFile(recs, "_todos", await DB.pref("borrados", []));
    download(file);
    toast(`${recs.length} recuentos (con fotos) guardados en Descargas de la tablet: ${file.name}. ` +
      "Pasalo a la PC con el cable USB o subilo a OneDrive.");
  }

  // ----------------------------------------------------------------- routing --
  function route() {
    if (!$("view-login").hidden) return;   // the cloud version first needs a user
    const m = /^#lote-(\d+)$/.exec(location.hash);
    if (m) { openLot(Number(m[1])).catch((err) => toast("No se pudo abrir el lote: " + err.message, "error")); return; }
    $("view-lote").hidden = true;
    $("view-lotes").hidden = false;
    document.body.dataset.cultivo = "";
    renderLots().catch((err) => toast("No se pudo leer la lista: " + err.message, "error"));
    startGps();   // to put the closest lots first
  }

  // With the PC or the cloud in reach: bring new lots, then send what is waiting.
  async function connect() {
    if (!$("view-login").hidden) return;
    if (await refreshLots() && !lotView()) await renderLots();
    autoSync();
  }

  function init() {
    document.querySelectorAll("[data-nav=lotes]").forEach((el) => el.addEventListener("click", (e) => {
      e.preventDefault();
      location.hash = "";
    }));
    if (BACKEND.manual) {
      $("btn-sync").textContent = "Enviar a la PC";
      $("btn-sync").addEventListener("click", () => exportToPc().catch((err) => toast(err.message, "error")));
      setupCodeLogin();
    } else {
      $("btn-sync").addEventListener("click", () => syncAll().catch((err) => toast(err.message, "error")));
    }
    $("btn-backup").addEventListener("click", () => backup().catch((err) => toast(err.message, "error")));
    state.lotFilter = localGet("campo-filtro", "todos");
    state.lotVista = localGet("campo-vista-lotes", "lista");
    state.lotRegion = localGet("campo-region", "") || null;
    document.querySelectorAll("#lotes-vista [data-v]").forEach((btn) => btn.addEventListener("click", () => {
      state.lotVista = btn.dataset.v;
      localSet("campo-vista-lotes", state.lotVista);
      renderLots().catch(() => {});
    }));
    $("lotes-q").addEventListener("input", () => renderLots().catch(() => {}));
    document.querySelectorAll("#lotes-filtro [data-f]").forEach((btn) => btn.addEventListener("click", () => {
      state.lotFilter = btn.dataset.f;
      localSet("campo-filtro", state.lotFilter);
      renderLots().catch(() => {});
    }));
    $("next").addEventListener("click", () => {
      const u = state.lot && state.lot.unidades.find((x) => x.id === state.nextId);
      if (u) pickUnit(u);
    });
    $("btn-surco-lote").addEventListener("click", () => changeLotSpacing().catch((err) => toast(err.message, "error")));
    $("btn-center").addEventListener("click", () => state.map && state.map.center());
    $("btn-fit").addEventListener("click", () => state.map && state.map.fit());
    $("form").addEventListener("submit", (e) => save(e).catch((err) => formError(err.message)));
    $("form").addEventListener("input", compute);
    // Big on-screen keypad for the count (the field never opens Android's keyboard); a PC keyboard works too.
    document.querySelectorAll("#keypad .key").forEach((b) => b.addEventListener("click", () => onKey(b.dataset.k)));
    $("f-contadas").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 4); });
    $("f-unidad").addEventListener("change", () => {
      state.manualUnit = true;
      state.hold = null;
      showWhere();
      compute();
    });
    $("f-surco").addEventListener("change", onSpacing);
    ["f-surcos", "f-metros"].forEach((id) => $(id).addEventListener("change", () => { if (state.preset === "otro") rememberSample(); }));
    setTema(localGet("campo-tema", "oscuro"));
    $("btn-tema").addEventListener("click", () => setTema(document.documentElement.dataset.tema === "claro" ? "oscuro" : "claro"));
    setMapMode(localGet("campo-mapa", "dosis"));
    document.querySelectorAll(".map-mode [data-modo]").forEach((b) => b.addEventListener("click", () => setMapMode(b.dataset.modo)));
    $("tab-avance").addEventListener("click", () => showTab("avance"));
    $("tab-recs").addEventListener("click", () => showTab("recs"));
    $("f-foto").addEventListener("change", onPhoto);
    window.addEventListener("online", () => { setNet(); connect().catch(() => {}); });
    window.addEventListener("offline", () => { state.reach = null; setNet(); });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") connect().catch(() => {}); });
    window.addEventListener("hashchange", route);
    setInterval(() => {
      SYNC.pending(false).then((left) => { if (left.length && navigator.onLine) autoSync(); }).catch(() => {});
    }, AUTO_SYNC_MS);
    setNet();
    DB.persist().catch(() => {});
    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.addEventListener("message", (e) => {
        if (e.data && e.data.type === "sync" && e.data.result) afterSync(e.data.result, true).catch(() => {});
      });
      navigator.serviceWorker.register(CFG.sw, { scope: CFG.scope }).catch(() =>
        toast("Sin modo sin señal en este navegador: no cierres Chrome durante la recorrida.", "error"));
    }
    $("login-form").addEventListener("submit", (e) => doLogin(e).catch((err) => toast(err.message, "error")));
    $("btn-logout").addEventListener("click", () => logout().catch((err) => toast(err.message, "error")));
    $("btn-relogin").addEventListener("click", () => showLogin($("btn-relogin").dataset.message));
    $("btn-login-back").addEventListener("click", leaveLogin);
    refreshPending().then((all) => { if (all.some((r) => !isDone(r))) askBackgroundSync(); }).catch(() => {});
    BACKEND.needsLogin().then(async (needs) => {
      await showUser();
      if (needs) { showLogin(); return; }
      route();
      await connect();
    }).catch((err) => toast("La recorrida no pudo arrancar: " + err.message, "error"));
  }

  try { init(); } catch (err) { toast("La recorrida no pudo arrancar: " + err.message, "error"); }
})();
