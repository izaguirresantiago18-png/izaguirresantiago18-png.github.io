// rx_app/web/static/campo/campo_sync.js
// Sends the counts that are still only in the tablet, through the backend (the PC or the cloud:
// campo_backend.js). Runs from the page (whenever the app is open and the backend answers) and from the
// service worker's background sync (when Chrome sees signal again, even with the app closed). Running both
// at once is harmless: each count carries its own uuid and is stored only once.
// Loaded by the page and by the service worker, so it only uses `self`.
(function () {
  "use strict";
  const SEND_FIELDS = ["uuid", "lote_id", "unidad_id", "momento", "estadio", "surcos", "metros", "surco_m",
    "contadas", "dobles", "fallas", "lat", "lon", "precision_m", "unidad_auto", "en_nucleo", "obs", "tomado_at",
    "editado_at"];   // a correction made in the tablet: the other side takes it if newer than what it has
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
    const left = (await DB.all("recuentos")).filter((r) => !r.synced).length;
    return { sent, bad, stop, message, left };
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
