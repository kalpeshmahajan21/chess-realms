/*
 * Converts the arena textures to KTX2 for the Android and iOS apps: the phone's GPU reads them directly, so there
 * is no unpacking, they take a quarter of the graphics memory, and arenas open several times faster.
 * Output goes into a build folder: node scripts/ktx.mjs [outDir=dist/realms] [filter]
 * Results are cached in .ktx-cache by file content, so only changed textures are converted again.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const SRC = 'public/realms';
const VERSION = 'uastc-3';

if (isMainThread) {
  const out = process.argv[2] ?? 'dist/realms';
  const filter = process.argv[3] ?? '';
  const files = [];
  const walk = dir => readdirSync(dir).forEach(f => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return walk(p);
    const rel = relative(SRC, p).replaceAll('\\', '/');
    if (!/^(tex|photo|space)\/.+\.jpg$/.test(rel)) return;
    // Skip the lighter copies made for the website; the apps always use the full ones.
    // (the 8K stadium sky is above the encoder's size limit: apps use its 4K version).
    if (/_512\.jpg$|_8k\.jpg$/.test(rel) || /^(photo\/.+|space\/(milkyway|earth_day))_2k\.jpg$/.test(rel)) return;
    if (rel.includes(filter)) files.push({ p, rel, size: statSync(p).size });
  });
  walk(SRC);
  // The small decoder that fits the textures to each phone's GPU.
  const basis = join(out, '../basis');
  mkdirSync(basis, { recursive: true });
  for (const f of ['basis_transcoder.js', 'basis_transcoder.wasm']) copyFileSync(`node_modules/three/examples/jsm/libs/basis/${f}`, join(basis, f));
  files.sort((a, b) => b.size - a.size);
  const total = files.length;
  let bytes = 0;
  let fresh = 0;
  const t0 = Date.now();
  // Big panoramas need a lot of memory each: keep the number of workers modest.
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, () => new Promise((resolve, reject) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: out });
    const next = () => {
      const f = files.shift();
      if (f) w.postMessage(f);
      else w.terminate().then(resolve);
    };
    w.on('message', m => {
      bytes += m.bytes;
      fresh += m.fresh ? 1 : 0;
      next();
    });
    w.on('error', reject);
    next();
  })));
  console.log(`${total} textures ready (${fresh} converted now), ${(bytes / 1048576).toFixed(0)} MB, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
} else {
  const { encodeToKTX2 } = await import('ktx2-encoder');
  const { default: sharp } = await import('sharp');
  const convert = async f => {
    const src = readFileSync(f.p);
    const key = createHash('sha1').update(VERSION).update(src).digest('hex');
    const cached = join('.ktx-cache', `${key}.ktx2`);
    const dest = join(workerData, f.rel.replace(/\.jpg$/, '.ktx2'));
    let fresh = false;
    if (!existsSync(cached)) {
      fresh = true;
      const linear = /\/(nor|rough)\.jpg$/.test(f.rel);
      const data = await encodeToKTX2(new Uint8Array(src), {
        isUASTC: true,
        generateMipmap: true,
        isNormalMap: /\/nor\.jpg$/.test(f.rel),
        isPerceptual: !linear,
        isSetKTX2SRGBTransferFunc: !linear,
        needSupercompression: true,
        // Compressed textures cannot be flipped while uploading, so flip them here (three.js expects bottom-up).
        // GPU block formats need sizes in multiples of four.
        imageDecoder: async buf => {
          const img = sharp(buf);
          const m = await img.metadata();
          const { data: px, info } = await img.resize(m.width & ~3, m.height & ~3, { fit: 'fill' }).flip().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          return { width: info.width, height: info.height, data: new Uint8Array(px) };
        },
      });
      mkdirSync('.ktx-cache', { recursive: true });
      writeFileSync(cached, data);
    }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(cached, dest);
    parentPort.postMessage({ bytes: statSync(cached).size, fresh });
  };
  parentPort.on('message', f => void convert(f).catch(e => { throw new Error(`${f.rel}: ${e.message ?? e}`); }));
}
