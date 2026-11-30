// Wild Pokémon extraction (shared/live/romwild.mjs) for Gen 3–5 ROMs, mapKey in Gen 3, server cache, and UI wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { gen3Wild, romWild, wildForLocation, currentSeason, currentTimeOfDay, METHOD_ORDER } from '../shared/live/romwild.mjs';
import { ROMDATA_NONE, fromRomCache } from '../server/lib/romloc.mjs';
import { readLocation } from '../shared/live/location.mjs';

const ROOT = new URL('../', import.meta.url).href;
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === '/vendor/htm-preact.mjs') return next(ROOT + 'node_modules/htm/preact/standalone.module.js', ctx);
    return spec.startsWith('/shared/') ? next(ROOT + spec.slice(1), ctx) : next(spec, ctx);
  },
});
const { nextHere } = await import('../web/views/location.mjs');

const json = (f) => JSON.parse(readFileSync(new URL(`../shared/data/${f}`, import.meta.url), 'utf8'));
const maps = json('maps.json');
const addresses = json('addresses.json');
const gen3IdxJson = json('gen3_index_to_dex.json');
const gen3Index = [];
for (const [k, v] of Object.entries(gen3IdxJson.map || {})) gen3Index[Number(k)] = v;

const put16 = (b, o, v) => { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; };
const put32 = (b, o, v) => { put16(b, o, v & 0xffff); put16(b, o + 2, (v >>> 16) & 0xffff); };

function bus(cells) {
  const mem = new Map();
  for (const [a, bytes] of Object.entries(cells)) bytes.forEach((b, i) => mem.set(Number(a) + i, b));
  return (addr, len) => Uint8Array.from({ length: len }, (_, i) => mem.get(addr + i) ?? 0);
}

/** Build a minimal valid NARC binary from an array of subfile Uint8Arrays. */
function buildNarc(subfiles) {
  const align4 = (n) => (n + 3) & ~3;
  let dataLen = 0;
  const offs = subfiles.map((s) => {
    const start = dataLen;
    dataLen += align4(s.length);
    return [start, start + s.length];
  });
  const fatbSize = 12 + subfiles.length * 8;
  const fimgSize = 8 + dataLen;
  const total = 16 + fatbSize + fimgSize;
  const out = new Uint8Array(total);
  out.set([0x4e, 0x41, 0x52, 0x43], 0); // 'NARC' (u32 LE = 0x4352414e)
  put16(out, 4, 0xfffe);
  put16(out, 6, 0x0100);
  put32(out, 8, total);
  put16(out, 12, 16);
  put16(out, 14, 2);

  // BTAF ('FATB' in LE = 0x46415442)
  const fatb = 16;
  put32(out, fatb, 0x46415442);
  put32(out, fatb + 4, fatbSize);
  put32(out, fatb + 8, subfiles.length);
  offs.forEach(([s, e], i) => {
    put32(out, fatb + 12 + i * 8, s);
    put32(out, fatb + 12 + i * 8 + 4, e);
  });

  // GMIF ('FIMG' in LE = 0x46494d47)
  const fimg = fatb + fatbSize;
  put32(out, fimg, 0x46494d47);
  put32(out, fimg + 4, fimgSize);
  subfiles.forEach((s, i) => out.set(s, fimg + 8 + offs[i][0]));
  return out;
}

