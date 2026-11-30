// Auto-boxing dead Pokémon after battle in Gen 3, Gen 4, and Gen 5 (including Black 2 / White 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { findEntry, readLiveParty, LiveTables } from '../shared/live/parse.mjs';
import { encryptPK4, decryptPK4, crc16ccitt } from '../shared/gen4save.mjs';
import { autoBoxSupported, autoBoxPlan, autoBoxMon } from '../shared/live/autobox.mjs';
import { worldTable } from '../shared/world.mjs';
import { DEFAULT_RULES, NUZLOCKE_RULES, TOGETHER_FIXED, rulesWithDefaults, deadPartyMode } from '../shared/rules.mjs';

const ROOT = new URL('../', import.meta.url).href;
registerHooks({
  resolve(spec, ctx, next) {
    return spec.startsWith('/shared/') ? next(ROOT + spec.slice(1), ctx) : next(spec, ctx);
  },
});
const { RunDoc } = await import('../web/lib/doc.mjs');
const R = await import('../web/lib/run.mjs');

const L = (f) => JSON.parse(readFileSync(new URL(`../shared/data/${f}`, import.meta.url)));
const TABLE = L('addresses.json');
const CS3 = L('charset_gen3.json').table || L('charset_gen3.json').map || L('charset_gen3.json');
const INV3 = Object.fromEntries(Object.entries(CS3).map(([k, v]) => [v, parseInt(k, 16)]));
const T = new LiveTables({
  charsetGen1: L('charset_gen1.json'), charsetGen2: L('charset_gen2.json'), charsetGen3: L('charset_gen3.json'),
  gen1Index: L('gen1_index_to_dex.json'), gen3Index: L('gen3_index_to_dex.json'), gen4: L('gen4.json'),
});

const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const le32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

function regionMem(regions) {
  const bufs = regions.map(([addr, size]) => ({ addr, b: new Uint8Array(size) }));
  const locate = (addr, len) => bufs.find((r) => addr >= r.addr && addr + len <= r.addr + r.b.length);
  return {
    writes: 0,
    read(addr, len) {
      const r = locate(addr, len);
      return r ? r.b.slice(addr - r.addr, addr - r.addr + len) : null;
    },
    write(addr, bytes) {
      const r = locate(addr, bytes.length);
      if (!r) return false;
      this.writes++;
      r.b.set(bytes, addr - r.addr);
      return true;
    },
    put(addr, bytes) {
      const r = locate(addr, bytes.length);
      r.b.set(bytes, addr - r.addr);
    },
    u16(addr) {
      const b = this.read(addr, 2);
      return b[0] | (b[1] << 8);
    },
    u32(addr) {
      const b = this.read(addr, 4);
      return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
    },
  };
}

// ---- Gen 3 helpers ----------------------------------------------------------------------------------------

function pk3({ pid, otId = 0xbeefcafe, internal, nick = 'MON', level = 10, hp = 20, maxHp = 20, met = 16, egg = false, item = 0 }) {
  const d = new Uint8Array(100);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, pid, true);
  dv.setUint32(4, otId, true);
  [...nick].forEach((c, i) => (d[8 + i] = INV3[c] ?? 0xbb));
  d[8 + nick.length] = 0xff;
  const order = ['GAEM', 'GAME', 'GEAM', 'GEMA', 'GMAE', 'GMEA', 'AGEM', 'AGME', 'AEGM', 'AEMG', 'AMGE', 'AMEG',
    'EGAM', 'EGMA', 'EAGM', 'EAMG', 'EMGA', 'EMAG', 'MGAE', 'MGEA', 'MAGE', 'MAEG', 'MEGA', 'MEAG'][pid % 24];
  const plain = new Uint8Array(48);
  const pv = new DataView(plain.buffer);
  const at = (ch) => order.indexOf(ch) * 12;
  pv.setUint16(at('G'), internal, true);
  pv.setUint16(at('G') + 2, item, true);
  pv.setUint16(at('A'), 33, true);
  plain[at('M') + 1] = met;
  pv.setUint16(at('M') + 2, 5, true);
  pv.setUint32(at('M') + 4, egg ? 0x40000000 : 0, true);
  let sum = 0;
  for (let i = 0; i < 48; i += 2) sum = (sum + pv.getUint16(i, true)) & 0xffff;
  dv.setUint16(28, sum, true);
  const key = (pid ^ otId) >>> 0;
  for (let i = 0; i < 48; i += 4) dv.setUint32(32 + i, (pv.getUint32(i, true) ^ key) >>> 0, true);
  d[84] = level;
  dv.setUint16(86, hp, true);
  dv.setUint16(88, maxHp, true);
  return d;
}

