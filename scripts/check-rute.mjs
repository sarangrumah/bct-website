/**
 * Guard rute (dijalankan SETELAH `npm run build`, di CI):
 * artefak yang baru saja dibangun TIDAK BOLEH memuat href internal yang rutenya
 * tidak ikut terbangun. Tautan begitu membuang pengunjung ke 404 dan membuat
 * prefetch RSC Next menerbitkan `404 /x?_rsc=...` di konsol setiap halaman.
 *
 * Latar (G-23) — dua pintu masuk 404 yang lolos SELURUH gerbang otomatis yang ada:
 *   (a) `content/rute.ts` (W2-12) menyaring dengan rapi, tapi tidak ada yang
 *       mencegah komponen BARU menautkan rute mati secara literal. Komponen uji
 *       berisi `<a href="/studi-kasus">` dan `<Link href="/insight">` lolos
 *       `npm run lint`, `tsc --noEmit`, `npm run build`, dan check-governance —
 *       keempatnya exit 0 — lalu tautannya terbit ke HTML.
 *   (b) Jaring tipe W2-10(b) memaksa COPY ada, bukan RUTE. `app/page.tsx`
 *       merender `/produk/${item.slug}` langsung dari `content/site.ts` tanpa
 *       penyaring; produk keempat yang copy-nya LENGKAP tapi tanpa berkas rute
 *       tetap lolos lint/tsc/build dan beranda menerbitkan href yang 404.
 * Karena itu skrip ini memeriksa ARTEFAK HASIL BUILD, bukan sumbernya.
 *
 * SUMBER KEBENARAN RUTE = `.next/routes-manifest.json`, BUKAN `content/rute.ts`.
 * `content/rute.ts` adalah daftar NIAT; yang ingin dijaga di sini adalah KENYATAAN
 * build. Guard yang membandingkan niat dengan niat tidak menjaga apa pun — ia
 * justru akan meloloskan tepat kasus (b), di mana niatnya lengkap dan berkas
 * rutenya yang tidak ada.
 *
 * Kenapa routes-manifest, bukan dua kandidat lain:
 *   - `.next/prerender-manifest.json` hanya memuat rute yang BENAR-BENAR
 *     diprerender. Rute `force-dynamic`, ISR on-demand, dan seluruh Route
 *     Handler (`/api/lead`, `/icon`, `/sitemap.xml`, `/robots.txt` pada build
 *     tertentu) tidak ada di sana. Memakainya berarti menandai tautan yang sah
 *     sebagai menggantung — salah positif memerahkan CI untuk build yang benar.
 *   - Daftar berkas prerender (`.next/server/app/**.html`) punya lubang yang sama,
 *     PLUS mengharuskan skrip ini menebak sendiri pemetaan nama berkas → rute
 *     (`index.html` → `/`, `produk/odoo.html` → `/produk/odoo`, `_not-found.html`
 *     → `/_not-found`). Itu tebakan kedua yang bisa salah sendiri.
 *   - `routes-manifest.json` adalah TABEL ROUTING yang dipakai server Next sendiri
 *     (`next start` dan server standalone) untuk menjawab request. Kalau sebuah
 *     path tidak resolve di sana — dan tidak ada di `public/` dan tidak kena
 *     rewrite/redirect — request-nya memang 404. Ia juga membawa `basePath`,
 *     `caseSensitive`, `redirects`, `rewrites`, dan `dynamicRoutes[].regex`
 *     (regex buatan Next sendiri), sehingga rute dinamis dan catch-all tidak
 *     perlu dicocokkan ulang dengan aturan karangan sendiri.
 *
 * Fail-closed. GAGAL bila: direktori target tidak ada / bukan direktori / kosong /
 * 0 byte terbaca, routes-manifest hilang / tidak terbaca / JSON rusak / bentuknya
 * tak dikenali, TIDAK ADA href internal sama sekali, kontrol positif tidak ketemu,
 * atau kontrol negatif justru ikut "resolve". Guard yang lolos hanya karena tidak
 * menemukan apa pun lebih berbahaya daripada tidak ada guard.
 *
 * Pakai:
 *   node scripts/check-rute.mjs
 *   node scripts/check-rute.mjs <dirPrerender> [routesManifest] [dirPublic]
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const argv = process.argv.slice(2);
const DIR_PRERENDER = argv[0] ?? ".next/server/app";
const ROUTES_MANIFEST = argv[1] ?? ".next/routes-manifest.json";
const DIR_PUBLIC = argv[2] ?? "public";

/**
 * Yang dipindai:
 * - `.html`  : keluaran prerender yang benar-benar dikirim ke browser.
 * - `.rsc`   : muatan flight (termasuk `*.segments/*.segment.rsc`) — INI yang
 *              di-fetch prefetch `<Link>`, jadi justru di sinilah gejala
 *              `404 /insight?_rsc=` lahir. Isinya sama-sama merupakan hasil render,
 *              tapi memindainya membuat guard tidak bergantung pada satu format saja.
 * - `sitemap.xml.body` : ditangani terpisah (lihat PINDAI_SITEMAP di bawah).
 */
