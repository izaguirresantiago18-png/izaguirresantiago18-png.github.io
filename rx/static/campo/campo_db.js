// rx_app/web/static/campo/campo_db.js
// The tablet's own storage (IndexedDB): downloaded lots, counts not yet on the PC, their photos.
// Everything is written here first; the PC only gets it when the tablet reaches it (campo_sync.js).
// Loaded by the page and by the service worker (background sync), so it only uses `self`.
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
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
      req.onblocked = () => { dbPromise = null; reject(new Error("Cerrá las otras pestañas de la recorrida y volvé a abrir")); };
    });
    return dbPromise;
  }

  function run(store, mode, fn) {
    return open().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const result = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(result && "result" in result ? result.result : result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("No se pudo guardar en la tablet"));
    }));
  }

  const CampoDB = {
    get: (store, key) => run(store, "readonly", (s) => s.get(key)),
    all: (store) => run(store, "readonly", (s) => s.getAll()),
    put: (store, value) => run(store, "readwrite", (s) => s.put(value)),
    del: (store, key) => run(store, "readwrite", (s) => s.delete(key)),
    byLote: (loteId) => run("recuentos", "readonly", (s) => s.index("lote_id").getAll(loteId)),
    pref: (key, fallback) => CampoDB.get("prefs", key).then((r) => (r ? r.value : fallback)),
    setPref: (key, value) => CampoDB.put("prefs", { key, value }),
    // Ask the browser not to evict our data when the tablet runs low on space.
    persist: () => (self.navigator && navigator.storage && navigator.storage.persist
      ? navigator.storage.persist() : Promise.resolve(false)),
  };
  self.CampoDB = CampoDB;
})();