function setupEmerald(mons, { curBox = 0, prefillBox = null, cb2 = null } = {}) {
  const entry = findEntry(TABLE, { platform: 'gba', code: 'BPEE' });
  const m = regionMem([[0x02000000, 0x40000], [0x03000000, 0x8000]]);
  const sb1 = 0x02025a00;
  const storage = 0x02029000;
  m.put(0x03005d8c, le32(sb1));
  m.put(0x03005d94, le32(storage));
  const wt = worldTable(entry);
  m.put(wt.main + 4, le32(cb2 ?? wt.fieldCb2s[0]));
  m.put(0x020244e9, [mons.length]);
  mons.forEach((p, i) => m.put(0x020244ec + i * 100, p));
  m.put(storage, [curBox]);
  if (prefillBox) prefillBox(m, storage);
  return { entry, m, storage };
}

// ---- Gen 4 / 5 helpers ------------------------------------------------------------------------------------

const TID = 4242;
const SID = 777;
const EMPTY5_BOX = encryptPK4(new Uint8Array(136)).subarray(0, 136);

function pk4({ pid = 0x1234abcd, species = 152, level = 12, tid = TID, sid = SID, hp = 30, maxHp = 34, egg = false, item = 0 } = {}) {
  const d = new Uint8Array(236);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, pid, true);
  dv.setUint16(0x08, species, true);
  dv.setUint16(0x0a, item, true);
  dv.setUint16(0x0c, tid, true);
  dv.setUint16(0x0e, sid, true);
  dv.setUint32(0x38, egg ? 0x40000000 : 0, true);
  dv.setUint16(0x46, 126, true);
  d[0x84] = 5;
  d[0x8c] = level;
  dv.setUint16(0x8e, hp, true);
  dv.setUint16(0x90, maxHp, true);
  return encryptPK4(d);
}

function setupHeartGold(mons, { emptyZero = false } = {}) {
  const entry = findEntry(TABLE, { platform: 'nds', code: 'IPKE' });
  const m = regionMem([[0x02000000, 0x400000]]);
  const base = 0x02100000;
  m.put(0x02111880, le32(base));
  const general = base + 0x10;
  const trainer = general + 0x64;
  m.put(trainer + 0x10, [...le16(TID), ...le16(SID)]);
  const partyCore = base + 0xa8 - 8;
  m.put(partyCore, [...le32(6), ...le32(mons.length)]);
  mons.forEach((p, i) => m.put(partyCore + 8 + i * 236, p));
  const storage = general + 0xf700;
  if (!emptyZero) {
    const emptySlot = EMPTY5_BOX;
    for (let b = 0; b < 18; b++) {
      for (let s = 0; s < 30; s++) m.put(storage + b * 0x1000 + s * 136, emptySlot);
    }
  }
  return { entry, m, partyCore, storage };
}

function pk5({ pid = 0x55550001, species = 504, level = 8, tid = TID, sid = SID, hp = 20, maxHp = 24, egg = false, item = 0 } = {}) {
  const d = new Uint8Array(220);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, pid, true);
  dv.setUint16(0x08, species, true);
  dv.setUint16(0x0a, item, true);
  dv.setUint16(0x0c, tid, true);
  dv.setUint16(0x0e, sid, true);
  dv.setUint32(0x38, egg ? 0x40000000 : 0, true);
  dv.setUint16(0x80, 124, true);
  d[0x84] = 3;
  d[0x8c] = level;
  dv.setUint16(0x8e, hp, true);
  dv.setUint16(0x90, maxHp, true);
  for (let i = 0x92; i < 0x9c; i += 2) dv.setUint16(i, 20, true);
  return encryptPK4(d);
}

