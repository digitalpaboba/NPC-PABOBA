/**
 * NEXT PAGE CHALLENGE (NPC) by PABOBA
 * File: Code.gs (Google Apps Script Backend - ANTI LOST-UPDATE VERSION)
 *
 * Perubahan utama dibanding versi lama:
 *  1. Semua baca & tulis database memakai LockService (tidak ada baca saat sedang menulis).
 *  2. Laporan DIGABUNG per-id (merge), bukan ditimpa total oleh state klien yang mungkin basi.
 *  3. Pola "tulis dulu, baru hapus sisa" (tidak ada momen sheet kosong).
 *  4. Aksi baru addLaporan: tambah 1 baris laporan secara atomik.
 *  5. Kolom teks (id/date/time/pageRange/dll) diformat teks agar tidak berubah jadi tanggal/formula.
 *  6. getDatabase tidak lagi menelan error (dulu mengembalikan data kosong -> klien menimpa database).
 *  7. Log auto-absen ganda (tanggal+nama sama) dibersihkan di server.
 *
 * VERSI INI COCOK DENGAN index_1.html (sinkronisasi berbasis operasi):
 *  - action=version          -> versi data (klien baca penuh hanya jika versi berubah)
 *  - POST action="ops"       -> operasi laporan: add | update | delete | clear | absen
 *  - save dengan skipLaporan -> sheet Laporan TIDAK disentuh (laporan hanya lewat ops)
 *
 * HP PRIBADI: kolom Partners adj1/adj2 = penyesuaian PJ untuk name1/name2 (digabung berbasis selisih).
 *
 * FIX TAMBAHAN:
 *  - Edit manual di Google Sheets ikut menaikkan versi data (jalankan setupAutoVersionTriggers() SEKALI).
 *  - HP (Partners) digabung 3 arah (base -> incoming -> server) berbasis SELISIH, bukan ditimpa.
 *    Dua perangkat yang memotong HP bersamaan akan terjumlah. Klien mengirim partnersBase + saveId.
 *
 * CATATAN: listBatches(), loadBatch(id), dan backupBatchCore_() ada di Backup.gs
 * (file terpisah). Jangan didefinisikan ulang di sini.
 */

// ===== PENGATURAN JEJAK & BATAS WAKTU ALPA =====
const ABSEN_JAM_WIB = 22;        // alpa otomatis baru boleh dicatat mulai jam ini (WIB, jam SERVER)
const ABSEN_GRACE_MENIT = 0;     // TANPA tenggang: batas mutlak pukul 22:00:00 WIB (jam SERVER)
const AUDIT_SHEET = "JejakLaporan";
const AUDIT_HEAD = ["waktuServer (WIB)", "aksi", "idLaporan", "tanggal", "nama", "statusSebelum", "statusSesudah", "detail", "perangkat", "selisihJamPerangkat (detik)", "dataSebelum (JSON)"];

const BACKUP_SHEET = "BackupLaporan";       // append-only: SETIAP laporan masuk/ubah/hapus dicatat penuh, tidak pernah ditimpa
const SNAPSHOT_SHEET = "SnapshotLaporan";   // foto seluruh sheet Laporan (sebelum perubahan berisiko + tiap jam)
const SNAPSHOT_MAKS = 40;                   // jumlah snapshot terakhir yang disimpan
const COPY_MAKS = 14;                       // jumlah salinan harian Spreadsheet di Google Drive

const LAPORAN_HEAD = ["id", "date", "name", "status", "insight", "time", "insightText", "bookTitle", "pageRange", "author", "insightType", "editCount"];

