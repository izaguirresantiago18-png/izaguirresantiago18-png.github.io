// rx_app/web/static/campo/campo_backend.js
// Where the field app gets the lots and sends the counts. Two places, same interface:
//   "pc":   the Flask app on the PC (tablet mode, paired with a code)          -> rx_app/campo/views.py
//   "nube": Supabase (login with user and password), for the Netlify version -> docs/app-rx/supabase_recorrida.sql
// Loaded by the page and by the service worker (background sync), so it only uses `self`.
(function () {
  "use strict";
  // Weak signal: how long to wait for the answer to begin, and then for all of it (a lot has its whole outline),
  // before giving up on this request and trying again later. A photo gets time by its size: at the pace of a small
  // request it would be cut every time and start over.
  const waits = { request: 8000, body: 60000, photo: 120000 };
  const SLOWEST_BYTES_PER_MS = 10;
  const photoWait = (bytes) => Math.min(waits.photo, waits.request + bytes / SLOWEST_BYTES_PER_MS);
  const RETRY_LATER = [408, 425, 429];   // like the 5xx: nothing wrong with the count
  const NO_BODY = [204, 205, 304];
  const REFRESH_MARGIN_S = 60;
  const SESSION_KEY = "nube_sesion";
  const CLOCK_MAX_TRIP_MS = 5000;   // slower than this, the round trip itself blurs the clock comparison

  class Unreachable extends Error {}
  class NeedsAuth extends Error {}

  // The answer, complete: a signal that goes half way through it is the same as no answer.
  async function timed(url, opts, ms) {
    const ctrl = new AbortController();
    let t = setTimeout(() => ctrl.abort(), ms || waits.request);
    try {
      const res = await fetch(url, Object.assign({}, opts || {}, { signal: ctrl.signal }));
      clearTimeout(t);
      t = setTimeout(() => ctrl.abort(), waits.body);
      const body = await res.blob();
      return new Response(NO_BODY.includes(res.status) ? null : body, { status: res.status, headers: res.headers });
    } catch (err) {
      throw new Unreachable(err.message);
    } finally {
      clearTimeout(t);
    }
  }

  // {code, text} of an error answer: the code says which refusal it is, the text goes to the screen.
  async function problem(res) {
    const body = await res.json().catch(() => null) || {};
    return { code: body.code, text: body.error || body.message || body.msg || body.error_description || "error " + res.status };
  }

  const later = (res) => res.status >= 500 || RETRY_LATER.includes(res.status);

  // ------------------------------------------------------------------ the PC --
  function pc(cfg) {
    return {
      kind: "pc",
      words: { ok: "PC conectada", away: "PC fuera de alcance", where: "la PC", done: "todo en la PC" },
      needsLogin: async () => false,
      user: async () => null,
      async lots() {
        const res = await timed(cfg.api, { credentials: "same-origin" });
        if (res.status === 401) throw new NeedsAuth("Iniciá sesión en la app de la PC.");
        if (!res.ok) throw new Unreachable("error " + res.status);
        return res.json();
      },
      async lot(id) {
        const res = await timed(`${cfg.api}/${id}`, { credentials: "same-origin" });
        if (res.status === 401) throw new NeedsAuth("Iniciá sesión en la app de la PC.");
        if (!res.ok) throw new Unreachable("error " + res.status);
        return res.json();
      },
      // {status: "ok" | "rejected" | "unreachable" | "auth", message}
      async sendCount(datos, photo) {
        const form = new FormData();
        form.append("datos", JSON.stringify(datos));
        if (photo) form.append("foto", photo, datos.uuid + ".jpg");
        let res;
        try {
          res = await timed(cfg.post, { method: "POST", body: form, credentials: "same-origin" });
        } catch (err) {
          return { status: "unreachable" };
        }
        if (res.ok) return { status: "ok" };
        if (res.status === 401) return { status: "auth", message: "Iniciá sesión en la app de la PC." };
        if (later(res)) return { status: "unreachable" };
        return { status: "rejected", message: (await problem(res)).text };
      },
    };
  }

  // ------------------------------------------------------------- Supabase --
  function nube(cfg) {
    const DB = self.CampoDB;
    const base = cfg.url.replace(/\/+$/, "");
    const anon = { apikey: cfg.anonKey };

    const RECUENTO = "/rest/v1/recorrida_recuento";
    const PAGE = 500;   // under the 1000 rows Supabase gives at most per answer, without saying there are more
    const photoPath = (uuid) => `recorrida-fotos/${uuid}.jpg`;

    const session = () => DB.pref(SESSION_KEY, null);
    // The session ends by the tablet's own clock: the server's hour is no use on a tablet with the wrong time.
    const keep = (s) => DB.setPref(SESSION_KEY, {
      access_token: s.access_token, refresh_token: s.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + (s.expires_in || 3600),
      email: (s.user && s.user.email) || s.email || null,
    });

    async function tokenRequest(grant, body) {
      const res = await timed(`${base}/auth/v1/token?grant_type=${grant}`, {
        method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, anon), body: JSON.stringify(body),
      });
      if (later(res)) throw new Unreachable("error " + res.status);
      if (!res.ok) {
        throw new NeedsAuth(grant === "password" ? "Mail o contraseña incorrectos."
          : "La sesión venció: iniciá sesión de nuevo para enviar los recuentos.");
      }
      const s = await res.json();
      await keep(s);
      return s;
    }

    async function current() {
      const s = await session();
      if (!s || !s.refresh_token) throw new NeedsAuth("Iniciá sesión para enviar los recuentos.");
      return s;
    }

    // A valid access token, refreshed if it is about to expire or if the server refused `refused`. NeedsAuth when
    // there is no way to get one. One refresh at a time, also between the page and the service worker: Supabase
    // rotates the refresh token and using it twice closes the session. Whoever waited takes the new one.
    async function token(refused) {
      const s = await current();
      const fresh = s.expires_at - REFRESH_MARGIN_S > Date.now() / 1000;
      if (fresh && s.access_token !== refused) return s.access_token;
      const renewed = await DB.alone("campo-sesion", async () => {
        const now = await current();
        return now.access_token !== s.access_token ? now : tokenRequest("refresh_token", { refresh_token: now.refresh_token });
      });
      return renewed.access_token;
    }

    // One authenticated request; on 401 the token is refreshed once and the request repeated.
    async function call(path, opts, ms) {
      let tk = await token();
      const send = () => timed(base + path, Object.assign({}, opts, {
        headers: Object.assign({}, anon, { Authorization: "Bearer " + tk }, (opts && opts.headers) || {}),
      }), ms);
      let res = await send();
      if (res.status === 401) {
        tk = await token(tk);
        res = await send();
        if (res.status === 401) throw new NeedsAuth("La sesión venció: iniciá sesión de nuevo");
      }
      return res;
    }

    async function rows(path) {
      const res = await call(path, { method: "GET" });
      if (later(res)) throw new Unreachable("error " + res.status);
      if (!res.ok) throw new NeedsAuth((await problem(res)).text);
      return res.json();
    }

    // Every row of the counts, page by page.
    async function allRows(path) {
      const all = [];
      for (;;) {
        const after = all.length ? `&uuid=gt.${all[all.length - 1].uuid}` : "";
        const page = await rows(`${path}${after}&order=uuid.asc&limit=${PAGE}`);
        all.push(...page);
        if (page.length < PAGE) return all;
      }
    }

    // A change to a count already in the cloud: "ok" only if the row came back changed. Row security answers OK
    // and changes nothing when the count is another user's.
    async function change(uuid, fields, refusal) {
      const res = await call(`${RECUENTO}?uuid=eq.${encodeURIComponent(uuid)}&select=uuid`, {
        method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=representation" },
        body: JSON.stringify(fields),
      });
      if (later(res)) return { status: "unreachable" };
      if (!res.ok) return { status: "rejected", message: (await problem(res)).text };
      return (await res.json()).length ? { status: "ok" } : { status: "rejected", message: refusal };
    }

    function status(err) {
      if (err instanceof NeedsAuth) return { status: "auth", message: err.message };
      return { status: "unreachable" };
    }

    return {
      kind: "nube",
      words: { ok: "nube conectada", away: "nube fuera de alcance", where: "la nube", done: "todo en la nube" },
      needsLogin: async () => !(await session()),
      user: async () => { const s = await session(); return s ? s.email : null; },
      async login(email, password) { return tokenRequest("password", { email, password }); },
      logout: () => DB.alone("campo-sesion", () => DB.setPref(SESSION_KEY, null)),   // never in the middle of a refresh
      async lots() {
        const q = `select=id,nombre,region,cultivo,material,n_unidades,version&campana=eq.${encodeURIComponent(cfg.campana)}` +
          "&order=region.asc,nombre.asc";
        return rows(`/rest/v1/recorrida_lote?${q}`);
      },
      async lot(id) {
        const found = await rows(`/rest/v1/recorrida_lote?select=payload&id=eq.${Number(id)}`);
        if (!found.length) throw new Unreachable("lote " + id + " no está en la nube");
        return found[0].payload;
      },
      // The count without its photo (sendPhoto). Upsert: a correction overwrites what the cloud has (merge-duplicates
      // on the uuid), and what the row does not say stays as it was. `where` is its photo: "up" (it went up earlier),
      // "next" (it goes after this one: until then the count has none, or the PC would take the one it replaces) or
      // null (nothing new about it).
      async sendCount(datos, photo, where) {
        const foto = where === "up" ? { foto: photoPath(datos.uuid) } : where === "next" ? { foto: null } : {};
        try {
          const res = await call(`${RECUENTO}?select=uuid`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Prefer: "return=representation,resolution=merge-duplicates" },
            body: JSON.stringify(Object.assign({}, datos, foto)),
          });
          if (later(res)) return { status: "unreachable" };
          if (res.ok) {   // sent is what the cloud says it stored, not its OK
            const kept = await res.json().catch(() => []);
            return kept.length ? { status: "ok" } : { status: "unreachable" };
          }
          const { code, text } = await problem(res);
          // 409 is also how the cloud refuses a count whose unit or lot is not published any more (23503)
          if (res.status === 409 && code === "23505") return { status: "ok" };   // already there
          if (/USING expression/i.test(text)) {
            return { status: "rejected", foreign: true, message: "Ese recuento lo cargó otro usuario: lo corrige esa persona, o quien coordina la recorrida desde la PC." };
          }
          if (res.status === 403 || /row-level security/i.test(text)) {
            return { status: "rejected", message: "Tu usuario no está habilitado para cargar recuentos" };
          }
          return { status: "rejected", message: text };
        } catch (err) {
          return status(err);
        }
      },
      // The photo, once its count is up. The count says it has one only when it is really there: the PC goes for it then.
      async sendPhoto(uuid, photo) {
        try {
          const up = await call(`/storage/v1/object/${photoPath(uuid)}`, {   // x-upsert: a corrected count may bring a new photo
            method: "POST", headers: { "Content-Type": "image/jpeg", "x-upsert": "true" }, body: photo,
          }, photoWait(photo.size));
          if (later(up)) return { status: "unreachable" };
          if (!up.ok) {
            const { text } = await problem(up);
            if (!/duplicate|already exists/i.test(text)) {
              return { status: "rejected", message: `El recuento está en la nube, la foto no (${text}): tocá Editar y sacá otra.` };
            }
          }
          return await change(uuid, { foto: photoPath(uuid) }, "La nube no encontró el recuento de esta foto");
        } catch (err) {
          return status(err);
        }
      },
      // Which of these counts the cloud has: uuid -> its last correction (null if it was never corrected).
      async versions(uuids) {
        const there = await rows(`${RECUENTO}?select=uuid,editado_at&uuid=in.(${uuids.join(",")})`);
        return new Map(there.map((r) => [r.uuid, r.editado_at]));
      },
      // How far the tablet clock is from the server's, in ms (> 0: the tablet is ahead), or null if it cannot
      // be told (no answer, or a request too slow for the comparison to mean anything). Counts keep the
      // tablet's time, so a clock off by hours puts them on the wrong day (supabase_seguridad.sql recorrida_ahora).
      async clock() {
        try {
          const t0 = Date.now();
          const res = await call("/rest/v1/rpc/recorrida_ahora", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
          });
          const t1 = Date.now();
          if (!res.ok || t1 - t0 > CLOCK_MAX_TRIP_MS) return null;
          const server = Number(await res.json());
          return Number.isFinite(server) && server > 0 ? Math.round((t0 + t1) / 2 - server) : null;
        } catch (err) {
          return null;
        }
      },
      // Corrections made elsewhere (the PC writes them in the cloud): this user's counts with editado_at
      // or borrado_at, so the tablet shows what the PC has (campo_sync pull).
      async changes() {
        return allRows(RECUENTO + "?select=uuid,lote_id,unidad_id,estadio,surcos,metros,surco_m,contadas," +
          "dobles,fallas,obs,hibrido,unidad_auto,en_nucleo,editado_at,borrado_at&or=(editado_at.not.is.null,borrado_at.not.is.null)");
      },
      // A count deleted in the tablet after it was sent: the row stays with borrado_at; the PC drops it.
      async deleteCount(uuid) {
        try {
          return await change(uuid, { borrado_at: new Date().toISOString() },
            "Lo cargó otro usuario o ya no está en la nube");
        } catch (err) {
          return status(err);
        }
      },
    };
  }

  // --------------------------------------------------------------- archivo --
  // Published site, no server: the lots come encrypted with the page (lotes.enc, rx_app/campo/paquete.py)
  // and open with the recorrida code; the counts leave as a file the user shares to the PC (campo_app.js).
  function archivo(cfg) {
    const DB = self.CampoDB;
    const CODE_KEY = "archivo_clave";
    let opened = null;
    const normalize = (code) => String(code || "").replace(/[\s-]+/g, "").toUpperCase();
    const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

    async function unseal(code) {
      const res = await timed(cfg.bundle, { cache: "no-cache" });
      if (!res.ok) throw new Unreachable("no se pudo bajar el paquete de lotes (" + res.status + ")");
      const box = await res.json();
      const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(normalize(code)), "PBKDF2", false, ["deriveKey"]);
      const key = await crypto.subtle.deriveKey({ name: "PBKDF2", salt: bytes(box.salt), iterations: box.iter, hash: "SHA-256" },
        base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
      let plain;
      try {
        plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(box.iv) }, key, bytes(box.data));
      } catch (e) {
        throw new NeedsAuth("Esa clave no abre los lotes. Revisala (son 12 letras y números).");
      }
      const text = await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
      return JSON.parse(text);
    }

    async function content() {
      const code = await DB.pref(CODE_KEY, null);
      if (!code) throw new NeedsAuth("Ingresá la clave de la recorrida.");
      if (!opened) opened = await unseal(code);
      return opened;
    }

    return {
      kind: "archivo",
      manual: true,   // nothing to send to: counts leave as a shared file
      words: { ok: "lotes al día", away: "sin conexión", where: "la PC", done: "todo enviado a la PC" },
      needsLogin: async () => !(await DB.pref(CODE_KEY, null)),
      user: async () => null,
      async login(code) {
        opened = await unseal(code);
        await DB.setPref(CODE_KEY, normalize(code));
        return opened;
      },
      async logout() { opened = null; await DB.setPref(CODE_KEY, null); },
      async lots() { return (await content()).lista; },
      async lot(id) {
        const lot = (await content()).lotes.find((l) => l.id === Number(id));
        if (!lot) throw new Unreachable("el lote " + id + " no está en el paquete");
        return lot;
      },
      sendCount: async () => ({ status: "unreachable" }),
    };
  }

  self.CampoBackend = {
    create: (cfg) => (cfg && cfg.kind === "nube" ? nube(cfg) : cfg && cfg.kind === "archivo" ? archivo(cfg) : pc(cfg)),
    Unreachable, NeedsAuth, waits, photoWait,
  };
})();