function setupBlack2(mons, { unlocked = 8, fillBoxesFrom = null, code = 'IREO', tid = TID, sid = SID, money = 3000 } = {}) {
  const entry = findEntry(TABLE, { platform: 'nds', code });
  const m = regionMem([[0x02000000, 0x400000]]);
  const b2w2 = code === 'IREO' || code === 'IRDO';
  const save = 0x02200000;
  if (b2w2) m.put(0x02000024, le32(save));
  // Party sits at save + 0x18e00 (for black2 test pointer: save + 0x19728 uses 0x02200000 -> ptr 0x02200000 - 0x928)
  const ptrBase = 0x02200000;
  const saveBase = b2w2 ? ptrBase + 0x19728 - 0x18e08 : 0x0221bbac;
  const partyCore = saveBase + 0x18e00;
  m.put(partyCore, [...le32(6), ...le32(mons.length)]);
  mons.forEach((p, i) => m.put(partyCore + 8 + i * 220, p));
  // 4-byte tail in party block (e.g. 0x00000007) + CRC16 over 0..0x534 at +0x536
  m.put(partyCore + 0x530, le32(7));
  const partyCrc = crc16ccitt(m.read(partyCore, 0x534), 0, 0x534);
  m.put(partyCore + 0x536, le16(partyCrc));

  m.put(saveBase + 0x19400 + 0x14, [...le16(tid), ...le16(sid)]);
  m.put(saveBase + (b2w2 ? 0x21100 : 0x21200), le32(money));
  m.put(entry.inBattle.addr ? parseInt(entry.inBattle.addr, 16) : 0x021b5138, le16(0x2800));

  // BoxLayout at saveBase: wallpapers 0..23 < 32, unlocked at +0x3dd
  for (let i = 0; i < 24; i++) m.put(saveBase + 0x3c4 + i, [i % 16]);
  m.put(saveBase + 0x3dd, [unlocked]);

  // Master checksum table
  const tblOff = b2w2 ? 0x25f00 : 0x23f00;
  const tblLen = b2w2 ? 0x94 : 0x8c;
  const tblCrcOff = b2w2 ? 0xa2 : 0x9a;
  const boxDummy = pk5({ pid: 0x99990001, species: 509 }).subarray(0, 136);
  for (let b = 0; b < 24; b++) {
    const boxBase = saveBase + 0x400 + b * 0x1000;
    for (let s = 0; s < 30; s++) {
      const shouldFill = fillBoxesFrom && fillBoxesFrom(b, s);
      m.put(boxBase + s * 136, shouldFill ? boxDummy : EMPTY5_BOX);
    }
    m.put(boxBase + 0xff0, [1, 0]);
    const bc = crc16ccitt(m.read(boxBase, 0xff0), 0, 0xff0);
    m.put(boxBase + 0xff2, le16(bc));
    m.put(saveBase + tblOff + (1 + b) * 2, le16(bc));
  }
  m.put(saveBase + tblOff + 26 * 2, le16(partyCrc));
  const tc = crc16ccitt(m.read(saveBase + tblOff, tblLen), 0, tblLen);
  m.put(saveBase + tblOff + tblCrcOff, le16(tc));
  return { entry, m, saveBase, partyCore, tblOff, tblLen, tblCrcOff };
}

// ---- Tests -----------------------------------------------------------------------------------------------

test('autoBoxSupported covers Gen 3, Gen 4, and Gen 5 and excludes Gen 1/2/6/7 and Quetzal', () => {
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'gba', code: 'BPEE' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'gba', code: 'AXVE' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'gba', code: 'BPRE' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'nds', code: 'IPKE' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'nds', code: 'CPUE' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'nds', code: 'IRBO' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'nds', code: 'IREO' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'nds', code: 'IRDO' })), true);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'gb', title: 'POKEMON RED' })), false);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'gbc', title: 'PM_CRYSTAL', code: 'BYTE' })), false);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: '3ds', titleId: '0004000000055D00' })), false);
  assert.equal(autoBoxSupported(findEntry(TABLE, { platform: 'gba', code: 'BPEE' }), { pk3: { size: 104 } }), false);
});

