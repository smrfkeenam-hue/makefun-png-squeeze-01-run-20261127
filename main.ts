// Squeeze screenshots into the smallest PNG (png-squeeze-01-run-20261127).
//
// Design, in brief. The input is a stored RGBA PNG (colour type 6, 1280x720,
// every row unfiltered). For each of the 8 instances we:
//   1. decode it to RGBA;
//   2. analyse it (opaque? grey? how many distinct colours? is there one
//      colour every transparent pixel shares, so a tRNS key can stand in for
//      an alpha channel?);
//   3. build candidate forms - a palette when there are at most 256 colours
//      (in first-occurrence and in luminance order), otherwise grey / RGB /
//      grey+alpha / RGBA channels, with a tRNS key where one applies;
//   4. screen every form against every filter choice (fixed filters, minsum,
//      distinct-pairs, and per-row brute force where it pays) by compressing
//      the filtered bytes with zlib level 6 and keeping the smallest;
//   5. compress the winner with our own zopfli-style optimal-parsing deflate
//      (hash-chain longest matches, a dynamic-programming parse over
//      Huffman-derived literal/match costs, dynamic Huffman blocks split at
//      the symbol level so matches may still reach across a block), falling
//      back to zlib level 9 when that is smaller;
//   6. write a minimal valid PNG: IHDR, PLTE and tRNS only when the form
//      needs them, one IDAT holding one zlib stream, IEND.
// The work budget is set by the size of the data, never by the clock, so two
// runs of this program produce byte-identical output. Node 22, standard
// library only, no network, no environment reads. Input /input/<id>/image.png,
// output /output/<id>/image.png, ids i001..i008.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];

// ---- CRC-32 (PNG chunk checksums) and Adler-32 (zlib trailer) ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- PNG decoding (input is colour type 6, 8-bit, stored) ----
// Read the IHDR and the concatenated IDAT payload, inflate it, then undo the
// per-row filters to recover plain RGBA samples.
function decodePng(bytes) {
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0;
  const idatParts = [];
  while (off + 8 <= bytes.length) {
    const len = view.getUint32(off, false);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const dataStart = off + 8;
    if (type === 'IHDR') {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colourType = bytes[dataStart + 9];
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    off = dataStart + len + 4;
  }
  if (width !== WIDTH || height !== HEIGHT || bitDepth !== 8 || colourType !== 6) {
    throw new Error(`unexpected input format ${width}x${height} depth ${bitDepth} type ${colourType}`);
  }
  const idat = Buffer.concat(idatParts);
  const raw = inflateSync(idat);
  const stride = WIDTH * 4;
  const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
  let src = 0;
  for (let y = 0; y < HEIGHT; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    unfilterRow(filter, row, prev, 4, out);
  }
  return rgba;
}

// Undo one row's filter. bpp is the bytes per pixel of the filtered form.
function unfilterRow(type, row, prev, bpp, out) {
  const n = row.length;
  if (type === 0) {
    out.set(row);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) {
      const p = left + up - upLeft;
      const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
      pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
    }
    out[i] = (row[i] + pred) & 0xff;
  }
}

// ---- Analysis: what kind of image is this? ----
// One pass finds whether every pixel is opaque, whether every pixel is grey,
// and the distinct colours (kept only while there are at most 256 of them -
// past that a palette is impossible and we stop counting). It also collects
// the distinct colours of fully transparent pixels, capped at two: a tRNS
// key is only possible when every transparent pixel shares one colour.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const colours = new Map();
  let tooMany = false;
  const transColours = new Set();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (a === 0 && transColours.size < 2) transColours.add((r << 16) | (g << 8) | b);
    if (!tooMany) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!colours.has(key)) {
        colours.set(key, colours.size);
        if (colours.size > 256) tooMany = true;
      }
    }
  }
  return { opaque, grey, colours: tooMany ? null : colours, transColours };
}

