#!/usr/bin/env node
// Pelari fungsi belakang (docs/fungsi-belakang.md, tahap 1).
//
// Memuat tiap berkas di folder fungsi/ sebagai satu fungsi bergaya web:
//   export default async function (permintaan) { return new Response("ok") }
// lalu menjawab https://<alamat>/fungsi/<nama> dengan memanggilnya. Tanpa pustaka luar.
//
//   node pelari.mjs                  melayani di PORT (bawaan 8080), semua antarmuka
//   node pelari.mjs panggil <nama>   memanggil satu fungsi sekali (untuk jadwal), lalu keluar
//
// Pelari bukan pagar keamanan: kode fungsi berjalan di proses yang sama dan bisa membaca semua
// variabel lingkungan wadah ini. Pagarnya adalah wadah per aplikasi di klaster penyewa. Karena
// itu jangan pernah menaruh rahasia milik Rils di lingkungan pelari.

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

const angka = (nama, bawaan) => {
  const n = Number(process.env[nama]);
  return Number.isFinite(n) && n > 0 ? n : bawaan;
};
let DIR = resolve(process.env.RILS_FUNGSI_DIR || "fungsi");
const BATAS_WAKTU_MD = angka("RILS_FUNGSI_BATAS_DETIK", 30) * 1000;
const BATAS_KIRIMAN = angka("RILS_FUNGSI_BATAS_KIRIMAN", 6 * 1024 * 1024);
const MAKS_FUNGSI = 20;
const POLA_NAMA = /^[a-z0-9][a-z0-9-]{0,39}$/;
const POLA_BERKAS = /^([a-z0-9][a-z0-9-]{0,39})\.(js|mjs|ts)$/;

// --- Catatan -----------------------------------------------------------------------
// Satu baris JSON per kejadian, supaya panel bisa memilahnya per fungsi. Keluaran console
// dari dalam fungsi ikut dicatat dengan nama fungsinya.
const sedang = new AsyncLocalStorage();
const tulis = process.stdout.write.bind(process.stdout);
function catat(jenis, isi) {
  tulis(JSON.stringify({ w: new Date().toISOString(), jenis, fungsi: sedang.getStore()?.nama ?? null, ...isi }) + "\n");
}
const teksDari = (a) =>
  a
    .map((x) => (typeof x === "string" ? x : x instanceof Error ? (x.stack ?? x.message) : (() => { try { return JSON.stringify(x); } catch { return String(x); } })()))
    .join(" ")
    .slice(0, 4000);
for (const [cara, tingkat] of [["log", "info"], ["info", "info"], ["debug", "info"], ["warn", "peringatan"], ["error", "galat"]]) {
  console[cara] = (...a) => catat("keluaran", { tingkat, teks: teksDari(a) });
}
process.on("unhandledRejection", (g) => catat("keluaran", { tingkat: "galat", teks: "Janji ditolak tanpa penangan: " + teksDari([g]) }));
process.on("uncaughtException", (g) => catat("keluaran", { tingkat: "galat", teks: "Galat tak tertangkap: " + teksDari([g]) }));

// --- Mengambil kode dari panel ---------------------------------------------------------
// Aplikasi biasa tidak punya repo. Kode fungsinya diambil sekali saat mulai dari alamat di
// RILS_FUNGSI_BUNDEL dengan kunci RILS_FUNGSI_KUNCI (kunci itu hanya bisa mengambil kode
// aplikasi ini sendiri), lalu ditulis ke folder sementara. Jawabannya JSON
// {versi, berkas: [{nama, isi}]}. Versi baru dipasang dengan memulai ulang wadah.
const BUNDEL_MAKS = 4 * 1024 * 1024;
async function ambilBundel() {
  const alamat = process.env.RILS_FUNGSI_BUNDEL;
  const kunci = process.env.RILS_FUNGSI_KUNCI;
  if (!alamat) return;
  // http hanya untuk uji di mesin sendiri.
  if (!/^(https:\/\/|http:\/\/127\.0\.0\.1:)/.test(alamat) || !kunci) return catat("pelari", { teks: "Alamat atau kunci bundel tidak sah. Tidak ada fungsi yang dimuat." });
  const tujuan = mkdtempSync(join(tmpdir(), "fungsi-"));
  DIR = tujuan; // apa pun hasilnya, folder bawaan di image tidak dipakai
  for (let coba = 1; coba <= 6; coba++) {
    try {
      const j = await fetch(alamat, { headers: { authorization: `Bearer ${kunci}` }, signal: AbortSignal.timeout(15_000), redirect: "error" });
      if (!j.ok) throw new Error(`jawaban ${j.status}`);
      const teks = await j.text();
      if (teks.length > BUNDEL_MAKS) throw new Error("bundel terlalu besar");
      const isi = JSON.parse(teks);
      let n = 0;
      for (const b of Array.isArray(isi.berkas) ? isi.berkas : []) {
        if (typeof b?.nama !== "string" || typeof b?.isi !== "string" || !POLA_BERKAS.test(b.nama)) continue;
        writeFileSync(join(tujuan, b.nama), b.isi);
        n++;
      }
      return catat("pelari", { teks: `Bundel versi ${String(isi.versi ?? "?").slice(0, 40)} diambil: ${n} berkas.` });
    } catch (g) {
      catat("pelari", { teks: `Bundel belum terambil (percobaan ${coba}): ${teksDari([g]).slice(0, 200)}` });
      await new Promise((ok) => setTimeout(ok, coba * 2000));
    }
  }
}