/** Build a synthetic uncompressed NDS ROM from ARM9 bytes and path -> Uint8Array files. */
function buildNdsRom(code, arm9, fileMap) {
  const entries = Object.entries(fileMap);
  // Flat single root dir: build simple FNT supporting nested paths via dir entries
  const dirs = { '': { id: 0xf000, subdirs: new Map(), files: [] } };
  let nextDirId = 0xf001;
  for (const [path, data] of entries) {
    const parts = path.split('/');
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const nextPath = cur ? `${cur}/${parts[i]}` : parts[i];
      if (!dirs[nextPath]) {
        const id = nextDirId++;
        dirs[nextPath] = { id, parent: dirs[cur].id, subdirs: new Map(), files: [] };
        dirs[cur].subdirs.set(parts[i], id);
      }
      cur = nextPath;
    }
    dirs[cur].files.push({ name: parts[parts.length - 1], data });
  }
  const dirList = Object.values(dirs).sort((a, b) => a.id - b.id);
  const fileDatas = [];
  const fntHeadSize = dirList.length * 8;
  const fntBody = [];
  for (const d of dirList) {
    d.tableOff = fntHeadSize + fntBody.length;
    d.firstFileId = fileDatas.length;
    for (const [name, subId] of d.subdirs) {
      fntBody.push(0x80 | name.length, ...[...name].map((c) => c.charCodeAt(0)), subId & 0xff, subId >> 8);
    }
    for (const f of d.files) {
      fntBody.push(f.name.length, ...[...f.name].map((c) => c.charCodeAt(0)));
      fileDatas.push(f.data);
    }
    fntBody.push(0);
  }
  const fnt = new Uint8Array(fntHeadSize + fntBody.length);
  for (const d of dirList) {
    const o = (d.id & 0xfff) * 8;
    put32(fnt, o, d.tableOff);
    put16(fnt, o + 4, d.firstFileId);
    put16(fnt, o + 6, d.parent ?? dirList.length);
  }
  fnt.set(fntBody, fntHeadSize);

  const arm9Off = 0x1000;
  const fntOff = (arm9Off + arm9.length + 0x1ff) & ~0x1ff;
  const fatOff = (fntOff + fnt.length + 0x1ff) & ~0x1ff;
  const fatSize = fileDatas.length * 8;
  let dataPos = (fatOff + fatSize + 0x1ff) & ~0x1ff;
  const fat = new Uint8Array(fatSize);
  const slices = [];
  fileDatas.forEach((d, i) => {
    put32(fat, i * 8, dataPos);
    put32(fat, i * 8 + 4, dataPos + d.length);
    slices.push([dataPos, d]);
    dataPos = (dataPos + d.length + 0x1ff) & ~0x1ff;
  });

  const rom = new Uint8Array(dataPos + 0x200);
  rom.set([...code].map((c) => c.charCodeAt(0)), 12);
  put32(rom, 0x20, arm9Off);
  put32(rom, 0x28, 0x02000000);
  put32(rom, 0x2c, arm9.length);
  put32(rom, 0x40, fntOff);
  put32(rom, 0x44, fnt.length);
  put32(rom, 0x48, fatOff);
  put32(rom, 0x4c, fat.length);
  rom.set(arm9, arm9Off);
  rom.set(fnt, fntOff);
  rom.set(fat, fatOff);
  for (const [pos, d] of slices) rom.set(d, pos);
  return rom;
}

// ---- Gen 3 ------------------------------------------------------------------------------------------------

