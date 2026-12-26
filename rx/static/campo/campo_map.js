// rx_app/web/static/campo/campo_map.js
// Map of one sown lot: the prescription (zones by dose, checks with their density and safe core) and where
// the GPS says the user is. Two colourings, chosen under the map:
//   - "dosis": one diverging scale (red = the poor ambiente's end → green = the good one) over every density of the
//     lot, checks and zones alike, so a check reads against the zone around it.
//   - "material": lots that mix hybrids (TESTA Campo Largo, from the seeding log) colour each unit by its
//     hybrid, loud on purpose so a strip is told from its neighbour on the satellite image.
//   - "logro": the counted units against their target (red < 85 %, yellow 85-95 %, green >= 95 %), grey when
//     not counted yet. Here red does mean "something to look at".
//   - "recuento": the mean pl/ha counted in each unit, zones and checks, with the number on it. A neutral
//     scale from the brand's secondary palette (arena/dorado to tierra: light = fewer plants, dark = more),
//     not red/green: few plants in a low-dose zone is the Rx working, and judging against the target is
//     what "logro" is for. Warm, so it stands out on the green crop of the satellite image.
// Tapping a unit shows its dose and lets the user count there without GPS.
(function () {
  "use strict";
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  const LABEL_MIN_PX = 24;   // a check label needs about this much room on screen to be readable
  const EARTH_M = 40075016.686;
  const COL = JSON.parse(document.getElementById("sp-colores").textContent);   // rx_app/colores.py, via rx/_colores.html
  // Red (poor ambiente) -> green (good ambiente), chosen in the field on 2/12: it reads on the satellite image
  // where the old yellow-to-blue scale blended into the green crop.
  const DOSE_COLORS = COL.divergente;
  const LOGRO = { none: COL.c["sin-contar"], low: COL.logro.bajo, mid: COL.logro.medio, ok: COL.logro.ok, nodata: COL.c["sin-dato"] };
  const LOGRO_LOW = 0.85, LOGRO_OK = 0.95;   // same cut points as the legend text
  const COUNT_COLORS = COL.stand;   // dorado → tierra (brand), light = fewer plants
  const COUNT_STEP = 10000;   // class edges on round thousands of pl/ha
  const MODES = ["logro", "material", "recuento"];
  const REPS_TARGET = 4;   // repetitions per unit in Semilla Plantada (also in campo_app.js)
  // Saturated so they pop on the satellite image; none is the blue of SELECTED. The competitor in violet.
  const MATERIAL_COLORS = COL.materiales, MATERIAL_SPARE = COL.materiales_extra;
  const SELECTED = COL.c.yo;                  // the "you" colour (--yo in campo.css): where you are counting
  const WHITE = COL.c.blanco;
  const nf0 = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 });
  const nf2 = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 });

  // ---- geometry: point in GeoJSON (Polygon / MultiPolygon), holes respected -------------------------
  function inRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function inPolygon(lon, lat, rings) {
    if (!rings.length || !inRing(lon, lat, rings[0])) return false;
    return !rings.slice(1).some((hole) => inRing(lon, lat, hole));
  }
  function contains(geom, lat, lon) {
    if (!geom) return false;
    if (geom.type === "Polygon") return inPolygon(lon, lat, geom.coordinates);
    if (geom.type === "MultiPolygon") return geom.coordinates.some((p) => inPolygon(lon, lat, p));
    if (geom.type === "GeometryCollection") return geom.geometries.some((g) => contains(g, lat, lon));
    return false;
  }

  // ---- where to drive to: a point inside the lot ------------------------------------------------------
  function ringArea(ring) {
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    return a / 2;
  }
  function ringCentroid(ring) {
    const a = ringArea(ring);
    if (!a) return null;
    let x = 0, y = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
      x += (ring[j][0] + ring[i][0]) * f;
      y += (ring[j][1] + ring[i][1]) * f;
    }
    return [x / (6 * a), y / (6 * a)];
  }
  function polygonsOf(geom) {
    if (!geom) return [];
    if (geom.type === "Polygon") return [geom.coordinates];
    if (geom.type === "MultiPolygon") return geom.coordinates;
    if (geom.type === "GeometryCollection") return geom.geometries.flatMap(polygonsOf);
    return [];
  }
  // The middle of the widest stretch of the polygon along a parallel (frac of the way up its extent):
  // inside, also when an L- or U-shaped lot or a lagoon leaves its centroid outside or on an edge.
  function widestMiddle(rings, frac) {
    const lats = rings[0].map((p) => p[1]);
    const lo = Math.min(...lats), hi = Math.max(...lats);
    const lat = lo + (hi - lo) * frac;
    const xs = [];
    rings.forEach((ring) => ring.forEach((p, i) => {
      const q = ring[(i + 1) % ring.length];
      if ((p[1] > lat) !== (q[1] > lat)) xs.push(p[0] + (lat - p[1]) * (q[0] - p[0]) / (q[1] - p[1]));
    }));
    xs.sort((a, b) => a - b);
    let best = null;
    for (let i = 0; i + 1 < xs.length; i += 2) if (!best || xs[i + 1] - xs[i] > best[1] - best[0]) best = [xs[i], xs[i + 1]];
    return best && [(best[0] + best[1]) / 2, lat];
  }
  // Metres from a point to the nearest edge of the polygon (holes included), flat-earth: fine for a lot.
  function edgeMetres(pt, rings) {
    const kx = EARTH_M / 360 * Math.cos(pt[1] * Math.PI / 180), ky = EARTH_M / 360;
    let best = Infinity;
    rings.forEach((ring) => ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const ax = (a[0] - pt[0]) * kx, ay = (a[1] - pt[1]) * ky, bx = (b[0] - pt[0]) * kx, by = (b[1] - pt[1]) * ky;
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }));
    return best;
  }
  const PLACE_MARGIN_M = 30;   // the centroid is kept unless it sits on (or by) an edge or a hole
  const PLACE_LINES = [0.5, 0.35, 0.65, 0.2, 0.8, 0.27, 0.73];   // parallels tried when it does

  // The point to send people to: the centroid of the lot when it is well inside, else the candidate farthest
  // from any edge. The lot outline, or its units when it came without one; its largest polygon.
  function place(lot) {
    let polys = polygonsOf(lot.contorno);
    if (!polys.length) polys = lot.unidades.flatMap((u) => polygonsOf(u.geom));
    if (!polys.length) return null;
    const rings = polys.reduce((a, b) => (Math.abs(ringArea(b[0])) > Math.abs(ringArea(a[0])) ? b : a));
    const c = ringCentroid(rings[0]);
    if (c && inPolygon(c[0], c[1], rings) && edgeMetres(c, rings) >= PLACE_MARGIN_M) return { lat: c[1], lon: c[0] };
    let best = null, bestM = -1;
    [c, ...PLACE_LINES.map((f) => widestMiddle(rings, f))].forEach((p) => {
      if (!p || !inPolygon(p[0], p[1], rings)) return;
      const m = edgeMetres(p, rings);
      if (m > bestM) { best = p; bestM = m; }
    });
    return best && { lat: best[1], lon: best[0] };
  }

  // ---- Alta / Media / Baja as the Rx names them (same rule as ambientes() in rx_app/campo/resumen.py) ----
  // From the unit's own name (ALTA1-220k, Check_Alta-65k, Zona ALTA · 38k) or, for a check whose name does
  // not say it, from the zone it sits in. Never guessed from the dose: soy Rx put more seed in poor ambientes.
  const AMBIENTE = /(?<![a-z])(alta|media|baja)(?![a-z])/i;
  function ambienteName(u) {
    const m = AMBIENTE.exec(`${u.nombre} ${u.etiqueta || ""}`);
    return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : null;
  }
  function ambientes(lot) {
    const zones = lot.unidades.filter((u) => u.tipo === "zona").map((u) => [u, ambienteName(u)]).filter(([, a]) => a);
    const out = new Map();
    lot.unidades.forEach((u) => {
      let found = ambienteName(u);
      if (!found && u.tipo === "check" && zones.length) {
        const p = place({ contorno: u.geom, unidades: [] });
        const zone = p && zones.find(([z]) => contains(z.geom, p.lat, p.lon));
        found = zone ? zone[1] : null;
      }
      out.set(u.id, found);
    });
    return out;
  }

  // Which unit a position falls in: checks first (they sit inside the zones), then zones.
  function locate(lot, lat, lon) {
    const check = lot.unidades.find((u) => u.tipo === "check" && contains(u.geom, lat, lon));
    if (check) return { unidad: check, en_nucleo: check.nucleo ? contains(check.nucleo, lat, lon) : null };
    const zone = lot.unidades.find((u) => u.tipo === "zona" && contains(u.geom, lat, lon));
    return { unidad: zone || null, en_nucleo: null };
  }

  // Metres from a position to a unit: 0 inside it.
  function metresTo(u, pos) {
    return contains(u.geom, pos.lat, pos.lon) ? 0 : window.CampoCalc.metresToEdge(polygonsOf(u.geom), pos);
  }

  function kilo(v) { return Math.round(v / 1000) + "k"; }

  // A point along the scale (0 = first colour, 1 = last), blended between its two neighbours.
  function along(t) {
    const x = Math.min(Math.max(t, 0), 1) * (DOSE_COLORS.length - 1), i = Math.min(Math.floor(x), DOSE_COLORS.length - 2), f = x - i;
    const rgb = (hex) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));
    const a = rgb(DOSE_COLORS[i]), b = rgb(DOSE_COLORS[i + 1]);
    return "#" + a.map((c, k) => Math.round(c + (b[k] - c) * f).toString(16).padStart(2, "0")).join("");
  }

  // Every density of the lot gets its own colour, evenly spread by rank: by rank, not by value, so two close
  // doses never end up with the same colour. Red sits where the poor ambiente usually is: the lowest dose in
  // maize, the highest in soy (soy Rx put more seed in poor ambientes). The legend names every dose.
  function doseScale(lot) {
    const doses = [...new Set(lot.unidades.map((u) => u.densidad))].sort((a, b) => a - b);
    const redFirst = lot.cultivo === "maiz" ? doses : [...doses].reverse();
    const colour = new Map(redFirst.map((d, i) => [d, along(doses.length === 1 ? 0.5 : i / (doses.length - 1))]));
    return { doses, of: (d) => colour.get(d) || along(0.5) };
  }

  // The hybrids of a lot, in a fixed order (Stine first, then the rest): two or more turn the "material"
  // colouring on. Units without one (a single-hybrid Rx) keep the dose colour there.
  function materials(lot) {
    const set = [...new Set(lot.unidades.map((u) => u.material).filter(Boolean))];
    return set.sort((a, b) => (/^ST /.test(b) - /^ST /.test(a)) || a.localeCompare(b, "es"));
  }
  function hasMaterials(lot) { return materials(lot).length > 1; }
  function materialScale(lot) {
    const colour = new Map();
    let spare = 0;
    materials(lot).forEach((m) => colour.set(m, MATERIAL_COLORS[m] || MATERIAL_SPARE[spare++ % MATERIAL_SPARE.length]));
    return { materials: materials(lot), of: (m) => colour.get(m) || COL.c["sin-dato"] };
  }
  // IHF JO: the hybrid each count was taken in (lot.hibridos), as a dot where it was taken. Stine first.
  function hibridoColour(lot, h) {
    const hibs = [...((lot && lot.hibridos) || [])].sort((a, b) => (/^ST /.test(b) - /^ST /.test(a)) || a.localeCompare(b, "es"));
    return MATERIAL_COLORS[h] || MATERIAL_SPARE[Math.max(hibs.indexOf(h), 0) % MATERIAL_SPARE.length];
  }

  // Map labels must fit a 5 m strip: "9939", and for the two soy planters only their row spacing, "38 cm".
  function short(material) { return (material || "").replace(/^ST /, "").replace(/^(Chorrillo|Neumática) /, ""); }

  function logroColour(ratio) {
    if (ratio == null) return LOGRO.nodata;
    ratio = Math.round(100 * ratio) / 100;        // the class of the figure that is printed (implantacion.logro_class)
    return ratio < LOGRO_LOW ? LOGRO.low : ratio < LOGRO_OK ? LOGRO.mid : LOGRO.ok;
  }

  // Up to five equal classes over the means of this lot, edges on round 10k: the legend reads "150-170k",
  // and one colour per class (not a gradient) so two units with the same colour are in the same range.
  function countScale(means) {
    const vals = Object.values(means || {}).filter((v) => v != null);
    if (!vals.length) return { bins: [], of: () => LOGRO.none };
    const lo = Math.floor(Math.min(...vals) / COUNT_STEP) * COUNT_STEP;
    const hi = Math.max(lo + COUNT_STEP, Math.ceil(Math.max(...vals) / COUNT_STEP) * COUNT_STEP);
    const n = Math.min(COUNT_COLORS.length, (hi - lo) / COUNT_STEP);
    const width = Math.ceil((hi - lo) / n / COUNT_STEP) * COUNT_STEP;
    const bins = [];
    for (let i = 0; i < n && lo + i * width < hi; i++) bins.push({ from: lo + i * width, to: lo + (i + 1) * width });
    const colours = bins.length === 1 ? [COUNT_COLORS[2]]
      : bins.map((_, i) => COUNT_COLORS[Math.round(i * (COUNT_COLORS.length - 1) / (bins.length - 1))]);
    bins.forEach((b, i) => (b.colour = colours[i]));
    const of = (v) => (v == null ? LOGRO.none : (bins.find((b) => v < b.to) || bins[bins.length - 1]).colour);
    return { bins, of };
  }

  // What the legend under the map lists, for the colouring in use.
  function legend(lot, mode, means) {
    if (mode === "recuento") {
      const scale = countScale(means);
      const n = (b) => lot.unidades.filter((u) => means[u.id] != null && scale.of(means[u.id]) === b.colour).length;
      return [{ colour: LOGRO.none, text: "Sin contar todavía", short: "Sin contar" },
        ...scale.bins.map((b) => ({ colour: b.colour, short: `${kilo(b.from)}-${kilo(b.to)}`,
          text: `${kilo(b.from)} a ${kilo(b.to)} pl/ha de media · ${n(b)} unidad${n(b) === 1 ? "" : "es"}` }))];
    }
    if (mode === "logro") {
      return [
        { colour: LOGRO.none, text: "Sin contar todavía", short: "Sin contar" },
        { colour: LOGRO.low, text: "Menos del 85 % del objetivo", short: "< 85 %" },
        { colour: LOGRO.mid, text: "Del 85 al 95 %", short: "85-95 %" },
        { colour: LOGRO.ok, text: "95 % o más", short: "≥ 95 %" },
      ];
    }
    if (mode === "material" && hasMaterials(lot)) {
      const ms = materialScale(lot);
      return ms.materials.map((m) => {
        const units = lot.unidades.filter((u) => u.material === m);
        const doses = [...new Set(units.map((u) => u.densidad))].sort((a, b) => a - b).map(kilo).join(", ");
        const ha = units.reduce((s, u) => s + u.ha, 0);
        return { colour: ms.of(m), short: short(m), text: `${m} · ${units.length} franja${units.length === 1 ? "" : "s"} · ${doses} · ${nf2.format(ha)} ha` };
      });
    }
    const scale = doseScale(lot);
    return scale.doses.map((d) => {
      const units = lot.unidades.filter((u) => u.densidad === d);
      const zones = units.filter((u) => u.tipo === "zona");
      const checks = units.filter((u) => u.tipo === "check").length;
      const parts = [];
      if (zones.length) parts.push(zones.map((z) => `${z.nombre} (${nf2.format(z.ha)} ha)`).join(", "));
      if (checks) parts.push(`${checks} check${checks === 1 ? "" : "s"}`);
      return { colour: scale.of(d), short: kilo(d), text: `${nf0.format(d)} ${lot.dens_unidad} · ${parts.join(" · ")}` };
    });
  }

  function create(el, handlers) {
    // Fractional zoom: "Ver lote" fills the screen instead of stopping one zoom level short, which is
    // what lets the density labels fit on 0.45 ha hexagons.
    const map = L.map(el, { zoomControl: false, attributionControl: true, maxZoom: 20, zoomSnap: 0.25, zoomDelta: 0.5 });
    L.control.zoom({ position: "topright" }).addTo(map);   // top left holds the colouring switch
    L.tileLayer(ESRI, { maxZoom: 20, maxNativeZoom: 18, attribution: "Powered by Esri · Esri, Vantor, Earthstar Geographics, and the GIS User Community" }).addTo(map);
    ["zones", "checks", "recs", "me"].forEach((name, i) => (map.createPane(name).style.zIndex = [410, 420, 430, 650][i]));
    let recLayer = null;
    let lotLayer = null, me = null, accuracy = null, bounds = null, checkWidthM = 0, current = null;
    const unitLayers = new Map(), labels = new Map(), zoneLabels = new Map();
    // latest counts and mean pl/ha per unit, the colouring and the unit being counted (for repaints)
    const view = { counts: {}, means: {}, mode: "dosis", selected: null };

    function unitPopup(u) {
      const box = document.createElement("div");
      box.className = "unit-pop";
      const n = view.counts[u.id] || 0;
      box.innerHTML = "<b></b><div class='pop-sub'></div><div class='pop-sub'></div>";
      box.querySelector("b").textContent = u.nombre;
      const subs = box.querySelectorAll(".pop-sub");
      subs[0].textContent = `${u.tipo === "check" ? "Check" : "Ambiente"} · ${nf0.format(u.densidad)} ${current.dens_unidad} · ${nf2.format(u.ha)} ha`;
      const m = view.means[u.id];
      subs[1].textContent = n ? `${n} recuento${n === 1 ? "" : "s"}` + (m != null ? ` · media ${nf0.format(m)} (${Math.round(100 * m / u.densidad)} %)` : "")
        : "sin recuentos todavía";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Contar acá";
      btn.addEventListener("click", () => { map.closePopup(); handlers.onUnitPick && handlers.onUnitPick(u); });
      box.appendChild(btn);
      return box;
    }

    function draw(lot, counts) {
      if (lotLayer) lotLayer.remove();
      unitLayers.clear();
      labels.forEach((t) => t.remove());
      labels.clear();
      zoneLabels.forEach((t) => t.remove());
      zoneLabels.clear();
      current = lot;
      lotLayer = L.layerGroup().addTo(map);
      const add = (u, layer) => {
        layer.on("click", (e) => L.popup({ autoPan: true }).setLatLng(e.latlng).setContent(unitPopup(u)).openOn(map));
        layer.addTo(lotLayer);
        unitLayers.set(u.id, layer);
      };
      lot.unidades.filter((u) => u.tipo === "zona").forEach((u) => {
        add(u, L.geoJSON(u.geom, { pane: "zones" }));
        // the zone's mean, written on it in the "recuento" colouring (a point well inside, not the centroid)
        const p = place({ contorno: u.geom, unidades: [] });
        if (p) zoneLabels.set(u.id, L.tooltip({ permanent: true, direction: "center", className: "unit-label zone-label" }).setLatLng([p.lat, p.lon]));
      });
      const widths = [];
      lot.unidades.filter((u) => u.tipo === "check").forEach((u) => {
        const layer = L.geoJSON(u.geom, { pane: "checks" });
        add(u, layer);
        if (u.nucleo) {
          L.geoJSON(u.nucleo, { pane: "checks", interactive: false, style: {
            color: WHITE, weight: 1, dashArray: "3 4", fill: false, opacity: 0.8 } }).addTo(lotLayer);
        }
        const b = layer.getBounds(), c = b.getCenter();
        widths.push(map.distance(L.latLng(c.lat, b.getWest()), L.latLng(c.lat, b.getEast())));
        labels.set(u.id, L.tooltip({ permanent: true, direction: "center", className: "unit-label" }).setLatLng(c));
      });
      widths.sort((a, b) => a - b);
      checkWidthM = widths.length ? widths[Math.floor(widths.length / 2)] : 0;
      bounds = L.geoJSON(lot.contorno).getBounds();
      paintCounts(lot, counts, view.means);
    }

    function unitStyle(u, scale) {
      const n = view.counts[u.id] || 0;
      const check = u.tipo === "check";
      let fill, fillOpacity;
      if (view.mode === "logro") {
        const m = view.means[u.id];
        fill = n ? logroColour(m != null ? m / u.densidad : null) : LOGRO.none;
        fillOpacity = n ? 0.8 : (check ? 0.35 : 0.2);
      } else if (view.mode === "recuento") {
        const m = view.means[u.id];
        fill = m != null ? view.countScale.of(m) : n ? LOGRO.nodata : LOGRO.none;
        fillOpacity = m != null ? 0.85 : (check ? 0.35 : 0.2);
      } else if (view.mode === "material" && u.material) {
        fill = view.materialScale.of(u.material);
        fillOpacity = 0.85;
      } else {
        fill = scale.of(u.densidad);
        fillOpacity = check ? 0.75 : 0.35;
      }
      // counted units get a solid white edge in both colourings
      const style = { fillColor: fill, fillOpacity, color: n ? WHITE : (check ? WHITE : fill), weight: n ? 3 : 1.5,
        dashArray: check && !n ? "4 3" : null, opacity: 1 };
      // A check is one hexagon: a thick edge finds it. An ambiente is many patches all over the lot, and that same edge
      // buried the map and your own blue dot: there the fill says it, with a thin edge.
      if (view.selected === u.id) Object.assign(style, check ? { color: SELECTED, weight: 5, dashArray: null }
        : { color: SELECTED, weight: 1.5, fillOpacity: Math.max(fillOpacity, 0.7) });
      return style;
    }

    function labelText(u) {
      const n = view.counts[u.id] || 0, m = view.means[u.id];
      if (view.mode === "logro") return n ? (m != null ? Math.round(100 * m / u.densidad) + " %" : "✓") : kilo(u.densidad);
      if (view.mode === "recuento") return m != null ? `${kilo(m)} pl` : n ? "✓" : "—";
      if (view.mode === "material" && u.material) return `${short(u.material)} ${kilo(u.densidad)}` + (n ? ` · ${n}` : "");
      return `${kilo(u.densidad)}<br><span class="pips">${pips(n)}</span>`;   // two lines: fits a 0,45 ha hexagon
    }

    // Repetitions as boxes, like ammo in a game: ■■□□ = 2 of 4. Past the target, the extra as +n.
    function pips(n) {
      return "■".repeat(Math.min(n, REPS_TARGET)) + "□".repeat(Math.max(REPS_TARGET - n, 0)) + (n > REPS_TARGET ? `+${n - REPS_TARGET}` : "");
    }

    // A dashed line from you to the next unit to count (null clears it).
    let targetLine = null;
    function setTarget(from, to) {
      if (targetLine) { targetLine.remove(); targetLine = null; }
      if (!from || !to) return;
      targetLine = L.polyline([[from.lat, from.lon], [to.lat, to.lon]], { pane: "me", interactive: false,
        color: SELECTED, weight: 3, dashArray: "8 8", opacity: 0.9 }).addTo(map);
    }

    // Colours, edges and labels from the latest counts (and means, for the "logro" colouring).
    function paintCounts(lot, counts, means) {
      view.counts = counts || {};
      view.means = means || {};
      const scale = doseScale(lot);
      view.materialScale = materialScale(lot);
      view.countScale = countScale(view.means);
      lot.unidades.forEach((u) => {
        const layer = unitLayers.get(u.id);
        if (layer) layer.setStyle(unitStyle(u, scale));
        const label = labels.get(u.id);
        if (label) label.setContent(labelText(u));
        const zl = zoneLabels.get(u.id);
        if (zl) {
          if (view.mode === "recuento" && view.means[u.id] != null) zl.setContent(labelText(u)).addTo(map);
          else zl.remove();
        }
      });
      const sel = view.selected != null && unitLayers.get(view.selected);
      if (sel) sel.bringToFront();
    }

    function repaint() { if (current) paintCounts(current, view.counts, view.means); }

    // Density labels on the checks only when they are big enough on screen to read.
    function showLabels() {
      if (!checkWidthM) return;
      const metresPerPx = EARTH_M * Math.cos(map.getCenter().lat * Math.PI / 180) / Math.pow(2, map.getZoom() + 8);
      const on = checkWidthM / metresPerPx >= LABEL_MIN_PX;
      labels.forEach((t) => (on ? t.addTo(map) : t.remove()));
    }
    map.on("zoomend moveend", showLabels);

    // Where each count of a two-hybrid lot was taken, coloured by the hybrid picked: as they pile up, the
    // limit between the hybrids shows on the map. Other lots draw nothing here.
    function drawRecs(lot, recs) {
      if (recLayer) { recLayer.remove(); recLayer = null; }
      if (!((lot && lot.hibridos) || []).length) return;
      recLayer = L.layerGroup().addTo(map);
      (recs || []).filter((r) => r.lat != null && r.hibrido).forEach((r) => {
        L.circleMarker([r.lat, r.lon], { pane: "recs", radius: 6, color: WHITE, weight: 2, fillOpacity: 1,
          fillColor: hibridoColour(lot, r.hibrido) })
          .bindTooltip(`${r.hibrido} · ${r.unidad_nombre} · ${nf0.format(r.pl_ha)} pl/ha`).addTo(recLayer);
      });
    }

    function setMe(lat, lon, acc) {
      const ll = [lat, lon];
      if (!me) {
        me = L.marker(ll, { pane: "me", interactive: false, keyboard: false,
          icon: L.divIcon({ className: "", html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }) }).addTo(map);
        accuracy = L.circle(ll, { pane: "me", radius: acc || 0, color: SELECTED, weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
      } else {
        me.setLatLng(ll);
        accuracy.setLatLng(ll).setRadius(acc || 0);
      }
    }

    return {
      draw, paintCounts, drawRecs, setMe, setTarget,
      setMode: (mode) => { view.mode = MODES.includes(mode) ? mode : "dosis"; repaint(); },
      select: (id) => { if (view.selected !== id) { view.selected = id == null ? null : id; repaint(); } },
      fit: () => { if (bounds) { map.fitBounds(bounds, { padding: [8, 8] }); showLabels(); } },
      center: () => me && map.setView(me.getLatLng(), Math.max(map.getZoom(), 17)),
      resize: () => map.invalidateSize(),   // the map lives in a section that starts hidden
    };
  }

  // Where to walk to for a unit: a point well inside it (the same rule as for the lot).
  function unitPoint(u) { return place({ contorno: u.geom, unidades: [] }); }

  window.CampoMap = { create, locate, metresTo, contains, polygonsOf, legend, place, unitPoint, ambientes, hasMaterials, hibridoColour, logroColour, MODES, REPS_TARGET,
    NODATA: LOGRO.nodata };
})();