function jsonOutput(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * doGet:
 *  - ?action=load  -> mengembalikan seluruh database sebagai JSON (dipakai versi Vercel)
 *  - tanpa action  -> menampilkan halaman index (mode lama langsung di Apps Script)
 */
function doGet(e) {
  const action = e && e.parameter ? e.parameter.action : "";

  if (action === "load") {
    try {
      return jsonOutput({ ok: true, data: getDatabase() }); // getDatabase sudah ber-lock
    } catch (err) {
      return jsonOutput({ ok: false, error: String(err) });
    }
  }

  if (action === "version") {
    try {
      return jsonOutput({ ok: true, data: { version: getDataVersion() } });
    } catch (err) {
      return jsonOutput({ ok: false, error: String(err) });
    }
  }

  if (action === "listBatches") {
    try {
      if (typeof listBatches !== "function") throw new Error("Backup.gs belum ditambahkan ke project");
      return jsonOutput({ ok: true, data: listBatches() });
    } catch (err) {
      return jsonOutput({ ok: false, error: String(err) });
    }
  }

  if (action === "loadBatch") {
    try {
      if (typeof loadBatch !== "function") throw new Error("Backup.gs belum ditambahkan ke project");
      return jsonOutput({ ok: true, data: loadBatch(e.parameter.id) });
    } catch (err) {
      return jsonOutput({ ok: false, error: String(err) });
    }
  }

  try {
    return HtmlService.createTemplateFromFile('index')
      .evaluate()
      .setTitle('Next Page Challenge (NPC) - PABOBA')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  } catch (err) {
    return jsonOutput({ ok: true, message: "NPC API aktif. Gunakan ?action=load untuk membaca data." });
  }
}

/**
 * doPost: dilindungi LockService agar penyimpanan bersamaan tidak saling menimpa.
 *  - { action: "save", state: {...} }
 *  - { action: "addLaporan", log: {...} }
 *  - { action: "backupBatch", ... }
 */
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(28000);

    const raw = e && e.postData ? e.postData.contents : "";
    const body = JSON.parse(raw || "{}");

    if (body.action === "backupBatch" && body.state) {
      const result = backupBatchCore_(body.state, body.batchName, body.archiveLaporan);
      return jsonOutput({ ok: true, data: result });
    }

    if (body.action === "ops" && Array.isArray(body.ops)) {
      return jsonOutput({ ok: true, data: applyOpsCore_(body.ops, body.meta) });
    }

    if (body.action === "addLaporan" && body.log) { // kompatibilitas klien lama
      const r = applyOpsCore_([{ type: "add", log: body.log }]);
      return jsonOutput({ ok: true, data: { added: r.applied.length > 0 } });
    }

    if (body.action !== "save" || !body.state) {
      return jsonOutput({ ok: false, error: "Permintaan tidak valid" });
    }

    const st = body.state;
    if (!Array.isArray(st.participants) || !Array.isArray(st.laporan) ||
        !Array.isArray(st.partners) || !Array.isArray(st.piketPj)) {
      return jsonOutput({ ok: false, error: "Struktur data tidak lengkap" });
    }

    saveStateCore_(st);
    return jsonOutput({ ok: true });
  } catch (err) {
    return jsonOutput({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

/* ===================== FUNGSI PUBLIK (google.script.run) ===================== */

function getDatabase() {
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    lock.waitLock(20000);
    locked = true;
  } catch (e) {
    // Antrean lock penuh: tetap baca tanpa lock (membaca saja, aman) daripada gagal total
    Logger.log("Lock baca tidak didapat, baca tanpa lock: " + e);
  }
  try {
    return getDatabaseCore_();
  } finally {
    if (locked) { try { lock.releaseLock(); } catch (x) {} }
  }
}

function saveStateToSheet(state) {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    return saveStateCore_(state);
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

function applyLogOps(ops, meta) {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    return applyOpsCore_(ops, meta);
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

// Versi data: ringan, tanpa lock (hanya membaca satu properti)
function getDataVersion() {
  const props = PropertiesService.getScriptProperties();
  let v = props.getProperty("DATA_VERSION");
  if (!v) {
    v = Utilities.getUuid();
    props.setProperty("DATA_VERSION", v);
  }
  return v;
}

function bumpDataVersion_() {
  PropertiesService.getScriptProperties().setProperty("DATA_VERSION", Utilities.getUuid());
}

/* ===================== TRIGGER: EDIT MANUAL DI SHEETS ===================== */

/**
 * JALANKAN SEKALI secara manual dari editor Apps Script (pilih fungsi ini lalu Run, setujui izin).
 * Setelah itu, setiap edit manual di Google Sheets menaikkan versi data sehingga
 * semua perangkat otomatis membaca ulang data. Perubahan oleh script ini sendiri
 * tidak memicu trigger (aman, tidak ada loop).
 */
function setupAutoVersionTriggers() {
  const ss = getSpreadsheetRobust();
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === "onSheetChangedBumpVersion") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("onSheetChangedBumpVersion").forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger("onSheetChangedBumpVersion").forSpreadsheet(ss).onChange().create();
  bumpDataVersion_();
  return "Trigger terpasang";
}

function onSheetChangedBumpVersion(e) {
  bumpDataVersion_();
}

/* ===================== HELPER ===================== */

function formatDateString(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  return String(val);
}

function getSpreadsheetRobust() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss) return ss;

  const id = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID");
  if (id) {
    return SpreadsheetApp.openById(id);
  }

  throw new Error("Spreadsheet tidak terdeteksi. Buka script dari Google Sheets (Ekstensi > Apps Script), atau isi Script Properties SPREADSHEET_ID dengan ID spreadsheet, atau jalankan setSpreadsheetId() sekali.");
}

/**
 * Tulis baris ke sheet: TULIS DULU, baru hapus sisa baris/kolom lama.
 * Semua baris harus berlebar sama (numCols).
 */
function writeSheetRows_(sheet, rows, numCols) {
  if (rows.length) {
    sheet.getRange(1, 1, rows.length, numCols).setValues(rows);
  }
  const lastRow = sheet.getLastRow();
  const lastCol = Math.max(sheet.getLastColumn(), numCols);
  if (lastRow > rows.length) {
    sheet.getRange(rows.length + 1, 1, lastRow - rows.length, lastCol).clearContent();
  }
  if (sheet.getLastColumn() > numCols && rows.length) {
    sheet.getRange(1, numCols + 1, rows.length, sheet.getLastColumn() - numCols).clearContent();
  }
}

function laporanToRow_(l) {
  return [
    String(l.id), String(l.date || ""), l.name || "", l.status || "", l.insight || "", String(l.time || ""),
    l.insightText || "", l.bookTitle || "", l.pageRange || "", l.author || "",
    l.insightType || "", Number(l.editCount) || 0
  ];
}

// Normalisasi baris yang dibaca dari sheet (legacy: sel bisa berupa Date)
function normalizeLaporanRow_(r) {
  const tz = Session.getScriptTimeZone();
  const row = r.slice(0, LAPORAN_HEAD.length);
  row[0] = String(row[0]);
  row[1] = row[1] instanceof Date ? formatDateString(row[1]) : String(row[1] || "");
  row[5] = row[5] instanceof Date ? Utilities.formatDate(row[5], tz, "HH:mm") : String(row[5] || "");
  row[8] = row[8] instanceof Date ? "" : String(row[8] || "");
  for (let i = 0; i < row.length; i++) {
    if (row[i] === null || row[i] === undefined) row[i] = "";
  }
  row[11] = Number(row[11]) || 0;
  return row;
}

function readLaporanRows_(sheet) {
  if (sheet.getMaxColumns() < LAPORAN_HEAD.length) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), LAPORAN_HEAD.length - sheet.getMaxColumns());
  }
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, LAPORAN_HEAD.length).getValues()
    .filter(r => r[0] !== "" && r[0] !== null)
    .map(normalizeLaporanRow_);
}

// Buang log auto-absen ganda (tanggal + nama sama). Laporan asli tidak pernah disentuh.
function dedupeAutoLogs_(rows) {
  const seenAuto = {};
  // Laporan asli untuk tanggal+nama tertentu SELALU menang atas alpa otomatis
  const hasReal = {};
  rows.forEach(r => {
    const auto = String(r[3]) === "Tidak Laporan" && String(r[4]) === "Tidak Insight" && String(r[5]) === "22:00 WIB";
    if (!auto && String(r[3]) === "Laporan") hasReal[r[1] + "|" + r[2]] = true;
  });
  return rows.filter(r => {
    const isAuto = String(r[3]) === "Tidak Laporan" && String(r[4]) === "Tidak Insight" && String(r[5]) === "22:00 WIB";
    if (!isAuto) return true;
    const key = r[1] + "|" + r[2];
    if (hasReal[key]) return false;
    if (seenAuto[key]) return false;
    seenAuto[key] = true;
    return true;
  });
}

function getOrCreateLaporanSheet_(ss) {
  let sh = ss.getSheetByName("Laporan");
  if (!sh) {
    sh = ss.insertSheet("Laporan");
    sh.getRange(1, 1, 1, LAPORAN_HEAD.length).setValues([LAPORAN_HEAD]);
  }
  return sh;
}

/* ===================== PARTNERS (HP) : GABUNG 3 ARAH ===================== */

function toBool_(v) {
  if (v === true || v === "true" || v === "TRUE") return true;
  if (v === false || v === "false" || v === "FALSE") return false;
  return !!v;
}

function teamKey_(t) {
  return [t.type, t.name1, t.name2].map(x => String(x === undefined || x === null ? "" : x)).join("|");
}

function readPartners_(sheet) {
  const data = sheet.getDataRange().getValues();
  if (!data.length || !data[0]) return [];
  const notesIdx = data[0].indexOf("notes");
  const adj1Idx = data[0].indexOf("adj1");
  const adj2Idx = data[0].indexOf("adj2");
  const out = [];
  for (let i = 1; i < data.length; i++) {
    if (!data[i][0]) continue;
    out.push({
      type: data[i][0],
      name1: data[i][1],
      name2: data[i][2],
      hp: Number(data[i][3]) || 0,
      active: toBool_(data[i][4]),
      notes: notesIdx !== -1 ? String(data[i][notesIdx] === undefined ? "" : data[i][notesIdx]) : "",
      adj1: adj1Idx !== -1 ? Number(data[i][adj1Idx]) || 0 : 0,   // penyesuaian HP pribadi name1 (PJ)
      adj2: adj2Idx !== -1 ? Number(data[i][adj2Idx]) || 0 : 0    // penyesuaian HP pribadi name2 (PJ)
    });
  }
  return out;
}

/**
 * current  = isi sheet Partners saat ini (kebenaran server)
 * base     = partners yang terakhir dibaca/disimpan klien
 * incoming = partners di klien sekarang
 * Hanya PERUBAHAN klien (incoming vs base) yang diterapkan ke current:
 *  - hp     : selisih (incoming - base) dijumlahkan ke hp server; reset ke 0 bersifat absolut
 *  - active / notes : dipakai jika klien mengubahnya
 *  - tim baru dari klien ditambahkan; tim yang dihapus klien dibuang
 *  - tim milik perubahan perangkat lain dipertahankan
 */