const EKSTENSI_TEKS = [".html", ".rsc"];

/**
 * `/sitemap.xml` dibangkitkan dari `RUTE_HIDUP` (content/rute.ts) — daftar NIAT.
 * Artinya ada pintu ketiga dengan keluarga bug yang sama: satu baris ditambahkan
 * ke RUTE_HIDUP tanpa berkas rutenya, dan sitemap mengundang crawler ke 404.
 * Isinya URL absolut, jadi yang diperiksa adalah `pathname`-nya — menurut definisi
 * sitemap, seluruh <loc> adalah milik situs ini sendiri.
 */
const PINDAI_SITEMAP = "sitemap.xml.body";

/**
 * Kontrol positif: href internal yang PASTI terbit (keduanya ada di nav dan di
 * footer setiap halaman). Kalau salah satu tidak ketemu, yang rusak adalah
 * PEMINDAIANNYA — bukan bukti bahwa situsnya bersih. "Tidak ada temuan" pada
 * pemindaian yang tidak menjangkau isi berkas terlihat sama persis dengan
 * "tidak ada temuan" pada situs yang benar-benar bersih.
 */
const KONTROL_POSITIF = ["/pricing", "/kontak"];

/**
 * Kontrol negatif: path yang MUSTAHIL menjadi rute. Kalau ini ikut dianggap
 * resolve, berarti penyelesai rutenya bilang "ada" untuk apa pun (regex dinamis
 * yang terlalu longgar, rewrite fallback catch-all, basePath salah baca) — dan
 * seluruh kelulusan guard ini tidak berarti apa-apa. Kontrol positif saja TIDAK
 * bisa menangkap kerusakan jenis itu, karena penyelesai yang selalu bilang "ada"
 * juga meluluskan kontrol positif.
 */
const KONTROL_NEGATIF = "/__kontrol-negatif-check-rute__/pasti-tidak-ada";

/** Href ke aset build milik framework. Di luar cakupan guard rute aplikasi. */
const PREFIX_ASET_BUILD = "/_next/";

/** Berapa berkas yang dicetak per href menggantung sebelum diringkas. */
const MAKS_BERKAS_DICETAK = 8;

const errors = [];

function gagalTotal(pesan) {
  console.error(
    `rute GAGAL: ${pesan}\n` +
      `Guard sengaja fail-closed: ia menolak lolos ketika tidak bisa membaca/mengenali artefak build. ` +
      `Perbaiki artefaknya (atau skripnya bila format Next berubah) — jangan lemahkan guard.`
  );
  process.exit(1);
}

/** Deskripsi bentuk nilai tanpa mencetak isinya (log CI itu publik). */
function bentuk(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value !== "object") return typeof value;
  return `object{${Object.keys(value).slice(0, 8).join(", ")}}`;
}

/** Pemisah path dinormalkan supaya pesan sama di Windows dan runner Linux. */
function rel(path) {
  return (relative(".", path) || path).split(sep).join("/");
}

/* =======================================================================================
 * 1. Baca tabel routing dari artefak build.
 * ==================================================================================== */

if (!existsSync(ROUTES_MANIFEST)) {
  gagalTotal(
    `${ROUTES_MANIFEST} tidak ada — daftar rute terbangun tidak bisa dibaca, jadi guard tidak ` +
      `bisa memutuskan href mana yang menggantung. Jalankan \`npm run build\` lebih dulu, dari root repo.`
  );
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(ROUTES_MANIFEST, "utf8"));
} catch (err) {
  gagalTotal(`${ROUTES_MANIFEST} tidak terbaca / bukan JSON valid: ${err.message}`);
}