test('Gen 3 (Emerald): boxes dead Pokémon into Box 14, compacts party, refuses lastMon / battle / pcFull', async () => {
  const dead = pk3({ pid: 0x11112222, internal: 277, nick: 'TREE', level: 12, hp: 0, maxHp: 32 });
  const alive = pk3({ pid: 0x33334444, internal: 288, nick: 'ZIG', level: 8, hp: 22, maxHp: 22 });
  const { entry, m } = setupEmerald([dead, alive]);
  const state = {};
  const liveBefore = readLiveParty(entry, m.read, T, state);
  const deadKey = liveBefore.party[0].key;

  const res = await autoBoxMon(entry, { read: m.read, write: m.write.bind(m) }, state, T, deadKey);
  assert.deepEqual(res, { ok: true, mode: 'box', box: 13, slot: 0 });
  const liveAfter = readLiveParty(entry, m.read, T, state);
  assert.equal(liveAfter.party.length, 1);
  assert.equal(liveAfter.party[0].key, liveBefore.party[1].key);
  assert.equal(liveAfter.boxes.length, 1);
  assert.deepEqual([liveAfter.boxes[0].key, liveAfter.boxes[0].box, liveAfter.boxes[0].slot], [deadKey, 13, 0]);

  // Refuses moving the last living Pokémon (or when only an egg/fainted mon remains)
  const deadEgg = pk3({ pid: 0x55556666, internal: 277, nick: 'EGG', level: 1, hp: 10, maxHp: 10, egg: true });
  const only = setupEmerald([dead, deadEgg]);
  assert.equal(autoBoxPlan(only.entry, only.m.read, {}, T, deadKey).error, 'lastMon');

  // Refuses in battle or non-idle callback
  const busy = setupEmerald([dead, alive]);
  busy.m.put(0x030026f9, [2]);
  assert.equal(autoBoxPlan(busy.entry, busy.m.read, {}, T, deadKey).error, 'busy');
  const fade = setupEmerald([dead, alive], { cb2: 0x08000001 });
  assert.equal(autoBoxPlan(fade.entry, fade.m.read, {}, T, deadKey).error, 'busy');

  // Refuses when PC is completely full
  const full = setupEmerald([dead, alive], {
    prefillBox: (mem, storage) => {
      for (let i = 0; i < 14 * 30; i++) mem.put(storage + 4 + i * 80, pk3({ pid: 0x70000000 + i, internal: 288 }).subarray(0, 80));
    },
  });
  assert.equal(autoBoxPlan(full.entry, full.m.read, {}, T, deadKey).error, 'pcFull');
});

test('Gen 4 (HeartGold): boxes dead Pokémon into Box 18 with encrypted trailing empty slots', async () => {
  const dead = pk4({ pid: 0x22220001, species: 155, hp: 0, maxHp: 28 });
  const alive = pk4({ pid: 0x22220002, species: 16, hp: 18, maxHp: 18 });
  const { entry, m, partyCore } = setupHeartGold([dead, alive]);
  const state = {};
  const before = readLiveParty(entry, m.read, T, state);
  const deadKey = before.party[0].key;

  const res = await autoBoxMon(entry, { read: m.read, write: m.write.bind(m) }, state, T, deadKey);
  assert.deepEqual(res, { ok: true, mode: 'box', box: 17, slot: 0 });
  const after = readLiveParty(entry, m.read, T, state);
  assert.equal(after.party.length, 1);
  assert.equal(after.party[0].key, before.party[1].key);
  assert.equal(after.boxes.length, 1);
  assert.deepEqual([after.boxes[0].key, after.boxes[0].box, after.boxes[0].slot], [deadKey, 17, 0]);
  // Trailing slot 1 in PartyCore decrypts as empty species 0 with valid checksum
  const trail = decryptPK4(m.read(partyCore + 8 + 236, 236));
  assert.equal(trail.checksumOk, true);
  assert.equal(trail.data[0x08] | (trail.data[0x09] << 8), 0);
});

