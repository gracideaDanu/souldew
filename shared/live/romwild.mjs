// Wild Pokémon encounter tables extracted directly from Gen 3–5 ROMs (vanilla, randomized, and ROM hacks).
//
// Everything stays strictly structural:
//   Gen 3 (GBA): `gWildMonHeaders` scan (20-byte `{ group, num, pad, land*, water*, rockSmash*, fishing* }`) with
//     retail or expanded-engine species mapping.
//   Gen 4 (DS): ARM9 24-byte `MapHeader` table (+0x00 u8 in HGSS, +0x0E u16 in DP/Pt) into the encounter NARC
//     (196-byte HGSS or 424-byte DP/Pt entries) with Morning/Day/Night time-of-day variants.
//   Gen 5 (DS): zone table (`a/0/1/2` +0x14 u8) into `a/1/2/6` (BW) or `a/1/2/7` (BW2), supporting 232-byte tables
//     and 928-byte 4-season tables (`Spring`, `Summer`, `Autumn`, `Winter`).
//
// Never throws; unparseable ROMs or tables return null.

import { ndsHeader, listNdsFiles, ndsFile, ndsArm9, parseNarc } from '../nds.mjs';
import { gen4MapLocations, gen3MapSec } from './romloc.mjs';

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** Canonical display order of encounter methods across Gen 3–5. */
export const METHOD_ORDER = [
  'grass', 'darkGrass', 'rustle',
  'surf', 'surfSpot',
  'oldRod', 'goodRod', 'superRod',
  'fish', 'fishSpot',
  'rockSmash',
];

/** Gen 5 season index from wall clock: 0 = Spring, 1 = Summer, 2 = Autumn, 3 = Winter (matches location.mjs). */
export function currentSeason(now = new Date()) {
  return now.getMonth() % 4;
}

/** Gen 4 time-of-day bucket from wall clock: 'morning' (04–09), 'day' (10–19), 'night' (20–03). */
export function currentTimeOfDay(now = new Date()) {
  const h = now.getHours();
  return h >= 4 && h < 10 ? 'morning' : h >= 10 && h < 20 ? 'day' : 'night';
}

/**
 * Look up the wild encounter table for live location `here` inside `romData().wild`, or null if none.
 * Gen 3 checks exact `mapKey` (`group.num`), then string `map`, then `MAPSEC` fallback `byLoc[id]`.
 * Gen 4/5 check exact map/zone id `byMap[String(here.map)]`.
 */
export function wildForLocation(wild, here) {
  if (!wild || !here || wild.gen !== here.gen || !Array.isArray(wild.tables)) return null;
  let idx;
  if (wild.gen === 3) {
    if (here.mapKey != null && wild.byMap?.[here.mapKey] !== undefined) idx = wild.byMap[here.mapKey];
    else if (typeof here.map === 'string' && wild.byMap?.[here.map] !== undefined) idx = wild.byMap[here.map];
    else if (here.id != null && wild.byLoc?.[String(here.id)] !== undefined) idx = wild.byLoc[String(here.id)];
  } else if (here.map !== undefined && here.map !== null) {
    idx = wild.byMap?.[String(here.map)];
  }
  return Number.isInteger(idx) ? wild.tables[idx] ?? null : null;
}

/**
 * Aggregate weighted encounter slots `[{ species, form, minLv, maxLv }]` into compact sorted rows:
 * `[species, pct, minLv, maxLv]` (or 5 elements with `form` when `form > 0`). Returns null if empty.
 */
function aggregateSlots(slots, weights) {
  const map = new Map();
  let totalW = 0;
  for (let i = 0; i < weights.length && i < slots.length; i++) {
    const s = slots[i];
    const w = weights[i];
    if (!s || !(s.species > 0) || !(s.minLv >= 1) || s.maxLv < s.minLv || !(w > 0)) continue;
    totalW += w;
    const form = s.form > 0 ? s.form : 0;
    const key = `${s.species}:${form}`;
    const prev = map.get(key);
    if (prev) {
      prev.pct += w;
      if (s.minLv < prev.minLv) prev.minLv = s.minLv;
      if (s.maxLv > prev.maxLv) prev.maxLv = s.maxLv;
    } else {
      map.set(key, { species: s.species, form, pct: w, minLv: s.minLv, maxLv: s.maxLv });
    }
  }
  if (!totalW || !map.size) return null;
  const rows = [];
  for (const e of map.values()) {
    const pct = totalW === 100 ? e.pct : Math.max(1, Math.round((e.pct * 100) / totalW));
    rows.push(e.form > 0 ? [e.species, pct, e.minLv, e.maxLv, e.form] : [e.species, pct, e.minLv, e.maxLv]);
  }
  rows.sort((a, b) => b[1] - a[1] || a[2] - b[2] || a[0] - b[0]);
  return rows;
}