if (!manifest || typeof manifest !== "object") {
  gagalTotal(`${ROUTES_MANIFEST} bukan objek: ${bentuk(manifest)}`);
}
if (!Array.isArray(manifest.staticRoutes) || manifest.staticRoutes.length === 0) {
  gagalTotal(
    `bentuk ${ROUTES_MANIFEST} tidak dikenali: field "staticRoutes" bukan array berisi ` +
      `(${bentuk(manifest.staticRoutes)}). Next kemungkinan mengubah format manifest — perbarui ` +
      `scripts/check-rute.mjs sebelum melanjutkan.`
  );
}
for (const kandidat of ["dynamicRoutes", "redirects"]) {
  if (manifest[kandidat] !== undefined && !Array.isArray(manifest[kandidat])) {
    gagalTotal(
      `bentuk ${ROUTES_MANIFEST} tidak dikenali: field "${kandidat}" ada tapi bukan array ` +
        `(${bentuk(manifest[kandidat])}).`
    );
  }
}

const basePath = typeof manifest.basePath === "string" ? manifest.basePath : "";
/**
 * `caseSensitive: false` (default Next) berarti `/Pricing` tetap sampai ke `/pricing`.
 * Membandingkan case-sensitive di situasi itu akan menandai tautan yang sah.
 */
const caseSensitive = manifest.caseSensitive === true;
const flagRegex = caseSensitive ? "" : "i";

function samakan(jalur) {
  return caseSensitive ? jalur : jalur.toLowerCase();
}

const ruteStatis = new Set();
for (const entri of manifest.staticRoutes) {
  if (!entri || typeof entri.page !== "string") {
    gagalTotal(
      `bentuk ${ROUTES_MANIFEST} tidak dikenali: entri staticRoutes tanpa "page" string → ${bentuk(entri)}`
    );
  }
  ruteStatis.add(samakan(entri.page));
}

function kompilasi(daftar, label) {
  const out = [];
  for (const entri of daftar ?? []) {
    if (!entri || typeof entri.regex !== "string") {
      gagalTotal(
        `bentuk ${ROUTES_MANIFEST} tidak dikenali: entri ${label} tanpa "regex" string → ${bentuk(entri)}`
      );
    }
    try {
      out.push({ re: new RegExp(entri.regex, flagRegex), asal: entri.page ?? entri.source ?? label });
    } catch (err) {
      gagalTotal(`regex ${label} dari ${ROUTES_MANIFEST} tidak bisa dikompilasi: ${err.message}`);
    }
  }
  return out;
}

const ruteDinamis = kompilasi(manifest.dynamicRoutes, "dynamicRoutes");

/**
 * Redirect `internal: true` SENGAJA DIBUANG. Satu-satunya isinya pada konfigurasi
 * default adalah normalisasi garis miring penutup (`/:path+/` → `/:path+`), yang
 * cocok dengan PATH APA PUN yang berakhiran "/". Menghitungnya sebagai "resolve"
 * berarti `href="/studi-kasus/"` lolos guard padahal tujuan redirect-nya sendiri
 * 404 — fail-open yang persis sekelas dengan bug yang sedang ditambal. Garis miring
 * penutup tetap ditangani, tapi lewat normalisasi path (lihat normalisasiJalur()).
 */
const redirectSah = kompilasi(
  (manifest.redirects ?? []).filter((r) => r && r.internal !== true),
  "redirects"
);

/**
 * Rewrite: bentuk lama = array; bentuk sekarang = objek tiga ember. Keduanya
 * ditangani supaya perubahan format tidak diam-diam mengosongkan daftar.
 */
const rewriteMentah = Array.isArray(manifest.rewrites)
  ? manifest.rewrites
  : [
      ...(manifest.rewrites?.beforeFiles ?? []),
      ...(manifest.rewrites?.afterFiles ?? []),
      ...(manifest.rewrites?.fallback ?? []),
    ];
const rewriteSah = kompilasi(rewriteMentah, "rewrites");