// The tRNS key: the single colour every transparent pixel shares, or null.
// Valid only when no opaque pixel uses that colour, which needs a second
// pass (the key itself is only known after the first). A fully transparent
// pixel's colour is then preserved exactly: the opaque form stores that
// colour, and tRNS makes it transparent again on decode.
function transparentKey(rgba, transColours) {
  if (transColours.size !== 1) return null;
  const key = transColours.values().next().value;
  const kr = (key >>> 16) & 0xff, kg = (key >>> 8) & 0xff, kb = key & 0xff;
  const n = rgba.length >>> 2;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb && rgba[d + 3] !== 0) {
      return null;
    }
  }
  return key;
}

// The channel samples of an image for a colour type: 0 grey, 2 RGB,
// 4 grey+alpha, 6 RGBA.
function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const bpp = { 0: 1, 2: 3, 4: 2 }[colourType];
  const out = new Uint8Array(n * bpp);
  for (let i = 0, d = 0, o = 0; i < n; i++, d += 4) {
    if (colourType === 0) out[o++] = rgba[d];
    else if (colourType === 2) { out[o++] = rgba[d]; out[o++] = rgba[d + 1]; out[o++] = rgba[d + 2]; }
    else { out[o++] = rgba[d]; out[o++] = rgba[d + 3]; }
  }
  return out;
}

// ---- Forms: the candidate representations of an image ----
// A palette form: the palette in the given order, a tRNS holding one alpha
// byte per entry (trailing fully-opaque entries dropped), and one index byte
// per pixel. 'count' orders colours by first appearance; 'luminance' by
// increasing luminance, which groups similar brightnesses and filters well.
function paletteForm(rgba, colours, order) {
  const keys = [...colours.keys()];
  if (order === 'luminance') {
    keys.sort((a, b) => {
      const la = 0.299 * ((a >>> 24) & 0xff) + 0.587 * ((a >>> 16) & 0xff) + 0.114 * ((a >>> 8) & 0xff);
      const lb = 0.299 * ((b >>> 24) & 0xff) + 0.587 * ((b >>> 16) & 0xff) + 0.114 * ((b >>> 8) & 0xff);
      return la - lb;
    });
  }
  const indexOf = new Map();
  const plte = new Uint8Array(keys.length * 3);
  const alphas = new Uint8Array(keys.length);
  keys.forEach((key, i) => {
    indexOf.set(key, i);
    plte[i * 3] = (key >>> 24) & 0xff;
    plte[i * 3 + 1] = (key >>> 16) & 0xff;
    plte[i * 3 + 2] = (key >>> 8) & 0xff;
    alphas[i] = key & 0xff;
  });
  let trns = null;
  let last = alphas.length - 1;
  while (last >= 0 && alphas[last] === 255) last--;
  if (last >= 0) trns = alphas.subarray(0, last + 1);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = indexOf.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The forms to screen for an image: palette forms when there are at most 256
// colours (plus the grey channel form when the image is also grey), then the
// channel form - grey or RGB, with an alpha channel only when no tRNS key
// applies. Each form carries the filter choices it is screened with.
function formsOf(rgba) {
  const { opaque, grey, colours, transColours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      p.filters = order === 'count' ? [0] : [0, 'minsum', 'brute'];
      forms.push(p);
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, transColours);
  let colourType, trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  // Brute-force filter search is only worth its time on the narrow forms
  // (palette and grey): on RGB/RGBA it costs seconds and almost never beats
  // the cheap heuristics.
  const filters = grey ? [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 4, 'minsum', 'pairs'];
  forms.push({ colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns, filters });
  return forms;
}

// ---- Filters: how each row is decorrelated before compression ----
// The five PNG row filters, written into out (same length as cur).
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) {
      const p = left + up - upLeft;
      const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
      pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
    }
    out[i] = (cur[i] - pred) & 0xff;
  }
}

