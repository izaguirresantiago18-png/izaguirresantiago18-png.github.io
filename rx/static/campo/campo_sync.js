// rx_app/web/static/campo/campo_sync.js
// Sends the counts that are still only in the tablet, through the backend (the PC or the cloud:
// campo_backend.js). Runs from the page (whenever the app is open and the backend answers) and from the
// service worker's background sync (when Chrome sees signal again, even with the app closed), one at a time.
// A count is only called sent, and its photo freed, when the other side has what the tablet has now: every
// answer is written over what is stored at that moment, because the user may have corrected or deleted the
// count while it travelled.
// Loaded by the page and by the service worker, so it only uses `self`.
(function () {
  "use strict";
  const SEND_FIELDS = ["uuid", "lote_id", "unidad_id", "momento", "estadio", "surcos", "metros", "surco_m",
    "contadas", "dobles", "fallas", "lat", "lon", "precision_m", "unidad_auto", "en_nucleo", "obs", "hibrido",
    "tomado_at", "editado_at"];   // a correction made in the tablet: the other side takes it if newer than what it has
  const COUNT_STORES = ["recuentos", "fotos", "prefs"];
  const TURN_WAIT_MS = 120000;   // the page or the worker is sending: past this, leave it for the next round
  let running = null, queued = null, queuedRetry = false;

  // What travels of a count, and so how to tell whether it changed since.
  function payload(r) {
    const datos = {};
    SEND_FIELDS.forEach((k) => (datos[k] = r[k] === undefined ? null : r[k]));
    if (datos.hibrido == null) delete datos.hibrido;   // only lots with two hybrids (IHF JO) say one
    return datos;
  }
  const same = (r, datos) => JSON.stringify(payload(r)) === JSON.stringify(datos);

  // Counts not yet sent, the oldest first. One the backend refused (bad data) waits for the user unless `retryRejected`.
  async function pending(retryRejected) {
    return (await self.CampoDB.all("recuentos")).filter((r) => !r.synced && (retryRejected || !r.error))
      .sort((a, b) => (a.saved_ms || 0) - (b.saved_ms || 0));
  }

  // Counts deleted in the tablet that the other side still has.
  async function deletions() {
    return (await self.CampoDB.pref("borrados", [])).filter((g) => !g.synced);
  }

  async function note(t, r) {
    const kept = await t.get("prefs", "borrados"), list = kept ? kept.value : [];
    if (list.some((g) => g.uuid === r.uuid && !g.synced)) return;
    list.push({ uuid: r.uuid, lote_id: r.lote_id, borrado_at: new Date().toISOString(), exportado_at: null, synced: false });
    await t.put("prefs", { key: "borrados", value: list });
  }

  // Takes a count out of the tablet. If the other side has it, or may have it, a note stays (borrados) so it is
  // deleted there too. Returns whether it left one.
  function remove(uuid) {
    return self.CampoDB.atomic(COUNT_STORES, async (t) => {
      const r = await t.get("recuentos", uuid);
      const sent = !!r && !!(r.exportado_at || r.enviado_antes || r.synced);
      await t.del("recuentos", uuid);
      await t.del("fotos", uuid);
      if (sent) await note(t, r);
      return sent;
    });
  }

  // Writes the answer to a count over what the tablet has now: "sent"; "photo" (the count is up, its photo is
  // next); "bad" (refused, with its reason); "changed" or "gone" (corrected or deleted while it travelled).
  function settle(datos, res, photoLeft) {
    return self.CampoDB.atomic(COUNT_STORES, async (t) => {
      const now = await t.get("recuentos", datos.uuid);
      if (!now) {
        if (res.status === "ok") await note(t, datos);   // it was not sent when it was deleted, so nobody noted it
        return "gone";
      }
      const unchanged = same(now, datos);
      if (res.foreign && now.reenviado) {   // looked up again (verify) and it was there all along: another user's
        Object.assign(now, { synced: true, confirmado: true, error: null });
        await t.put("recuentos", now);
        return "there";
      }
      if (res.status !== "ok") {
        if (!unchanged) return "changed";
        now.error = res.message || "rechazado";
        await t.put("recuentos", now);
        return "bad";
      }
      now.enviado_antes = now.enviado_antes || "nube";   // the other side has a version of it: deleting it has to reach there
      now.error = null;
      now.foto_pendiente = photoLeft && unchanged;
      if (unchanged && !photoLeft) {
        now.synced = now.confirmado = true;
        await t.del("fotos", datos.uuid);   // it is safe on the other side; free the tablet
      }
      await t.put("recuentos", now);
      return !unchanged ? "changed" : photoLeft ? "photo" : "sent";
    });
  }

  // The counts first, which are tiny, and then the photos: on weak signal a photo that does not go up must not
  // hold back the counts behind it.
  async function sendCounts(backend, retryRejected, out) {
    const DB = self.CampoDB, photos = [];
    for (const r of await pending(retryRejected)) {
      const datos = payload(r), foto = await DB.get("fotos", r.uuid);
      const later = !!foto && !!backend.sendPhoto;
      const res = await backend.sendCount(datos, foto && !later ? foto.blob : null,
        later ? "next" : r.foto_subida ? "up" : null);
      if (stopped(res, out)) return;
      const end = await settle(datos, res, later);
      if (end === "sent") out.sent++;
      if (end === "bad") out.bad++;
      if (end === "photo") photos.push(datos);
    }
    for (const datos of photos) {
      if (queued) return;   // something was saved meanwhile: its round starts with the counts and then goes on here
      const foto = await DB.get("fotos", datos.uuid);
      if (!foto) continue;
      const res = await backend.sendPhoto(datos.uuid, foto.blob);
      if (stopped(res, out)) return;
      const end = await settle(datos, res, false);
      if (end === "sent") out.sent++;
      if (end === "bad") out.bad++;
    }
  }

  async function sendDeletions(backend, out) {
    if (!backend.deleteCount) return;
    for (const g of await deletions()) {
      const res = await backend.deleteCount(g.uuid);
      if (stopped(res, out)) return;
      // refused: asking again cannot change it, so it does not wait forever; the page says it (out.refused)
      const done = { synced: true, error: res.status === "ok" ? null : res.message };
      await self.CampoDB.update("prefs", "borrados", (p) => p && { key: p.key,
        value: p.value.map((x) => (x.uuid === g.uuid ? Object.assign({}, x, done) : x)) });
      if (res.status === "ok") out.sent++; else out.refused++;
    }
  }

  function stopped(res, out) {
    if (res.status === "unreachable") out.stop = "unreachable";   // the rest stays for later
    if (res.status === "auth") { out.stop = "unpaired"; out.message = res.message; }
    return !!out.stop;
  }

  // Until 22/12/2026 the tablet took a refusal (409) for «already there»: it marked the count as sent, freed its
  // photo, and nobody had it. Every count marked as sent without the cloud's word for it (confirmado) is looked
  // up once; what is not there, or is there in an older version, goes up again. The refusals exist since 18/12
  // (docs/app-rx/supabase_seguridad.sql): an older count that is not there was taken out on purpose.
  const REFUSALS_SINCE = "2026-12-18", LOOK_UP = 100;
  async function verify(backend) {
    if (!backend.versions) return false;
    const DB = self.CampoDB;
    const doubt = (await DB.all("recuentos")).filter((r) => r.synced && !r.confirmado
      && (r.editado_at || r.tomado_at) >= REFUSALS_SINCE).map((r) => r.uuid);
    let again = false;
    for (let i = 0; i < doubt.length; i += LOOK_UP) {
      const part = doubt.slice(i, i + LOOK_UP), there = await backend.versions(part);
      for (const uuid of part) {
        await DB.update("recuentos", uuid, (r) => {
          if (!r || !r.synced) return undefined;
          const edited = there.get(uuid);
          const upToDate = there.has(uuid) && (!r.editado_at || (edited && new Date(edited) >= new Date(r.editado_at)));
          if (upToDate) return Object.assign(r, { confirmado: true });
          again = true;   // its photo went up before the refusal and was freed here: the count still says it has one
          return Object.assign(r, { synced: false, error: null, reenviado: true, foto_subida: !!r.has_foto });
        });
      }
    }
    return again;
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
      if (!lots.has(r.lote_id)) lots.set(r.lote_id, await DB.get("lotes", r.lote_id));
      const lot = lots.get(r.lote_id);
      applied += await DB.atomic(["recuentos", "fotos"], async (t) => {
        const now = await t.get("recuentos", c.uuid);
        if (!now || !now.synced) return 0;
        if (c.borrado_at) {
          await t.del("recuentos", c.uuid);
          await t.del("fotos", c.uuid);
          return 1;
        }
        if (!c.editado_at || (now.editado_at && new Date(now.editado_at) >= new Date(c.editado_at))) return 0;
        PULLED.forEach((k) => (now[k] = c[k] === undefined ? now[k] : c[k]));
        now.editado_at = c.editado_at;
        const area = now.surcos * now.metros * now.surco_m;
        now.pl_ha = area > 0 ? now.contadas / area * 10000 : now.pl_ha;
        const u = lot && lot.unidades.find((x) => x.id === now.unidad_id);
        if (u) { now.unidad_nombre = u.nombre; now.densidad = u.densidad; }
        await t.put("recuentos", now);
        return 1;
      });
    }
    return applied;
  }

  async function send(backend, retryRejected) {
    const out = { sent: 0, bad: 0, refused: 0, applied: 0, stop: null, message: null };
    await sendCounts(backend, retryRejected, out);
    if (!out.stop) await sendDeletions(backend, out);
    if (!out.stop) {
      try {
        if (await verify(backend)) await sendCounts(backend, false, out);
        if (!out.stop && backend.changes) out.applied = await pull(backend);
      } catch (err) {
        // out of reach or no session: what is missing is looked up, and the corrections come down, in the next round
      }
    }
    out.left = await waiting(backend);
    return out;
  }

  // How many changes the other side does not have yet: counts to send (with those it refused, or not) and, where
  // it takes them, deletions.
  async function waiting(backend, refusedToo = true) {
    return (await pending(refusedToo)).length + (backend.deleteCount ? (await deletions()).length : 0);
  }

  // One round at a time. Asked for while one is running, another follows it: that one had already read what was
  // pending. Returns {sent, bad, refused, stop, message, left, applied}; stop is null, "unreachable" or
  // "unpaired" (the cloud session is over).
  function run(backend, opts) {
    const retry = !!(opts && opts.retryRejected);
    if (!running) {
      running = self.CampoDB.alone("campo-envio", () => send(backend, retry), TURN_WAIT_MS)
        .catch(async (err) => {
          if (err.name !== "TimeoutError") throw err;   // the other one is still sending
          return { sent: 0, bad: 0, refused: 0, applied: 0, stop: "unreachable", message: null, left: await waiting(backend) };
        })
        .finally(() => { running = null; });
      return running;
    }
    queuedRetry = queuedRetry || retry;
    if (!queued) {
      queued = running.catch(() => {}).then(() => {
        const again = { retryRejected: queuedRetry };
        queued = null;
        queuedRetry = false;
        return run(backend, again);
      });
    }
    return queued;
  }

  self.CampoSync = { run, pending, waiting, remove, SEND_FIELDS };
})();