/**
 * Berkas di `public/` disajikan apa adanya di root dan TIDAK pernah muncul di
 * routes-manifest. Tanpa ini, `/rate-card-bct.pdf` (W2-11) akan ditandai
 * menggantung padahal berkasnya benar-benar ada.
 */
const asetPublik = new Set();
if (existsSync(DIR_PUBLIC) && statSync(DIR_PUBLIC).isDirectory()) {
  for (const p of daftarBerkas(DIR_PUBLIC)) {
    asetPublik.add(samakan("/" + rel(p).slice(rel(DIR_PUBLIC).length + 1)));
  }
}

/* =======================================================================================
 * 2. Penyelesai rute: apakah path ini akan dijawab sesuatu selain 404?
 * ==================================================================================== */

/**
 * Buang garis miring penutup (kecuali root). Next dengan `trailingSlash: false`
 * (default) menjawab `/pricing/` dengan redirect 308 ke `/pricing`, dan dengan
 * `trailingSlash: true` sebaliknya — dua-duanya menuju rute bernama sama. Yang
 * menentukan hidup-matinya adalah nama rutenya, bukan garis miringnya.
 */
function normalisasiJalur(jalur) {
  const tanpaEkor = jalur.length > 1 ? jalur.replace(/\/+$/, "") : jalur;
  return tanpaEkor === "" ? "/" : tanpaEkor;
}

function resolve(jalurMentah) {
  let jalur = normalisasiJalur(jalurMentah);

  if (basePath) {
    // Dengan basePath aktif, href yang terbit ke HTML SUDAH berawalan basePath,
    // sedangkan `page` di manifest tidak. Href yang tidak berawalan basePath
    // memang tidak akan pernah sampai ke aplikasi ini.
    if (jalur === basePath) jalur = "/";
    else if (jalur.startsWith(basePath + "/")) jalur = jalur.slice(basePath.length);
    else return false;
  }

  const kunci = samakan(jalur);
  if (ruteStatis.has(kunci)) return true;
  if (asetPublik.has(kunci)) return true;
  if (ruteDinamis.some(({ re }) => re.test(jalur))) return true;
  // Rewrite & redirect non-internal: request-nya dijawab, bukan 404. Tujuan
  // rewrite ke luar aplikasi tidak bisa diverifikasi statis — lihat KETERBATASAN.
  if (rewriteSah.some(({ re }) => re.test(jalur))) return true;
  if (redirectSah.some(({ re }) => re.test(jalur))) return true;
  return false;
}

/* =======================================================================================
 * 3. Kumpulkan href dari artefak.
 * ==================================================================================== */

function daftarBerkas(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...daftarBerkas(p));
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

/**
 * Atribut HTML: `href="..."` / `href='...'`. Lookbehind menolak `data-href`,
 * `xlink:href` sudah tersaring karena `:` bukan `[-\w]`... sengaja dibiarkan ikut
 * tertangkap kalau muncul, karena nilainya tetap sebuah URL.
 */
const RE_ATTR_GANDA = /(?<![-\w])href\s*=\s*"([^"]*)"/g;
const RE_ATTR_TUNGGAL = /(?<![-\w])href\s*=\s*'([^']*)'/g;
/**
 * Muatan flight (.rsc) menyimpan props sebagai JSON: `"href":"/kontak"`, dan pada
 * lapisan yang tertanam di dalam string JSON lain: `\"href\":\"/kontak\"`.
 * Keduanya ditangani satu regex dengan backslash opsional.
 */
const RE_JSON = /\\?"href\\?"\s*:\s*\\?"((?:[^"\\]|\\.)*?)\\?"/g;
/** <loc> pada sitemap.xml.body. */
const RE_LOC = /<loc>([^<]*)<\/loc>/g;

const ENTITAS = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntitas(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (_, n) => ENTITAS[n.toLowerCase()]);
}

/** Lepas escape JSON pada nilai yang berasal dari muatan flight. */
function decodeJson(s) {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s.replace(/\\(.)/g, "$1");
  }
}

/**
 * Pilah satu href. Yang dikembalikan hanya kategori — pemanggil yang memutuskan.
 * Kategori non-internal SENGAJA dihitung juga, supaya ringkasan akhir bisa
 * menunjukkan bahwa href eksternal/fragment/aset memang dilihat lalu dilewati
 * (dan bukan tidak pernah sampai ke pemindai).
 */
