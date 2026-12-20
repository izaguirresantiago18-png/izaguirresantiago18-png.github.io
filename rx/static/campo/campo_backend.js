// rx_app/web/static/campo/campo_backend.js
// Where the field app gets the lots and sends the counts. Two places, same interface:
//   "pc":   the Flask app on the PC (tablet mode, paired with a code)          -> rx_app/campo/views.py
//   "nube": Supabase (login with user and password), for the Netlify version -> docs/app-rx/supabase_recorrida.sql
// Loaded by the page and by the service worker (background sync), so it only uses `self`.
(function () {
  "use strict";
  const WAIT_MS = 8000;   // weak signal: give up on this request and try again later
  const REFRESH_MARGIN_S = 60;
  const SESSION_KEY = "nube_sesion";
  const CLOCK_MAX_TRIP_MS = 5000;   // slower than this, the round trip itself blurs the clock comparison

  class Unreachable extends Error {}
  class NeedsAuth extends Error {}

  function timed(url, opts, ms) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), ms || WAIT_MS) : null;
    const init = Object.assign({}, opts || {}, { signal: ctrl ? ctrl.signal : undefined });
    return fetch(url, init).catch((err) => { throw new Unreachable(err.message); }).finally(() => t && clearTimeout(t));
  }

  async function errorText(res, fallback) {
    try {
      const body = await res.json();
      return body.error || body.message || body.msg || body.error_description || fallback;
    } catch (e) {
      return fallback;
    }
  }

  // ------------------------------------------------------------------ the PC --
  function pc(cfg) {
    return {
      kind: "pc",
      words: { ok: "PC conectada", away: "PC fuera de alcance", where: "la PC", done: "todo en la PC" },
      needsLogin: async () => false,
      user: async () => null,
      async lots() {
        const res = await timed(cfg.api, { credentials: "same-origin" });
        if (res.status === 401) throw new NeedsAuth("La tablet no está vinculada");
        if (!res.ok) throw new Unreachable("error " + res.status);
        return res.json();
      },
      async lot(id) {
        const res = await timed(`${cfg.api}/${id}`, { credentials: "same-origin" });
        if (res.status === 401) throw new NeedsAuth("La tablet no está vinculada");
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
        if (res.status === 401) return { status: "auth", message: "La tablet no está vinculada" };
        if (res.status >= 500) return { status: "unreachable" };
        return { status: "rejected", message: await errorText(res, "error " + res.status) };
      },
    };
  }

  // ------------------------------------------------------------- Supabase --
  function nube(cfg) {
    const DB = self.CampoDB;
    const base = cfg.url.replace(/\/+$/, "");
    const anon = { apikey: cfg.anonKey };

    const session = () => DB.pref(SESSION_KEY, null);
    const keep = (s) => DB.setPref(SESSION_KEY, {
      access_token: s.access_token, refresh_token: s.refresh_token,
      expires_at: s.expires_at || Math.floor(Date.now() / 1000) + (s.expires_in || 3600),
      email: (s.user && s.user.email) || s.email || null,
    });

    async function tokenRequest(grant, body) {
      const res = await timed(`${base}/auth/v1/token?grant_type=${grant}`, {
        method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, anon), body: JSON.stringify(body),
      });
      if (res.status >= 500) throw new Unreachable("error " + res.status);
      if (!res.ok) {
        throw new NeedsAuth(grant === "password" ? "Mail o contraseña incorrectos."
          : "La sesión venció: iniciá sesión de nuevo para enviar los recuentos.");
      }
      const s = await res.json();
      await keep(s);
      return s;
    }

    // A valid access token, refreshed if it is about to expire. NeedsAuth when there is no way to get one.
    // One refresh at a time: Supabase rotates the refresh token, so two at once would spend it twice.
    let refreshing = null;
    async function token(forceRefresh) {
      const s = await session();
      if (!s || !s.refresh_token) throw new NeedsAuth("Iniciá sesión para enviar los recuentos.");
      const fresh = s.expires_at - REFRESH_MARGIN_S > Date.now() / 1000;
      if (fresh && !forceRefresh) return s.access_token;
      if (!refreshing) {
        refreshing = tokenRequest("refresh_token", { refresh_token: s.refresh_token }).finally(() => { refreshing = null; });
      }
      return (await refreshing).access_token;
    }

    // One authenticated request; on 401 the token is refreshed once and the request repeated.
    async function call(path, opts) {
      let tk = await token(false);
      const send = () => timed(base + path, Object.assign({}, opts, {
        headers: Object.assign({}, anon, { Authorization: "Bearer " + tk }, (opts && opts.headers) || {}),
      }));
      let res = await send();
      if (res.status === 401) {
        tk = await token(true);
        res = await send();
        if (res.status === 401) throw new NeedsAuth("La sesión venció: iniciá sesión de nuevo");
      }
      return res;
    }

    async function rows(path) {
      const res = await call(path, { method: "GET" });
      if (res.status >= 500) throw new Unreachable("error " + res.status);
      if (!res.ok) throw new NeedsAuth(await errorText(res, "Tu usuario no puede ver los lotes"));
      return res.json();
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
      async logout() { await DB.setPref(SESSION_KEY, null); },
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
      async sendCount(datos, photo) {
        try {
          let foto = null;
          if (photo) {
            foto = `recorrida-fotos/${datos.uuid}.jpg`;
            const up = await call(`/storage/v1/object/${foto}`, {   // x-upsert: a corrected count may bring a new photo
              method: "POST", headers: { "Content-Type": "image/jpeg", "x-upsert": "true" }, body: photo,
            });
            const dup = !up.ok && /duplicate|already exists/i.test(await up.clone().text());
            if (!up.ok && !dup) {
              if (up.status >= 500) return { status: "unreachable" };
              return { status: "rejected", message: "La foto no se pudo subir: " + await errorText(up, "error " + up.status) };
            }
          }
          // Upsert: a correction overwrites what the cloud has (merge-duplicates on the uuid). Without a new
          // photo the field is left out, so a correction keeps the photo already up (the tablet frees it).
          const res = await call("/rest/v1/recorrida_recuento", {
            method: "POST",
            headers: { "Content-Type": "application/json", Prefer: "return=minimal,resolution=merge-duplicates" },
            body: JSON.stringify(Object.assign({}, datos, foto ? { foto } : {})),
          });
          if (res.ok || res.status === 409) return { status: "ok" };   // 409: already there
          if (res.status >= 500) return { status: "unreachable" };
          const msg = await errorText(res, "error " + res.status);
          if (res.status === 403 || /row-level security/i.test(msg)) {
            return { status: "rejected", message: "Tu usuario no está habilitado para cargar recuentos" };
          }
          return { status: "rejected", message: msg };
        } catch (err) {
          return status(err);
        }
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
        return rows("/rest/v1/recorrida_recuento?select=uuid,lote_id,unidad_id,estadio,surcos,metros,surco_m,contadas," +
          "dobles,fallas,obs,hibrido,unidad_auto,en_nucleo,editado_at,borrado_at&or=(editado_at.not.is.null,borrado_at.not.is.null)");
      },
      // A count deleted in the tablet after it was sent: the row stays with borrado_at; the PC drops it.
      async deleteCount(uuid) {
        try {
          const res = await call(`/rest/v1/recorrida_recuento?uuid=eq.${encodeURIComponent(uuid)}`, {
            method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
            body: JSON.stringify({ borrado_at: new Date().toISOString() }),
          });
          if (res.ok) return { status: "ok" };
          if (res.status >= 500) return { status: "unreachable" };
          return { status: "rejected", message: await errorText(res, "error " + res.status) };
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
    Unreachable, NeedsAuth, timed,
  };
})();
