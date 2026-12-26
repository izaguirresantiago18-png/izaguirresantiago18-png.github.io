// rx_app/web/static/campo/campo_surco.js
// Seedlings on a canvas: the row that fills while a count is typed, and the plants of the opening (campo_apertura.js).
// It only draws: how many were counted and how many the Rx asks for come from campo_app.js.
(function () {
  "use strict";
  const MAX_DRAWN = 400;   // more than these in the width of a tablet are one solid band
  const SOIL_PX = 14;      // under the soil line: the marks of what the Rx asks for

  // The canvas at the size it has on screen, clean. -> [context, width, height, dpr]
  function sized(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2), w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return [ctx, w, h, dpr];
  }

  // Adds one plant to the path: from (x, y) on the soil to its tip, `h` tall, with leaves that reach `w` to each side.
  function seedling(ctx, crop, [x, y], tip, h, w) {
    const [tx, ty] = tip;
    ctx.moveTo(x, y);
    ctx.lineTo(tx, ty);
    if (crop === "maiz") {   // one leaf higher than the other
      ctx.quadraticCurveTo(tx + w * 0.5, ty - h * 0.35, tx + w, ty + h * 0.04);
      ctx.moveTo(tx, ty + h * 0.32);
      ctx.quadraticCurveTo(tx - w * 0.5, ty - h * 0.05, tx - w, ty + h * 0.3);
      return;
    }
    [-1, 1].forEach((side) => {
      ctx.moveTo(tx, ty);
      ctx.quadraticCurveTo(tx + side * w * 0.4, ty - h * 0.4, tx + side * w, ty - h * 0.06);
      ctx.quadraticCurveTo(tx + side * w * 0.4, ty + h * 0.16, tx, ty);
    });
  }

  // The sample as one row: a mark under the soil for each plant the Rx asks for (`expected`, null: not known) and the
  // plants counted over it. Both take the whole width, evenly: it says how many there are, not where the gaps are.
  // The colours are the canvas's own (campo.css), so they follow the crop and the background.
  function row(canvas, { crop, counted, expected, odd }) {
    const [ctx, w, h] = sized(canvas), css = getComputedStyle(canvas);
    if (!w) return;
    const colour = (name) => css.getPropertyValue(name).trim();
    const soil = h - SOIL_PX, marks = expected ? Math.min(MAX_DRAWN, Math.round(expected)) : 0, plants = Math.min(MAX_DRAWN, counted);
    ctx.strokeStyle = colour("--suelo");
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, soil);
    ctx.lineTo(w, soil);
    for (let i = 0; i < marks; i++) {
      const x = (i + 0.5) * w / marks;
      ctx.moveTo(x, soil + 4);
      ctx.lineTo(x, soil + 11);
    }
    ctx.stroke();
    if (!plants) return;
    const gap = w / plants, tall = soil - 10, leaf = Math.min(10, Math.max(1.4, gap * 0.44));
    ctx.strokeStyle = colour(odd ? "--planta-rara" : "--planta");
    ctx.lineWidth = Math.min(2.2, Math.max(0.8, gap * 0.28));
    ctx.lineCap = "round";
    ctx.beginPath();
    for (let i = 0; i < plants; i++) {
      const x = (i + 0.5) * gap, top = soil - tall + 3 * Math.sin(i * 2.4);   // not all the same height, always the same ones
      seedling(ctx, crop, [x, soil], [x, top], tall, leaf);
    }
    ctx.stroke();
  }

  window.CampoSurco = { sized, seedling, row };
})();