// Cheap per-row filter heuristics: the sum of the row's bytes read as signed
// values (small when the filter cancels the signal), and the number of
// distinct neighbouring byte pairs (small when the row is repetitive).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += row[i] < 128 ? row[i] : row[i] - 256;
  return Math.abs(s);
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// The filtered bytes of an image of samples (height rows of width x bpp),
// each row behind its filter byte, by choice: a filter type 0-4 for every
// row, or 'minsum', 'pairs' or 'brute' (per row, the lowest type on a tie).
// Brute force weighs each row's five trials by compressing the trial row at
// zlib level 4 with the preceding 32 KiB as its dictionary.
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// The bytes a form's PLTE and tRNS chunks add to its file (each chunk's
// length, type and CRC around its data).
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The screen's winner for an image: the form and filter choice whose filtered
// bytes compress smallest under zlib level 6, counting the form's PLTE/tRNS
// chunk bytes. First on a tie.
function screen(rgba) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const size = HEIGHT * (WIDTH * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, WIDTH, HEIGHT, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  return best;
}

// ---- Deflate: optimal-parsing compressor in the manner of zopfli ----
// The RFC 1951 length and distance code tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259);
const DIST_SYM = new Uint16Array(32769);
const DIST_VAL = new Uint16Array(32769);
for (let s = 0; s < 29; s++) {
  const span = s === 28 ? 1 : LEN_BASE[s + 1] - LEN_BASE[s];
  for (let k = 0; k < span && LEN_BASE[s] + k <= 258; k++) LEN_SYM[LEN_BASE[s] + k] = 257 + s;
}
for (let s = 0; s < 30; s++) {
  const span = 1 << DIST_EXTRA[s];
  for (let k = 0; k < span && DIST_BASE[s] + k <= 32768; k++) {
    DIST_SYM[DIST_BASE[s] + k] = s;
    DIST_VAL[DIST_BASE[s] + k] = k;
  }
}

// A Huffman tree from frequencies, with code lengths capped at maxLen by
// clamping frequencies (rare symbols are raised toward the most frequent
// one) and rebuilding until the tree is shallow enough. A genuine Huffman
// tree always has Kraft sum exactly 1, so no overflow fix-up is ever needed;
// with ratio 0 every used symbol is equally frequent and the tree is
// balanced (depth at most 9 for 286 symbols), so the loop always ends.
function buildHuffman(freq, maxLen) {
  const n = freq.length;
  const maxF = Math.max(...freq);
  if (maxF === 0) return { lengths: new Uint8Array(n), codes: new Uint32Array(n) };
  for (let ratio = 14; ratio >= 0; ratio--) {
    const minF = Math.max(1, Math.floor(maxF / (1 << ratio)));
    const f = new Float64Array(n);
    for (let i = 0; i < n; i++) if (freq[i] > 0) f[i] = Math.max(freq[i], minF);
    const lengths = huffmanLengths(f);
    let mx = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > mx) mx = lengths[i];
    if (mx <= maxLen) return { lengths, codes: canonicalCodes(lengths) };
  }
  // Unreachable in practice (ratio 0 is balanced), but keep a safe fallback.
  const lengths = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (freq[i] > 0) lengths[i] = 9;
  return { lengths, codes: canonicalCodes(lengths) };
}

// Code lengths of a Huffman tree built from frequencies, by repeatedly
// combining the two least frequent nodes. O(n) depth walk via child arrays.
function huffmanLengths(freq) {
  const n = freq.length;
  const nodes = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) nodes.push({ f: freq[i], sym: i });
  nodes.sort((a, b) => a.f - b.f || a.sym - b.sym);
  const lengths = new Uint8Array(n);
  if (nodes.length === 0) return lengths;
  if (nodes.length === 1) { lengths[nodes[0].sym] = 1; return lengths; }
  const child0 = new Int32Array(2 * n).fill(-1);
  const child1 = new Int32Array(2 * n).fill(-1);
  const freqs = new Float64Array(2 * n);
  const active = [];
  for (const nd of nodes) { freqs[nd.sym] = nd.f; active.push(nd.sym); }
  let next = n;
  while (active.length > 1) {
    let m1 = 0, m2 = 1;
    if (freqs[active[m1]] > freqs[active[m2]]) { const t = m1; m1 = m2; m2 = t; }
    for (let i = 2; i < active.length; i++) {
      if (freqs[active[i]] < freqs[active[m1]]) { m2 = m1; m1 = i; }
      else if (freqs[active[i]] < freqs[active[m2]]) m2 = i;
    }
    const a = active[m1], b = active[m2];
    child0[next] = a; child1[next] = b;
    freqs[next] = freqs[a] + freqs[b];
    active.splice(Math.max(m1, m2), 1);
    active.splice(Math.min(m1, m2), 1);
    active.push(next);
    next++;
  }
  const root = active[0];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (node < n) { lengths[node] = depth; continue; }
    stack.push([child0[node], depth + 1]);
    stack.push([child1[node], depth + 1]);
  }
  return lengths;
}

