/**
 * PII guard (dijalankan SETELAH `npm run build`, di CI dan di dalam stage build Docker):
 * data pribadi owner TIDAK BOLEH terbit ke bundel klien (.next/static/).
 *
 * Latar (G-22): ADR 2026-08-24 memutuskan alamat email owner tidak pernah terbit ke klien.
 * Pengukuran qa-reviewer memang menunjukkan 0 berkas — tapi ALASANNYA rapuh:
 * `components/site-nav.tsx` ber-"use client" dan mengimpor `{ produk, site }`, jadi
 * `content/site.ts` SUDAH menyeberang ke graf klien di semua rute. Yang menahan email
 * hanyalah dead-code elimination properti milik bundler, karena kebetulan tak satu pun modul
 * klien membaca `site.email`. Satu baris `site.email` di client component mana pun membuka
 * lagi kebocoran itu tanpa satu pun uji yang menangkapnya. Skrip ini yang menangkapnya.
 *
 * ATURAN KERAS: nilai yang dijaga DIBACA DARI content/site.ts saat skrip ini berjalan —
 * tidak pernah ditulis literal di sini, dan tidak pernah dicetak ke log. Repo ini publik dan
 * log CI ikut publik; guard yang membocorkan justru apa yang dijaganya adalah guard yang gagal.
 *
 * Fail-closed. GAGAL bila: direktori target tidak ada / kosong / tak ada byte terbaca,
 * nilai yang dijaga tidak bisa dibaca dari content/site.ts, ATAU kontrol positif tidak
 * ketemu. Kontrol positif itu penting: tanpa bukti bahwa pemindaian benar-benar menjangkau
 * isi berkas, "tidak ada temuan" bisa berarti bundel bersih ATAU pemindaiannya rusak — dan
 * keduanya terlihat sama persis dari luar.
 *
 * Pakai:
 *   node scripts/check-pii.mjs                      # default: .next/static + content/site.ts
 *   node scripts/check-pii.mjs <dir> [site.ts]      # target eksplisit (uji fixture)
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const DIR_TARGET = argv[0] ?? ".next/static";
const SITE_TS = argv[1] ?? "content/site.ts";

/**
 * Yang dijaga dan yang dipakai sebagai kontrol positif.
 * - `varian` menghasilkan bentuk-bentuk lain dari nilai yang sama yang masih realistis muncul
 *   di bundel: tersandi-URL (nilai bisa ikut masuk lewat pola `waLink()` yang memanggil
 *   encodeURIComponent), dan untuk lokasi juga segmen pertamanya ("kota" saja) karena
 *   nilai penuhnya jarang dipakai utuh di UI.
 * - `label` sengaja deskriptif tanpa isi: hanya label inilah yang boleh muncul di log.
 */
const DIJAGA = [
  { key: "email", label: "site.email", varian: (v) => [[v, "apa adanya"], [encodeURIComponent(v), "tersandi-URL"]] },
  {
    key: "location",
    label: "site.location",
    varian: (v) => [
      [v, "apa adanya"],
      [v.split(",")[0].trim(), "segmen pertama"],
      [encodeURIComponent(v), "tersandi-URL"],
    ],
  },
];

/**
 * Kontrol positif: nilai yang MEMANG sah dan pasti tampil di klien (tombol WhatsApp ada di
 * layout, jadi nomornya ada di setiap rute). Kalau ini tidak ketemu, yang rusak adalah
 * pemindaiannya — bukan bukti bahwa bundelnya bersih.
 */
const KONTROL_POSITIF = { key: "whatsappNumber", label: "site.whatsappNumber" };

const WAJIB = [...DIJAGA.map((d) => d.key), KONTROL_POSITIF.key];

const errors = [];

/* ---------------------------------------------------------------------------------------
 * 1. Baca nilai yang dijaga dari content/site.ts TANPA dependensi baru.
 *
 * Jalur utama: ekstraksi literal string dari TEKS SUMBER. Deterministik, jalan di Node versi
 * apa pun, tidak menjalankan kode aplikasi, dan tidak mengeluarkan derau ke log CI.
 * KERAPUHANNYA JELAS DAN DISEBUT DI SINI: ia hanya paham nilai yang ditulis sebagai literal
 * string langsung di dalam blok `export const site = { ... }`. Begitu sebuah nilai dirakit
 * dari variabel/fungsi/env, ekstraksi ini kehilangan jejak.
 *
 * Yang membuat kerapuhan itu tidak berbahaya: hasil ekstraksi DIVALIDASI bentuknya (email
 * harus berbentuk email, nomor WA harus digit) dan bila validasinya jatuh, skrip pindah ke
 * jalur kedua — `import()` langsung ke berkas .ts, mengandalkan type stripping bawaan Node
 * (tanpa flag sejak Node 22.18). Jalur kedua otoritatif (nilai runtime yang sama persis
 * dengan yang dipakai aplikasi) tetapi bergantung versi Node dan mencetak peringatan
 * MODULE_TYPELESS_PACKAGE_JSON yang tidak bisa dibungkam dari dalam proses, jadi ia bukan
 * jalur utama. Bila KEDUANYA gagal → exit non-zero. Tidak ada jalan lolos tanpa nilai.
 *
 * Pilihan sadar: TIDAK memakai TypeScript compiler / parser apa pun, karena batasan proyek
 * adalah nol dependensi baru dan `tsc` tidak bisa dipanggil untuk "evaluasi nilai" tanpa
 * membangun berkas sementara.
 * ------------------------------------------------------------------------------------ */