function mergePartners_(current, base, incoming) {
  const map = arr => { const m = {}; arr.forEach(t => { m[teamKey_(t)] = t; }); return m; };
  const baseMap = map(base), incMap = map(incoming), curMap = map(current);
  const result = [];

  current.forEach(c => {
    const k = teamKey_(c);
    const b = baseMap[k], inc = incMap[k];
    if (b && !inc) return;                 // dihapus oleh klien
    if (b && inc) {
      const m = Object.assign({}, c);
      const bh = Number(b.hp) || 0, ih = Number(inc.hp) || 0, ch = Number(c.hp) || 0;
      if (ih !== bh) {
        if (ih === 0 && bh !== 0) {
          m.hp = 0;                        // Reset HP = nilai absolut
        } else {
          let v = ch + (ih - bh);
          if (ih <= 0 && v > 0) v = 0;
          m.hp = v;
        }
      }
      if (toBool_(inc.active) !== toBool_(b.active)) m.active = toBool_(inc.active);
      if (String(inc.notes || "") !== String(b.notes || "")) m.notes = inc.notes || "";
      // Penyesuaian HP pribadi: selisih dijumlahkan; reset ke 0 bersifat absolut
      ["adj1", "adj2"].forEach(function (k) {
        const bv = Number(b[k]) || 0, iv = Number(inc[k]) || 0, cv = Number(c[k]) || 0;
        if (iv !== bv) m[k] = (iv === 0 && bv !== 0) ? 0 : cv + (iv - bv);
        else m[k] = cv;
      });
      result.push(m);
      return;
    }
    result.push(c);                        // tim tidak dikenal klien (dari perangkat lain)
  });

  incoming.forEach(t => {
    const k = teamKey_(t);
    if (!curMap[k] && !baseMap[k]) {       // tim baru dibuat klien
      result.push({
        type: t.type, name1: t.name1, name2: t.name2,
        hp: Number(t.hp) || 0, active: toBool_(t.active), notes: t.notes || "",
        adj1: Number(t.adj1) || 0, adj2: Number(t.adj2) || 0
      });
    }
    // ada di base tapi hilang di server = dihapus perangkat lain -> tidak dihidupkan lagi
  });

  return result;
}

/* ===================== OPERASI LAPORAN (ATOMIK, DI BAWAH LOCK) ===================== */

/**
 * ops: [{type:"add", log}, {type:"update", log}, {type:"delete", id},
 *       {type:"clear"}, {type:"absen", log}]
 * Mengembalikan { applied: [id...], skipped: [id...] }
 *  - add    : id sudah ada -> dianggap berhasil (aman untuk retry);
 *             status "Laporan" ganda (tanggal+nama sama) -> skipped
 *  - absen  : hanya dicatat jika belum ada baris apa pun untuk tanggal+nama itu
 *  - update : mengganti baris dengan id sama (tidak ada -> skipped)
 *  - delete : hapus baris dengan id itu
 *  - clear  : kosongkan seluruh laporan
 */
function applyOpsCore_(ops, meta) {
  if (!Array.isArray(ops)) throw new Error("Operasi tidak valid");
  const ss = getSpreadsheetRobust();
  const sheet = getOrCreateLaporanSheet_(ss);

  let rows = readLaporanRows_(sheet);
  const originalRows = rows.slice();
  const bk = [];            // [aksi, baris] untuk BackupLaporan
  const newRows = [];
  let rewrite = false;
  const applied = [];
  const skipped = [];
  const replaced = [];      // id baris alpa otomatis yang digantikan laporan asli
  const refundNames = [];   // nama peserta yang HP-nya harus dikembalikan 1
  const audit = [];
  const earlyNames = [];
  const now = wibNow_();

  const hasId = id => rows.some(r => r[0] === id);
  const addRow = row => { rows.push(row); newRows.push(row); };
  const isAuto = r => String(r[3]) === "Tidak Laporan" && String(r[4]) === "Tidak Insight" && String(r[5]) === "22:00 WIB";

  ops.forEach(op => {
    if (!op || !op.type) return;

    if (op.type === "clear") {
      audit.push({ aksi: "CLEAR", detail: rows.length + " baris laporan dikosongkan" });
      rows.forEach(r => bk.push(["CLEAR", r]));
      rows = [];
      newRows.length = 0;
      rewrite = true;
      return;
    }

    if (op.type === "delete") {
      const id = String(op.id);
      const old = rows.find(r => r[0] === id);
      if (old) {
        audit.push({ aksi: "DELETE", id: id, tanggal: old[1], nama: old[2], sebelum: old[3], detail: "Laporan dihapus", data: JSON.stringify(old) });
        bk.push(["DELETE", old]);
        rows = rows.filter(r => r[0] !== id);
        rewrite = true;
      }
      applied.push(id);
      return;
    }

    if (!op.log || op.log.id === undefined || op.log.id === null || op.log.id === "") return;
    const row = laporanToRow_(op.log);
    const id = row[0];

    if (op.type === "add") {
      if (hasId(id)) { applied.push(id); return; }
      // BATAS MUTLAK 22:00 WIB (jam server). Setelah lewat, laporan peserta hanya diterima jika
      // dibuat sebelum 22:00:00 DAN jam perangkat tidak menyimpang jauh dari server (anti jam HP dimundurkan).
      if (row[3] === "Laporan" && op.manual !== true && absenAllowed_(row[1], now)) {
        const skew = meta && meta.clientTimeMs ? Math.abs(Number(meta.clientTimeMs) - Date.now()) / 1000 : 0;
        if (!createdBeforeDeadline_(id, row[1]) || skew > 120) {
          skipped.push(id);
          audit.push({ aksi: "ADD_DITOLAK_LEWAT_BATAS", id: id, tanggal: row[1], nama: row[2], sesudah: row[3],
            detail: "Laporan ditolak: lewat pukul " + ABSEN_JAM_WIB + ":00 WIB (server " + now.stamp + "). Jam laporan di perangkat: " + row[5] + ", selisih jam perangkat " + Math.round(skew) + " dtk" });
          return;
        }
      }
      const dupReport = row[3] === "Laporan" &&
        rows.some(r => r[1] === row[1] && r[2] === row[2] && r[3] === "Laporan");
      if (dupReport) {
        skipped.push(id);
        audit.push({ aksi: "ADD_DITOLAK_DUPLIKAT", id: id, tanggal: row[1], nama: row[2], sesudah: row[3], detail: "Sudah ada laporan untuk tanggal dan nama yang sama" });
        return;
      }
      // Laporan asli masuk padahal alpa otomatis sudah tercatat (laporan tertunda koneksi / jam HP meleset).
      // Jika laporan DIBUAT sebelum batas waktu (atau diinput PJ manual), laporan menang:
      // baris alpa dihapus dan HP dikembalikan. Jika dibuat setelah batas, ditolak (tidak jadi dobel).
      const autoIdx = row[3] === "Laporan" ? rows.findIndex(r => r[1] === row[1] && r[2] === row[2] && isAuto(r)) : -1;
      if (autoIdx >= 0) {
        if (!(op.manual === true || createdBeforeDeadline_(id, row[1]))) {
          skipped.push(id);
          audit.push({ aksi: "ADD_DITOLAK_SETELAH_ABSEN", id: id, tanggal: row[1], nama: row[2], sesudah: row[3],
            detail: "Laporan dibuat setelah batas " + ABSEN_JAM_WIB + ":00 WIB dan alpa otomatis sudah tercatat. Jam laporan di perangkat: " + row[5] });
          return;
        }
        const removed = rows.splice(autoIdx, 1)[0];
        replaced.push(String(removed[0]));
        bk.push(["DIGANTI_LAPORAN", removed]);
        refundNames.push(row[2]);
        rewrite = true;
        audit.push({ aksi: "LAPORAN_MENGGANTIKAN_ABSEN", id: id, tanggal: row[1], nama: row[2], sebelum: "Tidak Laporan", sesudah: row[3],
          detail: "Laporan dibuat sebelum batas waktu tetapi tiba terlambat; alpa otomatis (id " + removed[0] + ") dihapus dan HP dikembalikan. Jam laporan di perangkat: " + row[5],
          data: JSON.stringify(removed) });
      }
      addRow(row);
      bk.push(["ADD", row]);
      applied.push(id);
      if (autoIdx < 0) {
        audit.push({ aksi: "ADD", id: id, tanggal: row[1], nama: row[2], sesudah: row[3], detail: "jam laporan di perangkat: " + row[5] });
      }
    } else if (op.type === "absen") {
      if (hasId(id)) { applied.push(id); return; }
      const exists = rows.some(r => r[1] === row[1] && r[2] === row[2]);
      if (exists) { skipped.push(id); return; }
      if (!absenAllowed_(row[1], now)) {            // belum waktunya: JANGAN dicatat
        skipped.push(id);
        earlyNames.push(row[2]);
        return;
      }
      addRow(row);
      bk.push(["ABSEN", row]);
      applied.push(id);
      audit.push({ aksi: "ABSEN", id: id, tanggal: row[1], nama: row[2], sesudah: "Tidak Laporan", detail: "Alpa otomatis dicatat server pada " + now.stamp + " WIB" });
    } else if (op.type === "update") {
      const idx = rows.findIndex(r => r[0] === id);
      if (idx < 0) { skipped.push(id); return; }
      const old = rows[idx];
      const changed = [];
      LAPORAN_HEAD.forEach((h, i) => { if (String(old[i]) !== String(row[i])) changed.push(h); });
      bk.push(["UPDATE_SEBELUM", old]);
      bk.push(["UPDATE", row]);
      rows[idx] = row;
      rewrite = true;
      applied.push(id);
      if (changed.length) {
        audit.push({
          aksi: old[3] !== row[3] ? "UPDATE_STATUS_BERUBAH" : "UPDATE", id: id, tanggal: row[1], nama: row[2],
          sebelum: old[3], sesudah: row[3], detail: "kolom berubah: " + changed.join(", "), data: JSON.stringify(old)
        });
      }
    }
  });

  if (rewrite) {
    try { snapshotLaporan_(originalRows, "sebelum perubahan (hapus/ubah/kosongkan)"); } catch (e) { Logger.log("Snapshot gagal: " + e); }
    rows.sort((a, b) => Number(b[0]) - Number(a[0]));
    sheet.getRange(1, 1, Math.max(sheet.getMaxRows(), rows.length + 1), LAPORAN_HEAD.length).setNumberFormat("@");
    writeSheetRows_(sheet, [LAPORAN_HEAD].concat(rows), LAPORAN_HEAD.length);
  } else if (newRows.length) {
    const startRow = Math.max(sheet.getLastRow(), 1) + 1;
    const rng = sheet.getRange(startRow, 1, newRows.length, LAPORAN_HEAD.length);
    rng.setNumberFormat("@");
    rng.setValues(newRows);
  }

  try { appendBackupRows_(bk); } catch (e) { Logger.log("Backup per laporan gagal: " + e); }

  // Alpa yang ditolak karena belum waktunya: satu catatan ringkas (dibatasi 1x per 10 menit agar tidak membanjiri jejak)
  const early = earlyNames.length > 0;
  if (early) {
    try {
      const cache = CacheService.getScriptCache();
      if (!cache.get("early_logged")) {
        cache.put("early_logged", "1", 600);
        audit.push({
          aksi: "ABSEN_DITOLAK_BELUM_WAKTU", nama: earlyNames.slice(0, 8).join(", ") + (earlyNames.length > 8 ? " (+" + (earlyNames.length - 8) + ")" : ""),
          detail: "Perangkat meminta alpa pada " + now.stamp + " WIB (jam server). Batas: " + ABSEN_JAM_WIB + ":00 + " + ABSEN_GRACE_MENIT + " menit. Jam perangkat kemungkinan maju atau salah."
        });
      }
    } catch (e) {}
  }

  if (refundNames.length) {
    try { refundHp_(refundNames, audit); } catch (e) { Logger.log("Refund HP gagal: " + e); }
  }

  appendAudit_(audit, meta);
  if (rewrite || newRows.length) bumpDataVersion_();
  return { applied: applied, skipped: skipped, replaced: replaced, early: early, serverTime: now.stamp };
}