// --- Hitungan panggilan ----------------------------------------------------------------
// Jumlah panggilan dan yang gagal (status 500 ke atas) per fungsi dikirim ke panel tiap menit,
// saat berhenti, dan sesudah satu panggilan jadwal, dengan kunci yang sama dengan bundel.
// Laporan pertama dikirim walau kosong, supaya panel tahu hitungannya sudah mulai.
const ambil = globalThis.fetch; // disimpan sebelum kode fungsi dimuat
const JEDA_HITUNG_MD = angka("RILS_FUNGSI_HITUNG_DETIK", 60) * 1000;
const hitungan = new Map();
let sudahLapor = false;
let sedangLapor = null;
function hitung(nama, n, gagal) {
  const h = hitungan.get(nama) ?? { panggilan: 0, gagal: 0 };
  hitungan.set(nama, { panggilan: h.panggilan + n, gagal: h.gagal + gagal });
}
async function kirimHitungan(batasMd) {
  const alamat = process.env.RILS_FUNGSI_BUNDEL ?? "";
  const kunci = process.env.RILS_FUNGSI_KUNCI;
  if (!/^(https:\/\/|http:\/\/127\.0\.0\.1:).*\/bundel$/.test(alamat) || !kunci) return;
  if (sudahLapor && hitungan.size === 0) return;
  const isi = [...hitungan].map(([fungsi, h]) => ({ fungsi, ...h }));
  hitungan.clear();
  try {
    const j = await ambil(alamat.replace(/bundel$/, "hitungan"), {
      method: "POST",
      headers: { authorization: `Bearer ${kunci}`, "content-type": "application/json" },
      body: JSON.stringify({ hitungan: isi }),
      signal: AbortSignal.timeout(batasMd),
      redirect: "error",
    });
    await j.arrayBuffer().catch(() => {});
    if (!j.ok) throw new Error(`jawaban ${j.status}`);
    sudahLapor = true;
  } catch (g) {
    // Panel sedang dimulai ulang: dicoba lagi menit berikutnya. Yang kehabisan waktu tidak
    // diulang, karena mungkin sudah tercatat; lebih baik kurang daripada terhitung dua kali.
    if (g?.name !== "TimeoutError") for (const h of isi) hitung(h.fungsi, h.panggilan, h.gagal);
  }
}
/** Satu kiriman pada satu waktu; yang datang belakangan menunggu, lalu mengirim sisanya. */
async function laporHitungan(batasMd = 10_000) {
  while (sedangLapor) await sedangLapor;
  sedangLapor = kirimHitungan(batasMd).finally(() => (sedangLapor = null));
  await sedangLapor;
}

// --- Memuat fungsi ------------------------------------------------------------------
/** nama -> { panggil } atau { galat }. Fungsi yang gagal dimuat tidak menjatuhkan yang lain. */
async function muatSemua() {
  await ambilBundel();
  const hasil = new Map();
  let berkas = [];
  try {
    berkas = readdirSync(DIR).filter((b) => POLA_BERKAS.test(b)).sort();
  } catch {
    catat("pelari", { teks: "Folder fungsi tidak ada." });
  }
  for (const b of berkas.slice(0, MAKS_FUNGSI)) {
    const nama = POLA_BERKAS.exec(b)[1];
    if (hasil.has(nama)) continue; // bayar.js dan bayar.ts: yang pertama menurut abjad
    try {
      const modul = await import(pathToFileURL(join(DIR, b)).href);
      if (typeof modul.default !== "function") throw new Error("Berkas ini tidak punya `export default` berupa fungsi.");
      hasil.set(nama, { panggil: modul.default });
    } catch (g) {
      hasil.set(nama, { galat: true });
      sedang.run({ nama }, () => catat("muat", { berhasil: false, teks: teksDari([g]) }));
    }
  }
  if (berkas.length > MAKS_FUNGSI) catat("pelari", { teks: `Hanya ${MAKS_FUNGSI} fungsi pertama yang dimuat.` });
  return hasil;
}