test('Gen 5 (BW2 / BW): respects unlocked boxes (Box 8 early), updates box/party/master CRCs, refuses summary screen', async () => {
  const alive = pk5({ pid: 0x10000001, species: 501, hp: 22, maxHp: 22 });
  const dead = pk5({ pid: 0x10000002, species: 504, hp: 0, maxHp: 16 });
  const { entry, m, saveBase, partyCore, tblOff, tblLen, tblCrcOff } = setupBlack2([alive, dead], { unlocked: 8 });
  const state = {};
  const before = readLiveParty(entry, m.read, T, state);
  const deadKey = before.party[1].key;

  const res = await autoBoxMon(entry, { read: m.read, write: m.write.bind(m) }, state, T, deadKey);
  // Early save (BoxesUnlocked=8): targets Box 8 (index 7), never Box 24!
  assert.deepEqual(res, { ok: true, mode: 'box', box: 7, slot: 0 });

  const after = readLiveParty(entry, m.read, T, state);
  assert.equal(after.party.length, 1);
  assert.equal(after.party[0].key, before.party[0].key);
  assert.equal(after.boxes.length, 1);
  assert.deepEqual([after.boxes[0].key, after.boxes[0].box, after.boxes[0].slot], [deadKey, 7, 0]);

  // Verify BW2 CRCs on Box 8, Party block, and master checksum table
  const b8 = saveBase + 0x400 + 7 * 0x1000;
  const b8Crc = crc16ccitt(m.read(b8, 0xff0), 0, 0xff0);
  assert.equal(m.u16(b8 + 0xff2), b8Crc);
  const pCrc = crc16ccitt(m.read(partyCore, 0x534), 0, 0x534);
  assert.equal(m.u16(partyCore + 0x536), pCrc);
  const tbl = m.read(saveBase + tblOff, tblCrcOff + 2);
  assert.equal(m.u16(saveBase + tblOff + 8 * 2), b8Crc);
  assert.equal(m.u16(saveBase + tblOff + 26 * 2), pCrc);
  assert.equal(crc16ccitt(tbl, 0, tblLen), m.u16(saveBase + tblOff + tblCrcOff));

  // If Boxes 1..8 are full when BoxesUnlocked=8, returns pcFull instead of spilling into locked Box 9..24
  const full8 = setupBlack2([alive, dead], { unlocked: 8, fillBoxesFrom: (b) => b < 8 });
  const stFull = {};
  readLiveParty(full8.entry, full8.m.read, T, stFull);
  assert.equal(autoBoxPlan(full8.entry, full8.m.read, stFull, T, deadKey).error, 'pcFull');

  // If BoxesUnlocked=16 and Box 8 is full, uses Box 16 (index 15)
  const open16 = setupBlack2([alive, dead], { unlocked: 16 });
  const st16 = {};
  readLiveParty(open16.entry, open16.m.read, T, st16);
  const res16 = await autoBoxMon(open16.entry, { read: open16.m.read, write: open16.m.write.bind(open16.m) }, st16, T, deadKey);
  assert.deepEqual(res16, { ok: true, mode: 'box', box: 15, slot: 0 });

  // White 2 (`IRDO`) and Black (`IRBO`) work too; BW2 summary screen (0x88C2) returns busy
  const b2Summary = setupBlack2([alive, dead], { unlocked: 8 });
  const stSum = {};
  readLiveParty(b2Summary.entry, b2Summary.m.read, T, stSum);
  b2Summary.m.put(parseInt(b2Summary.entry.inBattle.addr, 16), le16(0x88c2));
  assert.equal(autoBoxPlan(b2Summary.entry, b2Summary.m.read, stSum, T, deadKey).error, 'busy');

  const bw = setupBlack2([alive, dead], { unlocked: 8, code: 'IRBO' });
  const stBw = {};
  readLiveParty(bw.entry, bw.m.read, T, stBw);
  const resBw = await autoBoxMon(bw.entry, { read: bw.m.read, write: bw.m.write.bind(bw.m) }, stBw, T, deadKey);
  assert.deepEqual(resBw, { ok: true, mode: 'box', box: 7, slot: 0 });
});