test('Gen 3 (Emerald + expanded hack): extracts methods, merges weights, skips rate=0, resolves readLocation().mapKey', () => {
  const rom = new Uint8Array(0x40000);
  put32(rom, 0, 0xea00002e);
  rom[0xb2] = 0x96;
  rom.set([...'BPEE'].map((c) => c.charCodeAt(0)), 0xac);

  // Build synthetic wild slots at 0x1000+
  let cur = 0x1000;
  const writeInfo = (rate, slots) => {
    const arr = cur;
    slots.forEach(([mn, mx, sp], i) => {
      rom[arr + i * 4] = mn;
      rom[arr + i * 4 + 1] = mx;
      put16(rom, arr + i * 4 + 2, sp);
    });
    cur += slots.length * 4;
    const info = cur;
    rom[info] = rate;
    put32(rom, info + 4, 0x08000000 + arr);
    cur += 8;
    return 0x08000000 + info;
  };

  // Map 0.16 (Route 101): land=20, water=4, rock=0 (with 0-lv CFRU-style placeholders), fish=5
  const land101 = writeInfo(20, [
    [2, 2, 277], [2, 2, 277], // 20% + 20% = 40%
    [3, 3, 288], [3, 3, 288], // Zigzagoon (internal 288) 10%+10%
    [3, 3, 288], [3, 4, 288], // + 10%+10% = 40%
    [4, 4, 286], [4, 4, 286],
    [4, 4, 286], [4, 4, 286],
    [4, 5, 286], [5, 5, 286], // 5+5+4+4+1+1 = 20%
  ]);
  const water101 = writeInfo(4, [[10, 20, 72], [15, 25, 72], [20, 30, 72], [25, 30, 129], [25, 35, 129]]);
  const zeroPlaceholder = writeInfo(0, Array.from({ length: 5 }, () => [0, 0, 72]));
  const fish101 = writeInfo(5, [
    [5, 10, 129], [5, 10, 118], // Old Rod: 70% Magikarp, 30% Goldeen
    [10, 20, 129], [15, 25, 72], [20, 25, 72], // Good Rod: 60% Magikarp, 40% Tentacool
    [25, 35, 349], [30, 35, 318], [30, 35, 318], [35, 40, 318], [35, 40, 318], // Super Rod
  ]);
  const dummyLand = writeInfo(20, Array.from({ length: 12 }, () => [5, 6, 288]));

  // Header table of 24 entries at 0x8000 (minimum 20 entries), terminated with 0xFF, 0xFF
  const tableOff = 0x8000;
  for (let i = 0; i < 24; i++) {
    const o = tableOff + i * 20;
    rom[o] = 0;
    rom[o + 1] = i === 0 ? 16 : 30 + i;
    put32(rom, o + 4, i === 0 ? land101 : dummyLand);
    if (i === 0) {
      put32(rom, o + 8, water101);
      put32(rom, o + 12, zeroPlaceholder);
      put32(rom, o + 16, fish101);
    }
  }
  rom[tableOff + 24 * 20] = 0xff;
  rom[tableOff + 24 * 20 + 1] = 0xff;

  const w = gen3Wild(rom, { gen3Index, mapsec: { '0.16': 16 } });
  assert.ok(w);
  assert.equal(w.gen, 3);
  assert.equal(w.family, 'rse');
  const r101 = wildForLocation(w, { gen: 3, id: 16, mapKey: '0.16' });
  assert.ok(r101?.methods);
  const sp277 = gen3Index[277];
  const sp288 = gen3Index[288];
  const sp286 = gen3Index[286];
  assert.deepEqual(r101.methods.grass, [
    [sp277, 40, 2, 2],
    [sp288, 40, 3, 4],
    [sp286, 20, 4, 5],
  ].sort((a, b) => b[1] - a[1] || a[2] - b[2] || a[0] - b[0]));
  assert.equal(r101.methods.rockSmash, undefined, 'rate=0 method omitted');
  assert.deepEqual(r101.methods.oldRod, [[129, 70, 5, 10], [118, 30, 5, 10]]);
  assert.deepEqual(r101.methods.goodRod, [[129, 60, 10, 20], [72, 40, 15, 25]].sort((a, b) => b[1] - a[1]));
  assert.equal(r101.methods.surf[0][0], gen3Index[72]);
  assert.equal(r101.methods.surf[0][1], 95);

  // MAPSEC fallback works without mapKey
  assert.deepEqual(wildForLocation(w, { gen: 3, id: 16 }), r101);

  // Expanded speciesMap + forms support
  const exp = romWild(rom, {
    speciesMap: { engine: 'expanded', map: Object.assign([], { 288: 718, 286: 777 }), forms: { 288: 2 } },
    mapsec: { '0.16': 16 },
  });
  const expR101 = wildForLocation(exp, { gen: 3, id: 16, mapKey: '0.16' });
  assert.ok(expR101.methods.grass.some(([sp, , , , form]) => sp === 718 && form === 2));

  // readLocation retail Emerald populates mapKey from SaveBlock1
  const emEntry = addresses.games.find((g) => g.id === 'emerald_us');
  const emRam = bus({
    0x03005d8c: [0x00, 0x5a, 0x02, 0x02], // gSaveBlock1Ptr -> 0x02025a00
    0x02025a00: [5, 0, 4, 0, 0, 16], // pos=(5,4), map=0.16
    0x02037318: [0x00, 0x00, 0x20, 0x08, 0x00, 0x01, 0x20, 0x08, ...Array(12).fill(0), 16, 0, 0, 0], // gMapHeader sec=16
  });
  assert.deepEqual(readLocation(maps, emEntry, emRam), { id: 16, map: 16, mapKey: '0.16', gen: 3 });

  // Without SaveBlock1 (string id call), preserves { id, map }
  const emMin = bus({ 0x02037318: [0x00, 0x00, 0x20, 0x08, 0x00, 0x01, 0x20, 0x08, ...Array(12).fill(0), 16, 0, 0, 0] });
  assert.deepEqual(readLocation(maps, 'emerald_us', emMin), { id: 16, map: 16, gen: 3 });
});

// ---- Gen 4 ------------------------------------------------------------------------------------------------