// Canonical Huffman codes from code lengths: within a length, codes are
// assigned in symbol order; a code of length L is the previous code of that
// length plus one, shifted left. Codes are written LSB-first, so each code is
// bit-reversed here.
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    const c = nextCode[len]++;
    let rev = 0;
    for (let b = 0; b < len; b++) rev |= ((c >> b) & 1) << (len - 1 - b);
    codes[i] = rev;
  }
  return codes;
}

// A growable LSB-first bit writer. Blocks are bit-packed back to back with
// no byte alignment between them; only the stream's final block is padded.
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.cur = 0;
    this.bit = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf);
    this.buf = nb;
  }
  write(v, n) {
    for (let i = 0; i < n; i++) {
      if ((v >> i) & 1) this.cur |= 1 << this.bit;
      this.bit++;
      if (this.bit === 8) {
        if (this.pos >= this.buf.length) this.grow();
        this.buf[this.pos++] = this.cur;
        this.cur = 0;
        this.bit = 0;
      }
    }
  }
  writeCode(code, len) { this.write(code, len); }
  finish() {
    if (this.bit > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.cur;
      this.cur = 0;
      this.bit = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// Records bestLen[i], bestDist[i] for every position: the longest match
// ending at i found by walking the hash chain of 3-byte sequences (most
// recent candidate first), capped at maxChain candidates and niceLen length.
// goodCut > 0 cuts the remaining chain budget to a quarter once a match of
// that length is found (a long match is already good; a longer one farther
// away rarely pays for the search). A candidate only beats the current best
// when it matches at offset bl (and bl-1), and the length is then verified
// from 0, so the reported length is exact, never over-long.
function findMatches(d, maxChain, niceLen, goodCut) {
  const n = d.length;
  const HASH_BITS = 16;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const mask = (1 << HASH_BITS) - 1;
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = (((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]) * 2654435761) >>> 16 & mask;
      // Run skip: when the previous position opened a match of length L >= 32
      // at distance d, this position is guaranteed the same match shifted by
      // one byte, of length L - 1 at the same distance (every byte of it is
      // one of the previous match's bytes), so the chain walk and the
      // byte-by-byte verification would only re-prove it. Take the shifted
      // match, but still insert this position into the hash chain so later
      // positions can match against it. A parse almost never starts mid-run
      // (it takes the long match at the run's start instead), so the
      // slightly shorter recorded length costs almost nothing.
      if (i > 0 && bestLen[i - 1] >= 32) {
        bestLen[i] = bestLen[i - 1] - 1;
        bestDist[i] = bestDist[i - 1];
        prev[i] = head[h];
        head[h] = i;
        continue;
      }
      let j = head[h];
      let chain = 0;
      let bl = 0, bd = 0;
      const maxLen = Math.min(258, n - i);
      let chainCap = maxChain;
      while (j >= 0 && chain < chainCap) {
        const dist = i - j;
        if (dist > 32768) break;
        if (bl < maxLen && d[j + bl] === d[i + bl] && (bl === 0 || d[j + bl - 1] === d[i + bl - 1])) {
          let len = 0;
          while (len < maxLen && d[j + len] === d[i + len]) len++;
          if (len > bl) {
            bl = len; bd = dist;
            if (goodCut > 0 && len >= goodCut && chainCap === maxChain) chainCap = Math.max(8, maxChain >> 2);
            if (len >= niceLen) break;
          }
        }
        j = prev[j];
        chain++;
      }
      bestLen[i] = bl;
      bestDist[i] = bd;
      prev[i] = head[h];
      head[h] = i;
    } else {
      prev[i] = -1;
    }
  }
  return { bestLen, bestDist };
}