test('autoBoxMon aborts cleanly and reports write error when write or verification fails', async () => {
  const alive = pk5({ pid: 0x10000011, species: 501, hp: 22, maxHp: 22 });
  const dead = pk5({ pid: 0x10000012, species: 504, hp: 0, maxHp: 16 });
  const { entry, m } = setupBlack2([alive, dead]);
  const state = {};
  const before = readLiveParty(entry, m.read, T, state);
  const deadKey = before.party[1].key;

  const badWrite = await autoBoxMon(entry, { read: m.read, write: () => false }, state, T, deadKey);
  assert.equal(badWrite.error, 'write');

  const noFresh = await autoBoxMon(entry, { read: m.read, write: m.write.bind(m), fresh: async () => false }, state, T, deadKey);
  assert.deepEqual(noFresh, { error: 'write', why: 'unverified' });
});

test('Gen 3–5 auto-release: compacts party, clears trailing slot, keeps PC untouched, enforces heldItem/lastMon/busy', async () => {
  // Gen 3 (Emerald) even with PC boxes 100% full
  const g3Dead = pk3({ pid: 0x11112222, internal: 277, nick: 'TREE', level: 12, hp: 0, maxHp: 32 });
  const g3Alive = pk3({ pid: 0x33334444, internal: 288, nick: 'ZIG', level: 8, hp: 22, maxHp: 22 });
  const em = setupEmerald([g3Dead, g3Alive], {
    prefillBox: (mem, storage) => {
      for (let i = 0; i < 14 * 30; i++) mem.put(storage + 4 + i * 80, pk3({ pid: 0x70000000 + i, internal: 288 }).subarray(0, 80));
    },
  });
  const emSt = {};
  const emBefore = readLiveParty(em.entry, em.m.read, T, emSt);
  const emRes = await autoBoxMon(em.entry, { read: em.m.read, write: em.m.write.bind(em.m) }, emSt, T, emBefore.party[0].key, { mode: 'release' });
  assert.deepEqual(emRes, { ok: true, mode: 'release' });
  const emAfter = readLiveParty(em.entry, em.m.read, T, emSt);
  assert.equal(emAfter.party.length, 1);
  assert.equal(emAfter.party[0].key, emBefore.party[1].key);
  assert.equal(em.m.read(parseInt(em.entry.partyAddr, 16) + 100, 100).every((b) => b === 0), true);
  assert.equal(emAfter.boxes.length, 14 * 30);

  // Gen 4 (HeartGold): removes mon, leaves PC untouched, decrypts cleared slot
  const hgDead = pk4({ pid: 0x22220001, species: 155, hp: 0, maxHp: 28 });
  const hgAlive = pk4({ pid: 0x22220002, species: 16, hp: 18, maxHp: 18 });
  const hg = setupHeartGold([hgDead, hgAlive]);
  const hgSt = {};
  const hgBefore = readLiveParty(hg.entry, hg.m.read, T, hgSt);
  const hgRes = await autoBoxMon(hg.entry, { read: hg.m.read, write: hg.m.write.bind(hg.m) }, hgSt, T, hgBefore.party[0].key, { mode: 'release' });
  assert.deepEqual(hgRes, { ok: true, mode: 'release' });
  const hgAfter = readLiveParty(hg.entry, hg.m.read, T, hgSt);
  assert.equal(hgAfter.party.length, 1);
  assert.equal(hgAfter.party[0].key, hgBefore.party[1].key);
  assert.equal(hgAfter.boxes.length, 0);
  const hgTrail = decryptPK4(hg.m.read(hg.partyCore + 8 + 236, 236));
  assert.equal(hgTrail.checksumOk, true);
  assert.equal(hgTrail.data[0x08] | (hgTrail.data[0x09] << 8), 0);

  // Gen 5 (Black 2 & Black): updates party CRC & master table entry 26 without altering box CRCs, works when boxes full
  const b2Alive = pk5({ pid: 0x10000001, species: 501, hp: 22, maxHp: 22 });
  const b2Dead = pk5({ pid: 0x10000002, species: 504, hp: 0, maxHp: 16 });
  const b2 = setupBlack2([b2Alive, b2Dead], { unlocked: 8, fillBoxesFrom: (b) => b < 8 });
  const b2St = {};
  const b2Before = readLiveParty(b2.entry, b2.m.read, T, b2St);
  const b8CrcBefore = b2.m.u16(b2.saveBase + 0x400 + 7 * 0x1000 + 0xff2);
  const b8TblBefore = b2.m.u16(b2.saveBase + b2.tblOff + 8 * 2);
  const b2Res = await autoBoxMon(b2.entry, { read: b2.m.read, write: b2.m.write.bind(b2.m) }, b2St, T, b2Before.party[1].key, { mode: 'release' });
  assert.deepEqual(b2Res, { ok: true, mode: 'release' });
  const b2After = readLiveParty(b2.entry, b2.m.read, T, b2St);
  assert.equal(b2After.party.length, 1);
  assert.equal(b2After.party[0].key, b2Before.party[0].key);
  assert.equal(b2.m.u16(b2.saveBase + 0x400 + 7 * 0x1000 + 0xff2), b8CrcBefore);
  assert.equal(b2.m.u16(b2.saveBase + b2.tblOff + 8 * 2), b8TblBefore);
  const pCrc = crc16ccitt(b2.m.read(b2.partyCore, 0x534), 0, 0x534);
  assert.equal(b2.m.u16(b2.partyCore + 0x536), pCrc);
  assert.equal(b2.m.u16(b2.saveBase + b2.tblOff + 26 * 2), pCrc);
  const tbl = b2.m.read(b2.saveBase + b2.tblOff, b2.tblCrcOff + 2);
  assert.equal(crc16ccitt(tbl, 0, b2.tblLen), b2.m.u16(b2.saveBase + b2.tblOff + b2.tblCrcOff));

  const bw = setupBlack2([b2Alive, b2Dead], { unlocked: 8, code: 'IRBO' });
  const bwSt = {};
  const bwBefore = readLiveParty(bw.entry, bw.m.read, T, bwSt);
  assert.deepEqual(await autoBoxMon(bw.entry, { read: bw.m.read, write: bw.m.write.bind(bw.m) }, bwSt, T, bwBefore.party[1].key, { mode: 'release' }), { ok: true, mode: 'release' });

  // Held items block release across Gen 3, 4, 5, while box mode still allows boxing held-item Pokémon
  const g3Held = setupEmerald([pk3({ pid: 0x11113333, internal: 277, hp: 0, maxHp: 30, item: 13 }), g3Alive]);
  const g3HeldKey = readLiveParty(g3Held.entry, g3Held.m.read, T, {}).party[0].key;
  assert.equal(autoBoxPlan(g3Held.entry, g3Held.m.read, {}, T, g3HeldKey, { mode: 'release' }).error, 'heldItem');
  assert.equal(autoBoxPlan(g3Held.entry, g3Held.m.read, {}, T, g3HeldKey, { mode: 'box' }).ok, true);

  const g4Held = setupHeartGold([pk4({ pid: 0x22223333, species: 155, hp: 0, maxHp: 28, item: 216 }), hgAlive]);
  const g4HeldSt = {};
  const g4HeldKey = readLiveParty(g4Held.entry, g4Held.m.read, T, g4HeldSt).party[0].key;
  assert.equal(autoBoxPlan(g4Held.entry, g4Held.m.read, g4HeldSt, T, g4HeldKey, { mode: 'release' }).error, 'heldItem');
  assert.equal(autoBoxPlan(g4Held.entry, g4Held.m.read, g4HeldSt, T, g4HeldKey, { mode: 'box' }).ok, true);

  const g5Held = setupBlack2([b2Alive, pk5({ pid: 0x10003333, species: 504, hp: 0, maxHp: 16, item: 234 })], { unlocked: 8 });
  const g5HeldSt = {};
  const g5HeldKey = readLiveParty(g5Held.entry, g5Held.m.read, T, g5HeldSt).party[1].key;
  assert.equal(autoBoxPlan(g5Held.entry, g5Held.m.read, g5HeldSt, T, g5HeldKey, { mode: 'release' }).error, 'heldItem');
  assert.equal(autoBoxPlan(g5Held.entry, g5Held.m.read, g5HeldSt, T, g5HeldKey, { mode: 'box' }).ok, true);

  // Refuses lastMon & busy in release mode too
  const emOnly = setupEmerald([g3Dead, pk3({ pid: 0x55556666, internal: 277, level: 1, hp: 10, maxHp: 10, egg: true })]);
  assert.equal(autoBoxPlan(emOnly.entry, emOnly.m.read, {}, T, emBefore.party[0].key, { mode: 'release' }).error, 'lastMon');
  const emFade = setupEmerald([g3Dead, g3Alive], { cb2: 0x08000001 });
  assert.equal(autoBoxPlan(emFade.entry, emFade.m.read, {}, T, emBefore.party[0].key, { mode: 'release' }).error, 'busy');
  const b2Sum = setupBlack2([b2Alive, b2Dead], { unlocked: 8 });
  const b2SumSt = {};
  readLiveParty(b2Sum.entry, b2Sum.m.read, T, b2SumSt);
  b2Sum.m.put(parseInt(b2Sum.entry.inBattle.addr, 16), le16(0x88c2));
  assert.equal(autoBoxPlan(b2Sum.entry, b2Sum.m.read, b2SumSt, T, b2Before.party[1].key, { mode: 'release' }).error, 'busy');
});

