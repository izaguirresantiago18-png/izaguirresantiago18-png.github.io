// rx_app/web/static/campo/campo_apertura.js
// The opening of the field app, «El surco»: you go down a sown lot whose plants come up as you pass, the program's logo
// rises over the horizon and goes to its place in the header. It says which lot you are in, or the nearest one, when the
// GPS knows. Once a day, over a list that is already there and working: a tap skips it, and anything that goes wrong
// in it just takes it away. It only draws: campo_app.js hands it the lots and the position.
(function () {
  "use strict";
  const { GPS_BOX, GOOD_GPS_M, inRange, metresBetween } = window.CampoCalc;
  const { contains, place, polygonsOf } = window.CampoMap;
  const { sized, seedling } = window.CampoSurco;
  const K = JSON.parse(document.getElementById("sp-colores").textContent).c;   // rx_app/colores.py
  const LED = { soja: { fill: K["verde-stine"], line: K["verde-stine-claro"], core: K["verde-stine-brillo"] },
    maiz: { fill: K["azul-maiz"], line: K["azul-maiz-claro"], core: K["azul-maiz-brillo"] } };
  const cropOf = (lot) => (lot.cultivo === "maiz" ? "maiz" : "soja");
  // Seconds. From SAY the GPS may name the lot; past HUSH a name could not be read any more.
  const SAY = 0.8, HUSH = 1.4, LAND = 1.75, LANDED = 2.15, FADE = 2.1, END = 2.4;
  const GIVE_UP_MS = 3000;             // the browser stopped drawing: the app is not kept covered
  const SLOW_S = 0.4, SLOW_FRAMES = 6; // fewer frames than these by then would be seen as jumps
  const SWALLOW_MS = 350;              // after skipping it, the second tap of a double one opens nothing
  // The lot sown, in metres: rows ROW_M apart seen from EYE_M high, RISE_M of them coming up at once.
  const ROW_M = 0.62, EYE_M = 1, WALK_M = 5.5, FRONT_M_S = 9.75, RISE_M = 3.2, FAR_M = 17, NEAR_M = 6;
  const PLANT = { soja: { gap: 0.44, tall: 0.3 }, maiz: { gap: 0.62, tall: 0.46 } };
  const KY = 111195, RAD = Math.PI / 180;

  const clamp = (v) => Math.min(1, Math.max(0, v));
  const ease = (t) => { const c = clamp(t); return c * c * (3 - 2 * c); };
  const part = (t, a, b) => clamp((t - a) / (b - a));
  const mix = (a, b, t) => a + (b - a) * t;
  const slowing = (t) => 1 - (1 - clamp(t)) ** 3;

  // ------------------------------------------------------------- decisions --
  // The day is the one of the tablet's clock. `seen` is the last day it came out.
  function due({ today, seen, visible, onList, lots, dark, still }) {
    return seen !== today && visible && onList && lots > 0 && dark && !still;
  }

  // The lot to name: the one the position is inside of, when the GPS is good enough to say so, else the nearest.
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
    return { box: { w: (most(0) - at.lon) * kx, h: (most(1) - at.lat) * KY }, led: LED[cropOf(lot)], outline: path(rings),
      zones: units.filter((u) => bare || !u.check), checks: units.filter((u) => !bare && u.check) };
  }

  // The lot in its card of the list («Estás acá»). The canvas has to be in the page.
  function thumb(canvas, lot) {
    const s = shape(lot), [ctx, w, h, dpr] = sized(canvas);
    if (!s) return;
    const k = Math.min((w - 4) / s.box.w, (h - 4) / s.box.h);
    ctx.setTransform(k * dpr, 0, 0, -k * dpr, (w / 2 - s.box.w / 2 * k) * dpr, (h / 2 + s.box.h / 2 * k) * dpr);
    ctx.lineJoin = "round";
    ctx.fillStyle = s.led.fill;
    s.zones.forEach((u) => { ctx.globalAlpha = 0.25 + 0.6 * u.tone; ctx.fill(u.path, "evenodd"); });
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.4 / k;
    ctx.strokeStyle = K.blanco;
    ctx.fillStyle = K.negro;
    s.checks.forEach((u) => { ctx.fill(u.path); ctx.stroke(u.path); });
    ctx.lineWidth = 1.8 / k;
    ctx.strokeStyle = s.led.line;
    ctx.stroke(s.outline);
  }

  // The sown lot at `t` seconds, over a horizon with the light of its crop. `alpha`: how much of it is left.
  function field(ctx, w, h, crop, t, alpha) {
    const led = LED[crop], { gap, tall } = PLANT[crop], horizon = h * 0.36, lens = h * 0.62, walked = slowing(t / END) * WALK_M;
    const at = (x, y, z) => [w / 2 + lens * x / z, horizon + lens * (EYE_M - y) / z];
    const glow = ctx.createLinearGradient(0, horizon - 90, 0, horizon + 30);
    glow.addColorStop(0, led.fill + "00");   // the same colour, see-through
    glow.addColorStop(0.75, led.fill + "8C");
    glow.addColorStop(1, led.fill + "00");
    ctx.globalAlpha = alpha;
    ctx.fillStyle = glow;
    ctx.fillRect(0, horizon - 90, w, 120);
    const side = Math.ceil(w / h * 7) + 3, rows = Array.from({ length: 2 * side + 1 }, (_, i) => i - side);
    ctx.globalAlpha = 0.28 * alpha;
    ctx.strokeStyle = led.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    rows.forEach((i) => { const x = (i + 0.5) * ROW_M; ctx.moveTo(...at(x, 0, 1)); ctx.lineTo(...at(x, 0, 26)); });
    ctx.stroke();
    ctx.lineCap = "round";
    const front = walked + 1 + t * FRONT_M_S, first = Math.ceil((walked + 1.02) / gap);
    for (let j = Math.floor((walked + FAR_M) / gap); j >= first; j--) {   // the far ones first: the near ones cover them
      const z = j * gap - walked, up = slowing((front - j * gap) / RISE_M);
      if (up <= 0) continue;
      const high = tall * up, px = lens * high / z, near = z < NEAR_M;
      ctx.beginPath();
      rows.forEach((i) => {
        const x = (i + 0.5) * ROW_M + Math.sin(i * 7 + j * 13) * 0.02, foot = at(x, 0, z);   // nobody sows dead straight
        if (foot[0] > -60 && foot[0] < w + 60) seedling(ctx, crop, foot, at(x, high, z), px, px * 0.7);
      });
      const seen = clamp(1.25 - z / 15) * alpha, wide = Math.min(2.8, Math.max(0.6, 5 / z));
      if (near) {
        ctx.globalAlpha = seen * 0.4;
        ctx.strokeStyle = led.fill;
        ctx.lineWidth = wide * 4.5;
        ctx.stroke();
      }
      ctx.globalAlpha = seen;
      ctx.strokeStyle = near ? led.core : led.line;
      ctx.lineWidth = wide;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // ---------------------------------------------------------------- playing --
  /* lots: the ones in the tablet · ready: promise, the list is up · position(): {lat, lon, acc} or null
     distance(metres): as text. Returns the function that ends it. */
  function play({ lots, ready, position, distance }) {
    const layer = document.getElementById("apertura"), canvas = layer.querySelector("canvas"), logo = layer.querySelector(".ap-logo");
    const [kicker, title, foot] = ["ap-antes", "ap-nombre", "ap-despues"].map((c) => layer.querySelector("." + c));
    const texts = layer.querySelector(".ap-texto");
    const campaign = foot.dataset.campana;
    let on = true, raf = 0, t0 = null, frames = 0, scene = null, saidAt = null;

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

    // Its plants are the ones of the lot you are in, when the GPS already knows it; else the crop there is more of.
    function build() {
      const [ctx, w, h] = sized(canvas), found = aim(lots, position());
      const maize = lots.filter((l) => cropOf(l) === "maiz").length;
      const home = document.querySelector(".bar-sp img").getBoundingClientRect();
      return { ctx, w, h, crop: found ? cropOf(found.lot) : 2 * maize > lots.length ? "maiz" : "soja",
        home: { x: home.left + home.width / 2, y: home.top + home.height / 2, k: home.width / logo.offsetWidth } };
    }

    function nameLot(t) {
      const found = aim(lots, position());
      if (!found) return;
      if (found.inside) say("Estás en", found.lot.nombre, ""); else say("El más cercano", found.lot.nombre, distance(found.metres));
      saidAt = t;
    }

    // Up from the middle to over the horizon, and to its place in the header while the black still hides the one there.
    function moveLogo(t) {
      const { w, h, home } = scene, e = ease(part(t, LAND, LANDED)), y = mix(h * 0.5, h * 0.2, slowing(part(t, 0.3, 1.3)));
      logo.style.opacity = ease(part(t, 0.1, 0.6));
      logo.style.transform = `translate(-50%, -50%) translate(${(home.x - w / 2) * e}px, ${mix(y, home.y, e) - h / 2}px) scale(${mix(1, home.k, e)})`;
    }

    function paint(t) {
      const { ctx, w, h, crop } = scene, left = 1 - part(t, FADE, END);
      if (saidAt === null && t >= SAY && t < HUSH) nameLot(t);
      texts.style.opacity = (saidAt === null ? part(t, 0.05, 0.3) : part(t, saidAt, saidAt + 0.2)) * (1 - part(t, LAND, LAND + 0.2));
      ctx.clearRect(0, 0, w, h);
      ctx.globalAlpha = left;
      ctx.fillStyle = K.negro;
      ctx.fillRect(0, 0, w, h);
      field(ctx, w, h, crop, t, left ** 3);   // the plants go out before the black: the list is not read through them
      moveLogo(t);
    }

    function frame(now) {
      if (!on) return;
      try {
        if (t0 === null) t0 = now;
        const t = (now - t0) / 1000;
        frames += 1;
        if (t >= END || (t >= SLOW_S && frames < SLOW_FRAMES)) return stop();
        paint(t);
        raf = requestAnimationFrame(frame);
      } catch (err) { failed(err); }
    }

    let watchdog = setTimeout(stop, GIVE_UP_MS);   // the list took too long, and again from the first frame
    document.addEventListener("visibilitychange", stop);   // left half way: it counts as seen
    document.addEventListener("keydown", stop);
    window.addEventListener("hashchange", stop);           // a lot was opened: it is never over one
    layer.addEventListener("pointerdown", skip);
    try {
      say("", `${lots.length} ${lots.length === 1 ? "lote" : "lotes"}`, campaign);
      texts.style.opacity = logo.style.opacity = 0;
      layer.hidden = false;
      ready.then(() => {
        if (!on) return;
        scene = build();   // now, and not before: the GPS may have answered while the list was drawn
        clearTimeout(watchdog);
        watchdog = setTimeout(stop, GIVE_UP_MS);
        raf = requestAnimationFrame(frame);
      }).catch(failed);
    } catch (err) { failed(err); }
    return stop;
  }

  window.CampoApertura = { due, aim, play, thumb };
})();