const jawabTeks = (status, teks) => new Response(teks + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/** Memanggil satu fungsi dengan batas waktu. Selalu menghasilkan Response. */
async function jalankan(fungsi, nama, permintaan) {
  const f = fungsi.get(nama);
  if (!f) return jawabTeks(404, "Fungsi ini tidak ada.");
  if (f.galat) {
    hitung(nama, 1, 1);
    return jawabTeks(500, "Fungsi ini gagal dimuat. Lihat catatannya.");
  }
  const mulai = performance.now();
  return sedang.run({ nama }, async () => {
    let jam;
    let status = 500;
    try {
      const batas = new Promise((_, tolak) => {
        jam = setTimeout(() => tolak(Object.assign(new Error("lewat batas waktu"), { lewat: true })), BATAS_WAKTU_MD);
      });
      const jawab = await Promise.race([Promise.resolve().then(() => f.panggil(permintaan)), batas]);
      if (!(jawab instanceof Response)) throw new Error("Fungsi harus mengembalikan Response.");
      status = jawab.status;
      return jawab;
    } catch (g) {
      if (g?.lewat) {
        status = 504;
        return jawabTeks(504, "Fungsi ini terlalu lama menjawab.");
      }
      // Rincian galat hanya ke catatan, tidak ke pengunjung.
      catat("keluaran", { tingkat: "galat", teks: teksDari([g]) });
      return jawabTeks(500, "Fungsi ini mengalami galat.");
    } finally {
      clearTimeout(jam);
      hitung(nama, 1, status >= 500 ? 1 : 0);
      catat("panggilan", { status, md: Math.round(performance.now() - mulai), cara: permintaan.method });
    }
  });
}

// --- Jalur --------------------------------------------------------------------------
/** "/fungsi/bayar/apa?x=1" -> "bayar". Selain itu null. */
export function namaDariJalur(jalur) {
  const m = /^\/fungsi\/([^/?#]+)(?:[/?#]|$)/.exec(jalur);
  return m && POLA_NAMA.test(m[1]) ? m[1] : null;
}

async function bacaKiriman(req) {
  const potong = [];
  let n = 0;
  for await (const p of req) {
    n += p.length;
    if (n > BATAS_KIRIMAN) return null;
    potong.push(p);
  }
  return Buffer.concat(potong);
}

async function layani(fungsi, req, res) {
  const kirim = async (jawab) => {
    const kepala = {};
    jawab.headers.forEach((v, k) => {
      if (k !== "set-cookie") kepala[k] = v;
    });
    const kue = jawab.headers.getSetCookie?.() ?? [];
    if (kue.length) kepala["set-cookie"] = kue;
    res.writeHead(jawab.status, kepala);
    if (!jawab.body || req.method === "HEAD") return res.end();
    Readable.fromWeb(jawab.body).on("error", () => res.destroy()).pipe(res);
  };
  try {
    const jalur = req.url ?? "/";
    if (jalur === "/" || jalur === "/_sehat") return await kirim(jawabTeks(200, "ok"));
    const nama = namaDariJalur(jalur);
    if (!nama) return await kirim(jawabTeks(404, "Tidak ditemukan."));
    const adaIsi = req.method !== "GET" && req.method !== "HEAD";
    const isi = adaIsi ? await bacaKiriman(req) : undefined;
    if (isi === null) return await kirim(jawabTeks(413, "Kiriman terlalu besar."));
    // Alamat asli pengunjung datang dari kepala yang dipasang pintu di depan pelari.
    const asal = `${String(req.headers["x-forwarded-proto"] ?? "https").split(",")[0].trim()}://${String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost").split(",")[0].trim()}`;
    const kepala = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v != null && k !== "connection" && k !== "transfer-encoding") kepala.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    const permintaan = new Request(new URL(jalur, asal), { method: req.method, headers: kepala, body: adaIsi && isi.length ? isi : undefined });
    await kirim(await jalankan(fungsi, nama, permintaan));
  } catch (g) {
    catat("pelari", { teks: "Permintaan gagal dilayani: " + teksDari([g]) });
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("Galat.\n");
  }
}

export async function mulai({ port = angka("PORT", 8080), host = "0.0.0.0" } = {}) {
  const fungsi = await muatSemua();
  const server = createServer((req, res) => void layani(fungsi, req, res));
  server.requestTimeout = BATAS_WAKTU_MD + 5000;
  await new Promise((ok) => server.listen(port, host, ok));
  catat("pelari", { teks: `Siap di port ${server.address().port}.`, fungsi_dimuat: [...fungsi].filter(([, f]) => !f.galat).map(([n]) => n) });
  void laporHitungan();
  setInterval(() => void laporHitungan(), JEDA_HITUNG_MD).unref();
  return server;
}

// --- Mulai --------------------------------------------------------------------------
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === "panggil") {
    const nama = process.argv[3] ?? "";
    const fungsi = await muatSemua();
    const jawab = await jalankan(fungsi, POLA_NAMA.test(nama) ? nama : "", new Request(`https://jadwal.invalid/fungsi/${nama}`, { method: "POST", headers: { "x-rils-jadwal": "ya" } }));
    await jawab.arrayBuffer().catch(() => {});
    await laporHitungan(5000);
    process.exit(jawab.status < 400 ? 0 : 1);
  } else {
    await mulai();
    for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => void Promise.race([laporHitungan(3000), new Promise((ok) => setTimeout(ok, 4000))]).finally(() => process.exit(0)));
  }
}
