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
  const APERTURA = window.CampoApertura;
  const W = BACKEND.words;
  // A count is done once the other side has it: sent to the PC/cloud, or shared as a file (archivo mode).
  const isDone = (r) => (BACKEND.manual ? !!r.exportado_at : !!r.synced);
  const $ = (id) => document.getElementById(id);
  const { countsFile, download } = window.CampoExport;
  const {
    LIMITS, GPS_BOX, MIN_TOMADO, MIN_N_FIRME, uuid4, localISO, when, plantsPerHa, expectedCount, kilo,
    metresBetween, bearing, fold, cropOf, presetsOf, presetOf, defaultPreset, milesimaM, presetMetros,
    chipLabel, byTime, stand, standCv, logro, sameSpot, GOOD_GPS_M, elsewhere, parseSpacing, lotSpacing, pct, inRange, isOdd,
    regionLabel, productName,
  } = window.CampoCalc;
  const STALE_GPS_MS = 120000;
  const LIST_RESORT_M = 150;
  const AUTO_SYNC_MS = 60000;   // while the app is open and something is waiting, try the PC this often
  const PHOTO_MAX_PX = 1600, PHOTO_QUALITY = 0.8;
  const nf0 = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 });
  const nf1 = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 1 });

  // After saving a count the unit stays put (the next repetition is a few steps away, in the same unit): the GPS
  // only moves you to another unit if it puts you inside another check, or you walked this far away.
  const DOUBLE_TAP_MS = 500;
  const HOLD_RELEASE_M = 40;
  const WALK_M = 20;   // between repetitions: past what the GPS can miss, and several fit in a check
  const LEGEND_OPEN_MAX = 6;   // dose rows that fit under the map without hiding the count card
  const state = { lot: null, pos: null, posAt: 0, manualUnit: false, hold: null, preset: null, photo: null, watch: null,
    map: null, reach: null, mapMode: "dosis", editing: null, hibrido: null, photoJob: null, photoUrl: null, saving: false,
    typedAt: null, surcoSure: true, lengthSaidAt: 0,
    tap: null, movedUnder: null, beforeEdit: null, waiting: { left: 0, rejected: 0 } };

  // ------------------------------------------------------------------ helpers --
  function toast(text, kind) {
    const el = $("toast");
    el.textContent = text;
    el.className = "msg campo-toast " + (kind === "error" ? "msg-error" : "msg-warning");
    el.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => (el.hidden = true), kind === "error" ? 8000 : 3500);
  }

  function objectiveLabel(lot) { return lot.cultivo === "maiz" ? "de logro" : "del objetivo"; }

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
    b.textContent = `${claro ? "☾" : "☀"} ${label}`;
    drawCount();   // a canvas does not follow the background by itself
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
    setEstado();
  }

  // The one thing the header says: what is still in the tablet, and above it what keeps it there. Green only when
  // there is nothing left to do; the words say it too, never the colour alone.
  function setEstado() {
    const { left, rejected } = state.waiting, login = !$("view-login").hidden, expired = !$("btn-relogin").hidden && !login;
    const net = !navigator.onLine ? "Sin señal" : state.reach === false && !expired ? "Sin conexión" : "";
    $("es-red").textContent = expired ? "Iniciá sesión" : login ? "Sin sesión" : net;
    $("es-envio").textContent = rejected ? `${rejected} a revisar` : left ? `${left} por enviar` : login ? "" : "Todo enviado";
    $("es-punto").dataset.e = rejected || expired ? "mal" : left ? "espera" : net || login ? "" : "ok";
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
    state.waiting = { left: n, rejected };
    setEstado();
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

  // The session is over; never take the screen away in the middle of a lot (the counts keep being saved
  // in the tablet). Cloud: offer to log in again. PC: say so; the login is the PC app's own page.
  function askAuth(message) {
    reached(false);
    if (BACKEND.kind === "pc") { toast(message || "Iniciá sesión en la app de la PC.", "error"); return; }
    const btn = $("btn-relogin");
    if (btn.hidden) toast(message || "Iniciá sesión para enviar los recuentos.", "error");
    btn.hidden = false;
    btn.dataset.message = message || "";
    setEstado();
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
    const pos = freshPos();
    state.listPos = pos;
    const rows = lots.map((l) => lotRow(l, down.get(l.id), all, recs, pos));
    const here = rows.find((r) => r.inside);
    const aqui = $("aqui");
    aqui.hidden = !here;
    if (here) {
      aqui.replaceChildren(...briefing(here, "Estás acá"));
      aqui.dataset.cultivo = here.l.cultivo;
      drawHere(here);
    }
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
    const goal = downloaded ? REPS * downloaded.unidades.length : 0;
    return { l, downloaded, counted, total, status, metres, inside, pin, short, missing, goal };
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
    const { l, downloaded, total, status, short, missing, metres, goal } = row;
    const doses = downloaded ? [...new Set(downloaded.unidades.map((u) => u.densidad))].sort((a, b) => a - b) : [];
    const head = el("div", "brief-head");
    head.append(el("span", "hud-k", kicker), el("span", "brief-dist", kicker === "Estás acá" ? "" : distanceText(metres)));
    const meta = el("div", "brief-meta", `${productName(l.material, l.cultivo, l.producto)} · ${l.cultivo === "maiz" ? "maíz" : "soja"}`);
    if (doses.length) meta.append(" · ", el("span", "", `${kilo(doses[0])}${doses.length > 1 ? "-" + kilo(doses[doses.length - 1]) : ""} ${downloaded.dens_unidad}`));
    const bar = el("div", "brief-bar");
    // In repetitions, the work itself: with one count in 14 of 15 units the bar was almost full at 57 % (25/12).
    bar.append(Object.assign(el("i"), { style: `flex:${goal - missing}` }), Object.assign(el("i", "off"), { style: `flex:${goal ? missing : 1}` }));
    const todo = status === "sinbajar" ? `Abrí la recorrida con conexión a ${W.where} para bajarlo.`
      : status === "completo" ? `Completo · ${total} recuentos`
        : status === "nuevo" ? `Sin empezar · ${l.n_unidades} unidades, ${window.CampoMap.REPS_TARGET} repeticiones en cada una`
        : short.length === 1 ? `Falta ${short[0].nombre} · ${missing} repetici${missing === 1 ? "ón" : "ones"}`
          : `${goal - missing} de ${goal} repeticiones · faltan ${missing} en ${short.length} unidades`;
    const acts = el("div", "brief-acts");
    if (downloaded) {
      acts.appendChild(button(status === "completo" ? "Ver" : "Contar", () => { location.hash = "lote-" + l.id; }));
      addRouteLinks(acts, downloaded);
    }
    return [head, el("div", "brief-name", l.nombre), meta, bar, el("div", "brief-todo", todo), acts];
  }

  // The lot you are in, drawn next to its name.
  function drawHere(row) {
    const top = el("div", "brief-top"), text = el("div"), drawing = el("canvas", "brief-dibujo");
    const name = $("aqui").querySelector(".brief-name");
    name.before(top);
    text.append(name, $("aqui").querySelector(".brief-meta"));
    top.append(text, drawing);
    drawing.setAttribute("aria-hidden", "true");
    try {
      APERTURA.thumb(drawing, row.downloaded);
    } catch (err) {   // the list is worth more than its drawing
      console.warn("The lot could not be drawn:", err);
      drawing.remove();
    }
  }

  // A thin row: crop colour, name, state, distance. Tapping it opens the lot.
  function lotLine(row, withDistance) {
    const { l, downloaded, status, metres, goal, missing } = row;
    const line = el(downloaded ? "button" : "div", "lot-line" + (downloaded ? "" : " is-off"));
    if (downloaded) { line.type = "button"; line.addEventListener("click", () => { location.hash = "lote-" + l.id; }); }
    line.dataset.cultivo = l.cultivo;
    const main = el("span", "ll-main");
    const stateText = status === "curso" ? `${goal - missing}/${goal} repeticiones` : STATUS_TEXT[status].toLowerCase();
    const sub = el("span", "ll-sub");   // a lot with four hybrids cuts their names, never its state
    sub.append(el("span", "ll-prod", productName(l.material, l.cultivo, l.producto)), el("span", "ll-st", ` · ${stateText}`));
    main.append(el("span", "ll-name", l.nombre), sub);
    line.append(main);
    if (status === "completo") line.append(el("span", "ll-tag", "Completo"));
    line.append(el("span", "ll-dist", withDistance ? distanceText(metres) : ""));
    line.dataset.st = status;
    return line;
  }

  // ---- B: every lot on one map, like a strategy game's campaign map ----------------------------------------
  // Crop colour; solid = started or complete, faint = not started. You on it. Tapping a lot shows its briefing.
  const K = JSON.parse(document.getElementById("sp-colores").textContent).c;   // rx_app/colores.py
  const LOT_COLOURS = { soja: K["verde-stine"], maiz: K["azul-maiz"] };
  function renderLotsMap(rows, pos) {
    if (!state.lotsMap) {
      state.lotsMap = L.map($("lotes-mapa"), { zoomControl: false, attributionControl: true, maxZoom: 18 });
      L.control.zoom({ position: "topright" }).addTo(state.lotsMap);
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        { maxZoom: 18, attribution: "Powered by Esri · Esri, Vantor, Earthstar Geographics, and the GIS User Community" }).addTo(state.lotsMap);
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
        color: chosen ? K.yo : K.blanco, weight: chosen ? 5 : out ? 1 : started ? 3 : 1.5,
        opacity: out ? 0.35 : 1, fillColor: out ? K["oscuro-tinta-suave"] : c, fillOpacity: out ? 0.3 : started ? 1 : 0.45 });
      if (!out && region) regionPts.push([r.pin.lat, r.pin.lon]);
      m.bindTooltip(r.l.nombre, { direction: "top", offset: [0, -10], className: "lot-tip" });
      m.on("click", () => { state.lotsMapSel = r.l.id; renderLots().catch(() => {}); });
      m.addTo(state.lotsLayer);
      pts.push([r.pin.lat, r.pin.lon]);
    });
    if (pos) {
      L.circleMarker([pos.lat, pos.lon], { radius: 8, color: K.blanco, weight: 3, fillColor: K.yo, fillOpacity: 1 }).addTo(state.lotsLayer);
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
    const crop = lot.cultivo === "maiz" ? "maiz" : "soja";
    for (const name of ["--led", "--sobre-led"]) document.body.style.setProperty(name, `var(${name}-${crop})`);
    $("view-lotes").hidden = true;
    $("view-lote").hidden = false;
    window.scrollTo(0, 0);   // opened from far down the list: start at the map, not half way down the card
    $("lote-nombre").textContent = lot.nombre;
    $("lote-meta").textContent = `${productName(lot.material, lot.cultivo, lot.producto)} · ${lot.region} · Rx en ${lot.dens_unidad}`;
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
    followGps();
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
    const surco = lotSpacing(lot, await DB.pref("surco-" + lot.id, null));
    $("f-surco").value = surco.m;
    state.surcoSure = surco.sure;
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
    renderSurcoAsk(selectedUnit());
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
    if (remember) { rememberSample(); clearError(); }
    updateMuestra();
    compute();
  }

  function rememberSample() {
    const lot = state.lot;
    if (!lot || state.editing) return;   // correcting an old count does not change what you count next
    DB.setPref("muestra-" + cropOf(lot), { preset: state.preset, surcos: Number($("f-surcos").value), metros: Number($("f-metros").value) })
      .catch(() => toast("No se pudo recordar la muestra en la tablet: vale solo para este recuento.", "error"));
  }

  // Nobody told the PC how far apart this lot's rows are: the count waits for it, instead of assuming 52 cm (2/12
  // Bertoni, sown at 38: 27 % fewer plants than there were, and nothing looked wrong). A strip with its own does not ask.
  const SURCOS_CM = [38, 42, 52, 70];
  function needsSpacing(u) {
    return !state.surcoSure && !state.editing && !(u && u.surco_m) && !state.lot.unidades.every((x) => x.surco_m);
  }

  function renderSurcoAsk(u) {
    const box = $("surco-chips");
    const asks = needsSpacing(u);
    $("paso-surco").hidden = !asks;
    // One place to answer. Written in the field, the tap that left it made the question go away and the keypad move
    // up under the finger: the first digit was lost (160 plants saved as 60).
    $("f-surco").closest(".field").hidden = asks;
    if (box.childElementCount) return;
    SURCOS_CM.forEach((cm) => box.appendChild(button(`${cm} cm`, () => confirmSpacing(cm / 100), true)));
    box.appendChild(button("Otra", () => {
      const said = window.prompt("Distancia entre surcos, en centímetros (por ejemplo 52,5):", "");
      if (said === null) return;
      const m = parseSpacing(said);
      if (m == null) return toast("Distancia entre surcos: entre 15 y 120 cm.", "error");
      confirmSpacing(m);
    }, true));
    box.querySelectorAll("button").forEach((b) => b.classList.add("chip"));
  }

  // The chips say how long each sample is. 1/1000 ha is as long as the spacing says: unknown, it does not say it.
  function labelChips() {
    const lot = state.lot, surco = Number($("f-surco").value), unknown = needsSpacing(selectedUnit());
    document.querySelectorAll("#muestra-chips .chip").forEach((b) => {
      const p = presetOf(lot, b.dataset.preset);
      if (!p) return;
      const label = unknown && p.key === "milesima" ? "1/1000 ha" : chipLabel(p, surco);
      if (b.textContent !== label) b.textContent = label;
    });
  }

  // What was tapped goes away and something else takes its place under the finger: the second tap of a double tap is
  // not for that (a hybrid nobody chose, a digit in the number).
  function movedUnderFinger() { state.movedUnder = state.tap && { ...state.tap, at: performance.now() }; }

  function dropSecondTap(e) {
    const m = state.movedUnder;
    if (m && performance.now() - m.at < DOUBLE_TAP_MS && Math.hypot(e.clientX - m.x, e.clientY - m.y) < 40) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    state.tap = { x: e.clientX, y: e.clientY };
  }

  function confirmSpacing(m) {
    const unknown = needsSpacing(selectedUnit());
    $("f-surco").value = m;
    clearError();
    rememberSpacing(m).catch(() => toast("No se pudo recordar la distancia en la tablet: vale hasta que cierres el lote.", "error"));
    onSpacing(unknown);
    if (unknown) movedUnderFinger();
  }

  // Correcting a count: the person says it is from a unit whose rows are at another spacing (two planters in one lot).
  function editedUnitSpacing(u) {
    if (!state.editing || !u || !u.surco_m || Number($("f-surco").value) === u.surco_m) return;
    $("f-surco").value = u.surco_m;
    keepMetres();
    onSpacing();
    formError(`En ${u.nombre} los surcos están a ${cmText(u.surco_m)}: el recuento pasa a esa distancia y sigue con ` +
      `${$("f-metros").value.replace(".", ",")} m contados. Si está bien, guardá.`);
  }

  // The metres of a saved count are the ones measured then: no change of spacing rewrites them.
  function keepMetres() { if (state.preset === "milesima") setPreset("otro", false); }

  // Said or measured in this lot. It holds until the PC sends the lot with another one (lotSpacing).
  function rememberSpacing(m, lot = state.lot) {
    if (state.lot === lot) state.surcoSure = true;   // a count may finish being saved with another lot open
    return DB.setPref("surco-" + lot.id, { m, lote: lot.surco_confirmado ? lot.surco_m : null });
  }

  function cmText(m) { return `${nf1.format(m * 100)} cm`; }

  // The row spacing changed: 1/1000 ha changes its length, the chips their labels.
  // `unknown`: until now nobody had said it, so neither had the app said how long the sample was.
  function onSpacing(unknown) {
    const lot = state.lot;
    if (!lot) return;
    const surco = Number($("f-surco").value), before = Number($("f-metros").value);
    if (state.preset === "milesima") $("f-metros").value = milesimaM(surco);
    const metros = Number($("f-metros").value);
    updateMuestra();
    compute();
    // A number already typed was counted over some length, and it is not this new one unless the person says so.
    if (numberTyped() && !state.editing && (metros !== before || (unknown === true && state.preset === "milesima"))) {
      state.lengthSaidAt = performance.now();
      formError(`Con surcos a ${cmText(surco)}, 1/1000 ha son ${String(metros).replace(".", ",")} m. ` +
        "Si contaste eso, tocá Guardar; si contaste otro largo, cargalo en «Otro largo».");
    }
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
      b.className = "chip secondary hib-chip" + (state.hibrido === h ? " is-on" : "");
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
    state.typedAt = null;
    dropPhoto();
    clearError();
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

  // Counts of the lot this tablet knows about but does not have: taken with another one, or before a reinstall.
  function elsewhereIn(recs, counts) {
    const mine = {};
    recs.forEach((r) => (mine[r.unidad_id] = (mine[r.unidad_id] || 0) + 1));
    return Object.keys(counts).reduce((a, id) => a + Math.max(0, counts[id] - (mine[id] || 0)), 0);
  }

  function otherCounts(n) {
    return n === 1 ? "Hay 1 recuento cargado desde otro equipo: su detalle está en la PC."
      : `Hay ${n} recuentos cargados desde otro equipo: su detalle está en la PC.`;
  }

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
    // The boxes count every tablet's repetitions; the plants are known only for the ones counted here.
    const none = (units) => {
      const n = units.reduce((a, u) => a + (counts[u.id] || 0), 0);
      return !n ? "sin recuentos" : n === 1 ? "1 recuento" : `${n} recuentos`;
    };
    const share = (units) => { const l = logro(units, recs); return l == null ? none(units) : `${Math.round(100 * l)} % del objetivo`; };
    const doseSub = (units, d) => {
      const l = logro(units, recs);
      return l == null ? none(units) : `${nf0.format(l * d)} · ${pct(l, 1)}`;
    };
    const others = elsewhereIn(recs, counts);
    $("av-otros").hidden = !others;
    $("av-otros").textContent = !others ? "" : recs.length
      ? `Los porcentajes salen solo de lo contado con este equipo (${recs.length}). ${otherCounts(others)}`
      : otherCounts(others);
    const checks = lot.unidades.filter((u) => u.tipo === "check").sort((a, b) => a.nombre.localeCompare(b.nombre));
    const doses = [...new Set(checks.map((u) => u.densidad))].sort((a, b) => a - b);
    const cols = AMB_ORDER.filter((a) => checks.some((u) => amb.get(u.id) === a));
    if (cols.length && checks.some((u) => !amb.get(u.id))) cols.push(null);   // checks the Rx does not place
    if (cols.length) {
      const grid = document.createElement("div");
      grid.className = "av-table";
      grid.style.gridTemplateColumns = `92px repeat(${cols.length}, minmax(0, 1fr))`;
      grid.appendChild(document.createElement("div"));
      cols.forEach((a) => grid.appendChild(
        label(a || "Sin ambiente", share(checks.filter((u) => (amb.get(u.id) || null) === a)), "av-head")));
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
    if (zones.length) row("Zonas", share(zones), zones, true);   // never one stand over zones of different doses
  }

  // The unit card: name, target, each repetition already counted there, and their mean, % and CV.
  function renderUnitCard() {
    const lot = state.lot, u = selectedUnit();
    const reps = $("u-reps");
    reps.innerHTML = "";
    $("u-pick-t").textContent = u ? "Cambiar" : "Elegir";
    if (!lot || !u) {
      $("u-name").textContent = "Elegí dónde contar";
      $("f-unidad-info").textContent = "Pará en el hexágono o tocalo en el mapa";
      $("btn-save").textContent = state.editing ? "Guardar cambios" : "Guardar recuento";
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
    next.className = "rep rep-next";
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
      const m = stand(mine), c = standCv(mine);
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
    labelChips();
    box.innerHTML = "";
    const add = (tag, text) => { const e = document.createElement(tag); e.textContent = text; box.appendChild(e); return e; };
    if (needsSpacing(selectedUnit())) {   // 1/1000 ha of maize is as long as the spacing says
      add("span", "Primero, a cuánto están los surcos");
      return;
    }
    if (!(surcos > 0 && metros > 0)) { add("span", "Elegí cuánto vas a contar"); return; }
    add("span", "Contá ");
    add("b", `${String(metros).replace(".", ",")} m`);
    add("span", surcos === 1 ? " de " : " en cada uno de ");
    add("b", `${surcos} surco${surcos === 1 ? "" : "s"}`);
    const area = surcos * metros * surco;
    if (area > 0) add("small", `= ${nf1.format(area)} m² a ${String(surco).replace(".", ",")} m entre surcos`
      + ` · cada planta vale ${nf0.format(10000 / area)} pl/ha`);   // the sample's resolution (B9)
    const est = $("f-estadio").value;
    $("mas-sum").textContent = "Estadio, dobles y fallas (opcional)" + (est ? ` · ${est}` : "");
  }

  function onKey(k) {
    const input = $("f-contadas");
    if (k === "C") input.value = "";
    else if (k === "<") input.value = input.value.slice(0, -1);
    else if (input.value.length < 4) input.value = (input.value === "0" ? "" : input.value) + k;
    clearError();
    onTyped();
  }

  // The first digit remembers where it was typed: the number belongs to that unit even if you save it further on
  // (gpsMoves, unitCounted). Erased, the GPS chooses again.
  function onTyped() {
    if (!numberTyped()) {
      state.typedAt = null;
      if (!state.manualUnit && !state.editing) followGps();
    } else if (!state.typedAt) {
      state.typedAt = freshPos();
    }
    compute();
  }

  function numberTyped() { return $("f-contadas").value !== ""; }

  async function renderRecs() {
    const lot = state.lot;
    const recs = (await DB.byLote(lot.id)).sort((a, b) => byTime(b, a));
    state.recs = recs;
    const counts = await countsByUnit(lot);
    state.counts = counts;
    const begun = lot.unidades.filter((u) => counts[u.id]).length, goal = REPS * lot.unidades.length;
    const reps = lot.unidades.reduce((a, u) => a + Math.min(counts[u.id] || 0, REPS), 0);   // past the target adds nothing
    $("lote-avance").textContent = `${reps} de ${goal}`;
    $("lote-bar").style.width = (100 * reps / goal) + "%";
    $("hud-unidades").textContent = `${begun}/${lot.unidades.length}`;
    $("hud-unidades").title = `${begun} de ${lot.unidades.length} unidades con recuento`;
    const means = {};
    lot.unidades.forEach((u) => {
      const m = stand(recs.filter((r) => r.unidad_id === u.id));
      if (m != null) means[u.id] = m;
    });
    state.means = means;   // the "recuento" legend classes come from these
    const overall = logro(lot.unidades, recs);
    $("hud-logro").textContent = overall == null ? "—" : Math.round(100 * overall) + " %";
    renderNext();
    state.map.paintCounts(lot, counts, means);
    state.map.drawRecs(lot, recs);
    renderLegend(lot, true);   // the "counted elsewhere" row depends on this lot's counts
    $("recs-n").textContent = recs.length ? `(${recs.length})` : "";
    renderAvance(lot, recs, counts);
    renderUnitCard();
    const ul = $("rec-list");
    const others = elsewhereIn(recs, counts);
    ul.replaceChildren();
    if (others || !recs.length) ul.appendChild(el("li", "hint", others ? otherCounts(others) : "Todavía no hay recuentos en este lote."));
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
      st.textContent = done ? (BACKEND.manual ? "enviado" : "en " + W.where) : r.error ? "revisar"
        : r.foto_pendiente ? "falta la foto" : "en la tablet";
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

  // A count the other side already has leaves a note (CampoSync.remove), so it is deleted there too.
  async function removeRec(r) {
    if (!window.confirm(`¿Borrar el recuento de ${r.unidad_nombre} de las ${when(r.tomado_at)} (${r.contadas} plantas)?`)) return;
    const sent = await SYNC.remove(r.uuid);
    if (state.editing && state.editing.uuid === r.uuid) await endEdit();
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
        (p) => onPosition({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, at: Date.now() }),
        (err) => {
          if (err.code !== 1) { setGps("Buscando…", "bad", "Buscando señal GPS"); return; }
          stopGps();   // without permission Chrome ends it for good: wakeGps starts it again when you come back
          setGps("Sin permiso", "bad", "GPS sin permiso: habilitalo para Chrome y volvé a la app");
          if (!state.manualUnit) showWhere(null);
        },
        { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
    } catch (err) {
      setGps("No disponible", "bad", "GPS no disponible en este navegador");
    }
  }

  function stopGps() {
    if (state.watch !== null) navigator.geolocation.clearWatch(state.watch);
    state.watch = null;
  }

  // Back in the app: a GPS without permission or that went quiet (Android stops it in the background) starts again.
  function wakeGps() {
    if (!$("view-login").hidden || freshPos()) return;
    stopGps();
    startGps();
  }

  // Where the tablet is now, or null. An older fix is not the place of what happens now: the GPS may have stopped.
  function freshPos() { return state.pos && Date.now() - state.posAt < STALE_GPS_MS ? state.pos : null; }

  // The GPS decides the unit again; without it, the one chosen stays.
  function followGps() {
    const pos = freshPos();
    if (pos) onPosition(pos);
    else showWhere(null);
    compute();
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
    state.posAt = pos.at;   // when the GPS gave it, not now: this also runs again with the last one (followGps)
    setGps(`±${Math.round(pos.acc)} m`, pos.acc > GOOD_GPS_M ? "bad" : "", `GPS ±${Math.round(pos.acc)} m`);
    // the list re-sorts by distance on the first fix and every LIST_RESORT_M walked or driven, not on every fix
    if (!$("view-lotes").hidden && (!state.listPos || metresBetween(pos, state.listPos) > LIST_RESORT_M)) {
      renderLots().catch(() => {});
    }
    if (!state.lot || !lotView()) return;
    state.map.setMe(pos.lat, pos.lon, pos.acc);
    renderNext();
    if (state.manualUnit) {
      if (!state.editing) showWhere();
    } else {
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
    if (cur && hit.unidad.id === cur.id) return false;
    // It was counted in this one, or before there was one: the person says where (22/12: it went to the next check).
    if (numberTyped()) return false;
    if (!cur) return true;
    if (!state.hold || state.hold.id !== cur.id) return true;
    if (hit.unidad.tipo === "check") return true;
    return state.hold.lat != null && metresBetween(pos, state.hold) > HOLD_RELEASE_M;
  }

  // The box above the form: where the GPS puts you, or the unit you chose by hand.
  function showWhere(hit, pos) {
    const el = $("where");
    // The GPS speaks every second: the button stays the same element while it says the same, or a tap on it is lost.
    const text = (t, label, onTap) => {
      const old = el.querySelector("button");
      const b = !label ? null : old && old.textContent === label ? old : button(label, () => b.onTap(), true);
      if (b) b.onTap = onTap;
      if (old && old !== b) old.remove();
      if (!el.firstChild || el.firstChild === b) el.prepend(document.createTextNode(""));
      el.firstChild.nodeValue = t;
      if (b && b !== old) el.appendChild(b);
    };
    const cur = selectedUnit();
    if (state.editing) {
      el.dataset.state = "edge";
      text(`Corrigiendo el recuento de las ${when(state.editing.tomado_at)}: cambiá lo que haga falta y guardá.`,
        "Cancelar", () => endEdit().catch((err) => toast(err.message, "error")));
      return;
    }
    if (state.manualUnit) {
      const far = cur && farFrom(cur);
      el.dataset.state = far ? "edge" : cur ? "core" : "none";
      text(!cur ? "Elegí la unidad."
        : !far ? "Elegida a mano para este recuento: al guardar vuelve a mandar el GPS."
          : far.unidad ? `Elegiste ${cur.nombre} y estás en ${far.unidad.nombre}, a ${metresText(far.metres)}.`
            : `Elegiste ${cur.nombre} y estás a ${metresText(far.metres)}.`,
      freshPos() && "Usar GPS", () => {
        const p = freshPos(), here = p && window.CampoMap.locate(state.lot, p.lat, p.lon).unidad;
        clearError();
        state.manualUnit = false;
        state.hold = null;
        if (here) $("f-unidad").value = here.id;   // asked for: a number already typed does not hold it back
        followGps();
      });
      return;
    }
    if (!hit) {
      el.dataset.state = cur ? "core" : "none";
      text(cur ? "Sin GPS: sigue elegida esta unidad." : "Sin GPS todavía: tocá el hexágono en el mapa o elegí la unidad de la lista.");
      return;
    }
    const acc = pos ? ` · GPS ±${Math.round(pos.acc)} m` : "";
    const other = hit.unidad;
    const passTo = () => { clearError(); state.hold = null; $("f-unidad").value = other.id; followGps(); };
    if (!cur) {
      el.dataset.state = "outside";
      if (other) text(`Escribiste el número sin unidad elegida. El GPS te ubica en ${other.nombre}${acc}. ¿Contaste ahí?`, `Pasar a ${other.nombre}`, passTo);
      else text("Fuera de las unidades de la Rx" + acc + ". Tocá la unidad en el mapa si corresponde.");
      return;
    }
    if (!other || other.id !== cur.id) {
      // kept on purpose (gpsMoves): say so, and offer the unit the GPS sees, if any
      el.dataset.state = "edge";
      text((other ? `El GPS te ubica en ${other.nombre}` : "Fuera de las unidades de la Rx") + acc + ` · sigue elegida ${cur.nombre}.`,
        other && `Pasar a ${other.nombre}`, passTo);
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
    const near = pos && sameSpot((state.recs || []).filter((r) => r.unidad_id === u.id).sort(byTime), pos);
    if (near) {
      el.dataset.state = "edge";
      note += ` · a ${Math.round(near.m)} m de la R${near.rep}: para otra repetición alejate unos ${WALK_M} m`;
    }
    if (pos && pos.acc > GOOD_GPS_M) { note += " · GPS impreciso"; el.dataset.state = "edge"; }
    text(note + acc);
  }

  // Where the GPS puts you when that is not `u`, with enough certainty to say so: {unidad (or null), metres}, else null.
  function farFrom(u) {
    const pos = freshPos();
    if (!pos) return null;
    const here = window.CampoMap.locate(state.lot, pos.lat, pos.lon).unidad;
    if (here && here.id === u.id) return null;
    const metres = window.CampoMap.metresTo(u, pos);
    return elsewhere(here && here.tipo, metres, pos.acc) ? { unidad: here, metres } : null;
  }

  function metresText(m) { return m < 1000 ? `${Math.max(1, Math.round(m))} m` : `${nf1.format(m / 1000)} km`; }

  // The unit the plants were counted in. The GPS knows where the tablet is now, not where the person counted: when the
  // two differ the app asks. null = back to the form, nothing saved.
  function unitCounted(u) {
    const far = farFrom(u);
    if (!far) return Promise.resolve(u);
    const box = $("donde"), here = far.unidad;
    $("donde-t").textContent = "¿Dónde contaste?";
    $("donde-p").textContent = here ? `Ahora estás en ${here.nombre}, a ${metresText(far.metres)} de ${u.nombre}.`
      : `Ahora estás a ${metresText(far.metres)} de ${u.nombre}, fuera de las unidades del lote.`;
    return new Promise((resolve) => {
      let answer = null;
      const opened = performance.now();
      const say = (unit) => () => {
        if (performance.now() - opened < DOUBLE_TAP_MS) return;   // the second tap on Guardar, not an answer
        answer = unit;
        box.close();
        movedUnderFinger();
      };
      $("donde-btns").replaceChildren(button(`En ${u.nombre}`, say(u)), ...(here ? [button(`En ${here.nombre}`, say(here))] : []),
        button("Volver sin guardar", say(null), true));
      box.addEventListener("close", () => resolve(answer), { once: true });   // Android's back button closes it too
      box.showModal();
    });
  }

  function pickUnit(u) {
    clearError();
    state.manualUnit = true;
    state.hold = null;
    $("f-unidad").value = u.id;
    editedUnitSpacing(u);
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
    renderSurcoAsk(u);
    drawCount();
  }

  // What the number typed makes, before it is saved: the row with its plants against the ones the Rx asks for, the pl/ha
  // and the dial of its logro. One count, not the unit: the mean and how many are missing are under the keypad.
  function drawCount() {
    const lot = state.lot;
    if (!lot) return;
    const u = selectedUnit(), unknown = needsSpacing(u), typed = numberTyped(), counted = Number($("f-contadas").value);
    const sample = ["f-surcos", "f-metros", "f-surco"].map((id) => Number($(id).value));
    const pl = typed && !unknown ? plantsPerHa(counted, ...sample) : null;
    const expected = u && !unknown ? expectedCount(u.densidad, ...sample) : null;
    const share = pl != null && expected ? pl / u.densidad : null;
    const odd = share > 1 && isOdd(pl, u.densidad);   // too few is every number while its first digit is typed
    $("r-plha").textContent = pl != null ? nf0.format(pl) : "—";
    $("r-obj").textContent = share != null ? Math.round(100 * share) + " %" : "—";
    $("r-arc").setAttribute("stroke-dasharray", `${100 * Math.min(1, share || 0)} 200`);
    $("r-arc").style.stroke = odd ? "" : window.CampoMap.logroColour(share);
    $("dock-muestra").textContent = sampleText(sample, { unknown, expected, seeds: /^sem/.test(lot.dens_unidad), odd: odd && { share, counted } });
    $("dock-muestra").classList.toggle("is-odd", odd);
    try {
      window.CampoSurco.row($("surco-dib"), { crop: cropOf(lot), counted, expected, odd });
    } catch (err) {   // the count is worth more than its drawing
      console.warn("The row could not be drawn:", err);
    }
  }

  // The line under the row: what to count and what the Rx asks for there, next to the keypad. A number nobody expects
  // takes its place while it can still be corrected; saving asks again (believes).
  function sampleText([surcos, metros, surco], { unknown, expected, seeds, odd }) {
    if (unknown) return "Falta la distancia entre surcos";
    if (!(surcos > 0 && metros > 0)) return "";
    if (odd) return `Son ${nf1.format(odd.share)} veces lo que pide la Rx (${nf0.format(expected)}). ¿Contaste ${odd.counted}?`;
    return `En ${String(metros).replace(".", ",")} m de ${surcos} surco${surcos === 1 ? "" : "s"} · ${String(surco).replace(".", ",")} m entre surcos` +
      (expected ? ` · la Rx pide ${nf0.format(expected)} ${seeds ? "semillas" : "plantas"}` : "");
  }

  // Making a photo smaller takes a moment on a slow tablet. Saving waits for it (state.photoJob); a photo whose
  // count was already saved or cancelled is dropped, so it never ends up in the next one.
  function onPhoto(ev) {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    const job = compress(file).then((blob) => {
      if (state.photoJob !== job) return;
      state.photo = blob;
      previewPhoto(blob);
    }, (err) => {
      if (state.photoJob !== job) return;
      dropPhoto();
      formError(`La foto no se pudo leer (${err.message}). Sacá otra, o tocá Guardar para seguir sin foto.`);
    });
    state.photoJob = job;
  }

  // The photo of the count being saved, once it is small: null when it has none, undefined when it could not be
  // read (the form says so, and the count waits for what the person decides).
  async function photoTaken() {
    const job = state.photoJob;
    await job;
    return state.photo || (job ? undefined : null);
  }

  function dropPhoto() {
    state.photo = state.photoJob = null;
    $("f-foto").value = "";
    previewPhoto(null);
  }

  function previewPhoto(blob) {
    if (state.photoUrl) URL.revokeObjectURL(state.photoUrl);   // each one kept the whole photo in memory
    state.photoUrl = blob ? URL.createObjectURL(blob) : null;
    $("f-foto-prev").hidden = !blob;
    if (blob) $("f-foto-prev").src = state.photoUrl;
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

  function clearError() {
    $("form-error").hidden = true;
    state.lengthSaidAt = 0;
  }

  function formError(text) {
    const el = $("form-error");
    el.textContent = text;
    el.hidden = false;
  }

  // One count per tap: a second one while the first is being saved (a double tap, Enter and the button) is ignored.
  async function save(ev) {
    ev.preventDefault();
    if (state.saving) return;
    state.saving = true;
    $("btn-save").disabled = true;
    try {
      await (state.editing ? saveEdit() : saveNew());
    } finally {
      state.saving = false;
      $("btn-save").disabled = false;
    }
  }

  // What the form says, with the limits the PC and the cloud apply: a count they refuse would wait here for ever.
  // {fields} or {error}, the same for a new count and a corrected one.
  function readForm(lot, u) {
    const number = (id) => ($(id).value.trim() === "" ? null : Number($(id).value));
    const whole = (v) => Number.isInteger(v) && v >= 0;
    const fields = { estadio: $("f-estadio").value || null, surcos: number("f-surcos"), metros: number("f-metros"),
      surco_m: number("f-surco"), contadas: number("f-contadas"), dobles: number("f-dobles"), fallas: number("f-fallas"),
      obs: $("f-obs").value.trim() || null, ...(hibridosOf(lot).length ? { hibrido: state.hibrido } : {}) };
    const { surcos, metros, surco_m, contadas, dobles, fallas } = fields;
    if (!u) return { error: "Elegí la unidad donde contaste (tocala en el mapa o en la lista)." };
    if (needsSpacing(u)) {
      $("paso-surco").scrollIntoView({ block: "center" });
      return { error: "Falta la distancia entre surcos de este lote: medila y elegila arriba." };
    }
    if (!whole(contadas)) return { error: "Cargá las plantas contadas (número entero)." };
    if (!whole(surcos) || !inRange(surcos, LIMITS.surcos)) return { error: "Surcos: entre 1 y 10." };
    if (!inRange(metros, LIMITS.metros)) return { error: "Metros: entre 0,5 y 100." };
    if (!inRange(surco_m, LIMITS.surco)) return { error: "Distancia entre surcos: entre 0,15 y 1,2 m." };
    if (dobles !== null && !whole(dobles)) return { error: "Dobles: un número entero, o vacío." };
    if (fallas !== null && !whole(fallas)) return { error: "Fallas: un número entero, o vacío." };
    const noHib = hibridoMissing(lot);
    if (noHib) { $("paso-hib").scrollIntoView({ behavior: "smooth", block: "center" }); return { error: noHib }; }
    fields.pl_ha = plantsPerHa(contadas, surcos, metros, surco_m);
    return { fields };
  }

  // A digit too many or the wrong length gives a number nobody would believe: better asked here, standing in the
  // plot, than found in the report.
  function believes({ contadas, surcos, metros, pl_ha }, u) {
    return !isOdd(pl_ha, u.densidad) || window.confirm(`${contadas} plantas en ${surcos} surco${surcos === 1 ? "" : "s"} de ` +
      `${String(metros).replace(".", ",")} m son ${nf0.format(pl_ha)} pl/ha: ${pct(pl_ha, u.densidad)} del objetivo de ${u.nombre}. ¿Está bien?`);
  }

  // The count and its photo, together or not at all.
  function store(t, rec, photo) {
    return t.put("recuentos", rec).then(() => photo && t.put("fotos", { uuid: rec.uuid, blob: photo }));
  }

  // The person says it was counted in the unit they stand in. A strip with other rows changes the sample: they see the
  // new one and save again, instead of a number counted over one length going out with another.
  function moveCount(u, fields) {
    state.manualUnit = false;
    state.hold = null;
    $("f-unidad").value = u.id;
    compute();
    showWhere(window.CampoMap.locate(state.lot, state.pos.lat, state.pos.lon), state.pos);
    const metros = Number($("f-metros").value), surco = Number($("f-surco").value);
    if (metros === fields.metros && surco === fields.surco_m) return true;
    formError(`En ${u.nombre} los surcos están a ${cmText(surco)} y la muestra es de ` +
      `${String(metros).replace(".", ",")} m. Si contaste eso, tocá Guardar.`);
    return false;
  }

  // Where the count was taken: here, or where its number was typed if that was nearer to its unit.
  function countPlace(u) {
    const now = freshPos(), at = state.typedAt;
    if (!at) return now;
    const far = (p) => window.CampoMap.metresTo(u, p);
    return far(at) < (now ? far(now) : GOOD_GPS_M) ? at : now;
  }

  async function saveNew() {
    const lot = state.lot, chosen = selectedUnit();
    if (Date.now() < Date.parse(MIN_TOMADO)) {
      return formError("La fecha de la tablet está mal: corregila en Ajustes → Fecha y hora antes de cargar.");
    }
    const { fields, error } = readForm(lot, chosen);
    if (error) return formError(error);
    // The tap that left the spacing field is the same that got here: nobody has read yet that the length changed.
    if (performance.now() - state.lengthSaidAt < DOUBLE_TAP_MS && state.lengthSaidAt) return;
    const u = await unitCounted(chosen);
    if (!u || state.lot !== lot || $("view-lote").hidden) return;
    if (u !== chosen && !moveCount(u, fields)) return;
    if (!believes(fields, u)) return;
    const pos = countPlace(u);
    const hit = pos ? window.CampoMap.locate(lot, pos.lat, pos.lon) : { unidad: null, en_nucleo: null };
    const inUnit = !!hit.unidad && hit.unidad.id === u.id;
    const rec = {
      uuid: uuid4(), lote_id: lot.id, unidad_id: u.id, momento: "implantacion", ...fields,
      lat: pos ? pos.lat : null, lon: pos ? pos.lon : null, precision_m: pos ? Math.round(pos.acc * 10) / 10 : null,
      unidad_auto: !state.manualUnit && inUnit, en_nucleo: inUnit ? hit.en_nucleo : null, tomado_at: localISO(new Date()),
      // local only
      unidad_nombre: u.nombre, densidad: u.densidad, synced: false, error: null, saved_ms: Date.now(),
    };
    const photo = await photoTaken();
    if (photo === undefined) return;
    rec.has_foto = !!photo;
    try {
      await DB.atomic(["recuentos", "fotos"], (t) => store(t, rec, photo));
    } catch (err) {
      return formError("No se pudo guardar en la tablet: " + err.message);
    }
    const remember = [DB.setPref("estadio-" + lot.id, rec.estadio || "")];
    if (!u.surco_m) remember.push(rememberSpacing(rec.surco_m, lot));   // a unit with its own spacing sets it itself
    await Promise.all(remember).catch(() => { /* the count is saved: next time the spacing starts at the lot's */ });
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
    followGps();
    askBackgroundSync();
    autoSync();
  }

  // ------------------------------------------------------- next unit, banner --
  const REPS = window.CampoMap.REPS_TARGET;
  const COMPASS = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"];
  const NEAR_M = 15;   // closer than this you are there: no line, no arrow

  // The unit to walk to next: the closest one still short of its repetitions (with GPS), else the first one
  // in the avance order. Tapping the strip picks it, for counting without GPS.
  function nextUnit(lot) {
    const counts = state.counts || {};
    const short = lot.unidades.filter((u) => (counts[u.id] || 0) < REPS && state.points && state.points.get(u.id));
    if (!short.length) return null;
    const pos = freshPos();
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
    clearError();   // what it said was about the count being typed
    if (!state.editing) state.beforeEdit = { unidad: $("f-unidad").value, manual: state.manualUnit };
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
    dropPhoto();
    const foto = await DB.get("fotos", r.uuid);
    if (foto) previewPhoto(foto.blob);
    showWhere();
    compute();
    renderUnitCard();   // same unit as before: compute() does not redraw the card, and the button must say so
    $("form").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function endEdit() {
    state.editing = null;
    // Back to the unit of before. With GPS it decides again; without, that is the one the person had chosen.
    $("f-unidad").value = state.beforeEdit ? state.beforeEdit.unidad : "";
    state.manualUnit = !freshPos() && !!(state.beforeEdit && state.beforeEdit.manual);
    state.beforeEdit = null;
    await setFormDefaults(state.lot);
    state.cardUnit = null;   // draw the card again whatever the unit, and with it the row spacing of one that has its own
    followGps();
  }

  // A count the other side has goes up again, and keeps the mark that it is there: deleting it has to reach it (CampoSync.remove).
  function pendingAgain(r) {
    return { editado_at: localISO(new Date()), error: null, exportado_at: null, synced: false, foto_pendiente: false,
      enviado_antes: r.enviado_antes || r.exportado_at || (r.synced ? "nube" : null) };
  }

  async function saveEdit() {
    const u = selectedUnit(), { uuid, pl_ha: before } = state.editing;
    const { fields, error } = readForm(state.lot, u);
    if (error) return formError(error);
    if (fields.pl_ha !== before && !believes(fields, u)) return;
    const photo = await photoTaken();
    if (photo === undefined) return;
    let r;
    try {
      r = await DB.atomic(["recuentos", "fotos"], async (t) => {
        const now = await t.get("recuentos", uuid);   // as it is now: it may have gone up while it was open here
        if (!now) return null;
        const moved = u.id !== now.unidad_id;
        Object.assign(now, fields, pendingAgain(now), { unidad_id: u.id, unidad_nombre: u.nombre, densidad: u.densidad,
          // another unit: whether its GPS fell in that unit's safe core, recomputed from where it was taken
          unidad_auto: moved ? false : now.unidad_auto,
          en_nucleo: moved ? (now.lat != null && u.nucleo ? window.CampoMap.contains(u.nucleo, now.lat, now.lon) : null) : now.en_nucleo,
          has_foto: now.has_foto || !!photo });
        await store(t, now, photo);
        return now;
      });
    } catch (err) {
      return formError("No se pudo guardar en la tablet: " + err.message);
    }
    if (!r) {
      toast("Ese recuento se borró desde la PC mientras lo corregías: el cambio no se guardó.", "error");
      await endEdit();
      return renderRecs();
    }
    toast(`Recuento corregido: ${u.nombre} · ${nf0.format(r.pl_ha)} pl/ha.` +
      (BACKEND.manual ? " Va a la PC en el próximo envío." : ` Se envía a ${W.where} cuando haya señal.`));
    await endEdit();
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
    const from = [...new Set(change.map((r) => fmt(r.surco_m)))].join(" / ");
    if (change.length && !window.confirm(`¿Pasar ${change.length} recuento${change.length === 1 ? "" : "s"} de ${from} m a ${fmt(surco)} m entre surcos? ` +
      "Las pl/ha se recalculan; las plantas contadas y los metros no cambian.")) return;
    if (state.editing) await endEdit();
    const unknown = needsSpacing(selectedUnit());
    await rememberSpacing(surco);
    $("f-surco").value = surco;
    onSpacing(unknown);
    if (!change.length) {
      return toast(blocked.length ? `${blocked.length === 1 ? "El recuento ya está" : `Los ${blocked.length} recuentos ya están`} en la PC y no se puede${blocked.length === 1 ? "" : "n"} cambiar desde acá.`
        : `Todos los recuentos ya estaban a ${fmt(surco)} m. Los próximos se cargan a ${fmt(surco)} m.`);
    }
    for (const { uuid } of change) {
      await DB.update("recuentos", uuid, (r) => r && Object.assign(r, pendingAgain(r),
        { surco_m: surco, pl_ha: plantsPerHa(r.contadas, r.surcos, r.metros, surco) }));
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
    } else if (r.refused) {
      toast(`La nube no borró ${r.refused} recuento${r.refused === 1 ? "" : "s"}: lo cargó otro usuario o ya no está. ` +
        "Si sigue en los resultados, avisale a quien coordina la recorrida, que lo borra desde la PC.", "error");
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
    setEstado();
    const err = $("login-error");
    err.textContent = message || "";
    err.hidden = !message;
    // With lots already in the tablet you can go back and keep counting; they are sent after logging in.
    DB.all("lotes").then((lots) => { $("btn-login-back").hidden = !lots.length; }).catch(() => {});
    $("login-email").focus();
  }

  function leaveLogin() {
    $("view-login").hidden = true;
    setEstado();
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
    setEstado();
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
    const mark = (x) => Object.assign(x, { exportado_at: x.exportado_at || now });
    for (const { uuid } of recs) await DB.update("recuentos", uuid, (r) => r && mark(r));
    const shipped = new Set(gone.map((g) => g.uuid));
    await DB.update("prefs", "borrados", (p) => p && { key: p.key, value: p.value.map((g) => (shipped.has(g.uuid) ? mark(g) : g)) });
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

  // ----------------------------------------------------------------- opening --
  // The first time the app is opened in the day, also when Android had kept it open since yesterday (campo_apertura.js).
  // `ready`: the list being drawn under it. Blocked storage could not remember the day: then never.
  async function opening(ready) {
    const lots = await DB.all("lotes"), today = localISO(new Date()).slice(0, 10);
    const onList = $("view-login").hidden && !$("view-lotes").hidden && !location.hash && !$("lotes-q").value;
    if (!APERTURA.due({ today, seen: localGet("campo-apertura", ""), visible: document.visibilityState === "visible", onList,
      lots: lots.length, dark: document.documentElement.dataset.tema !== "claro",
      still: window.matchMedia("(prefers-reduced-motion: reduce)").matches })) return;
    localSet("campo-apertura", today);   // before it starts: the reload of an update does not play it again
    if (localGet("campo-apertura", "") !== today) return;
    let quick = null;
    quickPosition().then((pos) => { quick = pos; }).catch((err) => console.warn("No quick position:", err));
    APERTURA.play({ lots, ready, position: () => freshPos() || quick, distance: distanceText });
  }

  // A position that comes at once, for the opening alone: it can be ten minutes old, so it never goes in state.pos, which
  // chooses units and goes in the counts. Without the permission it does not ask: that is up to startGps.
  async function quickPosition() {
    if (!navigator.permissions || !("geolocation" in navigator)) return null;
    if ((await navigator.permissions.query({ name: "geolocation" })).state !== "granted") return null;
    return new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }), reject,
      { enableHighAccuracy: false, maximumAge: 600000, timeout: 1500 }));
  }

  // ----------------------------------------------------------------- routing --
  // -> the promise of the list, when it is the list what it shows
  function route() {
    if (!$("view-login").hidden) return;   // the cloud version first needs a user
    if ($("donde").open) $("donde").close();
    const m = /^#lote-(\d+)$/.exec(location.hash);
    if (m) { openLot(Number(m[1])).catch((err) => toast("No se pudo abrir el lote: " + err.message, "error")); return; }
    $("view-lote").hidden = true;
    $("view-lotes").hidden = false;
    document.body.dataset.cultivo = "";
    const drawn = renderLots().catch((err) => toast("No se pudo leer la lista: " + err.message, "error"));
    startGps();   // to put the closest lots first
    return drawn;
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
    if (window.ResizeObserver) new ResizeObserver(drawCount).observe($("surco-dib"));   // the tablet was turned
    document.addEventListener("click", dropSecondTap, true);
    // Big on-screen keypad for the count (the field never opens Android's keyboard); a PC keyboard works too.
    document.querySelectorAll("#keypad .key").forEach((b) => b.addEventListener("click", () => onKey(b.dataset.k)));
    $("f-contadas").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 4); onTyped(); });
    $("f-unidad").addEventListener("change", () => {
      clearError();
      state.manualUnit = true;
      state.hold = null;
      editedUnitSpacing(selectedUnit());
      showWhere();
      compute();
    });
    $("f-surco").addEventListener("change", () => {
      const m = parseSpacing($("f-surco").value), u = selectedUnit();
      if (m == null) return formError("Distancia entre surcos: entre 0,15 y 1,2 m.");
      if (!state.editing && !(u && u.surco_m)) return confirmSpacing(m);
      clearError();
      $("f-surco").value = m;
      if (state.editing) keepMetres();
      onSpacing();
    });
    ["f-surcos", "f-metros"].forEach((id) => $(id).addEventListener("change", () => {
      clearError();
      if (state.preset === "otro") rememberSample();
    }));
    setTema(localGet("campo-tema", "oscuro"));
    // The panel behind the state closes with what is touched in it, with anything touched outside, and with Escape.
    document.addEventListener("click", (e) => { if (e.target.closest(".es-panel button") || !e.target.closest("#estado")) $("estado").open = false; });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("estado").open = false; });
    $("btn-tema").addEventListener("click", () => setTema(document.documentElement.dataset.tema === "claro" ? "oscuro" : "claro"));
    setMapMode(localGet("campo-mapa", "dosis"));
    document.querySelectorAll(".map-mode [data-modo]").forEach((b) => b.addEventListener("click", () => setMapMode(b.dataset.modo)));
    $("tab-avance").addEventListener("click", () => showTab("avance"));
    $("tab-recs").addEventListener("click", () => showTab("recs"));
    $("f-foto").addEventListener("change", onPhoto);
    window.addEventListener("online", () => { setNet(); connect().catch(() => {}); });
    window.addEventListener("offline", () => { state.reach = null; setNet(); });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      wakeGps();
      opening(Promise.resolve()).catch((err) => console.warn("No opening:", err));
      connect().catch(() => {});
    });
    window.addEventListener("hashchange", route);
    setInterval(() => {
      SYNC.waiting(BACKEND, false).then((n) => { if (n && navigator.onLine) autoSync(); }).catch(() => {});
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
      opening(route()).catch((err) => console.warn("No opening:", err));
      await connect();
    }).catch((err) => toast("La recorrida no pudo arrancar: " + err.message, "error"));
  }

  try { init(); } catch (err) { toast("La recorrida no pudo arrancar: " + err.message, "error"); }
})();