// The cheapest parse of the data into literals and matches, by dynamic
// programming over per-symbol costs (Huffman lengths from the previous
// pass's frequencies). At each position the parser may emit a literal, or a
// match of any length up to the best found there (capped at maxL, plus the
// full best length itself). Returns the operation list: a number is a
// literal byte, an object is { len, dist }.
function optimalParse(d, bestLen, bestDist, litCost, lenCost, distCost, maxL) {
  const n = d.length;
  const best = new Float64Array(n + 1).fill(Infinity);
  best[0] = 0;
  const parent = new Int32Array(n + 1);
  const parentIsMatch = new Uint8Array(n + 1);
  const parentLen = new Uint16Array(n + 1);
  const parentDist = new Uint16Array(n + 1);
  for (let i = 0; i < n; i++) {
    const bi = best[i];
    if (bi === Infinity) continue;
    const lit = bi + litCost[d[i]];
    if (lit < best[i + 1]) {
      best[i + 1] = lit;
      parent[i + 1] = i;
      parentIsMatch[i + 1] = 0;
    }
    const L = bestLen[i];
    if (L >= 3) {
      const dc = distCost[bestDist[i]];
      const m = Math.min(L, maxL);
      for (let l = 3; l <= m; l++) {
        const c = bi + lenCost[l] + dc;
        if (c < best[i + l]) {
          best[i + l] = c;
          parent[i + l] = i;
          parentIsMatch[i + l] = 1;
          parentLen[i + l] = l;
          parentDist[i + l] = bestDist[i];
        }
      }
      if (L > m) {
        const c = bi + lenCost[L] + dc;
        if (c < best[i + L]) {
          best[i + L] = c;
          parent[i + L] = i;
          parentIsMatch[i + L] = 1;
          parentLen[i + L] = L;
          parentDist[i + L] = bestDist[i];
        }
      }
    }
  }
  const ops = [];
  let i = n;
  while (i > 0) {
    if (parentIsMatch[i]) {
      ops.push({ len: parentLen[i], dist: parentDist[i] });
      i = parent[i];
    } else {
      ops.push(d[parent[i]]);
      i = parent[i];
    }
  }
  ops.reverse();
  return ops;
}

