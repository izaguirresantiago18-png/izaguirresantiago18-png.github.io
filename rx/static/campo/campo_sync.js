// rx_app/web/static/campo/campo_sync.js
// Sends the counts that are still only in the tablet, through the backend (the PC or the cloud:
// campo_backend.js). Runs from the page (whenever the app is open and the backend answers) and from the
// service worker's background sync (when Chrome sees signal again, even with the app closed). Running both
// at once is harmless: each count carries its own uuid and is stored only once.
// Loaded by the page and by the service worker, so it only uses `self`.
(function () {
  "use strict";
  const SEND_FIELDS = ["uuid", "lote_id", "unidad_id", "momento", "estadio", "surcos", "metros", "surco_m",
    "contadas", "dobles", "fallas", "lat", "lon", "precision_m", "unidad_auto", "en_nucleo", "obs", "hibrido",
    "tomado_at", "editado_at"];   // a correction made in the tablet: the other side takes it if newer than what it has
  let running = null;

  // Counts not yet sent. A count the backend refused (bad data) waits for the user unless `retryRejected`.
  async function pending(retryRejected) {
    return (await self.CampoDB.all("recuentos")).filter((r) => !r.synced && (retryRejected || !r.error));
  }

  async function send(backend, retryRejected) {
    const DB = self.CampoDB;
    let sent = 0, bad = 0, stop = null, message = null;
    for (const r of await pending(retryRejected)) {
      const datos = {};
      SEND_FIELDS.forEach((k) => (datos[k] = r[k] === undefined ? null : r[k]));
      if (datos.hibrido == null) delete datos.hibrido;   // only lots with two hybrids (IHF JO) say one
      const foto = await DB.get("fotos", r.uuid);
      const res = await backend.sendCount(datos, foto ? foto.blob : null);
      if (res.status === "unreachable") { stop = "unreachable"; break; }   // the rest stays for later
      if (res.status === "auth") { stop = "unpaired"; message = res.message; break; }
      if (res.status === "ok") {
        r.synced = true;
        r.error = null;
        sent++;
      } else {
        r.error = res.message || "rechazado";
        bad++;
      }
      await DB.put("recuentos", r);
      if (r.synced && foto) await DB.del("fotos", r.uuid);   // it is safe on the other side; free the tablet
    }
    if (!stop && backend.deleteCount) {   // counts deleted in the tablet after they were sent (campo_app removeRec)
      const gone = await DB.pref("borrados", []);
      let touched = false;
      for (const g of gone.filter((x) => !x.synced)) {
        const res = await backend.deleteCount(g.uuid);
        if (res.status === "unreachable") { stop = "unreachable"; break; }
        if (res.status === "auth") { stop = "unpaired"; message = res.message; break; }
        g.synced = true;   // refused: retrying cannot change it, so it does not wait forever
        touched = true;
        if (res.status === "ok") sent++; else bad++;
      }
      if (touched) await DB.setPref("borrados", gone);
    }
    let applied = 0;
    if (!stop && backend.changes) {
      try {
        applied = await pull(backend);
      } catch (err) {
        // out of reach or no session: the corrections come down in the next round
      }
    }
    const left = (await DB.all("recuentos")).filter((r) => !r.synced).length;
    return { sent, bad, stop, message, left, applied };
  }

  const PULLED = ["unidad_id", "estadio", "surcos", "metros", "surco_m", "contadas", "dobles", "fallas", "obs",
    "hibrido", "unidad_auto", "en_nucleo"];

  // Corrections made elsewhere (the PC corrects in the cloud, 1/12): applied to the counts this tablet already
  // sent, so it shows what the PC has. A count still waiting to go up keeps the tablet's version (its change
  // is newer); an older correction never overwrites a newer one.
  async function pull(backend) {
    const DB = self.CampoDB;
    let applied = 0;
    const lots = new Map();
    for (const c of await backend.changes()) {
      const r = await DB.get("recuentos", c.uuid);
      if (!r || !r.synced) continue;
      if (c.borrado_at) {
        await DB.del("recuentos", c.uuid);
        await DB.del("fotos", c.uuid);
        applied++;
        continue;
      }
      if (!c.editado_at || (r.editado_at && new Date(r.editado_at) >= new Date(c.editado_at))) continue;
      PULLED.forEach((k) => (r[k] = c[k] === undefined ? r[k] : c[k]));
      r.editado_at = c.editado_at;
      const area = r.surcos * r.metros * r.surco_m;
      r.pl_ha = area > 0 ? r.contadas / area * 10000 : r.pl_ha;
      if (!lots.has(r.lote_id)) lots.set(r.lote_id, await DB.get("lotes", r.lote_id));
      const lot = lots.get(r.lote_id);
      const u = lot && lot.unidades.find((x) => x.id === r.unidad_id);
      if (u) { r.unidad_nombre = u.nombre; r.densidad = u.densidad; }
      await DB.put("recuentos", r);
      applied++;
    }
    return applied;
  }

  // One round at a time per page or worker. Returns {sent, bad, stop, message, left}; stop is null,
  // "unreachable" or "unpaired" (the PC does not know this tablet, or the cloud session is over).
  function run(backend, opts) {
    if (!running) {
      running = send(backend, !!(opts && opts.retryRejected)).finally(() => { running = null; });
    }
    return running;
  }

  self.CampoSync = { run, pending, SEND_FIELDS };
})();