/** Invariant bentuk per nilai. Tidak ada nilai yang dicetak — hanya nama key-nya. */
const BENTUK_SAH = {
  email: (v) => /^[^@\s"']+@[^@\s"']+\.[^@\s"']{2,}$/.test(v),
  location: (v) => v.trim().length >= 4,
  whatsappNumber: (v) => /^\d{8,20}$/.test(v),
};

function bacaViaTeks(path) {
  const src = readFileSync(path, "utf8");
  const blok = /export\s+const\s+site\s*=\s*\{([\s\S]*?)\n\}/.exec(src);
  if (!blok) throw new Error("blok `export const site = { ... }` tidak ditemukan di teks sumber");
  const hasil = {};
  for (const key of WAJIB) {
    // key harus berada di awal properti (didahului awal blok, koma, atau baris baru),
    // supaya `email:` milik objek lain tidak ikut tertangkap.
    const m = new RegExp(`(^|[\\s,{])${key}\\s*:\\s*(["'\`])([^"'\`]*)\\2`).exec(blok[1]);
    if (m) hasil[key] = m[3];
  }
  return hasil;
}

async function bacaViaRuntime(path) {
  const mod = await import(pathToFileURL(resolve(path)).href);
  if (!mod?.site || typeof mod.site !== "object") throw new Error('modul tidak mengekspor objek "site"');
  return mod.site;
}

/** Daftar key yang bermasalah, dengan alasan yang aman dicetak (tanpa isi nilainya). */
function masalahNilai(obj) {
  return WAJIB.flatMap((key) => {
    const v = obj?.[key];
    if (typeof v !== "string") return [`site.${key} tidak terbaca sebagai string (tipe: ${typeof v})`];
    if (!BENTUK_SAH[key](v)) return [`site.${key} terbaca tapi bentuknya tidak masuk akal (panjang ${v.length})`];
    return [];
  });
}

if (!existsSync(SITE_TS)) {
  console.error(
    `pii GAGAL: ${SITE_TS} tidak ada — nilai yang dijaga tidak bisa dibaca, jadi guard tidak ` +
      `membuktikan apa pun. Jalankan dari root repo.`
  );
  process.exit(1);
}

let site = null;
let sumberNilai = "";
const jejakBaca = [];
for (const jalur of [
  { nama: "ekstraksi teks sumber", baca: () => bacaViaTeks(SITE_TS) },
  { nama: "import runtime (type stripping Node)", baca: () => bacaViaRuntime(SITE_TS) },
]) {
  let nilai;
  try {
    nilai = await jalur.baca();
  } catch (err) {
    jejakBaca.push(`${jalur.nama}: ${err.code ?? "Error"} — ${err.message.split("\n")[0]}`);
    continue;
  }
  const masalah = masalahNilai(nilai);
  if (masalah.length) {
    jejakBaca.push(`${jalur.nama}: ${masalah.join("; ")}`);
    continue;
  }
  site = nilai;
  sumberNilai = jalur.nama;
  break;
}

if (!site) {
  console.error(
    `pii GAGAL: nilai yang dijaga tidak bisa dibaca dari ${SITE_TS}. Dua jalur dicoba:\n` +
      jejakBaca.map((j) => `  - ${j}`).join("\n") +
      `\nGuard menolak lolos tanpa tahu apa yang harus dicari.`
  );
  process.exit(1);
}
if (jejakBaca.length) {
  console.log(`pii: catatan — jalur baca yang dilewati: ${jejakBaca.join(" | ")}`);
}

/* ---------------------------------------------------------------------------------------
 * 2. Susun daftar jarum. Nilai tidak pernah keluar dari proses ini — hanya labelnya.
 * ------------------------------------------------------------------------------------ */
const jarum = [];
const terlihat = new Set();
for (const { key, label, varian } of DIJAGA) {
  for (const [nilai, bentuk] of varian(site[key])) {
    if (typeof nilai !== "string" || nilai.length < 4) continue; // terlalu pendek = magnet false positive
    if (terlihat.has(nilai)) continue;
    terlihat.add(nilai);
    jarum.push({ label, bentuk, buf: Buffer.from(nilai, "utf8") });
  }
}
if (jarum.length === 0) {
  console.error(
    `pii GAGAL: 0 nilai yang bisa dicari terbentuk dari ${DIJAGA.length} entri DIJAGA — memindai tanpa ` +
      `jarum selalu "bersih". Periksa DIJAGA di scripts/check-pii.mjs.`
  );
  process.exit(1);
}
const kontrolBuf = Buffer.from(site[KONTROL_POSITIF.key], "utf8");