function nonEmptyMethods(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v) && v.length > 0) {
      out[k] = v;
      count++;
    }
  }
  return count ? out : null;
}

/** Build a compact table entry, collapsing identical variants into `{ methods }` when they do not differ. */
function buildEntry(methods, variantKind = null, variants = null) {
  if (!variantKind || !variants) {
    const clean = nonEmptyMethods(methods);
    return clean ? { methods: clean } : null;
  }
  const keys = Object.keys(variants);
  if (!keys.length) return null;
  const cleaned = {};
  let any = false;
  for (const k of keys) {
    const m = nonEmptyMethods(variants[k]) || {};
    if (Object.keys(m).length) any = true;
    cleaned[k] = m;
  }
  if (!any) return null;
  const firstSig = JSON.stringify(cleaned[keys[0]]);
  if (keys.every((k) => JSON.stringify(cleaned[k]) === firstSig)) {
    return { methods: cleaned[keys[0]] };
  }
  return { variantKind, variants: cleaned };
}

// ---------------------------------------------------------------- Gen 3 (GBA)

const W_GEN3_LAND = [20, 20, 10, 10, 10, 10, 5, 5, 4, 4, 1, 1];
const W_GEN3_SURF = [60, 30, 5, 4, 1];
const W_GEN3_OLD = [70, 30];
const W_GEN3_GOOD = [60, 20, 20];
const W_GEN3_SUPER = [40, 40, 15, 4, 1];

