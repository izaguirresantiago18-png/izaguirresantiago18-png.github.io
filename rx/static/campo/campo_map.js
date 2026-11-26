// rx_app/web/static/campo/campo_map.js
// Map of one sown lot: the prescription (zones by dose, checks with their density and safe core) and where
// the GPS says the user is. Same neon look as the Rx screens: zones glow in the crop LED (brighter = more
// dose), checks are white LEDs that fill in once counted. Tapping a unit shows its dose and lets the user
// count there without GPS.
(function () {
  "use strict";
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  const LABEL_MIN_PX = 24;   // a check label needs about this much room on screen to be readable
  const EARTH_M = 40075016.686;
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

  // Which unit a position falls in: checks first (they sit inside the zones), then zones.
  function locate(lot, lat, lon) {
    const check = lot.unidades.find((u) => u.tipo === "check" && contains(u.geom, lat, lon));
    if (check) return { unidad: check, en_nucleo: check.nucleo ? contains(check.nucleo, lat, lon) : null };
    const zone = lot.unidades.find((u) => u.tipo === "zona" && contains(u.geom, lat, lon));
    return { unidad: zone || null, en_nucleo: null };
  }

  function mixToWhite(hex, share) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    const ch = [n >> 16, (n >> 8) & 255, n & 255].map((c) => Math.round(c + (255 - c) * share));
    return "#" + ch.map((c) => c.toString(16).padStart(2, "0")).join("");
  }

  function kilo(v) { return Math.round(v / 1000) + "k"; }

  function ledColor() {
    return getComputedStyle(document.body).getPropertyValue("--led").trim() || "#009D57";
  }

  // Zone fill: brighter = more dose, so the prescription reads at a glance (also used by the legend).
  function zoneOpacity(lot) {
    const doses = lot.unidades.filter((u) => u.tipo === "zona").map((u) => u.densidad);
    const lo = Math.min(...doses), hi = Math.max(...doses);
    return (d) => (hi > lo ? 0.15 + 0.5 * (d - lo) / (hi - lo) : 0.4);
  }

  // What the legend under the map lists: every zone with its dose, and the densities of the checks.
  function legend(lot) {
    const op = zoneOpacity(lot);
    const zones = lot.unidades.filter((u) => u.tipo === "zona").sort((a, b) => a.densidad - b.densidad || a.nombre.localeCompare(b.nombre))
      .map((u) => ({ nombre: u.nombre, densidad: u.densidad, ha: u.ha, opacity: op(u.densidad) }));
    const checks = [...new Set(lot.unidades.filter((u) => u.tipo === "check").map((u) => u.densidad))].sort((a, b) => a - b);
    return { zones, checks };
  }

  function create(el, handlers) {
    // Fractional zoom: "Ver lote" fills the screen instead of stopping one zoom level short, which is
    // what lets the density labels fit on 0.45 ha hexagons.
    const map = L.map(el, { zoomControl: true, attributionControl: true, maxZoom: 20, zoomSnap: 0.25, zoomDelta: 0.5 });
    L.tileLayer(ESRI, { maxZoom: 20, maxNativeZoom: 18, attribution: "Esri World Imagery" }).addTo(map);
    ["zones", "checks", "me"].forEach((name, i) => (map.createPane(name).style.zIndex = [410, 420, 650][i]));
    let lotLayer = null, labels = [], me = null, accuracy = null, bounds = null, checkWidthM = 0, current = null;
    const unitLayers = new Map();
    const state = { counts: {} };   // latest counts per unit, for the popups

    function unitPopup(u, counts) {
      const box = document.createElement("div");
      box.className = "unit-pop";
      const n = counts[u.id] || 0;
      box.innerHTML = "<b></b><div class='pop-sub'></div><div class='pop-sub'></div>";
      box.querySelector("b").textContent = u.nombre;
      const subs = box.querySelectorAll(".pop-sub");
      subs[0].textContent = `${u.tipo === "check" ? "Check" : "Ambiente"} · ${nf0.format(u.densidad)} ${current.dens_unidad} · ${nf2.format(u.ha)} ha`;
      subs[1].textContent = n ? `${n} recuento${n === 1 ? "" : "s"}` : "sin recuentos todavía";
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
      labels = [];
      current = lot;
      const led = ledColor();
      const op = zoneOpacity(lot);
      lotLayer = L.layerGroup().addTo(map);
      const add = (u, layer) => {
        layer.on("click", (e) => L.popup({ autoPan: true }).setLatLng(e.latlng).setContent(unitPopup(u, state.counts)).openOn(map));
        layer.addTo(lotLayer);
        unitLayers.set(u.id, layer);
      };
      lot.unidades.filter((u) => u.tipo === "zona").forEach((u) => add(u, L.geoJSON(u.geom, { pane: "zones", style: {
        color: mixToWhite(led, 0.6), weight: 1.5, fillColor: led, fillOpacity: op(u.densidad) } })));
      const widths = [];
      lot.unidades.filter((u) => u.tipo === "check").forEach((u) => {
        const layer = L.geoJSON(u.geom, { pane: "checks", style: { color: "#ffffff", weight: 2, fillColor: led, fillOpacity: 0.05 } });
        add(u, layer);
        if (u.nucleo) {
          L.geoJSON(u.nucleo, { pane: "checks", interactive: false, style: {
            color: "#ffffff", weight: 1, dashArray: "3 4", fill: false, opacity: 0.8 } }).addTo(lotLayer);
        }
        const b = layer.getBounds(), c = b.getCenter();
        widths.push(map.distance(L.latLng(c.lat, b.getWest()), L.latLng(c.lat, b.getEast())));
        labels.push(L.tooltip({ permanent: true, direction: "center", className: "unit-label" }).setLatLng(c).setContent(kilo(u.densidad)));
      });
      widths.sort((a, b) => a - b);
      checkWidthM = widths.length ? widths[Math.floor(widths.length / 2)] : 0;
      bounds = L.geoJSON(lot.contorno).getBounds();
      paintCounts(lot, counts);
    }


    // Counted units light up: the check fills with the LED, a zone gets a brighter edge.
    function paintCounts(lot, counts) {
      state.counts = counts;
      const led = ledColor();
      lot.unidades.forEach((u) => {
        const layer = unitLayers.get(u.id);
        if (!layer) return;
        const n = counts[u.id] || 0;
        if (u.tipo === "check") layer.setStyle({ fillOpacity: n ? 0.75 : 0.05, color: n ? mixToWhite(led, 0.4) : "#ffffff" });
        else layer.setStyle({ weight: n ? 3 : 1.5 });
      });
    }

    // Density labels on the checks only when they are big enough on screen to read.
    function showLabels() {
      if (!checkWidthM) return;
      const metresPerPx = EARTH_M * Math.cos(map.getCenter().lat * Math.PI / 180) / Math.pow(2, map.getZoom() + 8);
      const on = checkWidthM / metresPerPx >= LABEL_MIN_PX;
      labels.forEach((t) => (on ? t.addTo(map) : t.remove()));
    }
    map.on("zoomend moveend", showLabels);

    function setMe(lat, lon, acc) {
      const ll = [lat, lon];
      if (!me) {
        me = L.marker(ll, { pane: "me", interactive: false, keyboard: false,
          icon: L.divIcon({ className: "", html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }) }).addTo(map);
        accuracy = L.circle(ll, { pane: "me", radius: acc || 0, color: "#FF6969", weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
      } else {
        me.setLatLng(ll);
        accuracy.setLatLng(ll).setRadius(acc || 0);
      }
    }

    return {
      draw, paintCounts, setMe,
      fit: () => { if (bounds) { map.fitBounds(bounds, { padding: [8, 8] }); showLabels(); } },
      center: () => me && map.setView(me.getLatLng(), Math.max(map.getZoom(), 17)),
      resize: () => map.invalidateSize(),   // the map lives in a section that starts hidden
    };
  }

  window.CampoMap = { create, locate, contains, legend };
})();
