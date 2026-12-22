// rx_app/web/static/campo/campo_export.js
// Counts out of the tablet as a file (archivo mode, and the backup in every mode): the file the PC imports,
// photos included, and the download fallback when the share sheet does not work. campo_app.js decides when.
(function () {
  "use strict";
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  // Counts not shared yet (or all of them again when there is nothing new) as one file, photos included,
  // through Android's share sheet (WhatsApp, Gmail, Drive...) or as a download. The PC imports it with
  // importar_recuentos.bat; importing the same count twice does nothing.
  // The file the PC imports (importar_recuentos.bat): the counts with their photos. .txt because Android's
  // share sheet does not take .json files; the content is JSON all the same.
  // `gone`: counts the PC has that were deleted here, sent as {uuid, borrado: true} so the PC deletes them too.
  async function countsFile(recs, suffix, gone) {
    const out = [];
    for (const r of recs) {
      const row = {};
      window.CampoSync.SEND_FIELDS.forEach((k) => (row[k] = r[k] === undefined ? null : r[k]));
      const foto = await window.CampoDB.get("fotos", r.uuid);
      if (foto) row.foto_b64 = await blobToBase64(foto.blob);
      out.push(row);
    }
    (gone || []).forEach((g) => out.push({ uuid: g.uuid, lote_id: g.lote_id, borrado: true, borrado_at: g.borrado_at }));
    const stamp = window.CampoCalc.localISO(new Date()).slice(0, 16).replace("T", "_").replace(":", "");
    return new File([JSON.stringify({ tipo: "recorrida_semilla_plantada", version: 1, exportado: window.CampoCalc.localISO(new Date()),
      recuentos: out })], `recuentos_recorrida_${stamp}${suffix}.txt`, { type: "text/plain" });
  }

  function download(file) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);   // the file has every photo: do not keep it in memory
  }

  window.CampoExport = { countsFile, download };
})();
