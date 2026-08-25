/**
 * CSP guard (dijalankan CI SETELAH `npm run build`):
 * Header produksi TIDAK BOLEH pernah memuat 'unsafe-eval'.
 *
 * Latar (G-14 → G-15): next.config.ts hanya menambahkan 'unsafe-eval' ketika
 * NODE_ENV === "development". Nilai CSP itu DIBAKAR ke routes-manifest.json pada saat
 * BUILD, jadi yang menentukan header produksi adalah NODE_ENV saat build — bukan saat
 * request. `next build --debug-prerender` (atau NODE_ENV=development yang bocor ke stage
 * build Docker) menghasilkan artefak longgar dengan exit code 0, tanpa jejak di kode.
 * Karena itu skrip ini memeriksa ARTEFAK HASIL BUILD, bukan sumbernya.
 *
 * Fail-closed: berkas hilang / tidak terbaca / JSON rusak / bentuk manifest tak dikenali /
 * header CSP tidak ketemu sama sekali => GAGAL. Guard yang lolos hanya karena tidak
 * menemukan apa pun lebih berbahaya daripada tidak ada guard.
 *
 * Pakai:
 *   node scripts/check-csp.mjs                 # target default (lihat DEFAULT_TARGETS)
 *   node scripts/check-csp.mjs <manifest.json> # target eksplisit (uji fixture), semua wajib ada
 */
import { existsSync, readFileSync } from "node:fs";

const CSP_HEADER = "content-security-policy";

/**
 * Token terlarang. Batas kiri/kanan dibuat eksplisit agar:
 *  - tahan variasi penulisan: 'unsafe-eval', "unsafe-eval", UNSAFE-EVAL, tanpa kutip,
 *    spasi berlebih di sekitarnya;
 *  - TIDAK ikut menangkap keyword lain yang kebetulan mengandungnya (mis. wasm-unsafe-eval,
 *    yang merupakan relaksasi berbeda dan bukan cakupan guard ini).
 */
const FORBIDDEN = /(?<![a-z0-9_-])unsafe-eval(?![a-z0-9_-])/i;

const DEFAULT_TARGETS = [
  { path: ".next/routes-manifest.json", required: true, label: "build utama" },
  {
    path: ".next/standalone/.next/routes-manifest.json",
    required: false, // hanya ada bila output: "standalone" — inilah yang disalin ke image Docker
    label: "artefak standalone (Docker)",
  },
];

const argv = process.argv.slice(2);
const targets = argv.length
  ? argv.map((path) => ({ path, required: true, label: "argumen CLI" }))
  : DEFAULT_TARGETS;

/** Potongan nilai header di sekitar pelanggaran, supaya pesan gagal bisa ditindaklanjuti. */
function excerpt(value, index, length, span = 60) {
  const start = Math.max(0, index - span);
  const end = Math.min(value.length, index + length + span);
  const cut = value.slice(start, end).replace(/\s+/g, " ");
  return `${start > 0 ? "…" : ""}${cut}${end < value.length ? "…" : ""}`;
}

const errors = [];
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

  let cspInFile = 0;
  for (const entry of manifest.headers) {
    if (!entry || typeof entry !== "object" || !Array.isArray(entry.headers)) {
      errors.push(
        `bentuk ${target.path} tidak dikenali: entri headers tanpa array "headers" → ${JSON.stringify(entry).slice(0, 120)}`
      );
      continue;
    }
    const route = typeof entry.source === "string" ? entry.source : "(source tidak diketahui)";

    for (const header of entry.headers) {
      if (!header || typeof header.key !== "string" || typeof header.value !== "string") {
        errors.push(
          `bentuk ${target.path} tidak dikenali: header tanpa key/value string pada rute ${route} → ${JSON.stringify(header).slice(0, 120)}`
        );
        continue;
      }
      if (header.key.toLowerCase() !== CSP_HEADER) continue;

      cspInFile += 1;
      const hit = FORBIDDEN.exec(header.value);
      if (hit) {
        violationFound = true;
        errors.push(
          `'unsafe-eval' terbakar ke header produksi.\n` +
            `    berkas   : ${target.path} (${target.label})\n` +
            `    rute     : ${route}\n` +
            `    header   : ${header.key}\n` +
            `    potongan : ${excerpt(header.value, hit.index, hit[0].length)}`
        );
      }
    }
  }

  if (cspInFile === 0) {
    errors.push(
      `tidak ada header Content-Security-Policy sama sekali di ${target.path} (${target.label}) — ` +
        `header hilang dari next.config.ts atau bentuk manifest berubah. Guard menolak lolos tanpa bukti.`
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
  `csp: OK — ${cspHeadersChecked} header Content-Security-Policy diperiksa di ${filesChecked} manifest, tidak ada 'unsafe-eval'.`
);
