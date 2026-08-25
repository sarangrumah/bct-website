/**
 * CSP guard (dijalankan SETELAH `npm run build`, di CI dan di dalam stage build Docker):
 * artefak build yang baru saja dihasilkan TIDAK BOLEH memuat 'unsafe-eval'.
 *
 * Latar (G-14 → G-15): next.config.ts hanya menambahkan 'unsafe-eval' ketika
 * NODE_ENV === "development". Nilai CSP itu DIBAKAR ke routes-manifest.json pada saat
 * BUILD, jadi yang menentukan header adalah NODE_ENV saat build — bukan saat request.
 * `next build --debug-prerender` (atau NODE_ENV=development yang bocor ke stage build
 * Docker) menghasilkan artefak longgar dengan exit code 0, tanpa jejak di kode.
 * Karena itu skrip ini memeriksa ARTEFAK HASIL BUILD, bukan sumbernya.
 *
 * BATAS KLAIM (jangan dilebihkan): yang dibuktikan skrip ini adalah artefak yang ada di
 * mesin yang menjalankannya — runner CI atau stage build Docker. Artefak produksi Vercel
 * dibangun terpisah oleh Vercel dan TIDAK diperiksa di sini. Yang membuat guard ini
 * bernilai untuk produksi adalah kesamaan sumber + fakta bahwa image yang dirilis ke GHCR
 * memang dibangun lewat Dockerfile yang menjalankan skrip ini (Dockerfile stage `build`).
 *
 * Fail-closed: berkas hilang / tidak terbaca / JSON rusak / bentuk manifest tak dikenali /
 * header CSP tidak ketemu sama sekali / tidak ada satu pun direktif yang bisa dipindai
 * => GAGAL. Guard yang lolos hanya karena tidak menemukan apa pun lebih berbahaya
 * daripada tidak ada guard.
 *
 * Pakai:
 *   node scripts/check-csp.mjs                 # target default (lihat targetDefault())
 *   node scripts/check-csp.mjs <manifest.json> # target eksplisit (uji fixture), semua wajib ada
 */
import { existsSync, readFileSync } from "node:fs";

/**
 * Semua header yang namanya DIAWALI ini ikut diperiksa, sehingga
 * `Content-Security-Policy-Report-Only` tidak lolos begitu saja. Report-Only memang tidak
 * menegakkan apa pun di browser, tapi ia adalah tempat paling gampang untuk "mencoba"
 * melonggarkan kebijakan lalu lupa mencabutnya — dan isinya tetap terbit ke publik.
 */
const CSP_KEY_PREFIX = "content-security-policy";

/**
 * Hanya direktif inilah yang menentukan boleh-tidaknya eval. Pemindaian sengaja DIBATASI
 * ke sini supaya nilai yang aman tidak memerahkan CI: `report-uri https://x/unsafe-eval`,
 * `script-src https://unsafe-eval.example.com`, dan `https://cdn.example.com/unsafe-eval.js`
 * semuanya bukan pelanggaran (yang terakhir dua pun lolos karena pencocokan per token, lihat
 * tokenTerlarang()).
 */
const DIREKTIF_DIPINDAI = new Set(["script-src", "script-src-elem", "default-src"]);

/**
 * Yang dilarang adalah TOKEN utuh `unsafe-eval` (dengan atau tanpa kutip, huruf besar/kecil
 * bebas). Karena pencocokan dilakukan per token yang dipisah spasi, host/URL yang kebetulan
 * mengandung kata itu tidak ikut tertangkap. `wasm-unsafe-eval` adalah keyword LAIN dan
 * sengaja di luar cakupan guard ini (relaksasi berbeda; kalau kelak dilarang juga, tambahkan
 * eksplisit ke sini agar keputusannya terlihat).
 */
const TOKEN_TERLARANG = "unsafe-eval";

const NEXT_CONFIG = "next.config.ts";

const errors = [];

/** Deskripsi bentuk nilai TANPA pernah mencetak isinya (log CI itu publik). */
function bentuk(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value !== "object") return typeof value;
  return `object{${Object.keys(value).join(", ")}}`;
}