/* ===================== BACKUP OTOMATIS ===================== */

function getBackupSheet_(ss) {
  let sh = ss.getSheetByName(BACKUP_SHEET);
  if (!sh) {
    sh = ss.insertSheet(BACKUP_SHEET);
    sh.getRange(1, 1, 1, LAPORAN_HEAD.length + 2).setValues([["waktuServer (WIB)", "aksi"].concat(LAPORAN_HEAD)]);
    try { sh.setFrozenRows(1); } catch (e) {}
  }
  return sh;
}

// Catatan per laporan: hanya MENAMBAH baris di bawah (tidak pernah menimpa). entries = [[aksi, barisLaporan], ...]
function appendBackupRows_(entries) {
  if (!entries || !entries.length) return;
  const sh = getBackupSheet_(getSpreadsheetRobust());
  const stamp = wibNow_().stamp;
  const out = entries.map(e => [stamp, e[0]].concat(e[1].slice(0, LAPORAN_HEAD.length)));
  const start = Math.max(sh.getLastRow(), 1) + 1;
  const rng = sh.getRange(start, 1, out.length, LAPORAN_HEAD.length + 2);
  rng.setNumberFormat("@");
  rng.setValues(out);
}

// Foto seluruh sheet Laporan dalam 1 baris (JSON dipecah per 40.000 karakter karena batas 50.000 per sel)
function snapshotLaporan_(rows, alasan) {
  if (!rows || !rows.length) return;
  const ss = getSpreadsheetRobust();
  let sh = ss.getSheetByName(SNAPSHOT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SNAPSHOT_SHEET);
    sh.getRange(1, 1, 1, 4).setValues([["waktuServer (WIB)", "alasan", "jumlahBaris", "data (JSON, bagian 1..n)"]]);
    try { sh.setFrozenRows(1); } catch (e) {}
  }
  const json = JSON.stringify(rows);
  const parts = [];
  for (let i = 0; i < json.length; i += 40000) parts.push(json.slice(i, i + 40000));
  const need = 3 + parts.length;
  if (sh.getMaxColumns() < need) sh.insertColumnsAfter(sh.getMaxColumns(), need - sh.getMaxColumns());
  const row = [wibNow_().stamp, alasan, rows.length].concat(parts);
  const start = Math.max(sh.getLastRow(), 1) + 1;
  const rng = sh.getRange(start, 1, 1, row.length);
  rng.setNumberFormat("@");
  rng.setValues([row]);
  const total = sh.getLastRow() - 1;
  if (total > SNAPSHOT_MAKS) sh.deleteRows(2, total - SNAPSHOT_MAKS);
}

function readSnapshots_() {
  const sh = getSpreadsheetRobust().getSheetByName(SNAPSHOT_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  const data = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  return data.map(r => ({ waktu: String(r[0]), alasan: String(r[1]), jumlah: Number(r[2]) || 0,
    json: r.slice(3).map(x => String(x || "")).join("") })).reverse(); // [0] = terbaru
}

function notify_(msg) {
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) {}
  return msg;
}