test('Gen 4 (HGSS & Platinum): extracts time-of-day variants, collapses identical times, handles DP/Pt min/max lv', () => {
  // Build ARM9 with 120 map headers starting at 0x100
  const makeArm9 = (hgss) => {
    const arm9 = new Uint8Array(0x2000);
    const base = 0x100;
    for (let i = 0; i < 120; i++) {
      const o = base + i * 24;
      put16(arm9, o + (hgss ? 12 : 10), 1050);
      put16(arm9, o + (hgss ? 14 : 12), 1050);
      if (hgss) arm9[o] = i === 1 ? 0 : i === 2 ? 1 : 0xff;
      else put16(arm9, o + 0x0e, i === 1 ? 0 : 0xffff);
      arm9[o + 0x12] = i % 50;
    }
    return arm9;
  };

  // HGSS (196-byte entries): file 0 varies by time, file 1 identical across morning/day/night
  const hg0 = new Uint8Array(196);
  hg0[0] = 30; hg0[1] = 10; hg0[2] = 20; hg0[3] = 25; hg0[4] = 55; hg0[5] = 85;
  for (let i = 0; i < 12; i++) {
    hg0[0x08 + i] = 3;
    put16(hg0, 0x14 + i * 2, i === 0 ? 163 : 16); // Morning has Hoothoot (20%)
    put16(hg0, 0x2c + i * 2, 16); // Day all Pidgey
    put16(hg0, 0x44 + i * 2, 19); // Night all Rattata
  }
  for (let i = 0; i < 5; i++) {
    hg0.set([10, 15], 0x64 + i * 4); put16(hg0, 0x64 + i * 4 + 2, 60);
    hg0.set([5, 10], 0x80 + i * 4); put16(hg0, 0x80 + i * 4 + 2, 129);
    hg0.set([15, 20], 0x94 + i * 4); put16(hg0, 0x94 + i * 4 + 2, 118);
    hg0.set([25, 40], 0xa8 + i * 4); put16(hg0, 0xa8 + i * 4 + 2, 130);
  }
  hg0.set([8, 12], 0x78); put16(hg0, 0x7a, 74);
  hg0.set([10, 14], 0x7c); put16(hg0, 0x7e, 213);

  const hg1 = new Uint8Array(196);
  hg1[0] = 25;
  for (let i = 0; i < 12; i++) {
    hg1[0x08 + i] = 5;
    put16(hg1, 0x14 + i * 2, 19);
    put16(hg1, 0x2c + i * 2, 19);
    put16(hg1, 0x44 + i * 2, 19);
  }
  const hgRom = buildNdsRom('IPKE', makeArm9(true), {
    'a/0/3/7': buildNarc([hg0, hg1]),
  });
  const hgWild = romWild(hgRom);
  assert.equal(hgWild.gen, 4);
  assert.equal(hgWild.family, 'hgss');
  const route1 = wildForLocation(hgWild, { gen: 4, map: 1 });
  assert.equal(route1.variantKind, 'time');
  assert.deepEqual(route1.variants.morning.grass, [[16, 80, 3, 3], [163, 20, 3, 3]]);
  assert.deepEqual(route1.variants.day.grass, [[16, 100, 3, 3]]);
  assert.deepEqual(route1.variants.night.grass, [[19, 100, 3, 3]]);
  assert.deepEqual(route1.variants.day.rockSmash, [[74, 90, 8, 12], [213, 10, 10, 14]]);
  assert.deepEqual(route1.variants.day.surf, [[60, 100, 10, 15]]);
  assert.deepEqual(route1.variants.day.oldRod, [[129, 100, 5, 10]]);
  const route2 = wildForLocation(hgWild, { gen: 4, map: 2 });
  assert.equal(route2.variantKind, undefined, 'identical time tables collapse');
  assert.deepEqual(route2.methods.grass, [[19, 100, 5, 5]]);

  // Platinum (424-byte entry): Day/Night replace slots 2 & 3; Surf/Rod store [maxLv, minLv]
  const pt0 = new Uint8Array(424);
  put32(pt0, 0x00, 30);
  for (let i = 0; i < 12; i++) {
    put32(pt0, 0x04 + i * 8, 2 + (i % 2));
    put32(pt0, 0x04 + i * 8 + 4, 396); // Starly across all base slots
  }
  put32(pt0, 0x6c, 399); put32(pt0, 0x70, 399); // Day slots 2,3 = Bidoof (20%)
  put32(pt0, 0x74, 401); put32(pt0, 0x78, 401); // Night slots 2,3 = Kricketot (20%)
  put32(pt0, 0xcc, 10); // Surf rate
  for (let i = 0; i < 5; i++) {
    pt0[0xd0 + i * 8] = 30; // maxLv FIRST!
    pt0[0xd0 + i * 8 + 1] = 20; // minLv SECOND!
    put32(pt0, 0xd0 + i * 8 + 4, 418);
  }
  put32(pt0, 0x124, 25); // Old Rod
  for (let i = 0; i < 5; i++) {
    pt0[0x128 + i * 8] = 6;
    pt0[0x128 + i * 8 + 1] = 3;
    put32(pt0, 0x128 + i * 8 + 4, 129);
  }
  const ptRom = buildNdsRom('CPUE', makeArm9(false), {
    'fielddata/encountdata/pl_enc_data.narc': buildNarc([pt0]),
  });
  const ptWild = romWild(ptRom);
  assert.equal(ptWild.gen, 4);
  assert.equal(ptWild.family, 'pt');
  const ptMap = wildForLocation(ptWild, { gen: 4, map: 1 });
  assert.equal(ptMap.variantKind, 'time');
  assert.deepEqual(ptMap.variants.morning.grass, [[396, 100, 2, 3]]);
  assert.deepEqual(ptMap.variants.day.grass, [[396, 80, 2, 3], [399, 20, 2, 3]]);
  assert.deepEqual(ptMap.variants.night.grass, [[396, 80, 2, 3], [401, 20, 2, 3]]);
  assert.deepEqual(ptMap.variants.morning.surf, [[418, 100, 20, 30]]);
  assert.deepEqual(ptMap.variants.morning.oldRod, [[129, 100, 3, 6]]);
});