// The code-length code's order and the run-length symbols used to send a
// Huffman table compactly.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Write one dynamic-Huffman block (BTYPE 10) for an operation list with the
// given literal and distance frequencies, into the shared stream writer.
// isFinal sets BFINAL on this block only.
function encodeBlock(ops, litFreq, distFreq, isFinal, w) {
  let lc = 0;
  for (let i = 0; i < 286; i++) if (litFreq[i] > 0) lc++;
  let dc = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) dc++;
  if (lc < 2) litFreq[0] = 1;
  if (dc === 0) distFreq[0] = 1;
  let litCount = 286, distCount = 30;
  while (litCount > 257 && litFreq[litCount - 1] === 0) litCount--;
  while (distCount > 1 && distFreq[distCount - 1] === 0) distCount--;
  const litH = buildHuffman(litFreq, 15);
  const distH = buildHuffman(distFreq, 15);
  const combined = new Uint8Array(286 + 30);
  combined.set(litH.lengths.subarray(0, litCount));
  combined.set(distH.lengths.subarray(0, distCount), litCount);
  const total = litCount + distCount;
  // Run-length encode the combined literal+distance code lengths into the
  // code-length code's tokens: 16 repeats the previous length 3-6 times,
  // 17 repeats zero 3-10 times, 18 repeats zero 11-138 times.
  const clFreq = new Uint32Array(19);
  const tokens = [];
  let i = 0;
  while (i < total) {
    const len = combined[i];
    if (len === 0) {
      let run = 0;
      while (i + run < total && combined[i + run] === 0 && run < 138) run++;
      let left = run;
      while (left >= 11) { const r = Math.min(left, 138); tokens.push([18, r - 11]); clFreq[18]++; left -= r; }
      if (left >= 3) { tokens.push([17, left - 3]); clFreq[17]++; left = 0; }
      while (left > 0) { tokens.push([0, 0]); clFreq[0]++; left--; }
      i += run;
    } else {
      // One literal token for this position, then count the ADDITIONAL
      // consecutive copies of the same length after it. Symbol 16 repeats
      // the previous length 3 + extra times, so a run of `run` additional
      // copies takes extra = run - 3; runs under 3 are left to be emitted
      // as literal tokens by later iterations.
      tokens.push([len, 0]);
      clFreq[len]++;
      i++;
      let run = 0;
      while (i + run < total && combined[i + run] === len && run < 6) run++;
      if (run >= 3) {
        tokens.push([16, run - 3]);
        clFreq[16]++;
        i += run;
      }
    }
  }
  const clH = buildHuffman(clFreq, 7);
  let clCount = 19;
  while (clCount > 4 && clH.lengths[CL_ORDER[clCount - 1]] === 0) clCount--;
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2);
  w.write(litCount - 257, 5);
  w.write(distCount - 1, 5);
  w.write(clCount - 4, 4);
  for (let k = 0; k < clCount; k++) w.write(clH.lengths[CL_ORDER[k]], 3);
  for (const [sym, extra] of tokens) {
    w.writeCode(clH.codes[sym], clH.lengths[sym]);
    if (sym === 16) w.write(extra, 2);
    else if (sym === 17) w.write(extra, 3);
    else if (sym === 18) w.write(extra, 7);
  }
  for (const op of ops) {
    if (typeof op === 'number') {
      w.writeCode(litH.codes[op], litH.lengths[op]);
    } else {
      const ls = LEN_SYM[op.len];
      w.writeCode(litH.codes[ls], litH.lengths[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le > 0) w.write(op.len - LEN_BASE[ls - 257], le);
      const ds = DIST_SYM[op.dist];
      w.writeCode(distH.codes[ds], distH.lengths[ds]);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.write(DIST_VAL[op.dist], de);
    }
  }
  w.writeCode(litH.codes[256], litH.lengths[256]);
}

// The full pipeline: one continuous match search and optimal parse over the
// whole input, then the operation list is split into blocks by input bytes
// covered and each block gets its own dynamic Huffman tables. Splitting the
// operation list (not the input) keeps cross-block matches: deflate's window
// is the last 32 KiB of decoded output whatever the block. Returns the raw
// deflate bytes.
function compressOptimal(d, maxChain, goodCut, maxL) {
  const { bestLen, bestDist } = findMatches(d, maxChain, 258, goodCut);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  {
    let i = 0;
    while (i < d.length) {
      const L = bestLen[i];
      if (L >= 3) {
        litFreq[LEN_SYM[L]]++;
        distFreq[DIST_SYM[bestDist[i]]]++;
        i += L;
      } else { litFreq[d[i]]++; i++; }
    }
    litFreq[256] = 1;
  }
  let litCost, lenCost, distCost;
  const mkCosts = () => {
    const lh = buildHuffman(litFreq, 15);
    const dh = buildHuffman(distFreq, 15);
    litCost = new Float64Array(256);
    for (let b = 0; b < 256; b++) litCost[b] = lh.lengths[b] || 8;
    lenCost = new Float64Array(259);
    for (let l = 3; l <= 258; l++) {
      const s = LEN_SYM[l];
      lenCost[l] = (lh.lengths[s] || 8) + LEN_EXTRA[s - 257];
    }
    distCost = new Float64Array(32769);
    for (let dist = 1; dist <= 32768; dist++) {
      const s = DIST_SYM[dist];
      distCost[dist] = (dh.lengths[s] || 5) + DIST_EXTRA[s];
    }
  };
  mkCosts();
  // One optimal parse, not two: the costs above come from the greedy
  // frequency pass and are already good, so a second parse with costs
  // re-estimated from the first parse's frequencies buys only a few hundred
  // bytes while doubling the parse time. The parse is a third of the wall.
  const ops = optimalParse(d, bestLen, bestDist, litCost, lenCost, distCost, maxL);
  const w = new BitWriter(Math.max(1024, d.length));
  const BLOCK_BYTES = 131072;
  let bi = 0;
  while (bi < ops.length) {
    let covered = 0, bj = bi;
    while (bj < ops.length && covered < BLOCK_BYTES) {
      const op = ops[bj];
      covered += typeof op === 'number' ? 1 : op.len;
      bj++;
    }
    const isFinal = bj >= ops.length;
    const blockOps = ops.slice(bi, bj);
    const lf = new Uint32Array(286);
    const df = new Uint32Array(30);
    for (const op of blockOps) {
      if (typeof op === 'number') lf[op]++;
      else { lf[LEN_SYM[op.len]]++; df[DIST_SYM[op.dist]]++; }
    }
    lf[256] = 1;
    encodeBlock(blockOps, lf, df, isFinal, w);
    bi = bj;
  }
  return w.finish();
}