function pilah(hrefMentah) {
  const href = hrefMentah.trim();
  if (href === "") return { jenis: "kosong" };
  if (href.startsWith("#")) return { jenis: "fragmen" };
  if (href.startsWith("//")) return { jenis: "eksternal" }; // protokol-relatif
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return { jenis: "eksternal" }; // http:, https:, mailto:, tel:, data:
  if (!href.startsWith("/")) return { jenis: "relatif", href };
  const jalur = href.split("#")[0].split("?")[0];
  if (jalur === "") return { jenis: "fragmen" };
  if (jalur.startsWith(PREFIX_ASET_BUILD)) return { jenis: "aset-build" };
  return { jenis: "internal", jalur, href };
}

/* =======================================================================================
 * 4. Pindai.
 * ==================================================================================== */

if (!existsSync(DIR_PRERENDER)) {
  gagalTotal(
    `direktori ${DIR_PRERENDER} tidak ada — tidak ada artefak prerender untuk diperiksa. ` +
      `Jalankan \`npm run build\` lebih dulu.`
  );
}
if (!statSync(DIR_PRERENDER).isDirectory()) {
  gagalTotal(`${DIR_PRERENDER} ada tetapi bukan direktori.`);
}

const semuaBerkas = daftarBerkas(DIR_PRERENDER);
const berkasTeks = semuaBerkas.filter((f) => EKSTENSI_TEKS.some((e) => f.endsWith(e)));
const berkasSitemap = semuaBerkas.filter((f) => f.endsWith(PINDAI_SITEMAP));
const berkasDipindai = [...berkasTeks, ...berkasSitemap];

if (berkasDipindai.length === 0) {
  gagalTotal(
    `${DIR_PRERENDER} tidak memuat satu pun berkas ${EKSTENSI_TEKS.join("/")} (total ${semuaBerkas.length} berkas). ` +
      `"Tidak ada temuan" pada direktori tanpa artefak yang bisa dipindai bukan bukti kebersihan.`
  );
}

/**
 * Fail-closed untuk pintu ketiga. Pada target DEFAULT (build sungguhan) situs ini PASTI
 * menerbitkan /sitemap.xml — `app/sitemap.ts` ada dan W3-01 mengukurnya prerendered.
 * Kalau berkasnya tidak ketemu, artinya nama artefaknya berubah (konvensi internal Next)
 * atau sitemap-nya dicabut; dua-duanya membuat pemeriksaan <loc> menghilang TANPA SUARA
 * sementara guard tetap hijau — persis pola fail-open yang sedang ditutup item ini.
 * Target non-default (fixture) sengaja dikecualikan: fixture memang tidak punya sitemap.
 */
if (DIR_PRERENDER === ".next/server/app" && berkasSitemap.length === 0) {
  errors.push(
    `${PINDAI_SITEMAP} tidak ditemukan di ${DIR_PRERENDER}. /sitemap.xml dibangkitkan dari RUTE_HIDUP ` +
      `(daftar niat), jadi ia pintu masuk 404 tersendiri dan pemeriksaannya tidak boleh hilang diam-diam. ` +
      `Bila /sitemap.xml memang sengaja dicabut, cabut juga pemeriksaan ini secara sadar — jangan biarkan ` +
      `guard lolos karena tidak menemukan apa pun.`
  );
}

let totalByte = 0;
/** href internal → { jalur, berkas:Set } */
const internal = new Map();
const relatif = new Map();
const hitung = { internal: 0, eksternal: 0, fragmen: 0, asetBuild: 0, relatif: 0, kosong: 0 };