/** Extract Gen 3 wild encounter tables (`gWildMonHeaders`), or null when unrecognizable. */
export function gen3Wild(rom, opts = {}) {
  try {
    if (!rom || rom.length < 0x200 || rom[0xb2] !== 0x96 || rom[3] !== 0xea) return null;
    const code = String.fromCharCode(...rom.subarray(0xac, 0xb0));
    const family = /^BP[RG]/.test(code) ? 'frlg' : 'rse';
    const expanded = opts.speciesMap?.engine === 'expanded' && Array.isArray(opts.speciesMap.map);
    const maxSp = expanded ? Math.max(1500, opts.speciesMap.map.length + 100) : 440;
    const mapSpecies = (raw) => {
      if (!(raw > 0)) return { species: 0, form: 0 };
      if (expanded) {
        const sp = opts.speciesMap.map[raw] || 0;
        const form = opts.speciesMap.forms?.[raw] || 0;
        return { species: sp, form };
      }
      return { species: opts.gen3Index?.[raw] || 0, form: 0 };
    };

    const len = rom.length;
    const isPtr = (v) => v >= 0x08000000 && v < 0x08000000 + len && (v & 3) === 0;
    const okInfo = (p, count) => {
      if (!isPtr(p)) return false;
      const o = p - 0x08000000;
      if (o + 8 > len) return false;
      const rate = rom[o];
      const arr = u32(rom, o + 4);
      if (!isPtr(arr)) return false;
      const ao = arr - 0x08000000;
      if (ao + count * 4 > len) return false;
      for (let i = 0; i < count; i++) {
        const mn = rom[ao + i * 4];
        const mx = rom[ao + i * 4 + 1];
        const sp = u16(rom, ao + i * 4 + 2);
        if (rate === 0) {
          const validLv = (mn === 0 && mx === 0) || (mn >= 1 && mn <= 100 && mx >= mn && mx <= 100);
          if (!validLv || sp > maxSp) return false;
        } else {
          if (mn < 1 || mn > 100 || mx < mn || mx > 100 || sp < 1 || sp > maxSp) return false;
        }
      }
      return true;
    };
    const okHdr = (o) => {
      if (o + 20 > len) return false;
      const g = rom[o];
      const n = rom[o + 1];
      if ((g === 0xff && n === 0xff) || g > 80 || n > 200) return false;
      const l = u32(rom, o + 4);
      const w = u32(rom, o + 8);
      const r = u32(rom, o + 12);
      const f = u32(rom, o + 16);
      if (!l && !w && !r && !f) return false;
      if (l && !okInfo(l, 12)) return false;
      if (w && !okInfo(w, 5)) return false;
      if (r && !okInfo(r, 5)) return false;
      if (f && !okInfo(f, 10)) return false;
      return true;
    };

    let best = { o: -1, k: 0, term: 0 };
    for (let o = 0; o + 20 * 20 <= len; o += 4) {
      if (!okHdr(o)) continue;
      let k = 0;
      while (o + (k + 1) * 20 <= len && okHdr(o + k * 20)) k++;
      const end = o + k * 20;
      const term = end + 2 <= len && rom[end] === 0xff && rom[end + 1] === 0xff ? 1 : 0;
      if (k >= 20 && (term > best.term || (term === best.term && k > best.k))) {
        best = { o, k, term };
      }
      o += Math.max(0, k - 1) * 20;
    }
    if (best.o < 0) return null;

    const readSlots = (ptr, count) => {
      if (!ptr) return null;
      const o = ptr - 0x08000000;
      if (!rom[o]) return null; // rate === 0 means disabled / empty placeholder
      const ao = u32(rom, o + 4) - 0x08000000;
      const out = [];
      for (let i = 0; i < count; i++) {
        const minLv = rom[ao + i * 4];
        const maxLv = rom[ao + i * 4 + 1];
        const { species, form } = mapSpecies(u16(rom, ao + i * 4 + 2));
        out.push({ species, form, minLv, maxLv });
      }
      return out;
    };

    const mapsec = opts.mapsec || gen3MapSec(rom) || {};
    const tables = [];
    const byMap = {};
    const byLoc = {};
    for (let i = 0; i < best.k; i++) {
      const ho = best.o + i * 20;
      const key = `${rom[ho]}.${rom[ho + 1]}`;
      const methods = {};
      const land = readSlots(u32(rom, ho + 4), 12);
      if (land) methods.grass = aggregateSlots(land, W_GEN3_LAND);
      const water = readSlots(u32(rom, ho + 8), 5);
      if (water) methods.surf = aggregateSlots(water, W_GEN3_SURF);
      const rock = readSlots(u32(rom, ho + 12), 5);
      if (rock) methods.rockSmash = aggregateSlots(rock, W_GEN3_SURF);
      const fish = readSlots(u32(rom, ho + 16), 10);
      if (fish) {
        methods.oldRod = aggregateSlots(fish.slice(0, 2), W_GEN3_OLD);
        methods.goodRod = aggregateSlots(fish.slice(2, 5), W_GEN3_GOOD);
        methods.superRod = aggregateSlots(fish.slice(5, 10), W_GEN3_SUPER);
      }
      const entry = buildEntry(methods);
      if (!entry) continue;
      const tidx = tables.length;
      tables.push(entry);
      byMap[key] = tidx;
      const sec = mapsec[key];
      if (Number.isInteger(sec) && byLoc[String(sec)] === undefined) byLoc[String(sec)] = tidx;
    }
    return tables.length ? { gen: 3, family, tables, byMap, byLoc } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Gen 4 (DS)

const W_GEN4_GRASS = [20, 20, 10, 10, 10, 10, 5, 5, 4, 4, 1, 1];
const W_GEN4_WATER = [60, 30, 5, 4, 1];
const W_GEN4_HGSS_ROD = [40, 30, 15, 10, 5];
const W_GEN4_ROCK = [90, 10];
const validSp4 = (sp) => (sp >= 1 && sp <= 493 ? sp : 0);

function parseHgssEntry(b) {
  if (!b || b.length < 196) return null;
  const r = b;
  const pairSlots = (off, count) => Array.from({ length: count }, (_, i) => ({
    species: validSp4(u16(b, off + i * 4 + 2)),
    minLv: b[off + i * 4],
    maxLv: b[off + i * 4 + 1],
  }));
  const shared = {};
  if (r[1] > 0) shared.surf = aggregateSlots(pairSlots(0x64, 5), W_GEN4_WATER);
  if (r[2] > 0) shared.rockSmash = aggregateSlots(pairSlots(0x78, 2), W_GEN4_ROCK);
  if (r[3] > 0) shared.oldRod = aggregateSlots(pairSlots(0x80, 5), W_GEN4_HGSS_ROD);
  if (r[4] > 0) shared.goodRod = aggregateSlots(pairSlots(0x94, 5), W_GEN4_HGSS_ROD);
  if (r[5] > 0) shared.superRod = aggregateSlots(pairSlots(0xa8, 5), W_GEN4_HGSS_ROD);
  if (!(r[0] > 0)) return buildEntry(shared);

  const grassFor = (spOff) => aggregateSlots(Array.from({ length: 12 }, (_, i) => {
    const lv = b[0x08 + i];
    return { species: validSp4(u16(b, spOff + i * 2)), minLv: lv, maxLv: lv };
  }), W_GEN4_GRASS);
  return buildEntry(null, 'time', {
    morning: { grass: grassFor(0x14), ...shared },
    day: { grass: grassFor(0x2c), ...shared },
    night: { grass: grassFor(0x44), ...shared },
  });
}

function parseDpptEntry(b) {
  if (!b || b.length < 424) return null;
  const waterSlots = (off) => {
    if (!(u32(b, off) > 0)) return null;
    const arr = [];
    for (let i = 0; i < 5; i++) {
      const o = off + 4 + i * 8;
      const a = b[o];
      const c = b[o + 1];
      arr.push({ species: validSp4(u32(b, o + 4)), minLv: Math.min(a, c), maxLv: Math.max(a, c) });
    }
    return aggregateSlots(arr, W_GEN4_WATER);
  };
  const shared = {
    surf: waterSlots(0xcc),
    oldRod: waterSlots(0x124),
    goodRod: waterSlots(0x150),
    superRod: waterSlots(0x17c),
  };
  if (!(u32(b, 0) > 0)) return buildEntry(shared);

  const base = Array.from({ length: 12 }, (_, i) => {
    const lv = u32(b, 0x04 + i * 8);
    const sp = validSp4(u32(b, 0x04 + i * 8 + 4));
    return { species: sp, minLv: lv, maxLv: lv };
  });
  const replace23 = (s2, s3) => base.map((slot, i) => {
    if (i === 2 && validSp4(s2)) return { ...slot, species: validSp4(s2) };
    if (i === 3 && validSp4(s3)) return { ...slot, species: validSp4(s3) };
    return slot;
  });
  return buildEntry(null, 'time', {
    morning: { grass: aggregateSlots(base, W_GEN4_GRASS), ...shared },
    day: { grass: aggregateSlots(replace23(u32(b, 0x6c), u32(b, 0x70)), W_GEN4_GRASS), ...shared },
    night: { grass: aggregateSlots(replace23(u32(b, 0x74), u32(b, 0x78)), W_GEN4_GRASS), ...shared },
  });
}

function gen4FamilyOf(code, files) {
  const c = String(code || '').slice(0, 3).toUpperCase();
  if (c === 'IPK' || c === 'IPG') return 'hgss';
  if (c === 'CPU') return 'pt';
  if (c === 'ADA' || c === 'APA') return 'dp';
  const has = (p) => files.some((f) => f.path === p);
  if (has('a/0/2/7') && has('a/0/1/2')) return 'hgss';
  if (has('msgdata/pl_msg.narc')) return 'pt';
  if (has('msgdata/msg.narc')) return 'dp';
  return null;
}

/** Extract Gen 4 (DP / Pt / HGSS) wild encounter tables from ROM, or null. */
export function gen4Wild(rom, h, files) {
  try {
    const code = String(h?.code || '').toUpperCase();
    const family = gen4FamilyOf(code, files);
    if (!family) return null;
    const arm9 = ndsArm9(rom);
    const headers = gen4MapLocations(arm9.bytes);
    if (!headers) return null;

    const candidates = family === 'hgss'
      ? (code.startsWith('IPG') ? ['a/1/3/6', 'a/0/3/7'] : ['a/0/3/7', 'a/1/3/6'])
      : family === 'pt'
        ? ['fielddata/encountdata/pl_enc_data.narc']
        : (code.startsWith('APA')
          ? ['fielddata/encountdata/p_enc_data.narc', 'fielddata/encountdata/d_enc_data.narc']
          : ['fielddata/encountdata/d_enc_data.narc', 'fielddata/encountdata/p_enc_data.narc']);
    const needLen = family === 'hgss' ? 196 : 424;
    let encs = null;
    for (const p of candidates) {
      const raw = ndsFile(rom, p, files);
      if (!raw) continue;
      const subs = parseNarc(raw);
      if (subs.some((s) => s.length >= needLen)) {
        encs = subs;
        break;
      }
    }
    if (!encs) return null;

    const parseOne = family === 'hgss' ? parseHgssEntry : parseDpptEntry;
    const tables = [];
    const byMap = {};
    const cache = new Map();
    const nMaps = headers.map.length;
    for (let i = 0; i < nMaps; i++) {
      const ho = headers.offset + i * 24;
      const idx = family === 'hgss' ? arm9.bytes[ho] : u16(arm9.bytes, ho + 0x0e);
      if (idx === (family === 'hgss' ? 0xff : 0xffff) || idx >= encs.length) continue;
      let tidx = cache.get(idx);
      if (tidx === undefined) {
        const parsed = parseOne(encs[idx]);
        tidx = parsed ? tables.push(parsed) - 1 : -1;
        cache.set(idx, tidx);
      }
      if (tidx >= 0) byMap[String(i)] = tidx;
    }
    return tables.length ? { gen: 4, family, tables, byMap } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Gen 5 (DS)

const GEN5_SLOTS = [
  ['grass', 0, 8, 12, W_GEN4_GRASS],
  ['darkGrass', 1, 56, 12, W_GEN4_GRASS],
  ['rustle', 2, 104, 12, W_GEN4_GRASS],
  ['surf', 3, 152, 5, W_GEN4_WATER],
  ['surfSpot', 4, 172, 5, W_GEN4_WATER],
  ['fish', 5, 192, 5, W_GEN4_WATER],
  ['fishSpot', 6, 212, 5, W_GEN4_WATER],
];

function parseGen5Block(buf) {
  if (!buf || buf.length < 232) return null;
  const methods = {};
  for (const [name, rateIdx, off, count, weights] of GEN5_SLOTS) {
    if (!(buf[rateIdx] > 0)) continue;
    const arr = [];
    for (let i = 0; i < count; i++) {
      const raw = u16(buf, off + i * 4);
      const sp = raw & 0x7ff;
      const form = raw >> 11;
      arr.push({ species: sp >= 1 && sp <= 649 ? sp : 0, form, minLv: buf[off + i * 4 + 2], maxLv: buf[off + i * 4 + 3] });
    }
    methods[name] = aggregateSlots(arr, weights);
  }
  return nonEmptyMethods(methods);
}

/** Extract Gen 5 (BW / BW2) wild encounter tables from ROM, including 4-season tables, or null. */
export function gen5Wild(rom, h, files) {
  try {
    const c = String(h?.code || '').slice(0, 3).toUpperCase();
    const family = c === 'IRB' || c === 'IRA' ? 'bw' : c === 'IRE' || c === 'IRD' ? 'b2w2' : null;
    if (!family) return null;
    const zoneRaw = ndsFile(rom, 'a/0/1/2', files);
    const encRaw = ndsFile(rom, family === 'b2w2' ? 'a/1/2/7' : 'a/1/2/6', files);
    if (!zoneRaw || !encRaw) return null;
    const zones = parseNarc(zoneRaw)[0];
    if (!zones || zones.length < 48 * 50 || zones.length % 48) return null;
    const encs = parseNarc(encRaw);

    const tables = [];
    const byMap = {};
    const cache = new Map();
    const nZones = zones.length / 48;
    for (let z = 0; z < nZones; z++) {
      const idx = zones[z * 48 + 0x14];
      if (idx === 0xff || idx >= encs.length) continue;
      let tidx = cache.get(idx);
      if (tidx === undefined) {
        const sub = encs[idx];
        let parsed = null;
        if (sub.length === 928) {
          parsed = buildEntry(null, 'season', {
            0: parseGen5Block(sub.subarray(0, 232)) || {},
            1: parseGen5Block(sub.subarray(232, 464)) || {},
            2: parseGen5Block(sub.subarray(464, 696)) || {},
            3: parseGen5Block(sub.subarray(696, 928)) || {},
          });
        } else if (sub.length >= 232) {
          parsed = buildEntry(parseGen5Block(sub));
        }
        tidx = parsed ? tables.push(parsed) - 1 : -1;
        cache.set(idx, tidx);
      }
      if (tidx >= 0) byMap[String(z)] = tidx;
    }
    return tables.length ? { gen: 5, family, tables, byMap } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- entry point

/**
 * Extract wild encounter tables from a Gen 3–5 ROM: `{ gen, family, tables, byMap, byLoc? }`, or null when unsupported.
 * Never throws.
 */
export function romWild(rom, opts = {}) {
  try {
    if (!rom || rom.length < 0x200) return null;
    if (rom[0xb2] === 0x96 && rom[3] === 0xea) return gen3Wild(rom, opts);
    const h = ndsHeader(rom);
    if (!/^[A-Z0-9]{4}$/.test(h.code) || h.fnt.offset + h.fnt.size > rom.length || h.fat.offset + h.fat.size > rom.length) return null;
    const files = listNdsFiles(rom);
    return gen5Wild(rom, h, files) || gen4Wild(rom, h, files);
  } catch {
    return null;
  }
}