// ---- Output: wrap the deflate stream, write the PNG, drive the set ----
// A zlib stream around raw deflate bytes: the 0x78 0x9C header, the deflate
// data, and the Adler-32 of the uncompressed data.
function zlibStream(deflateBytes, uncompressed) {
  const out = new Uint8Array(deflateBytes.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const adler = adler32(uncompressed);
  out[out.length - 4] = (adler >>> 24) & 0xff;
  out[out.length - 3] = (adler >>> 16) & 0xff;
  out[out.length - 2] = (adler >>> 8) & 0xff;
  out[out.length - 1] = adler & 0xff;
  return out;
}

// Compress the screened filtered bytes. The optimal parser's effort is set
// by the data's size: small images (palette and grey, a megabyte or less)
// get the full chain and the full match-length range, because they are cheap
// anyway and their long runs reward it; large images (rich and alpha) get a
// shorter chain, the chain cut and a shorter match range, which keeps the
// whole set comfortably inside the wall. Whichever is smaller wins: our
// deflate, or zlib level 9 on the same bytes as a deterministic fallback.
function compressImage(data) {
  const small = data.length <= 1500000;
  // Large images (rich and alpha) get a shorter chain and a shorter match
  // range: the best match is almost always among the first few (most recent)
  // chain candidates, and the DP still offers the full match length through
  // its L > maxL branch, so long matches are never lost. Small images keep
  // the full chain and range — they are cheap, and their long runs are
  // where their score comes from. The whole set must finish well inside
  // 60 s on a 1-CPU grader: locally it ran ~47 s and the server timed out.
  const maxChain = small ? 1024 : 128;
  const goodCut = small ? 0 : 64;
  const maxL = small ? 258 : 32;
  const mine = zlibStream(compressOptimal(data, maxChain, goodCut, maxL), data);
  const z9 = deflateSync(data, { level: 9 });
  return mine.length <= z9.length ? mine : new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
}

// One PNG chunk: length, type, data, CRC over type and data.
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// The PNG of an image of form whose IDAT holds the zlib stream: IHDR, the
// form's PLTE and tRNS when it has them, one IDAT, IEND.
function pngOfForm(form, zlibBytes) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zlibBytes));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// Answer the whole set: read each input, screen it, compress the winner,
// write the PNG. Output directories are created; the output dir itself is
// never removed. Deterministic: every decision depends only on the pixels.
function main() {
  for (const id of IDS) {
    const input = readFileSync(`/input/${id}/image.png`);
    const rgba = decodePng(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    const winner = screen(rgba);
    const zlibBytes = compressImage(winner.data);
    const png = pngOfForm(winner.form, zlibBytes);
    mkdirSync(`/output/${id}`, { recursive: true });
    writeFileSync(`/output/${id}/image.png`, png);
  }
}

main();