function catat(hrefMentah, berkas) {
  const p = pilah(hrefMentah);
  if (p.jenis === "internal") {
    hitung.internal += 1;
    // Kunci DINORMALKAN (garis miring penutup dibuang) supaya `/kontak` dan `/kontak/`
    // tidak terhitung dua jalur berbeda — termasuk saat kontrol positif mencarinya.
    // Bentuk aslinya tetap disimpan di `contohHref` untuk pesan kesalahan.
    const kunci = normalisasiJalur(p.jalur);
    if (!internal.has(kunci)) internal.set(kunci, { contohHref: p.href, berkas: new Set() });
    internal.get(kunci).berkas.add(rel(berkas));
  } else if (p.jenis === "relatif") {
    hitung.relatif += 1;
    if (!relatif.has(p.href)) relatif.set(p.href, new Set());
    relatif.get(p.href).add(rel(berkas));
  } else if (p.jenis === "aset-build") hitung.asetBuild += 1;
  else if (p.jenis === "fragmen") hitung.fragmen += 1;
  else if (p.jenis === "eksternal") hitung.eksternal += 1;
  else hitung.kosong += 1;
}

for (const path of berkasDipindai) {
  let teks;
  try {
    teks = readFileSync(path, "utf8");
  } catch (err) {
    errors.push(`berkas ${rel(path)} tidak terbaca: ${err.message} — pemindaian tidak lengkap.`);
    continue;
  }
  totalByte += Buffer.byteLength(teks);

  if (path.endsWith(PINDAI_SITEMAP)) {
    RE_LOC.lastIndex = 0;
    let m;
    while ((m = RE_LOC.exec(teks))) {
      const loc = decodeEntitas(m[1]).trim();
      if (loc === "") continue;
      let jalur;
      try {
        jalur = new URL(loc).pathname;
      } catch {
        // <loc> relatif bukan sitemap yang sah, tapi tetap diperiksa apa adanya.
        jalur = loc;
      }
      catat(jalur, path);
    }
    continue;
  }

  for (const re of [RE_ATTR_GANDA, RE_ATTR_TUNGGAL]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(teks))) catat(decodeEntitas(m[1]), path);
  }
  RE_JSON.lastIndex = 0;
  let m;
  while ((m = RE_JSON.exec(teks))) catat(decodeJson(m[1]), path);
}

/* =======================================================================================
 * 5. Kontrol & putusan.
 * ==================================================================================== */

if (totalByte === 0) {
  errors.push(
    `${berkasDipindai.length} berkas ditemukan di ${DIR_PRERENDER} tetapi total 0 byte terbaca — ` +
      `tidak ada isi yang benar-benar dipindai.`
  );
}

if (internal.size === 0) {
  errors.push(
    `tidak ada SATU PUN href internal ditemukan di ${berkasDipindai.length} berkas ${DIR_PRERENDER}. ` +
      `Situs ini punya nav dan footer di setiap halaman, jadi nol href internal berarti pemindaiannya ` +
      `yang rusak (format artefak berubah?), bukan situsnya yang bersih.`
  );
}

// Kontrol positif: membuktikan pemindaian menjangkau isi berkas.
// Pencocokannya mengikuti `caseSensitive` manifest, sama seperti penyelesai rute.
const jalurTerlihat = new Set([...internal.keys()].map(samakan));
const kontrolHilang = KONTROL_POSITIF.filter((k) => !jalurTerlihat.has(samakan(k)));
if (kontrolHilang.length) {
  errors.push(
    `KONTROL POSITIF GAGAL: href ${kontrolHilang.join(", ")} — yang PASTI terbit karena ada di nav dan ` +
      `footer setiap halaman — tidak ditemukan di satu pun dari ${berkasDipindai.length} berkas ` +
      `${DIR_PRERENDER}. Artinya pemindaian ini tidak menjangkau isi artefak, jadi hasil "bersih" tidak ` +
      `bisa dipercaya. Periksa apakah format artefak Next berubah, atau halaman itu memang sudah dicabut ` +
      `(kalau begitu ganti KONTROL_POSITIF ke href lain yang pasti ada — jangan hapus kontrolnya).`
  );
}

// Kontrol positif lapis dua: yang ketemu itu harus juga DINYATAKAN hidup oleh penyelesai.
const kontrolTakResolve = KONTROL_POSITIF.filter((k) => jalurTerlihat.has(samakan(k)) && !resolve(k));
if (kontrolTakResolve.length) {
  errors.push(
    `KONTROL POSITIF GAGAL: ${kontrolTakResolve.join(", ")} terbit ke artefak TETAPI penyelesai rute ` +
      `menyatakannya tidak terbangun. Bila halamannya memang masih ada, yang rusak adalah pembacaan ` +
      `${ROUTES_MANIFEST} di skrip ini.`
  );
}