/** Buang komentar supaya `output: "standalone"` yang dikomentari tidak ikut terbaca. */
function tanpaKomentar(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * `output: "standalone"` di next.config.ts menentukan apakah
 * .next/standalone/.next/routes-manifest.json PASTI ada pada build yang benar. Dulu nilai
 * `required` di sini konstanta `false`, jadi artefak yang justru masuk image Docker boleh
 * hilang tanpa membuat guard protes. Sekarang ia mengikuti config.
 */
function targetDefault() {
  let src;
  try {
    src = readFileSync(NEXT_CONFIG, "utf8");
  } catch (err) {
    errors.push(
      `${NEXT_CONFIG} tidak terbaca (${err.code ?? err.message}) — guard tidak bisa menentukan ` +
        `apakah artefak standalone wajib ada. Jalankan dari root repo.`
    );
    return [];
  }
  const bersih = tanpaKomentar(src);
  const literal = /\boutput\s*:\s*(["'`])([^"'`]*)\1/.exec(bersih);
  let standalone;
  let alasan;
  if (literal) {
    standalone = literal[2].trim() === "standalone";
    alasan = `output:"${literal[2].trim()}"`;
  } else if (/\boutput\s*:/.test(bersih)) {
    // Fail-closed: `output: mode` / `output: cfg.out` tidak terbaca statis. Menganggapnya BUKAN
    // standalone berarti artefak yang justru disalin ke image Docker boleh hilang diam-diam
    // sementara guard tetap hijau. Lebih baik CI merah dan memaksa penjelasan.
    standalone = true;
    alasan = "output disebut tapi nilainya bukan literal ⇒ dianggap standalone (fail-closed)";
  } else {
    standalone = false;
    alasan = "output tidak disebut";
  }
  console.log(
    `csp: next.config.ts → ${alasan} ` +
      `⇒ artefak standalone ${standalone ? "WAJIB ada" : "boleh tidak ada"}.`
  );
  return [
    { path: ".next/routes-manifest.json", required: true, label: "build utama" },
    {
      path: ".next/standalone/.next/routes-manifest.json",
      required: standalone, // inilah artefak yang disalin ke image Docker
      label: "artefak standalone (Docker)",
    },
  ];
}

/**
 * Buang kutip pembungkus token CSP: `'unsafe-eval'` → `unsafe-eval`.
 * Kutip dilepas PER SISI, bukan berpasangan: bentuk tak seimbang (`"unsafe-eval'`,
 * `'unsafe-eval`, `unsafe-eval"`) ikut dinormalkan. Nilai begitu bukan CSP yang sah, tapi guard
 * memilih menangkapnya daripada meloloskannya. Pencocokan tetap per token yang dipisah spasi,
 * jadi host/URL yang kebetulan memuat kata itu tidak ikut tertangkap.
 */
function lepasKutip(token) {
  return token.replace(/^['"]|['"]$/g, "");
}

/**
 * Pindai satu nilai header CSP. Mengembalikan token terlarang yang ditemukan pada direktif
 * yang dipindai, plus berapa direktif yang benar-benar terpindai (0 = tidak membuktikan apa pun).
 *
 * KOMA DIPECAH LEBIH DULU, BARU TITIK KOMA. Satu nilai header boleh memuat BEBERAPA kebijakan
 * yang dipisah koma (CSP3 "parse a serialized CSP list"; RFC 9110 §5.3 menggabungkan header
 * senama dengan koma) dan browser menegakkan SEMUANYA. Memecah pada ";" saja meloloskan dua
 * bentuk sah — keduanya terukur exit 0 sebelum tambalan ini:
 *   (a) `frame-ancestors 'none', script-src 'self' 'unsafe-eval'` — direktif sesudah koma
 *       terbaca sebagai token milik direktif SEBELUM koma, lalu seluruh potongan dilewati
 *       karena nama itu di luar DIREKTIF_DIPINDAI;
 *   (b) `script-src 'self' 'unsafe-eval', img-src 'self'` — token tepat sebelum koma membawa
 *       ekor "," sehingga tidak lagi sama persis dengan TOKEN_TERLARANG.
 */
function pindaiCsp(value) {
  const pelanggaran = [];
  let direktifDipindai = 0;
  for (const kebijakan of value.split(",")) {
    for (const potongan of kebijakan.split(";")) {
      const bagian = potongan.trim().split(/\s+/).filter(Boolean);
      if (bagian.length === 0) continue;
      const direktif = bagian[0].toLowerCase();
      if (!DIREKTIF_DIPINDAI.has(direktif)) continue;
      direktifDipindai += 1;
      for (const token of bagian.slice(1)) {
        if (lepasKutip(token).toLowerCase() === TOKEN_TERLARANG) {
          pelanggaran.push({ direktif, token });
        }
      }
    }
  }
  return { pelanggaran, direktifDipindai };
}

const argv = process.argv.slice(2);
const targets = argv.length
  ? argv.map((path) => ({ path, required: true, label: "argumen CLI" }))
  : targetDefault();

let filesChecked = 0;
let cspHeadersChecked = 0;
let violationFound = false; // true hanya bila token terlarang benar-benar ketemu

for (const target of targets) {
  if (!existsSync(target.path)) {
    if (target.required) {
      errors.push(
        `berkas ${target.path} (${target.label}) tidak ada — guard tidak bisa membuktikan apa pun. Jalankan \`npm run build\` lebih dulu.`
      );
    } else {
      console.log(`csp: lewati ${target.path} (${target.label}) — tidak ada pada build ini.`);
    }
    continue;
  }

  let raw;
  try {
    raw = readFileSync(target.path, "utf8");
  } catch (err) {
    errors.push(`berkas ${target.path} (${target.label}) tidak terbaca: ${err.message}`);
    continue;
  }

  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (err) {
    errors.push(`berkas ${target.path} (${target.label}) bukan JSON valid: ${err.message}`);
    continue;
  }

  filesChecked += 1;

  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.headers) || manifest.headers.length === 0) {
    errors.push(
      `bentuk ${target.path} tidak dikenali: field "headers" bukan array berisi. ` +
        `Next kemungkinan mengubah format manifest — perbarui scripts/check-csp.mjs sebelum melanjutkan.`
    );
    continue;
  }

  // `onMatchHeaders` adalah jalur header kedua di routes-manifest (dipakai Next untuk header
  // yang dilekatkan saat rute cocok). Dulu tidak diperiksa sama sekali: nilai longgar di sana
  // lolos tanpa suara.
  if (manifest.onMatchHeaders !== undefined && !Array.isArray(manifest.onMatchHeaders)) {
    errors.push(
      `bentuk ${target.path} tidak dikenali: field "onMatchHeaders" ada tapi bukan array ` +
        `(${bentuk(manifest.onMatchHeaders)}) — perbarui scripts/check-csp.mjs sebelum melanjutkan.`
    );
    continue;
  }

  const semuaEntri = [
    ...manifest.headers.map((entry) => ({ entry, asal: "headers" })),
    ...(manifest.onMatchHeaders ?? []).map((entry) => ({ entry, asal: "onMatchHeaders" })),
  ];

  let cspInFile = 0;
  let direktifInFile = 0;
  for (const { entry, asal } of semuaEntri) {
    if (!entry || typeof entry !== "object" || !Array.isArray(entry.headers)) {
      errors.push(
        `bentuk ${target.path} tidak dikenali: entri ${asal} tanpa array "headers" → ${bentuk(entry)}`
      );
      continue;
    }
    const route = typeof entry.source === "string" ? entry.source : "(source tidak diketahui)";

    for (const header of entry.headers) {
      if (!header || typeof header.key !== "string" || typeof header.value !== "string") {
        errors.push(
          `bentuk ${target.path} tidak dikenali: header tanpa key/value string pada rute ${route} (${asal}) → ${bentuk(header)}`
        );
        continue;
      }
      if (!header.key.trim().toLowerCase().startsWith(CSP_KEY_PREFIX)) continue;

      cspInFile += 1;
      const { pelanggaran, direktifDipindai } = pindaiCsp(header.value);
      direktifInFile += direktifDipindai;

      for (const { direktif, token } of pelanggaran) {
        violationFound = true;
        errors.push(
          `'unsafe-eval' terbakar ke header CSP artefak build.\n` +
            `    berkas   : ${target.path} (${target.label})\n` +
            `    rute     : ${route} (${asal})\n` +
            `    header   : ${header.key.trim()}\n` +
            `    direktif : ${direktif}\n` +
            `    token    : ${token}`
        );
      }
    }
  }

  if (cspInFile === 0) {
    errors.push(
      `tidak ada header Content-Security-Policy sama sekali di ${target.path} (${target.label}) — ` +
        `header hilang dari next.config.ts atau bentuk manifest berubah. Guard menolak lolos tanpa bukti.`
    );
  } else if (direktifInFile === 0) {
    errors.push(
      `header CSP ada di ${target.path} (${target.label}) tetapi tidak satu pun memuat direktif ` +
        `${[...DIREKTIF_DIPINDAI].join("/")} — tidak ada yang bisa dipindai, jadi lolosnya guard tidak ` +
        `berarti apa-apa. Periksa next.config.ts atau perbarui DIREKTIF_DIPINDAI.`
    );
  }
  cspHeadersChecked += cspInFile;
}

if (filesChecked === 0 && errors.length === 0) {
  errors.push("tidak ada satu pun manifest yang berhasil diperiksa — guard menolak lolos tanpa bukti.");
}

if (errors.length) {
  console.error(`csp GAGAL:\n- ${errors.join("\n- ")}`);
  if (violationFound) {
    console.error(
      `\nPenyebab paling umum: build dijalankan dengan NODE_ENV=development atau ` +
        `\`next build --debug-prerender\`. Bangun ulang dengan NODE_ENV=production, lalu ulangi.`
    );
  } else {
    console.error(
      `\nGuard sengaja fail-closed: ia menolak lolos ketika tidak bisa membaca/mengenali ` +
        `artefak build. Perbaiki artefaknya (atau skripnya bila format Next berubah) — jangan lemahkan guard.`
    );
  }
  process.exit(1);
}

console.log(
  `csp: OK — ${cspHeadersChecked} header CSP diperiksa di ${filesChecked} manifest, ` +
    `tidak ada token '${TOKEN_TERLARANG}' pada direktif ${[...DIREKTIF_DIPINDAI].join("/")}.`
);