/** Backup manual kapan saja (juga ada di menu "NPC Backup"). */
function backupSekarang() {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    const rows = readLaporanRows_(getOrCreateLaporanSheet_(getSpreadsheetRobust()));
    snapshotLaporan_(rows, "manual");
    return notify_("Snapshot dibuat: " + rows.length + " laporan.");
  } finally { try { lock.releaseLock(); } catch (x) {} }
}

/** Dipanggil trigger tiap jam: snapshot bila data berubah + salinan harian Spreadsheet ke Google Drive. */
function backupBerkala() {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    const props = PropertiesService.getScriptProperties();
    const ver = getDataVersion();
    if (props.getProperty("LAST_SNAPSHOT_VERSION") !== ver) {
      const rows = readLaporanRows_(getOrCreateLaporanSheet_(getSpreadsheetRobust()));
      snapshotLaporan_(rows, "berkala (tiap jam)");
      props.setProperty("LAST_SNAPSHOT_VERSION", ver);
    }
    const today = wibNow_().date;
    if (props.getProperty("LAST_COPY_DATE") !== today) {
      try {
        const ss = getSpreadsheetRobust();
        const copy = DriveApp.getFileById(ss.getId()).makeCopy("NPC Backup " + wibNow_().stamp.replace(/:/g, "."));
        const ids = JSON.parse(props.getProperty("COPY_IDS") || "[]");
        ids.push(copy.getId());
        while (ids.length > COPY_MAKS) {
          try { DriveApp.getFileById(ids.shift()).setTrashed(true); } catch (e) {}
        }
        props.setProperty("COPY_IDS", JSON.stringify(ids));
        props.setProperty("LAST_COPY_DATE", today);
      } catch (e) { Logger.log("Salinan Drive gagal: " + e); }
    }
  } finally { try { lock.releaseLock(); } catch (x) {} }
}

/** JALANKAN SEKALI dari editor Apps Script: pasang backup tiap jam + menu "NPC Backup" di Google Sheets. */
function setupBackupOtomatis() {
  const ss = getSpreadsheetRobust();
  ScriptApp.getProjectTriggers().forEach(t => {
    const h = t.getHandlerFunction();
    if (h === "backupBerkala" || h === "npcOnOpenMenu") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("backupBerkala").timeBased().everyHours(1).create();
  ScriptApp.newTrigger("npcOnOpenMenu").forSpreadsheet(ss).onOpen().create();
  getBackupSheet_(ss);
  backupBerkala();
  return "Backup otomatis terpasang. Muat ulang Google Sheets untuk melihat menu NPC Backup.";
}

function npcOnOpenMenu() {
  SpreadsheetApp.getUi().createMenu("NPC Backup")
    .addItem("Backup sekarang", "backupSekarang")
    .addItem("Pulihkan laporan yang hilang (dari catatan per laporan)", "pulihkanLaporanHilang")
    .addItem("Lihat daftar snapshot", "tampilkanDaftarSnapshot")
    .addItem("Pulihkan dari snapshot terbaru", "pulihkanDariSnapshotTerbaru")
    .addToUi();
}

function tampilkanDaftarSnapshot() {
  const list = readSnapshots_();
  if (!list.length) return notify_("Belum ada snapshot.");
  return notify_(list.slice(0, 15).map((x, i) => (i + 1) + ". " + x.waktu + " | " + x.jumlah + " laporan | " + x.alasan).join("\n"));
}

// Tambahkan kembali baris yang hilang dari daftar `candidates` (baris laporan); yang sudah ada tidak disentuh
function restoreMissingRows_(candidates, alasan) {
  const ss = getSpreadsheetRobust();
  const sheet = getOrCreateLaporanSheet_(ss);
  const current = readLaporanRows_(sheet);
  const ids = {}, keyReal = {}, keyAny = {};
  const isAutoRow = r => String(r[3]) === "Tidak Laporan" && String(r[4]) === "Tidak Insight" && String(r[5]) === "22:00 WIB";
  current.forEach(r => {
    ids[r[0]] = true;
    keyAny[r[1] + "|" + r[2]] = true;
    if (String(r[3]) === "Laporan") keyReal[r[1] + "|" + r[2]] = true;
  });
  const add = [];
  candidates.forEach(r => {
    if (ids[r[0]]) return;
    const k = r[1] + "|" + r[2];
    if (String(r[3]) === "Laporan" && keyReal[k]) return;
    if (isAutoRow(r) && keyAny[k]) return;
    ids[r[0]] = true;
    if (String(r[3]) === "Laporan") keyReal[k] = true;
    keyAny[k] = true;
    add.push(r);
  });
  if (!add.length) return 0;
  snapshotLaporan_(current, "sebelum pemulihan");
  const all = dedupeAutoLogs_(current.concat(add));
  all.sort((a, b) => Number(b[0]) - Number(a[0]));
  sheet.getRange(1, 1, Math.max(sheet.getMaxRows(), all.length + 1), LAPORAN_HEAD.length).setNumberFormat("@");
  writeSheetRows_(sheet, [LAPORAN_HEAD].concat(all), LAPORAN_HEAD.length);
  appendAudit_(add.map(r => ({ aksi: "PULIH_BACKUP", id: r[0], tanggal: r[1], nama: r[2], sesudah: r[3], detail: alasan })), { clientId: "PEMULIHAN-MANUAL" });
  bumpDataVersion_();
  return add.length;
}

/**
 * PEMULIHAN UTAMA untuk PJ (aman, hanya MENAMBAH): mengembalikan semua laporan yang pernah tercatat di
 * BackupLaporan tetapi sekarang tidak ada di sheet Laporan. Laporan yang sengaja dihapus/dikosongkan PJ
 * (aksi DELETE / CLEAR) tidak ikut dihidupkan lagi. Bisa dijalankan berulang kali.
 */
function pulihkanLaporanHilang() {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    const sh = getSpreadsheetRobust().getSheetByName(BACKUP_SHEET);
    if (!sh || sh.getLastRow() < 2) return notify_("Belum ada catatan di sheet " + BACKUP_SHEET + ".");
    const data = sh.getRange(2, 1, sh.getLastRow() - 1, LAPORAN_HEAD.length + 2).getValues();
    const state = {};
    data.forEach(r => {
      const aksi = String(r[1]);
      const row = normalizeLaporanRow_(r.slice(2));
      if (!row[0]) return;
      if (aksi === "ADD" || aksi === "ABSEN" || aksi === "UPDATE") state[row[0]] = { alive: true, row: row };
      else if (aksi === "DELETE" || aksi === "CLEAR" || aksi === "DIGANTI_LAPORAN") state[row[0]] = { alive: false, row: row };
    });
    const candidates = Object.keys(state).filter(id => state[id].alive).map(id => state[id].row);
    const n = restoreMissingRows_(candidates, "Dipulihkan dari BackupLaporan");
    return notify_(n + " laporan dipulihkan dari catatan per laporan.");
  } finally { try { lock.releaseLock(); } catch (x) {} }
}

/** Tambahkan kembali laporan yang hilang berdasarkan snapshot ke-N (1 = terbaru, lihat daftar snapshot). */
function pulihkanDariSnapshot(nomor) {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    const list = readSnapshots_();
    const snap = list[(Number(nomor) || 1) - 1];
    if (!snap) return notify_("Snapshot tidak ditemukan.");
    const rows = JSON.parse(snap.json).map(normalizeLaporanRow_);
    const n = restoreMissingRows_(rows, "Dipulihkan dari snapshot " + snap.waktu);
    return notify_(n + " laporan dipulihkan dari snapshot " + snap.waktu + ".");
  } finally { try { lock.releaseLock(); } catch (x) {} }
}

