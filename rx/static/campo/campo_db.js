// rx_app/web/static/campo/campo_db.js
// The tablet's own storage (IndexedDB): downloaded lots, counts not yet on the PC, their photos.
// Everything is written here first; the PC only gets it when the tablet reaches it (campo_sync.js).
// Loaded by the page and by the service worker (background sync), so it only uses `self`. Both write at the
// same time: a change to something already stored goes through update() or atomic(), never a get and a later put.
(function () {
  "use strict";
  const NAME = "recorrida", VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in self)) { reject(new Error("Este navegador no guarda datos sin conexión")); return; }
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("lotes")) db.createObjectStore("lotes", { keyPath: "id" });
        if (!db.objectStoreNames.contains("recuentos")) {
          const s = db.createObjectStore("recuentos", { keyPath: "uuid" });
          s.createIndex("lote_id", "lote_id");
        }
        if (!db.objectStoreNames.contains("fotos")) db.createObjectStore("fotos", { keyPath: "uuid" });
        if (!db.objectStoreNames.contains("prefs")) db.createObjectStore("prefs", { keyPath: "key" });
      };
      req.onsuccess = () => {
        const db = req.result;
        // a newer version of the app needs it closed
        db.onversionchange = () => { dbPromise = null; db.close(); };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
      req.onblocked = () => { dbPromise = null; reject(new Error("Cerrá las otras pestañas de la recorrida y volvé a abrir")); };
    });
    return dbPromise;
  }

  // "strict": on the disk when it says done. Chrome's default keeps the last writes in memory for a while, and a
  // tablet whose battery dies loses them. The lots can be downloaded again, so they do not pay for it.
  async function transaction(stores, mode) {
    const opts = { durability: mode === "readwrite" && stores !== "lotes" ? "strict" : "default" };
    const db = await open();
    try {
      return db.transaction(stores, mode, opts);
    } catch (err) {
      if (err.name !== "InvalidStateError") throw err;
      dbPromise = null;   // Android closes it when it runs short of space or memory: open it again, once
      return (await open()).transaction(stores, mode, opts);
    }
  }

  const failed = (tx) => tx.error || new Error("No se pudo guardar en la tablet");

  function run(store, mode, fn) {
    return transaction(store, mode).then((tx) => new Promise((resolve, reject) => {
      const result = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(result && "result" in result ? result.result : result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(failed(tx));
    }));
  }

  // Several reads and writes that happen all together or not at all, with nobody writing in between. `fn` gets
  // {get, put, del} and may only await those: waiting for anything else closes the transaction under it.
  function atomic(stores, fn) {
    return transaction(stores, "readwrite").then((tx) => new Promise((resolve, reject) => {
      const ask = (req) => new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
      let out, broke = null;
      tx.oncomplete = () => resolve(out);
      tx.onabort = () => reject(broke || failed(tx));
      fn({
        get: (store, key) => ask(tx.objectStore(store).get(key)),
        put: (store, value) => ask(tx.objectStore(store).put(value)),
        del: (store, key) => ask(tx.objectStore(store).delete(key)),
      }).then((value) => { out = value; }, (err) => {
        broke = err;
        try { tx.abort(); } catch (e) { /* it aborted by itself */ }
      });
    }));
  }

  // One at a time between the page and the service worker. Where the browser has no locks, just run it: each
  // page and each worker still takes its own turns (campo_sync.js, campo_backend.js).
  function alone(name, fn, waitMs) {
    if (!self.navigator || !navigator.locks) return fn();
    const signal = waitMs && self.AbortSignal && AbortSignal.timeout ? { signal: AbortSignal.timeout(waitMs) } : {};
    return navigator.locks.request(name, signal, fn);
  }

  const CampoDB = {
    get: (store, key) => run(store, "readonly", (s) => s.get(key)),
    all: (store) => run(store, "readonly", (s) => s.getAll()),
    put: (store, value) => run(store, "readwrite", (s) => s.put(value)),
    del: (store, key) => run(store, "readwrite", (s) => s.delete(key)),
    atomic, alone,
    // Change what is stored now: `fn` gets it (undefined if it is gone) and returns the new value, or undefined
    // to leave it as it is.
    update: (store, key, fn) => atomic([store], async (t) => {
      const next = fn(await t.get(store, key));
      if (next !== undefined) await t.put(store, next);
      return next;
    }),
    byLote: (loteId) => run("recuentos", "readonly", (s) => s.index("lote_id").getAll(loteId)),
    pref: (key, fallback) => CampoDB.get("prefs", key).then((r) => (r ? r.value : fallback)),
    setPref: (key, value) => CampoDB.put("prefs", { key, value }),
    // Ask the browser not to evict our data when the tablet runs low on space.
    persist: () => (self.navigator && navigator.storage && navigator.storage.persist
      ? navigator.storage.persist() : Promise.resolve(false)),
  };
  self.CampoDB = CampoDB;
})();