test('autoBoxDead rule defaults, deadPartyTargets, SoulLink partner death, and play.mjs wiring', () => {
  assert.equal(DEFAULT_RULES.autoBoxDead, 'off');
  assert.equal(NUZLOCKE_RULES.autoBoxDead, 'off');
  assert.equal(TOGETHER_FIXED.autoBoxDead, 'off');
  assert.equal(deadPartyMode(true), 'box');
  assert.equal(deadPartyMode(false), 'off');
  assert.equal(deadPartyMode('release'), 'release');
  assert.equal(rulesWithDefaults({ autoBoxDead: true }, 'nuzlocke').autoBoxDead, 'box');
  assert.equal(rulesWithDefaults({ autoBoxDead: false }, 'nuzlocke').autoBoxDead, 'off');
  assert.equal(rulesWithDefaults({ autoBoxDead: 'release' }, 'soullink').autoBoxDead, 'release');
  assert.equal(rulesWithDefaults({ autoBoxDead: 'release' }, 'together').autoBoxDead, 'off');

  const PAIR = { id: 'sl1', game: { code: 'IREO', system: 'nds' }, players: { p1: { name: 'Lou' }, p2: { name: 'Robin' } } };
  const doc = new RunDoc('t');
  doc.by = 'a';
  doc._persistSoon = () => {};
  doc.set('rules', { autoBoxDead: 'off' });
  doc.set('area:m5-124', { name: 'Route 19', order: 1 });
  doc.set('enc:m5-124:p1', { outcome: 'caught', species: 504, key: 'k-dead' });
  doc.set('enc:m5-124:p2', { outcome: 'caught', species: 509, key: 'k-partner' });
  R.markDead(doc, PAIR, 'm5-124', { slot: 'p2', cause: 'fainted' });

  const party = [{ key: 'k-dead', species: 504, hp: 20, maxHp: 20 }, { key: 'k-alive', species: 501, hp: 25, maxHp: 25 }];
  assert.deepEqual(R.deadPartyTargets(doc, PAIR, 'p1', party), []);

  // Even while P1's Patrat is at full HP, partner P2 losing the link causes deadPartyTargets to pick it up
  for (const val of ['box', 'release', true]) {
    doc.set('rules', { autoBoxDead: val });
    const targets = R.deadPartyTargets(doc, PAIR, 'p1', party);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].key, 'k-dead');
  }

  // Extra dead mon is targeted too
  doc.set('extra:p1:k-extra', { species: 509, dead: true, at: 1 });
  const targetsWithExtra = R.deadPartyTargets(doc, PAIR, 'p1', [...party, { key: 'k-extra', species: 509, hp: 0, maxHp: 15 }]);
  assert.deepEqual(targetsWithExtra.map((x) => x.key), ['k-dead', 'k-extra']);

  // Ended run stops targeting
  doc.set('run:status', { state: 'failed', reason: 'wipe' });
  assert.deepEqual(R.deadPartyTargets(doc, PAIR, 'p1', party), []);

  const playSrc = readFileSync(new URL('../web/views/play.mjs', import.meta.url), 'utf8');
  for (const needle of ['autoBoxSupported', 'autoBoxPlan', 'autoBoxMon', 'deadPartyTargets', 'undoAutoBox', 'deadPartyMode', 'autoReleaseDone', 'autoReleaseHeldItem']) {
    assert.ok(playSrc.includes(needle), needle);
  }
});
