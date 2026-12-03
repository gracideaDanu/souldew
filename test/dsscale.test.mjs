import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validDsScale, validGfxLook, validDsTouchMode, hostArgs, findSdatRange } from '../server/lib/native.mjs';
import { dsWideAddr, applyDsWideRam, RATIO_4_3, RATIO_16_9 } from '../web/lib/dswide.mjs';
import { dsWorldTable, dsPointers, dsWatchRanges, dsReadFrame, Displayed, dsPlayer, dsDrawable, DS_FAMILIES, findG3dGlb } from '../shared/worldds.mjs';
import { FAMILIES } from '../shared/world.mjs';
import { linkWith } from '../shared/playtogether.mjs';

test('validDsScale accepts 1..4, 6 and defaults invalid values to 1', () => {
  for (const n of [1, 2, 3, 4, 6]) assert.equal(validDsScale(n), n);
  assert.equal(validDsScale('6'), 6);
  for (const bad of [0, -1, 5, 7, 8, 'abc', null, undefined, NaN]) assert.equal(validDsScale(bad), 1);
});

test('dsWideAddr and applyDsWideRam patch 4:3 -> 16:9 and restore 16:9 -> 4:3', () => {
  assert.equal(dsWideAddr('IREO'), 0x0226FE50);
  assert.equal(dsWideAddr('ZZZZ'), null);

  let mem = RATIO_4_3;
  const emu = {
    read: (addr) => {
      assert.equal(addr, 0x0226FE50);
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, mem, true);
      return b;
    },
    write: (addr, bytes) => {
      assert.equal(addr, 0x0226FE50);
      mem = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
      return true;
    },
  };
  assert.equal(applyDsWideRam(emu, 'IREO', true), true);
  assert.equal(mem, RATIO_16_9);
  assert.equal(applyDsWideRam(emu, 'IREO', false), true);
  assert.equal(mem, RATIO_4_3);

  mem = 0x12345678;
  assert.equal(applyDsWideRam(emu, 'IREO', true), false);
  assert.equal(mem, 0x12345678);
});

test('validGfxLook accepts known shader modes and defaults invalid values to crisp', () => {
  for (const m of ['crisp', 'smooth', 'xbr', 'scanlines', 'lcd']) assert.equal(validGfxLook(m), m);
  for (const bad of ['', 'crt', null, undefined, 123]) assert.equal(validGfxLook(bad), 'crisp');
});

test('validDsTouchMode accepts known second-screen modes and defaults to fulldex', () => {
  for (const m of ['fulldex', 'dock', 'corner', 'center']) assert.equal(validDsTouchMode(m), m);
  for (const bad of ['', 'split', null, undefined, 42]) assert.equal(validDsTouchMode(bad), 'fulldex');
});

test('hostArgs emits software mode at 1x and OpenGL HD options at 2x..4x for nds', () => {
  const base = { system: 'nds', core: 'melondsds_libretro.dll', rom: 'game.nds', saveDir: '/save', systemDir: '/sys' };
  const a1 = hostArgs({ ...base, dsScale: 1 });
  assert.ok(a1.includes('melonds_render_mode=software'));
  assert.ok(!a1.some((x) => x.startsWith('melonds_opengl_resolution=')));

  const a6 = hostArgs({ ...base, dsScale: 6 });
  assert.ok(a6.includes('melonds_render_mode=opengl'));
  assert.ok(a6.includes('melonds_opengl_resolution=6'));
  assert.ok(a6.includes('melonds_opengl_better_polygons=enabled'));
  assert.ok(a6.includes('melonds_opengl_filtering=nearest'));
});

test('hostArgs ignores dsScale for non-DS systems', () => {
  const gba = hostArgs({ system: 'gba', core: 'mgba_libretro.dll', rom: 'game.gba', saveDir: '/save', systemDir: '/sys', dsScale: 4 });
  assert.ok(!gba.some((x) => x.includes('melonds_')));
});