// ---- Gen 5 ------------------------------------------------------------------------------------------------

test('Gen 5 (BW1 & BW2): extracts 7 methods, forms, 928-byte seasonal tables, and collapses uniform seasons', () => {
  const zones = new Uint8Array(60 * 48).fill(0);
  for (let z = 0; z < 60; z++) zones[z * 48 + 0x14] = 0xff;
  zones[10 * 48 + 0x14] = 0; // non-seasonal table with form bit
  zones[11 * 48 + 0x14] = 1; // 928-byte seasonal differing in winter
  zones[12 * 48 + 0x14] = 2; // 928-byte seasonal identical across all 4 -> collapsed

  const fillBlock = (b, off, { grassSp = 504, darkSp = 0, fishForm = 0, noGrass = false } = {}) => {
    if (!noGrass) b[off + 0] = 10;
    if (darkSp) b[off + 1] = 10;
    b[off + 5] = 20; // fish
    for (let i = 0; i < 12; i++) {
      if (!noGrass) {
        put16(b, off + 8 + i * 4, i < 6 ? grassSp : 509);
        b[off + 8 + i * 4 + 2] = 2;
        b[off + 8 + i * 4 + 3] = 4;
      }
      if (darkSp) {
        put16(b, off + 56 + i * 4, darkSp);
        b[off + 56 + i * 4 + 2] = 6;
        b[off + 56 + i * 4 + 3] = 7;
      }
    }
    for (let i = 0; i < 5; i++) {
      put16(b, off + 192 + i * 4, 550 | (fishForm << 11)); // Basculin Blue-Striped
      b[off + 192 + i * 4 + 2] = 15;
      b[off + 192 + i * 4 + 3] = 25;
    }
  };

  const e0 = new Uint8Array(232);
  fillBlock(e0, 0, { grassSp: 504, darkSp: 531, fishForm: 1 });

  const e1 = new Uint8Array(928);
  fillBlock(e1, 0, { grassSp: 585 }); // Spring
  fillBlock(e1, 232, { grassSp: 585 }); // Summer
  fillBlock(e1, 464, { grassSp: 585 }); // Autumn
  fillBlock(e1, 696, { noGrass: true }); // Winter (frozen, no grass)

  const e2 = new Uint8Array(928);
  for (let s = 0; s < 4; s++) fillBlock(e2, s * 232, { grassSp: 506 });

  const bw2 = buildNdsRom('IREO', new Uint8Array(0x200), {
    'a/0/1/2': buildNarc([zones]),
    'a/1/2/7': buildNarc([e0, e1, e2]),
  });
  const w2 = romWild(bw2);
  assert.equal(w2.gen, 5);
  assert.equal(w2.family, 'b2w2');
  const z10 = wildForLocation(w2, { gen: 5, map: 10 });
  assert.deepEqual(z10.methods.grass, [[504, 80, 2, 4], [509, 20, 2, 4]]);
  assert.deepEqual(z10.methods.darkGrass, [[531, 100, 6, 7]]);
  assert.deepEqual(z10.methods.fish, [[550, 100, 15, 25, 1]]);

  const z11 = wildForLocation(w2, { gen: 5, map: 11 });
  assert.equal(z11.variantKind, 'season');
  assert.ok(z11.variants[0].grass);
  assert.equal(z11.variants[3].grass, undefined);
  assert.ok(z11.variants[3].fish);

  const z12 = wildForLocation(w2, { gen: 5, map: 12 });
  assert.equal(z12.variantKind, undefined);
  assert.deepEqual(z12.methods.grass, [[506, 80, 2, 4], [509, 20, 2, 4]]);
  assert.equal(wildForLocation(w2, { gen: 5, map: 0 }), null);

  // BW1 uses a/1/2/6
  const bw1 = buildNdsRom('IRBO', new Uint8Array(0x200), {
    'a/0/1/2': buildNarc([zones]),
    'a/1/2/6': buildNarc([e0]),
  });
  const w1 = romWild(bw1);
  assert.equal(w1.family, 'bw');
  assert.ok(wildForLocation(w1, { gen: 5, map: 10 }));
});

