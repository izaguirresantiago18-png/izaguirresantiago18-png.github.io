// rx_app/web/static/campo/campo_apertura.js
// The opening of the field app: the lots of the tablet light up, the GPS finds you and the camera comes down to the lot
// you are in (or the nearest one), which lands in its place in the list. Once a day, over a list that is already
// there and working: a tap skips it, and anything that goes wrong in it just takes it away.
// It only draws: campo_app.js hands it the lots, the position and where to land.
(function () {
  "use strict";
  const { GPS_BOX, GOOD_GPS_M, inRange, metresBetween } = window.CampoCalc;
  const { contains, place, polygonsOf } = window.CampoMap;
  const K = JSON.parse(document.getElementById("sp-colores").textContent).c;   // rx_app/colores.py
  const LED = { soja: { fill: K["verde-stine"], line: K["verde-stine-claro"] }, maiz: { fill: K["azul-maiz"], line: K["azul-maiz-claro"] } };
  const ledOf = (lot) => (lot.cultivo === "maiz" ? LED.maiz : LED.soja);
  // Seconds. Without a position by PICK there is nowhere to go down to: the lights go out and the list is there (DARK).
  const PICK = 0.9, SAY = 1.15, DARK = 1.3, DOWN = 1.6, LAND = 2.0, END = 2.4;
  const GIVE_UP_MS = 3000;             // the browser stopped drawing: the app is not kept covered
  const SLOW_S = 0.4, SLOW_FRAMES = 6; // fewer frames than these by then would be seen as jumps
  const SWALLOW_MS = 350;              // after skipping it, the second tap of a double one opens nothing
  const COUNTRY_MIN_M = 60000;         // one lot, or a few together, are not drawn as if they were the whole country
  const KY = 111195, RAD = Math.PI / 180;

  const clamp = (v) => Math.min(1, Math.max(0, v));
  const ease = (t) => { const c = clamp(t); return c * c * (3 - 2 * c); };
  const part = (t, a, b) => clamp((t - a) / (b - a));
  const mix = (a, b, t) => a + (b - a) * t;

  // ------------------------------------------------------------- decisions --
  // The day is the one of the tablet's clock. `seen` is the last day it came out.
  function due({ today, seen, visible, onList, lots, dark, still }) {
    return seen !== today && visible && onList && lots > 0 && dark && !still;
  }

  // The lot to go down to: the one the position is inside of, when the GPS is good enough to say so, else the nearest.
  // null when there is none, or when the error of the position does not let it tell the nearest two apart.
  function aim(lots, pos) {
    if (!pos || !inRange(pos.lat, GPS_BOX.lat) || !inRange(pos.lon, GPS_BOX.lon)) return null;
    const inside = pos.acc <= GOOD_GPS_M && lots.find((l) => l.contorno && contains(l.contorno, pos.lat, pos.lon));
    if (inside) return { lot: inside, inside: true, metres: 0 };
    const near = lots.map((lot) => ({ lot, inside: false, pin: place(lot) })).filter((r) => r.pin)
      .map((r) => ({ lot: r.lot, inside: false, metres: metresBetween(pos, r.pin) })).sort((a, b) => a.metres - b.metres);
    if (!near.length || (near[1] && near[1].metres - near[0].metres < 2 * pos.acc)) return null;
    return near[0];
  }

  // ---------------------------------------------------------------- drawing --
  // A lot as paths in metres (x east, y north) from its own corner; `box` is its size and `at` that corner.
  function shape(lot) {
    const outline = polygonsOf(lot.contorno);
    const rings = (outline.length ? outline : lot.unidades.flatMap((u) => polygonsOf(u.geom))).flat();
    const pts = rings.flat();
    if (!pts.length) return null;
    const least = (i) => pts.reduce((m, p) => Math.min(m, p[i]), Infinity), most = (i) => pts.reduce((m, p) => Math.max(m, p[i]), -Infinity);
    const at = { lon: least(0), lat: least(1) }, kx = KY * Math.cos(at.lat * RAD);
    const path = (list) => {
      const p = new Path2D();
      list.forEach((ring) => {
        ring.forEach(([lon, lat], i) => p[i ? "lineTo" : "moveTo"]((lon - at.lon) * kx, (lat - at.lat) * KY));
        p.closePath();
      });
      return p;
    };
    const doses = lot.unidades.map((u) => u.densidad), lo = Math.min(...doses), hi = Math.max(...doses);
    const units = lot.unidades.map((u) => ({ check: u.tipo === "check", tone: (u.densidad - lo) / (hi - lo || 1),
      path: path(polygonsOf(u.geom).flat()) }));
    // a lot sown in strips has no ambientes under its units: the strips are what there is to fill
    const bare = units.every((u) => u.check);
    return { at, box: { w: (most(0) - at.lon) * kx, h: (most(1) - at.lat) * KY }, led: ledOf(lot), outline: path(rings),
      zones: units.filter((u) => bare || !u.check), checks: units.filter((u) => !bare && u.check) };
  }

  // `s` with its middle at x, y and `k` pixels per metre. zones and checks: how much of each is up, 0 to 1.
  function drawShape(ctx, s, { x, y, k, dpr, alpha = 1, zones = 1, checks = 1 }) {
    ctx.save();
    ctx.setTransform(k * dpr, 0, 0, -k * dpr, (x - s.box.w / 2 * k) * dpr, (y + s.box.h / 2 * k) * dpr);
    ctx.lineJoin = "round";
    ctx.fillStyle = s.led.fill;
    s.zones.forEach((u) => { ctx.globalAlpha = alpha * zones * (0.25 + 0.6 * u.tone); ctx.fill(u.path, "evenodd"); });
    ctx.lineWidth = 1.4 / k;
    ctx.strokeStyle = K.blanco;
    ctx.fillStyle = K.negro;
    s.checks.forEach((u, i) => {
      ctx.globalAlpha = alpha * clamp(checks * s.checks.length - i);
      ctx.fill(u.path);
      ctx.stroke(u.path);
    });
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 1.8 / k;
    ctx.strokeStyle = s.led.line;
    ctx.stroke(s.outline);
    ctx.restore();
  }

  const fits = (s, w, h) => Math.min(w / s.box.w, h / s.box.h);

  // The canvas at the size it has on screen, clean. -> [context, width, height, dpr]
  function sized(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2), w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return [ctx, w, h, dpr];
  }

  // The lot in its card of the list («Estás acá»): where the opening lands. The canvas has to be in the page.
  function thumb(canvas, lot) {
    const s = shape(lot), [ctx, w, h, dpr] = sized(canvas);
    if (s) drawShape(ctx, s, { x: w / 2, y: h / 2, k: fits(s, w - 4, h - 4), dpr });
  }

  // A light: its glow once per crop, then copied for every lot (a gradient for each and every frame is too slow).
  function lamp(colour, dpr) {
    const r = 15, c = document.createElement("canvas");
    c.width = c.height = 2 * r * dpr;
    const x = c.getContext("2d"), g = x.createRadialGradient(r * dpr, r * dpr, 0, r * dpr, r * dpr, r * dpr);
    g.addColorStop(0, colour);
    g.addColorStop(1, colour + "00");   // the same colour, see-through
    x.fillStyle = g;
    x.fillRect(0, 0, c.width, c.height);
    return { image: c, r };
  }

  // ---------------------------------------------------------------- playing --
  /* lots: the ones in the tablet · ready: promise, the list is up · position(): {lat, lon, acc} or null
     target(lotId): the element of the list to land on, or null · distance(metres): as text
     Returns the function that ends it. */
  function play({ lots, ready, position, target, distance }) {
    const layer = document.getElementById("apertura"), canvas = layer.querySelector("canvas");
    const [kicker, title, foot] = ["ap-antes", "ap-nombre", "ap-despues"].map((c) => layer.querySelector("." + c));
    const texts = layer.querySelector(".ap-texto");
    const campaign = foot.dataset.campana;
    let on = true, raf = 0, t0 = null, frames = 0, chosen, scene = null, said = null;

    const say = (a, b, c) => { kicker.textContent = a; title.textContent = b; foot.textContent = c; };
    const close = () => { layer.hidden = true; layer.classList.remove("se-va"); };
    function stop() {
      if (!on) return;
      on = false;
      cancelAnimationFrame(raf);
      clearTimeout(watchdog);
      document.removeEventListener("visibilitychange", stop);
      document.removeEventListener("keydown", stop);
      window.removeEventListener("hashchange", stop);
      layer.removeEventListener("pointerdown", skip);
      document.body.classList.remove("aterriza");
      if (!layer.classList.contains("se-va")) close();
    }
    // Skipped: out of sight at once, but it takes the taps until the finger is up and a double tap has passed.
    function skip() {
      layer.classList.add("se-va");
      stop();
      const up = () => {
        ["pointerup", "pointercancel"].forEach((e) => window.removeEventListener(e, up, true));
        setTimeout(close, SWALLOW_MS);
      };
      ["pointerup", "pointercancel"].forEach((e) => window.addEventListener(e, up, true));
      setTimeout(close, GIVE_UP_MS);   // the finger that never came up: nothing unseen stays over the app
    }
    function failed(err) {
      console.warn("The opening was cut short:", err);
      stop();
    }

    function build() {
      const [ctx, w, h, dpr] = sized(canvas);
      const pins = lots.map((lot) => ({ lot, pin: place(lot) })).filter((r) => r.pin);
      const lon0 = pins[0].pin.lon, lat0 = pins[0].pin.lat, kx = KY * Math.cos(lat0 * RAD);
      const flat = (p) => ({ x: (p.lon - lon0) * kx, y: (p.lat - lat0) * KY });
      const spots = pins.map((r) => ({ id: r.lot.id, crop: r.lot.cultivo === "maiz" ? "maiz" : "soja", ...flat(r.pin) }));
      const xs = spots.map((p) => p.x), ys = spots.map((p) => p.y);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      const far = { x: (x0 + x1) / 2, y: (y0 + y1) / 2,
        k: Math.min(w * 0.72 / Math.max(x1 - x0, COUNTRY_MIN_M), h * 0.6 / Math.max(y1 - y0, COUNTRY_MIN_M)) };
      return { ctx, w, h, dpr, flat, spots, far, lamps: { soja: lamp(LED.soja.fill, dpr), maiz: lamp(LED.maiz.fill, dpr) } };
    }

    // Where it goes down to: decided once, at PICK.
    function choose() {
      const found = aim(lots, position());
      const s = found && shape(found.lot);
      if (!s) return null;
      const corner = scene.flat(s.at);
      return { ...found, s, near: { x: corner.x + s.box.w / 2, y: corner.y + s.box.h / 2, k: fits(s, scene.w * 0.82, scene.h * 0.5) } };
    }

    // The zoom goes by ratios and the camera by what is on screen: both ends arrive together, without a swing.
    function camera(z) {
      const { far } = scene, near = chosen && chosen.near;
      if (!near || !z) return far;
      const k = far.k * (near.k / far.k) ** z, q = (1 - far.k / k) / (1 - far.k / near.k);
      return { x: mix(far.x, near.x, q), y: mix(far.y, near.y, q), k };
    }

    function lights(t, z, cam, fade) {
      const { ctx, w, h, spots, lamps } = scene;
      spots.forEach((p, i) => {
        const mine = chosen && p.id === chosen.lot.id;
        const delay = 0.5 * i / spots.length;
        const a = ease(part(t, delay, delay + 0.25)) * fade * (1 - (mine ? part(z, 0.8, 0.95) : part(z, 0.25, 0.6)));
        const x = w / 2 + (p.x - cam.x) * cam.k, y = h / 2 - (p.y - cam.y) * cam.k;
        if (a <= 0 || x < -20 || y < -20 || x > w + 20 || y > h + 20) return;
        const { image, r } = lamps[p.crop];
        const glow = mine ? r * (1 + 4 * z) : r;   // the one you are going to comes closer
        ctx.globalAlpha = a;
        ctx.drawImage(image, x - glow, y - glow, 2 * glow, 2 * glow);
        ctx.fillStyle = K.blanco;
        ctx.beginPath();
        ctx.arc(x, y, 2.4, 0, 7);
        ctx.fill();
      });
    }

    // What it says about the lot, with the best position there is by then. If the GPS came in meanwhile and says
    // another lot, false: this one is not the nearest, and it is not said.
    function sayLot() {
      const now = aim(lots, position());
      if (now && now.lot.id !== chosen.lot.id) return false;
      const { lot, inside, metres } = now || chosen;
      if (inside) say("Estás en", lot.nombre, ""); else say("El más cercano", lot.nombre, distance(metres));
      return true;
    }

    function landing(e) {
      const { w, h } = scene, el = target(chosen.lot.id), r = el && el.getBoundingClientRect();
      const from = { x: w / 2, y: h / 2, k: chosen.near.k };
      // not on the screen (the map, a filter, further down): it goes out where it is
      if (!r || !r.width || r.top < 0 || r.bottom > h) return { ...from, alpha: 1 - e };
      const k = fits(chosen.s, r.width - 4, r.height - 4);
      return { x: mix(from.x, r.left + r.width / 2, e), y: mix(from.y, r.top + r.height / 2, e), k: from.k * (k / from.k) ** e,
        alpha: el.tagName === "CANVAS" ? 1 : 1 - part(e, 0.6, 1) };   // on a row there is no drawing to become
    }

    function paint(t) {
      const { ctx, w, h, dpr } = scene;
      if (t >= PICK && chosen === undefined) chosen = choose();
      const z = chosen ? ease(part(t, PICK, DOWN)) : 0, cam = camera(z);
      const out = chosen === null ? part(t, PICK, DARK) : 0, e = chosen ? ease(part(t, LAND, END)) : 0;
      if (said === null) { say("", `${scene.spots.length} ${scene.spots.length === 1 ? "lote" : "lotes"}`, campaign); said = "country"; }
      if (chosen && t >= SAY && said === "country") {
        if (!sayLot()) return stop();
        said = "lot";
      }
      texts.style.opacity = said === "lot" ? part(t, SAY, SAY + 0.2) * (1 - part(t, LAND, LAND + 0.2))
        : part(t, 0.05, 0.3) * (1 - part(t, PICK, SAY));
      ctx.clearRect(0, 0, w, h);
      ctx.globalAlpha = (1 - out) * (1 - e);
      ctx.fillStyle = K.negro;
      ctx.fillRect(0, 0, w, h);
      if (z < 1) lights(t, z, cam, 1 - out);
      if (z > 0.4) {
        drawShape(ctx, chosen.s, e > 0 ? { ...landing(e), dpr }
          : { x: w / 2 + (chosen.near.x - cam.x) * cam.k, y: h / 2 - (chosen.near.y - cam.y) * cam.k, k: cam.k, dpr,
            alpha: ease(part(z, 0.4, 0.75)), zones: ease(part(z, 0.55, 0.95)), checks: part(t, DOWN - 0.1, LAND - 0.05) });
      }
      ctx.globalAlpha = 1;
    }

    function frame(now) {
      if (!on) return;
      try {
        if (t0 === null) t0 = now;
        const t = (now - t0) / 1000;
        frames += 1;
        if (t >= (chosen === null ? DARK : END)) return stop();
        if (t >= SLOW_S && t < PICK && frames < SLOW_FRAMES) return stop();
        paint(t);
        if (on) raf = requestAnimationFrame(frame);
      } catch (err) { failed(err); }
    }

    let watchdog = setTimeout(stop, GIVE_UP_MS);   // the list took too long, and again from the first frame
    document.addEventListener("visibilitychange", stop);   // left half way: it counts as seen
    document.addEventListener("keydown", stop);
    window.addEventListener("hashchange", stop);           // a lot was opened: it is never over one
    layer.addEventListener("pointerdown", skip);
    try {
      say("", "", "");
      layer.hidden = false;
      document.body.classList.add("aterriza");   // the drawing of the card waits for the one that is coming
      scene = build();
      ready.then(() => {
        if (!on) return;
        clearTimeout(watchdog);
        watchdog = setTimeout(stop, GIVE_UP_MS);
        raf = requestAnimationFrame(frame);
      }).catch(failed);
    } catch (err) { failed(err); }
    return stop;
  }

  window.CampoApertura = { due, aim, play, thumb };
})();
