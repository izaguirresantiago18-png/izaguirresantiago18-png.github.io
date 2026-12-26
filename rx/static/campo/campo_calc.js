// rx_app/web/static/campo/campo_calc.js
// The field app's arithmetic, without the page: plants per hectare from a count, the sample presets, the
// CV of the repetitions, distances and bearings, the limits a count must respect. No DOM and no storage, so
// tests/rx_app/campo/test_campo_calc_js.py runs it in node. campo_app.js takes everything from window.CampoCalc.
(function (root) {
  "use strict";
  const M2_PER_HA = 10000;

  // Same limits as the server (rx_app/campo/recuentos.py): a count saved here is never refused there.
  const LIMITS = { surcos: [1, 10], metros: [0.5, 100], surco: [0.15, 1.2] };
  // Same as the PC (rx_app/campo/recuentos.py) and the cloud (supabase_seguridad.sql): a count saved here
  // with a fix or a date they refuse would wait in the tablet forever.
  const GPS_BOX = { lat: [-56, -21], lon: [-74, -53] };
  const MIN_TOMADO = "2026-01-01";

  // What is usually counted in each crop, the first one by default. Maize 1/1000 ha = 10 m2 over the row
  // spacing (19,2 m at 0,52 m); soy 1 row of 5 m (1/12). A change is remembered for every lot of that crop.
  const PRESETS = {
    maiz: [{ key: "milesima", surcos: 1 }, { key: "1x10", surcos: 1, metros: 10 }, { key: "2x5", surcos: 2, metros: 5 }],
    soja: [{ key: "1x5", surcos: 1, metros: 5 }, { key: "2x5", surcos: 2, metros: 5 }, { key: "1x10", surcos: 1, metros: 10 }],
  };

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

  // How many of them the target is in that sample: what the count is held against while it is typed.
  function expectedCount(target, surcos, metros, surcoM) {
    const area = surcos * metros * surcoM;
    return area > 0 && target > 0 ? target * area / M2_PER_HA : null;
  }

  function kilo(v) { return Math.round(v / 1000) + "k"; }

  function metresBetween(a, b) {
    const k = Math.PI / 180, x = (b.lon - a.lon) * k * Math.cos((a.lat + b.lat) / 2 * k), y = (b.lat - a.lat) * k;
    return Math.sqrt(x * x + y * y) * 6371000;
  }

  function bearing(a, b) {
    const k = Math.PI / 180, y = Math.sin((b.lon - a.lon) * k) * Math.cos(b.lat * k);
    const x = Math.cos(a.lat * k) * Math.sin(b.lat * k) - Math.sin(a.lat * k) * Math.cos(b.lat * k) * Math.cos((b.lon - a.lon) * k);
    return (Math.atan2(y, x) / k + 360) % 360;
  }

  function fold(text) { return String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim(); }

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

  // Order of saving: tomado_at has seconds, so two counts in the same second keep their order by saved_ms.
  const byTime = (a, b) => (a.tomado_at === b.tomado_at ? (a.saved_ms || 0) - (b.saved_ms || 0) : a.tomado_at < b.tomado_at ? -1 : 1);

  function mean(vals) { return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null; }

  // Stand of a unit: all its plants over all the row counted, so 1 m does not weigh as much as 5 m
  // (rx_app/campo/calc.py summarize; a test keeps them equal).
  const countedM2 = (r) => r.surcos * r.metros * r.surco_m;
  function stand(recs) {
    const m2 = recs.reduce((a, r) => a + countedM2(r), 0);
    return m2 ? recs.reduce((a, r) => a + r.pl_ha * countedM2(r), 0) / m2 : null;
  }

  // Logro of several units together: each counted unit one vote against its own target, whatever its counts, as the
  // report does (rx_app/reportes/implantacion.py analizar). A unit at dose 0 has none.
  function logro(units, recs) {
    const shares = units.filter((u) => u.densidad > 0)
      .map((u) => ({ s: stand(recs.filter((r) => r.unidad_id === u.id)), d: u.densidad }))
      .filter((x) => x.s != null).map((x) => x.s / x.d);
    return mean(shares);
  }

  // CV % of the repetitions, only from MIN_N_FIRME (with 2 counts the CV is noise).
  const MIN_N_FIRME = 3;
  function standCv(recs) {
    const n = recs.length;
    if (n < MIN_N_FIRME) return null;
    const m = stand(recs), m2 = recs.reduce((a, r) => a + countedM2(r), 0);
    const squares = recs.reduce((a, r) => a + countedM2(r) * (r.pl_ha - m) ** 2, 0);
    return m ? 100 * Math.sqrt(squares / (n - 1) / (m2 / n)) / m : null;
  }

  // Repetitions counted in one spot repeat that spot instead of walking the unit. The report warns about them with the
  // same distance (rx_app/reportes/implantacion.py SAME_SPOT_M); here it can still be fixed. -> {rep, m}: the nearest
  // of the unit's repetitions, in its order (R1, R2…), when it is that close to where you stand. One saved without
  // GPS (null, which counts as 0, 0) is far from any lot.
  const SAME_SPOT_M = 10;
  function sameSpot(recs, pos) {
    const near = recs.map((r, i) => ({ rep: i + 1, m: metresBetween(pos, r) }))
      .filter((x) => x.m < SAME_SPOT_M).sort((a, b) => a.m - b.m);
    return near[0] || null;
  }

  // Metres from a position to the nearest edge of a unit (its polygons, GeoJSON rings), on a plane tangent there:
  // exact to centimetres at the size of a lot.
  function metresToEdge(polygons, pos) {
    const kx = 111195 * Math.cos(pos.lat * Math.PI / 180), ky = 111195;
    const flat = ([lon, lat]) => [(lon - pos.lon) * kx, (lat - pos.lat) * ky];
    let best = Infinity;
    polygons.forEach((rings) => rings.forEach((ring) => {
      const pts = ring.map(flat);
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], dx = pts[i][0] - ax, dy = pts[i][1] - ay, len2 = dx * dx + dy * dy;
        const t = len2 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
      }
    }));
    return best;
  }

  // Whether the GPS says you are not in the chosen unit, with enough certainty to ask about it. `here` is the type of
  // the unit it sees (null: none) and `metres` how far the chosen one is. Another check is another
  // dose: past the GPS's own error it asks (within it, strips of 4 m would ask on every save). The ambiente around a
  // check, or outside the lot, may be the GPS wandering over the edge.
  const GOOD_GPS_M = 15;
  function elsewhere(here, metres, acc) {
    return metres > (here === "check" ? acc : Math.max(GOOD_GPS_M, acc));
  }

  // The row spacing as people say it: 52,5 (cm) or 0,525 (m). null when it is neither.
  function parseSpacing(text) {
    const v = Number(String(text || "").trim().replace(",", ".")), m = v > LIMITS.surco[1] ? v / 100 : v;
    return inRange(m, LIMITS.surco) ? Math.round(m * 1000) / 1000 : null;
  }

  // The spacing a lot starts with, and whether somebody confirmed it (`sure`). The registry's holds unless it was
  // measured in the lot since: {m, lote} remembers which registry value that corrected. A bare number was left by an
  // older app after every count, the default nobody chose included: a starting point, never a confirmation.
  function lotSpacing(lot, remembered) {
    const known = lot.surco_confirmado ? lot.surco_m : null;
    if (remembered && typeof remembered === "object" && remembered.lote === known) return { m: remembered.m, sure: true };
    if (known != null) return { m: known, sure: true };
    return { m: typeof remembered === "number" ? remembered : lot.surco_m, sure: false };
  }

  function pct(value, target) { return target ? Math.round(100 * value / target) + " %" : "—"; }

  function inRange(v, [lo, hi]) { return Number.isFinite(v) && v >= lo && v <= hi; }

  // A stand nobody expects against its target: almost always a mistyped count or the wrong sample length. A real
  // one (hail, a planter that failed) is confirmed with one tap.
  const EXPECTED = [0.2, 1.5];
  function isOdd(plHa, target) { return target > 0 && plHa != null && !inRange(plHa / target, EXPECTED); }

  function regionLabel(region) {
    return String(region).toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, sep, c) => sep + c.toUpperCase());   // CÓRDOBA NORTE -> Córdoba Norte
  }

  // Product names as the brand writes them. The PC sends the official one (producto: «ST 9741 CL vip3», from the
  // brand portfolio); a lot package saved before it did falls back to the old rule: soy with STINE, maize with ST
  // and vip3 in lower case. Anything else (a competitor, a mix) is shown as it came.
  function productName(material, cultivo, producto) {
    if (producto) return String(producto);
    const m = String(material || "").trim();
    if (cultivo !== "maiz" && /^\d{2}[A-Z]{2}\d{2}\b/.test(m)) return "STINE " + m;   // a bare soy code: 48EC53
    if (!/^ST\s/i.test(m) || /^STINE\s/i.test(m)) return m;
    const rest = m.replace(/^ST\s+/i, "").replace(/\bVIP3\b/gi, "vip3");
    return (cultivo === "maiz" ? "ST " : "STINE ") + rest;
  }

  const api = {
    M2_PER_HA, LIMITS, GPS_BOX, MIN_TOMADO, PRESETS, MIN_N_FIRME, SAME_SPOT_M, uuid4, localISO, when, plantsPerHa, expectedCount, kilo,
    metresBetween, bearing, fold, cropOf, presetsOf, presetOf, defaultPreset, milesimaM, presetMetros,
    chipLabel, byTime, mean, stand, standCv, logro, sameSpot, GOOD_GPS_M, metresToEdge, elsewhere, parseSpacing, lotSpacing, pct, inRange, isOdd, regionLabel, productName,
  };
  if (typeof module === "object" && module.exports) module.exports = api;   // node, for the tests
  else root.CampoCalc = api;
})(typeof window === "undefined" ? globalThis : window);