// ---- Helpers, cache, & UI wiring -------------------------------------------------------------------------

test('helpers (currentSeason, currentTimeOfDay, nextHere, ROMDATA_NONE, wiring)', () => {
  assert.equal(currentSeason(new Date(2026, 0, 1)), 0);
  assert.equal(currentSeason(new Date(2026, 1, 1)), 1);
  assert.equal(currentSeason(new Date(2026, 2, 1)), 2);
  assert.equal(currentSeason(new Date(2026, 3, 1)), 3);
  assert.equal(currentSeason(new Date(2026, 4, 1)), 0);

  assert.equal(currentTimeOfDay(new Date(2026, 0, 1, 6)), 'morning');
  assert.equal(currentTimeOfDay(new Date(2026, 0, 1, 14)), 'day');
  assert.equal(currentTimeOfDay(new Date(2026, 0, 1, 22)), 'night');
  assert.equal(currentTimeOfDay(new Date(2026, 0, 1, 2)), 'night');

  assert.ok('wild' in ROMDATA_NONE && ROMDATA_NONE.wild === null);
  assert.deepEqual(fromRomCache({ wild: { gen: 5, tables: [], byMap: {} } }).wild, { gen: 5, tables: [], byMap: {} });

  // nextHere triggers new reference when sub-map (`map` / `mapKey`) changes within same named place
  const a = { gen: 3, id: 16, name: 'Granite Cave', mapKey: '24.7' };
  const same = nextHere(a, { gen: 3, id: 16, name: 'Granite Cave', mapKey: '24.7' });
  assert.equal(same, a);
  const diff = nextHere(a, { gen: 3, id: 16, name: 'Granite Cave', mapKey: '24.8' });
  assert.notEqual(diff, a);
  assert.equal(diff.mapKey, '24.8');

  const g5a = { gen: 5, id: 124, name: 'Pinwheel Forest', map: 55 };
  const g5b = nextHere(g5a, { gen: 5, id: 124, name: 'Pinwheel Forest', map: 56 });
  assert.notEqual(g5b, g5a);

  assert.ok(METHOD_ORDER.includes('darkGrass') && METHOD_ORDER.includes('superRod'));

  const playSrc = readFileSync(new URL('../web/views/play.mjs', import.meta.url), 'utf8');
  for (const needle of ['WildPanel', 'useWildPanelCollapsed', 'romWildNow', 'wildForLocation']) {
    assert.ok(playSrc.includes(needle), needle);
  }
  const panelSrc = readFileSync(new URL('../web/views/session-info.mjs', import.meta.url), 'utf8');
  for (const needle of ['WildPanel', 'useWildPanelCollapsed', 'wild.seasonSpring', 'wild.timeMorning', 'dupeOf']) {
    assert.ok(panelSrc.includes(needle), needle);
  }
});