function pulihkanDariSnapshotTerbaru() { return pulihkanDariSnapshot(1); }

/* ===================== LAPORAN TERTUNDA vs ALPA OTOMATIS ===================== */

// Apakah laporan (id = waktu pembuatan di perangkat, ms) dibuat sebelum batas jam alpa pada tanggal laporannya?
function createdBeforeDeadline_(id, dateStr) {
  const created = Number(id);
  if (!isFinite(created) || created < 1e12) return false;
  const deadline = Date.parse(String(dateStr) + "T" + String(ABSEN_JAM_WIB).padStart(2, "0") + ":00:00+07:00");
  if (isNaN(deadline)) return false;
  return created <= deadline; // tanpa toleransi
}

// Kembalikan 1 HP untuk tim yang alpa-nya dibatalkan. Dipanggil di bawah lock yang sama dengan penghapusan
// baris alpa, sehingga atomik dan tidak bisa terhitung dua kali.
function refundHp_(names, audit) {
  const ss = getSpreadsheetRobust();
  const sheet = ss.getSheetByName("Partners");
  if (!sheet) return;
  const teams = readPartners_(sheet);
  let changed = false;
  names.forEach(name => {
    const t = teams.find(x => x.name1 === name || x.name2 === name);
    if (!t) return;
    const before = Number(t.hp) || 0;
    const after = Math.min(0, before + 1);
    if (after === before) return;
    t.hp = after;
    const threshold = t.type === "PARTNER" ? -6 : -3;
    let revived = false;
    if (!toBool_(t.active) && after > threshold && !t.notes) { t.active = true; revived = true; }
    changed = true;
    audit.push({ aksi: "HP_DIKEMBALIKAN", nama: name, sebelum: "HP " + before, sesudah: "HP " + after,
      detail: "Alpa otomatis dibatalkan karena laporan asli masuk" + (revived ? " (tim dihidupkan kembali)" : "") });
  });
  if (!changed) return;
  const rows = [["type", "name1", "name2", "hp", "active", "notes", "adj1", "adj2"]];
  teams.forEach(p => {
    if (p.type) rows.push([p.type, p.name1, p.name2, p.hp, String(p.active), p.notes || "", Number(p.adj1) || 0, Number(p.adj2) || 0]);
  });
  writeSheetRows_(sheet, rows, 8);
}

/**
 * PERBAIKAN DATA LAMA (jalankan SEKALI manual dari editor Apps Script).
 * Mencari tanggal+nama yang punya laporan asli SEKALIGUS alpa otomatis (akibat bug lama),
 * menghapus baris alpa-nya dan mengembalikan 1 HP per baris yang dihapus.
 */