/* ---------------------------------------------------------------------------------------
 * 3. Pindai .next/static/ per byte (bukan per baris): berkas bundel diminifikasi jadi satu
 *    baris raksasa, dan .woff2 bukan teks sama sekali.
 * ------------------------------------------------------------------------------------ */
function daftarBerkas(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...daftarBerkas(p));
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

function hitungKemunculan(buf, jarumBuf) {
  let n = 0;
  let i = buf.indexOf(jarumBuf, 0);
  while (i !== -1) {
    n += 1;
    i = buf.indexOf(jarumBuf, i + 1);
  }
  return n;
}

if (!existsSync(DIR_TARGET)) {
  console.error(
    `pii GAGAL: direktori ${DIR_TARGET} tidak ada — tidak ada bundel klien untuk diperiksa. ` +
      `Jalankan \`npm run build\` lebih dulu. Guard menolak lolos tanpa bukti.`
  );
  process.exit(1);
}
if (!statSync(DIR_TARGET).isDirectory()) {
  console.error(`pii GAGAL: ${DIR_TARGET} ada tetapi bukan direktori. Guard menolak lolos tanpa bukti.`);
  process.exit(1);
}

const berkas = daftarBerkas(DIR_TARGET);
if (berkas.length === 0) {
  console.error(
    `pii GAGAL: ${DIR_TARGET} kosong — 0 berkas. "Tidak ada temuan" di direktori kosong bukan bukti ` +
      `kebersihan. Bangun ulang, lalu ulangi.`
  );
  process.exit(1);
}

let totalByte = 0;
let berkasKontrol = 0;
const temuan = [];

for (const path of berkas) {
  let buf;
  try {
    buf = readFileSync(path);
  } catch (err) {
    errors.push(`berkas ${path} tidak terbaca: ${err.message} — pemindaian tidak lengkap.`);
    continue;
  }
  totalByte += buf.length;
  if (buf.indexOf(kontrolBuf) !== -1) berkasKontrol += 1;

  for (const j of jarum) {
    const n = hitungKemunculan(buf, j.buf);
    if (n > 0) {
      // pemisah path dinormalkan supaya pesan sama di Windows dan runner Linux
      const rel = (relative(DIR_TARGET, path) || path).split(sep).join("/");
      temuan.push({ path: rel, label: j.label, bentuk: j.bentuk, n });
    }
  }
}

if (totalByte === 0) {
  errors.push(
    `${berkas.length} berkas ditemukan di ${DIR_TARGET} tetapi total 0 byte terbaca — tidak ada isi ` +
      `yang benar-benar dipindai.`
  );
}

if (berkasKontrol === 0) {
  errors.push(
    `KONTROL POSITIF GAGAL: ${KONTROL_POSITIF.label} (nilai yang memang SAH tampil di klien lewat tombol ` +
      `WhatsApp di layout) tidak ditemukan di satu pun dari ${berkas.length} berkas ${DIR_TARGET}. ` +
      `Artinya pemindaian ini tidak menjangkau isi bundel — hasil "bersih" dari guard tidak bisa dipercaya. ` +
      `Periksa apakah bundel diminifikasi/dikompresi dengan cara baru, atau tombol WA sudah tidak dirender ` +
      `di klien (kalau begitu, ganti kontrol positifnya ke nilai lain yang pasti ada — jangan hapus kontrolnya).`
  );
}

for (const t of temuan) {
  errors.push(
    `data pribadi owner terbit ke bundel klien.\n` +
      `    nilai    : ${t.label} (bentuk: ${t.bentuk}) — isinya sengaja TIDAK dicetak; lihat content/site.ts\n` +
      `    berkas   : ${DIR_TARGET}/${t.path}\n` +
      `    jumlah   : ${t.n} kemunculan`
  );
}

if (errors.length) {
  console.error(`pii GAGAL:\n- ${errors.join("\n- ")}`);
  if (temuan.length) {
    console.error(
      `\nPenyebab paling umum: sebuah client component ("use client") membaca properti itu dari ` +
        `content/site.ts. content/site.ts memang sudah ikut ke graf klien lewat components/site-nav.tsx, ` +
        `jadi yang menahan nilainya selama ini hanya dead-code elimination properti. Pindahkan pemakaiannya ` +
        `ke server component, atau oper hasilnya sebagai prop yang sudah jadi (pola yang dipakai form kontak: ` +
        `tombol WA dirender di server lalu dioper sebagai ReactNode). ADR 2026-08-24.`
    );
  }
  process.exit(1);
}

console.log(
  `pii: OK — ${berkas.length} berkas / ${totalByte} byte di ${DIR_TARGET} dipindai untuk ${jarum.length} ` +
    `bentuk nilai (${DIJAGA.map((d) => d.label).join(", ")}), nol temuan. ` +
    `Kontrol positif ${KONTROL_POSITIF.label} ketemu di ${berkasKontrol} berkas. ` +
    `Sumber nilai: ${sumberNilai}.`
);