test('findSdatRange locates the SDAT slice from an NDS NitroFS FAT', () => {
  const dir = mkdtempSync(join(tmpdir(), 'souldew-sdat-'));
  try {
    const file = join(dir, 'test.nds');
    const buf = Buffer.alloc(0x400);
    buf.writeUInt32LE(0x200, 0x48); // fatOff
    buf.writeUInt32LE(16, 0x4c); // fatSize (2 entries)
    buf.writeUInt32LE(0x240, 0x200);
    buf.writeUInt32LE(0x2a0, 0x204);
    buf.write('TEST', 0x240, 'ascii');
    buf.writeUInt32LE(0x300, 0x208);
    buf.writeUInt32LE(0x380, 0x20c);
    buf.write('SDAT', 0x300, 'ascii');
    writeFileSync(file, buf);
    assert.deepEqual(findSdatRange(file), { start: 0x300, end: 0x380 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Gen 5 Black 2 Shared World table, RAM reader, and Play together compatibility', () => {
  const pair = linkWith(
    { id: 'pokemon-black-2', root: 'pokemon-black-2', gen: 5, system: 'nds' },
    { id: 'pokemon-black-2', root: 'pokemon-black-2', gen: 5, system: 'nds' },
  );
  assert.equal(pair.world, true);

  const entry = {
    id: 'black2_us',
    gen: 5,
    world: {
      family: 'bw2',
      g3dGlb: '0x02143A0C',
      mainPtr: '0x02000024',
      zoneOffset: '0x41B5C',
      mmdlPtr: '0x0230C644',
      inBattleAddr: '0x021B5138',
      overworldVal: '0x2800',
    },
  };
  const t = dsWorldTable(entry);
  assert.equal(t.gen, 5);
  assert.equal(t.fam, 24);

  const ram = new Uint8Array(0x400000);
  const dv = new DataView(ram.buffer);
  const w32 = (a, v) => dv.setUint32(a - 0x02000000, v >>> 0, true);
  const w16 = (a, v) => dv.setUint16(a - 0x02000000, v & 0xffff, true);
  w32(0x02000024, 0x02204CC4);
  w16(0x02204CC4 + 0x41B5C, 427);
  w16(0x021B5138, 0x2800);
  w32(0x02143A0C + 8 + 0, 2 * 4096);
  w32(0x02143A0C + 8 + 20, 3 * 4096);
  w32(0x02143A0C + 8 + 44, -4096);
  const mmdl = 0x0223E4A4;
  w32(0x0230C644, mmdl);
  w32(mmdl + 0x00, 0x23);
  w32(mmdl + 0x08, 0xff);
  w32(mmdl + 0x0c, 0xe7);
  w16(mmdl + 0x18, 1);
  w16(mmdl + 0x3c, 44);
  w16(mmdl + 0x3e, 1);
  w16(mmdl + 0x40, 765);
  w32(mmdl + 0x44, 712 * 4096);
  w32(mmdl + 0x48, 16 * 4096);
  w32(mmdl + 0x4c, 12248 * 4096);

  const read = (a, n) => ram.subarray(a - 0x02000000, a - 0x02000000 + n);
  const ptr = dsPointers(t, read);
  assert.deepEqual(ptr, { obj: mmdl, zoneAddr: 0x02204CC4 + 0x41B5C });
  assert.equal(dsWatchRanges(t, ptr).length, 5);
  const frame = dsReadFrame(t, read, ptr);
  assert.equal(frame.fc, null);
  assert.equal(dsDrawable(frame), true);
  const p = dsPlayer(t, frame);
  assert.equal(p.map, 427);
  assert.equal(p.x, 712);
  assert.equal(p.y, 12248);
  assert.equal(p.gender, 0);
});

test('Gen 5 Displayed delays geometry by frameLag frames and catches up when stopped or fast-forwarding', () => {
  const d = new Displayed({ frameLag: 2 });
  assert.equal(d.feed({ fc: null, C: [10] }, 100).C[0], 10);
  assert.equal(d.feed({ fc: null, C: [12] }, 101).C[0], 10);
  assert.equal(d.feed({ fc: null, C: [14] }, 102).C[0], 10); // f=102 picks f=100
  assert.equal(d.feed({ fc: null, C: [16] }, 103).C[0], 12); // f=103 picks f=101
  assert.equal(d.feed({ fc: null, C: [18] }, 104).C[0], 14);
  assert.equal(d.feed({ fc: null, C: [18] }, 105).C[0], 16);
  assert.equal(d.feed({ fc: null, C: [18] }, 106).C[0], 18); // caught up after stopping
  assert.equal(d.feed({ fc: null, C: [40] }, 120).C[0], 40); // fast-forward jump snaps rather than serving stale f=106
});

test('Gen 5 Black/White 1 Shared World table, heap-scanned MMDL reader, objCodes, indoor 30fps filter, and findG3dGlb', () => {
  const b1 = { id: 'pokemon-black', root: 'pokemon-black', gen: 5, system: 'nds' };
  const w1 = { id: 'pokemon-white', root: 'pokemon-white', gen: 5, system: 'nds' };
  const b2 = { id: 'pokemon-black-2', root: 'pokemon-black-2', gen: 5, system: 'nds' };
  assert.equal(linkWith(b1, b1).world, true);
  assert.equal(linkWith(b1, w1).world, true);
  assert.deepEqual(linkWith(b1, b2), { trade: true, battle: true, world: false, why: null });

  const addresses = JSON.parse(readFileSync(new URL('../shared/data/addresses.json', import.meta.url), 'utf8'));
  const entry = (id) => addresses.games.find((g) => g.id === id);
  const tB = dsWorldTable(entry('black_us'));
  const tW = dsWorldTable(entry('white_us'));
  const tW2 = dsWorldTable(entry('white2_us'));
  assert.equal(tB.fam, 23);
  assert.equal(DS_FAMILIES.bw, FAMILIES.bw);
  assert.equal(tB.zoneAddr, 0x022592B2);
  assert.equal(tB.overworldVal, 0x2800);
  assert.equal(tB.mmodel, 'a/0/4/9');
  assert.deepEqual(tB.sprites.walk, [6, 9]);
  assert.equal(tW.fam, 23);
  assert.equal(tW.zoneAddr, 0x022592D2);
  assert.equal(tW.overworldVal, 0xF841);
  assert.equal(tW2.inBattleAddr, 0x021B5178);
  assert.equal(tW2.overworldVal, 0xFAE3);

  const ram = new Uint8Array(0x400000);
  const dv = new DataView(ram.buffer);
  const w32 = (a, v) => dv.setUint32(a - 0x02000000, v >>> 0, true);
  const w16 = (a, v) => dv.setUint16(a - 0x02000000, v & 0xffff, true);
  w16(0x022592B2, 389); // Nuvema Town
  w16(0x021D0798, 0x2800);
  w32(0x02148B4C + 8 + 0, Math.round(2.0657 * 4096));
  w32(0x02148B4C + 8 + 20, Math.round(2.7539 * 4096));
  w32(0x02148B4C + 8 + 44, -4096);
  // Real indoor/outdoor rotated camera in C (+0x44 in g+8..0x7c => 0x02148B4C + 0x4C)
  w32(0x02148B4C + 0x4C + 0, 4096);
  w32(0x02148B4C + 0x4C + 16, Math.round(0.6074 * 4096));
  w32(0x02148B4C + 0x4C + 20, Math.round(0.7942 * 4096));
  w32(0x02148B4C + 0x4C + 28, Math.round(-0.7942 * 4096));
  w32(0x02148B4C + 0x4C + 32, Math.round(0.6074 * 4096));
  w32(0x02148B4C + 0x4C + 36, -12520 * 4096);
  w32(0x02148B4C + 0x4C + 40, Math.round(9521.5 * 4096));
  w32(0x02148B4C + 0x4C + 44, Math.round(-7521.2 * 4096));

  // Uninitialized false-positive MMDL with zero objCode (must be skipped!)
  const bogus = 0x02240100;
  w32(bogus + 0x00, 1);
  w32(bogus + 0x08, 0xff);
  w32(bogus + 0x0c, 0);
  // Real player MMDL found by heap scan
  const mmdl = 0x022526E4;
  w32(mmdl + 0x00, 0x23);
  w32(mmdl + 0x08, 0xff);
  w32(mmdl + 0x0c, 1); // Hilbert walk
  w16(mmdl + 0x18, 1); // South
  w16(mmdl + 0x3c, 782);
  w16(mmdl + 0x3e, 0);
  w16(mmdl + 0x40, 749);
  w32(mmdl + 0x44, 12520 * 4096);
  w32(mmdl + 0x48, 0);
  w32(mmdl + 0x4c, 11992 * 4096);

  const read = (a, n) => ram.subarray(a - 0x02000000, a - 0x02000000 + n);
  const ptr = dsPointers(tB, read);
  assert.deepEqual(ptr, { obj: mmdl, zoneAddr: 0x022592B2 });
  const ranges = dsWatchRanges(tB, ptr);
  assert.equal(ranges.length, 4);
  assert.ok(ranges.reduce((n, x) => n + x[1], 0) <= 512);

  for (const [objCode, wantGender, wantKind] of [
    [1, 0, 'walk'], [2, 0, 'bike'], [3, 0, 'surf'],
    [4, 1, 'walk'], [5, 1, 'bike'], [6, 1, 'surf'], [0x8b, 1, 'walk'],
  ]) {
    w32(mmdl + 0x0c, objCode);
    const fr = dsReadFrame(tB, read, ptr);
    assert.equal(fr.camValid, true);
    assert.equal(dsDrawable(fr), true);
    const pl = dsPlayer(tB, fr);
    assert.equal(pl.map, 389);
    assert.equal(pl.gender, wantGender, `objCode ${objCode} gender`);
    assert.equal(pl.kind, wantKind, `objCode ${objCode} kind`);
  }

  // Battle flag hides partners
  w16(0x021D0798, 0x2100);
  assert.equal(dsDrawable(dsReadFrame(tB, read, ptr)), false);
  w16(0x021D0798, 0x2800);

  // Identity camera matrix sets camValid: false without dropping single-frame running
  w32(0x02148B4C + 0x4C + 16, 4096);
  w32(0x02148B4C + 0x4C + 20, 0);
  w32(0x02148B4C + 0x4C + 28, 0);
  w32(0x02148B4C + 0x4C + 32, 4096);
  w32(0x02148B4C + 0x4C + 36, 0);
  w32(0x02148B4C + 0x4C + 40, 0);
  w32(0x02148B4C + 0x4C + 44, -128 * 4096);
  const badRead = dsReadFrame(tB, read, ptr);
  assert.equal(badRead.camValid, false);
  assert.equal(badRead.running, 1);

  // Displayed ignores alternating camValid: false (30fps interiors), suppresses after 4 in a row (2D submenus), recovers immediately
  const disp = new Displayed({ frameLag: 2 });
  const good = (v) => ({ fc: null, camValid: true, running: 1, C: [v] });
  const bad = { fc: null, camValid: false, running: 1, C: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, -128] };
  assert.equal(disp.feed(good(10), 10).C[0], 10);
  assert.equal(disp.feed(bad, 11).C[0], 10);
  assert.equal(disp.feed(good(12), 12).C[0], 10);
  assert.equal(disp.feed(bad, 13).C[0], 10); // target=11 -> latest valid <= 11 is f=10 (no identity!)
  assert.equal(disp.feed(good(14), 14).C[0], 12); // target=12 -> f=12
  assert.equal(disp.feed(bad, 15).C[0], 12);
  assert.equal(disp.feed(bad, 16).C[0], 14);
  assert.equal(disp.feed(bad, 17).C[0], 14);
  assert.equal(disp.feed(bad, 18).running, 0); // 4 consecutive bad frames -> hide in 2D submenu
  assert.equal(disp.shown.running, 0);
  const back = disp.feed(good(16), 19);
  assert.equal(back.running, 1);
  assert.equal(back.C[0], 16);

  // findG3dGlb detects NNS_G3dGlb from NNS_G3dGlbFlush literal pool signature
  const arm9 = new Uint8Array(64);
  const adv = new DataView(arm9.buffer);
  adv.setUint32(16, 0x17101610, true);
  adv.setUint32(20, 0x02148B4C, true);
  adv.setUint32(24, 0x32323232, true);
  adv.setUint32(28, 0x60293130, true);
  assert.equal(findG3dGlb(arm9), 0x02148B4C);
  adv.setUint32(20, 0x08000000, true); // outside Main RAM
  assert.equal(findG3dGlb(arm9), 0);
  assert.equal(findG3dGlb(new Uint8Array(32)), 0);
});