function perbaikiLaporanGanda() {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    const ss = getSpreadsheetRobust();
    const sheet = getOrCreateLaporanSheet_(ss);
    const rows = readLaporanRows_(sheet);
    const isAutoRow = r => String(r[3]) === "Tidak Laporan" && String(r[4]) === "Tidak Insight" && String(r[5]) === "22:00 WIB";
    const real = {};
    rows.forEach(r => { if (!isAutoRow(r) && String(r[3]) === "Laporan") real[r[1] + "|" + r[2]] = true; });
    const keep = [], removed = [];
    rows.forEach(r => { (isAutoRow(r) && real[r[1] + "|" + r[2]] ? removed : keep).push(r); });
    if (!removed.length) return "Tidak ada data ganda.";
    keep.sort((a, b) => Number(b[0]) - Number(a[0]));
    sheet.getRange(1, 1, Math.max(sheet.getMaxRows(), keep.length + 1), LAPORAN_HEAD.length).setNumberFormat("@");
    writeSheetRows_(sheet, [LAPORAN_HEAD].concat(keep), LAPORAN_HEAD.length);
    const audit = removed.map(r => ({ aksi: "PERBAIKAN_GANDA", id: r[0], tanggal: r[1], nama: r[2], sebelum: "Tidak Laporan", sesudah: "Laporan", detail: "Alpa otomatis dihapus karena sudah ada laporan asli", data: JSON.stringify(r) }));
    refundHp_(removed.map(r => r[2]), audit);
    appendAudit_(audit, { clientId: "PERBAIKAN-MANUAL" });
    bumpDataVersion_();
    return removed.length + " baris alpa ganda dihapus dan HP dikembalikan.";
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

/* ===================== JEJAK (AUDIT TRAIL) & WAKTU ===================== */

function wibNow_() {
  const d = new Date();
  const date = Utilities.formatDate(d, "Asia/Jakarta", "yyyy-MM-dd");
  const hms = Utilities.formatDate(d, "Asia/Jakarta", "HH:mm:ss");
  const p = hms.split(":").map(Number);
  return { date: date, minutes: p[0] * 60 + p[1], stamp: date + " " + hms };
}

// Alpa otomatis hanya sah untuk tanggal yang sudah lewat, atau hari ini setelah jam batas (jam SERVER, WIB)
function absenAllowed_(dateStr, now) {
  const d = String(dateStr);
  if (d < now.date) return true;
  if (d > now.date) return false;
  return now.minutes >= ABSEN_JAM_WIB * 60 + ABSEN_GRACE_MENIT;
}

function getAuditSheet_(ss) {
  let sh = ss.getSheetByName(AUDIT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(AUDIT_SHEET);
    sh.getRange(1, 1, 1, AUDIT_HEAD.length).setValues([AUDIT_HEAD]);
    try { sh.setFrozenRows(1); } catch (e) {}
  }
  return sh;
}

// Hanya menambah baris di bawah. Kegagalan mencatat jejak TIDAK boleh menggagalkan laporan.
function appendAudit_(entries, meta) {
  if (!entries || !entries.length) return;
  try {
    const ss = getSpreadsheetRobust();
    const sh = getAuditSheet_(ss);
    const stamp = wibNow_().stamp;
    const device = meta && meta.clientId ? String(meta.clientId) : "-";
    let skew = "";
    if (meta && meta.clientTimeMs) skew = Math.round((Number(meta.clientTimeMs) - Date.now()) / 1000);
    const out = entries.map(e => [
      stamp, e.aksi, e.id || "", e.tanggal || "", e.nama || "", e.sebelum || "", e.sesudah || "",
      String(e.detail || "").slice(0, 2000), device, skew, e.data ? String(e.data).slice(0, 40000) : ""
    ]);
    const start = Math.max(sh.getLastRow(), 1) + 1;
    const rng = sh.getRange(start, 1, out.length, AUDIT_HEAD.length);
    rng.setNumberFormat("@");
    rng.setValues(out);
  } catch (err) {
    Logger.log("Gagal menulis jejak: " + err);
  }
}

/**
 * Pulihkan laporan dari jejak (jalankan manual dari editor Apps Script):
 *   pulihkanLaporanDariJejak("1717000000000")   <- isi idLaporan dari sheet JejakLaporan
 * Mengembalikan laporan ke kondisi SEBELUM perubahan/penghapusan terakhir yang tercatat.
 */
function pulihkanLaporanDariJejak(idLaporan) {
  const lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    const ss = getSpreadsheetRobust();
    const sh = ss.getSheetByName(AUDIT_SHEET);
    if (!sh) throw new Error("Sheet " + AUDIT_SHEET + " belum ada");
    const data = sh.getDataRange().getValues();
    let before = null;
    for (let i = data.length - 1; i >= 1; i--) {
      if (String(data[i][2]) === String(idLaporan) && data[i][10]) { before = JSON.parse(data[i][10]); break; }
    }
    if (!before) throw new Error("Tidak ada rekaman 'dataSebelum' untuk id " + idLaporan);
    const log = {};
    LAPORAN_HEAD.forEach((h, i) => { log[h] = before[i]; });
    const current = readLaporanRows_(getOrCreateLaporanSheet_(ss));
    const exists = current.some(r => r[0] === String(idLaporan));
    const res = applyOpsCore_([{ type: exists ? "update" : "add", log: log }], { clientId: "PEMULIHAN-MANUAL" });
    appendAudit_([{ aksi: "PULIH", id: String(idLaporan), tanggal: log.date, nama: log.name, sesudah: log.status, detail: "Dipulihkan dari jejak" }], { clientId: "PEMULIHAN-MANUAL" });
    return res;
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

/* ===================== BACA DATABASE ===================== */

function getDatabaseCore_() {
  const ss = getSpreadsheetRobust();
  const db = {
    participants: [],
    laporan: [],
    partners: [],
    piketPj: [],
    securityPin: "123456",
    startDate: "2026-05-01",
    endDate: "2026-05-31",
    version: getDataVersion()
  };

  // Error TIDAK ditelan: biar klien tahu gagal, bukan menerima data kosong lalu menimpa database.

  // 1. Sheet "Peserta"
  let sheetPeserta = ss.getSheetByName("Peserta");
  if (!sheetPeserta) {
    sheetPeserta = ss.insertSheet("Peserta");
    sheetPeserta.appendRow(["Nama Peserta"]);
    const defaultNames = [
      "Fatih", "Devi", "Miah", "Ida", "Vina", "Septi", "Rii", "Wari", "Nurjanah", "Yola",
      "Umi", "Annisa", "Salma", "Rezki", "Azmi", "Bii", "Chairunnisa", "Mawar", "Suro", "Nuha",
      "Immaduddin", "Hikma", "Fadhilah", "Dino", "Emmy", "Icca", "Umy", "Eka", "Izzah", "Mimi",
      "Agung", "Dimas", "Jirfani", "Indra", "Dian", "Anita", "Sukarini", "Kartika", "Hasanah",
      "Amelia", "Putri", "Idha Sasongko", "Muslimah Annisa", "Fajriy", "Dindsan", "Aqilah", "Nur",
      "Melly", "Dika Septiamy"
    ];
    defaultNames.forEach(name => sheetPeserta.appendRow([name]));
  }
  const dataPeserta = sheetPeserta.getDataRange().getValues();
  for (let i = 1; i < dataPeserta.length; i++) {
    if (dataPeserta[i][0]) db.participants.push(dataPeserta[i][0]);
  }

  // 2. Sheet "Laporan"
  const sheetLaporan = getOrCreateLaporanSheet_(ss);
  const rowsLaporan = dedupeAutoLogs_(readLaporanRows_(sheetLaporan));
  rowsLaporan.forEach(r => {
    db.laporan.push({
      id: Number(r[0]),
      date: r[1],
      name: r[2],
      status: r[3],
      insight: r[4],
      time: r[5],
      insightText: r[6] ? String(r[6]) : "",
      bookTitle: r[7] ? String(r[7]) : "",
      pageRange: r[8] ? String(r[8]) : "",
      author: r[9] ? String(r[9]) : "",
      insightType: r[10] ? String(r[10]) : "",
      editCount: Number(r[11]) || 0
    });
  });
  db.laporan.sort((a, b) => b.id - a.id);

  // 3. Sheet "Partners"
  let sheetPartners = ss.getSheetByName("Partners");
  if (!sheetPartners) {
    sheetPartners = ss.insertSheet("Partners");
    sheetPartners.appendRow(["type", "name1", "name2", "hp", "active", "notes"]);
  }
  db.partners = readPartners_(sheetPartners);

  // 4. Sheet "Piket"
  let sheetPiket = ss.getSheetByName("Piket");
  if (!sheetPiket) {
    sheetPiket = ss.insertSheet("Piket");
    sheetPiket.appendRow(["id", "date", "day", "name"]);
  }
  const dataPiket = sheetPiket.getDataRange().getValues();
  const headersPiket = dataPiket[0] || [];
  const hasDateCol = headersPiket.indexOf("date") !== -1;

  for (let i = 1; i < dataPiket.length; i++) {
    if (dataPiket[i][0]) {
      let dateVal = "";
      let dayVal = "";
      let nameVal = "";
      if (hasDateCol) {
        dateVal = formatDateString(dataPiket[i][headersPiket.indexOf("date")]);
        dayVal = dataPiket[i][headersPiket.indexOf("day")];
        nameVal = dataPiket[i][headersPiket.indexOf("name")];
      } else {
        dayVal = dataPiket[i][1];
        nameVal = dataPiket[i][2];
      }
      db.piketPj.push({
        id: dataPiket[i][0],
        date: dateVal,
        day: dayVal,
        name: nameVal
      });
    }
  }

  // 5. Sheet "Pengaturan"
  let sheetPengaturan = ss.getSheetByName("Pengaturan");
  if (!sheetPengaturan) {
    sheetPengaturan = ss.insertSheet("Pengaturan");
    sheetPengaturan.appendRow(["Kunci", "Nilai"]);
    sheetPengaturan.appendRow(["securityPin", "123456"]);
    sheetPengaturan.appendRow(["startDate", "2026-05-01"]);
    sheetPengaturan.appendRow(["endDate", "2026-05-31"]);
  }
  const dataPengaturan = sheetPengaturan.getDataRange().getValues();
  for (let i = 1; i < dataPengaturan.length; i++) {
    if (dataPengaturan[i][0] === "securityPin") db.securityPin = String(dataPengaturan[i][1]);
    if (dataPengaturan[i][0] === "startDate") db.startDate = formatDateString(dataPengaturan[i][1]);
    if (dataPengaturan[i][0] === "endDate") db.endDate = formatDateString(dataPengaturan[i][1]);
  }

  return db;
}

/* ===================== SIMPAN DATABASE ===================== */

function saveStateCore_(state) {
  const ss = getSpreadsheetRobust();

  // 1. Peserta
  const sheetPeserta = ss.getSheetByName("Peserta") || ss.insertSheet("Peserta");
  const rowsPeserta = [["Nama Peserta"]];
  state.participants.forEach(name => { if (name) rowsPeserta.push([name]); });
  writeSheetRows_(sheetPeserta, rowsPeserta, 1);

  // 2. Laporan: dilewati bila klien memakai sinkronisasi operasi (skipLaporan)
  if (!state.skipLaporan) {
    // PENGAMAN: jalur simpan penuh (klien lama / halaman basi) TIDAK BOLEH menghapus atau menimpa laporan.
    // Hanya laporan yang belum ada di server yang ditambahkan. Hapus/ubah hanya lewat operasi (ops).
    const sheetLaporan = getOrCreateLaporanSheet_(ss);
    const existing = readLaporanRows_(sheetLaporan);
    const existingIds = {};
    existing.forEach(r => { existingIds[r[0]] = true; });
    const additions = state.laporan.filter(l => l && l.id !== undefined && l.id !== null && l.id !== "").map(laporanToRow_)
      .filter(r => !existingIds[r[0]]);
    if (additions.length) {
      try { snapshotLaporan_(existing, "sebelum simpan penuh (klien lama)"); } catch (e) {}
      const rowsLaporan = dedupeAutoLogs_(existing.concat(additions));
      rowsLaporan.sort((a, b) => Number(b[0]) - Number(a[0]));
      sheetLaporan.getRange(1, 1, Math.max(sheetLaporan.getMaxRows(), rowsLaporan.length + 1), LAPORAN_HEAD.length).setNumberFormat("@");
      writeSheetRows_(sheetLaporan, [LAPORAN_HEAD].concat(rowsLaporan), LAPORAN_HEAD.length);
      try { appendBackupRows_(additions.map(r => ["ADD", r])); } catch (e) {}
    }
  }

  // 3. Partners (HP): gabung 3 arah berbasis selisih, idempoten via saveId
  const sheetPartners = ss.getSheetByName("Partners") || ss.insertSheet("Partners");
  const cache = CacheService.getScriptCache();
  const alreadyDone = state.saveId && cache.get("save_" + state.saveId);
  const currentTeams = readPartners_(sheetPartners);
  let finalTeams = currentTeams;

  if (!alreadyDone) {
    if (Array.isArray(state.partnersBase)) {
      finalTeams = mergePartners_(currentTeams, state.partnersBase, state.partners);
    } else if (state.partnersBase === undefined) {
      finalTeams = state.partners;                       // klien lama: perilaku lama (timpa)
    } else {
      // partnersBase null = klien tidak pernah membaca server (mode lokal): jangan timpa
      finalTeams = currentTeams.length ? currentTeams : state.partners;
    }
    const rowsPartners = [["type", "name1", "name2", "hp", "active", "notes", "adj1", "adj2"]];
    finalTeams.forEach(partner => {
      if (partner.type) {
        rowsPartners.push([partner.type, partner.name1, partner.name2, partner.hp, String(partner.active), partner.notes || "",
          Number(partner.adj1) || 0, Number(partner.adj2) || 0]);
      }
    });
    writeSheetRows_(sheetPartners, rowsPartners, 8);
    if (state.saveId) cache.put("save_" + state.saveId, "1", 21600);

    // Jejak perubahan HP / status tim
    try {
      const auditHp = [];
      const curMap = {};
      currentTeams.forEach(t => { curMap[teamKey_(t)] = t; });
      const finMap = {};
      finalTeams.forEach(t => {
        finMap[teamKey_(t)] = t;
        const c = curMap[teamKey_(t)];
        const label = t.name1 + (t.name2 && t.name2 !== "-" ? " & " + t.name2 : "");
        if (!c) {
          auditHp.push({ aksi: "TIM_BARU", nama: label, sesudah: "HP " + t.hp, detail: t.type });
        } else if (Number(c.hp) !== Number(t.hp) || toBool_(c.active) !== toBool_(t.active) ||
                   (Number(c.adj1) || 0) !== (Number(t.adj1) || 0) || (Number(c.adj2) || 0) !== (Number(t.adj2) || 0)) {
          const adjNote = ((Number(c.adj1) || 0) !== (Number(t.adj1) || 0) ? " | HP pribadi " + t.name1 + ": penyesuaian " + (Number(c.adj1) || 0) + "->" + (Number(t.adj1) || 0) : "") +
                          ((Number(c.adj2) || 0) !== (Number(t.adj2) || 0) ? " | HP pribadi " + t.name2 + ": penyesuaian " + (Number(c.adj2) || 0) + "->" + (Number(t.adj2) || 0) : "");
          auditHp.push({
            aksi: "HP_UBAH", nama: label, sebelum: "HP " + c.hp + (toBool_(c.active) ? "" : " (gugur)"),
            sesudah: "HP " + t.hp + (toBool_(t.active) ? "" : " (gugur)"), detail: (t.notes || "") + adjNote
          });
        }
      });
      currentTeams.forEach(c => {
        if (!finMap[teamKey_(c)]) auditHp.push({ aksi: "TIM_DIHAPUS", nama: c.name1 + (c.name2 && c.name2 !== "-" ? " & " + c.name2 : ""), sebelum: "HP " + c.hp });
      });
      appendAudit_(auditHp, { clientId: state.clientId });
    } catch (e) { Logger.log("Jejak HP gagal: " + e); }
  }

  // 4. Piket
  const sheetPiket = ss.getSheetByName("Piket") || ss.insertSheet("Piket");
  const rowsPiket = [["id", "date", "day", "name"]];
  state.piketPj.forEach(piket => {
    if (piket.id) {
      rowsPiket.push([piket.id, piket.date || "", piket.day || "", piket.name]);
    }
  });
  writeSheetRows_(sheetPiket, rowsPiket, 4);

  // 5. Pengaturan
  const sheetPengaturan = ss.getSheetByName("Pengaturan") || ss.insertSheet("Pengaturan");
  writeSheetRows_(sheetPengaturan, [
    ["Kunci", "Nilai"],
    ["securityPin", state.securityPin],
    ["startDate", state.startDate],
    ["endDate", state.endDate]
  ], 2);

  // 6. Gugur
  const sheetGugur = ss.getSheetByName("Gugur") || ss.insertSheet("Gugur");
  const rowsGugur = [["Nama Peserta Gugur", "Status", "Keterangan"]];

  finalTeams.forEach(team => {
    let isInactive;
    if (team.active === false || team.active === "false" || team.active === "FALSE") {
      isInactive = true;
    } else if (team.active === true || team.active === "true" || team.active === "TRUE") {
      isInactive = false;
    } else {
      isInactive = !team.active;
    }

    if (isInactive) {
      if (team.name1 && team.name1 !== "-") {
        let reason = "HP (Health Point) Habis / Tereliminasi Otomatis dari batch";
        if (team.notes) {
          reason = team.notes;
        } else if (team.hp === 0) {
          reason = "Mengundurkan Diri (Resign)";
        }
        rowsGugur.push([team.name1, "Gugur", reason]);
      }
      if (team.name2 && team.name2 !== "-") {
        let reason = "HP (Health Point) Habis / Tereliminasi Otomatis dari batch";
        if (team.notes) reason = team.notes;
        rowsGugur.push([team.name2, "Gugur", reason]);
      }
    }
  });

  if (rowsGugur.length === 1) rowsGugur.push(["Belum ada peserta gugur", "-", "-"]);
  writeSheetRows_(sheetGugur, rowsGugur, 3);

  bumpDataVersion_();
  return true;
}


/**
 * JALANKAN SEKALI jika script berdiri sendiri (bukan dibuat dari dalam Google Sheets).
 * Ganti ID_SPREADSHEET_ANDA dengan ID di URL Google Sheets (bagian antara /d/ dan /edit).
 */
function setSpreadsheetId() {
  const id = "ID_SPREADSHEET_ANDA";
  SpreadsheetApp.openById(id); // uji akses
  PropertiesService.getScriptProperties().setProperty("SPREADSHEET_ID", id);
  return "SPREADSHEET_ID tersimpan";
}

/** Uji baca database dari editor Apps Script (Run > ujiBacaDatabase, lalu lihat Execution log). */
function ujiBacaDatabase() {
  const db = getDatabase();
  Logger.log("OK. Peserta " + db.participants.length + ", laporan " + db.laporan.length + ", tim " + db.partners.length + ", piket " + db.piketPj.length);
  return "OK";
}