// Kontrol negatif: penyelesai tidak boleh bilang "ada" untuk apa pun.
if (resolve(KONTROL_NEGATIF)) {
  errors.push(
    `KONTROL NEGATIF GAGAL: path karangan ${KONTROL_NEGATIF} justru dinyatakan terbangun. Berarti ` +
      `penyelesai rute meluluskan apa pun (rute catch-all / rewrite fallback / basePath salah baca), ` +
      `sehingga kelulusan guard ini tidak membuktikan apa-apa.`
  );
}

// Href relatif tidak bisa diselesaikan tanpa tahu URL halaman pemuatnya, dan
// menebak URL itu dari nama berkas adalah tebakan yang justru ingin dihindari.
// Konvensi proyek: tautan internal selalu absolut (`/x`), lihat content/rute.ts.
for (const [href, berkas] of relatif) {
  errors.push(
    `href relatif tidak bisa diverifikasi guard ini.\n` +
      `    href     : ${href}\n` +
      `    berkas   : ${[...berkas].slice(0, MAKS_BERKAS_DICETAK).join(", ")}\n` +
      `    perbaikan: tulis tautan internal secara absolut ("/produk/odoo"), sesuai konvensi content/rute.ts.`
  );
}

const menggantung = [...internal.entries()]
  .filter(([jalur]) => !resolve(jalur))
  .sort((a, b) => a[0].localeCompare(b[0]));

for (const [jalur, info] of menggantung) {
  const berkas = [...info.berkas].sort();
  const dicetak = berkas.slice(0, MAKS_BERKAS_DICETAK);
  const sisa = berkas.length - dicetak.length;
  errors.push(
    `href internal menunjuk rute yang TIDAK terbangun.\n` +
      `    href     : ${info.contohHref}\n` +
      `    jalur    : ${jalur}\n` +
      `    berkas   : ${dicetak.join("\n               ")}${sisa > 0 ? `\n               (+${sisa} berkas lain)` : ""}`
  );
}

if (errors.length) {
  console.error(`rute GAGAL:\n- ${errors.join("\n- ")}`);
  if (menggantung.length) {
    console.error(
      `\nPenyebab paling umum:\n` +
        `  (a) sebuah komponen menautkan rute mati secara literal — pakai \`ruteHidup()\`/\`saringTautan()\`\n` +
        `      dari content/rute.ts, atau buat berkas rutenya di app/.\n` +
        `  (b) sebuah daftar data (mis. \`produk\` di content/site.ts) dirender menjadi href tanpa penyaring,\n` +
        `      sehingga entri yang copy-nya lengkap tapi belum punya berkas rute ikut tertaut.\n` +
        `Menambahkan path ke RUTE_HIDUP TIDAK memperbaiki ini: guard membaca ${ROUTES_MANIFEST}, yaitu rute\n` +
        `yang benar-benar terbangun, bukan daftar niat di content/rute.ts.`
    );
  } else {
    console.error(
      `\nGuard sengaja fail-closed: ia menolak lolos ketika tidak bisa membuktikan pemindaiannya utuh.`
    );
  }
  process.exit(1);
}

console.log(
  `rute: OK — ${berkasDipindai.length} berkas / ${totalByte} byte di ${DIR_PRERENDER} dipindai; ` +
    `${hitung.internal} href internal (${internal.size} jalur unik) semuanya punya rute terbangun.\n` +
    `      Sumber kebenaran: ${ROUTES_MANIFEST} — ${ruteStatis.size} rute statis, ${ruteDinamis.length} rute dinamis, ` +
    `${rewriteSah.length} rewrite, ${redirectSah.length} redirect non-internal, ${asetPublik.size} aset ${DIR_PUBLIC}/.\n` +
    `      Dilewati (bukan rute aplikasi): ${hitung.eksternal} eksternal, ${hitung.fragmen} fragmen, ` +
    `${hitung.asetBuild} aset ${PREFIX_ASET_BUILD}*, ${hitung.kosong} kosong.\n` +
    `      Kontrol positif ${KONTROL_POSITIF.join(" & ")} ketemu dan resolve; kontrol negatif ditolak.`
);
