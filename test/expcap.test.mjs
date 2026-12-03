import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  EXP_CAVE, expForLevel, expCapSupported, encodeThumbBl, findGen5ExpHook, buildExpTrampoline,
  applyGen5BattleExpCap, restoreGen5BattleExpCap, planGen5ExpClamp, clampGen5PartyExp,
} from '../shared/live/expcap.mjs';
import { pkMon } from '../shared/live/parse.mjs';
import { decryptPK4, encryptPK4, crc16ccitt } from '../shared/gen4save.mjs';
import { DEFAULT_RULES, TOGETHER_FIXED } from '../shared/rules.mjs';
import { SOULLINK_RULE_KEYS } from '../shared/hostrules.mjs';

const expTable = JSON.parse(readFileSync(new URL('../research/exp_table.json', import.meta.url)));

function makeMem(size = 0x400000) {
  const ram = new Uint8Array(size);
  const dv = new DataView(ram.buffer);
  return {
    ram,
    dv,
    read: (addr, len) => {
      const o = addr - 0x02000000;
      return o >= 0 && o + len <= ram.length ? ram.subarray(o, o + len) : null;
    },
    write: (addr, bytes) => {
      const o = addr - 0x02000000;
      if (o < 0 || o + bytes.length > ram.length) return false;
      ram.set(bytes, o);
      return true;
    },
    w16: (addr, v) => dv.setUint16(addr - 0x02000000, v & 0xffff, true),
    w32: (addr, v) => dv.setUint32(addr - 0x02000000, v >>> 0, true),
  };
}

function makePk5({ pid = 0x12345678, species = 495, exp = 1000, level = 13, hp = 35, maxHp = 35, tid = 12345, sid = 54321, isEgg = false } = {}) {
  const data = new Uint8Array(220);
  const dv = new DataView(data.buffer);
  dv.setUint32(0x00, pid, true);
  dv.setUint16(0x08, species, true);
  dv.setUint16(0x0c, tid, true);
  dv.setUint16(0x0e, sid, true);
  dv.setUint32(0x10, exp, true);
  if (isEgg) dv.setUint32(0x38, 1 << 30, true);
  dv.setUint8(0x8c, level);
  dv.setUint16(0x8e, hp, true);
  dv.setUint16(0x90, maxHp, true);
  let sum = 0;
  for (let o = 8; o < 136; o += 2) sum = (sum + dv.getUint16(o, true)) & 0xffff;
  dv.setUint16(0x06, sum, true);
  return encryptPK4(data);
}

test('expForLevel matches research/exp_table.json for all 6 growth rates (levels 1..100)', () => {
  for (let rate = 0; rate <= 5; rate++) {
    const expected = expTable[String(rate)];
    assert.equal(expected.length, 100);
    for (let lv = 1; lv <= 100; lv++) {
      assert.equal(expForLevel(rate, lv), expected[lv - 1], `rate=${rate} lv=${lv}`);
    }
  }
});

test('blockExpAtCap rule defaults and expCapSupported', () => {
  assert.equal(DEFAULT_RULES.blockExpAtCap, false);
  assert.equal(TOGETHER_FIXED.blockExpAtCap, false);
  assert.ok(SOULLINK_RULE_KEYS.includes('blockExpAtCap'));
  assert.equal(expCapSupported({ id: 'black2_us', gen: 5 }), true);
  assert.equal(expCapSupported({ id: 'white_us', gen: 5 }), true);
  assert.equal(expCapSupported({ id: 'platinum_us', gen: 4 }), false);
});

test('in-battle EXP hook: findGen5ExpHook, install, dynamic cap update, and restore', () => {
  const mem = makeMem();
  const site = 0x021af0cc;
  // Write the calc_scaled_exp signature at site:
  // PUSH {r3-r7, lr} (0xb5f8), LSL r5, r3, #1 (0x005d), ADD r4, r3, r2 (0x189c), ADD r5, #10 (0x350a), ADD r4, #10 (0x340a)
  const insns = [0xb5f8, 0x005d, 0x189c, 0x350a, 0x1c07, 0x340a];
  insns.forEach((w, i) => mem.w16(site + i * 2, w));

  const found = findGen5ExpHook(mem.read);
  assert.ok(found);
  assert.equal(found.site, site);
  assert.equal(found.push, 0xb5f8);
  assert.deepEqual([...found.orig], [0x5d, 0x00, 0x9c, 0x18]);

  const hookState = {};
  assert.equal(applyGen5BattleExpCap(mem, 13, hookState), true);
  assert.equal(hookState.site, site);
  assert.equal(hookState.cap, 13);
  assert.deepEqual([...mem.read(site + 2, 4)], [...encodeThumbBl(site + 2, EXP_CAVE)]);
  assert.equal(mem.dv.getUint32(EXP_CAVE + 0x14 - 0x02000000, true), 13);

  // Build trampoline check: POP {r3-r7, pc} == 0xbdf8
  const tramp = buildExpTrampoline(0xb5f8, found.orig, 13);
  assert.equal(tramp[12] | (tramp[13] << 8), 0xbdf8);

  // Updating cap only writes the cap word
  assert.equal(applyGen5BattleExpCap(mem, 18, hookState), true);
  assert.equal(hookState.cap, 18);
  assert.equal(mem.dv.getUint32(EXP_CAVE + 0x14 - 0x02000000, true), 18);

  // Restore original instructions and zero cap word
  assert.equal(restoreGen5BattleExpCap(mem, hookState), true);
  assert.equal(hookState.site, 0);
  assert.deepEqual([...mem.read(site + 2, 4)], [0x5d, 0x00, 0x9c, 0x18]);
  assert.equal(mem.dv.getUint32(EXP_CAVE + 0x14 - 0x02000000, true), 0);
});

test('out-of-battle party EXP clamp: clamps excess EXP at cap, updates CRCs, leaves lower-level/eggs untouched', async () => {
  const mem = makeMem();
  const saveBase = 0x02204cc4;
  const partyAddr = saveBase + 0x18e00;
  const entry = { id: 'black2_us', gen: 5, inBattle: { addr: '0x021B5138', inBattleValues: ['0x2100', '0x2101'] } };
  mem.w16(0x021b5138, 0x2800); // overworld
  mem.w16(partyAddr + (0x19400 - 0x18e00) + 0x14, 12345);
  mem.w16(partyAddr + (0x19400 - 0x18e00) + 0x16, 54321);
  mem.w32(partyAddr + (0x21100 - 0x18e00), 5000); // valid money

  // Snivy (species 495, Medium Slow = rate 3): lv 13 threshold is expForLevel(3, 13) = 1056
  const capExp13 = expForLevel(3, 13);
  const monAtCap = makePk5({ pid: 0x11111111, species: 495, level: 13, exp: capExp13 + 250 });
  const monBelow = makePk5({ pid: 0x22222222, species: 495, level: 10, exp: expForLevel(3, 10) });
  const monEgg = makePk5({ pid: 0x33333333, species: 495, level: 1, exp: capExp13 + 99, isEgg: true });

  mem.w32(partyAddr, 6);
  mem.w32(partyAddr + 4, 3);
  mem.write(partyAddr + 8 + 0 * 220, monAtCap);
  mem.write(partyAddr + 8 + 1 * 220, monBelow);
  mem.write(partyAddr + 8 + 2 * 220, monEgg);
  const partyCrc = crc16ccitt(mem.read(partyAddr, 0x534), 0, 0x534);
  mem.w16(partyAddr + 0x536, partyCrc);

  // Intact B2W2 master checksum table at saveBase + 0x25F00
  const tblBase = saveBase + 0x25f00;
  mem.w16(tblBase + 26 * 2, partyCrc);
  mem.w16(tblBase + 0xa2, crc16ccitt(mem.read(tblBase, 0x94), 0, 0x94));

  const res = await clampGen5PartyExp(entry, mem, { partyAddr }, {}, 13);
  assert.equal(res.ok, true);
  assert.equal(res.clamped.length, 1);
  assert.equal(res.clamped[0].slot, 0);
  assert.equal(res.clamped[0].to, capExp13);

  // Verify decrypted PK5 EXP, party CRC16, and master table CRC16
  const m0 = pkMon(mem.read(partyAddr + 8, 220), 5, {});
  const d0 = decryptPK4(mem.read(partyAddr + 8, 220)).data;
  const d1 = decryptPK4(mem.read(partyAddr + 8 + 220, 220)).data;
  const d2 = decryptPK4(mem.read(partyAddr + 8 + 440, 220)).data;
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  assert.equal(u32(d0, 0x10), capExp13);
  assert.equal(m0.level, 13);
  assert.equal(u32(d1, 0x10), expForLevel(3, 10));
  assert.equal(u32(d2, 0x10), capExp13 + 99);
  const newPartyCrc = crc16ccitt(mem.read(partyAddr, 0x534), 0, 0x534);
  assert.equal(mem.dv.getUint16(partyAddr + 0x536 - 0x02000000, true), newPartyCrc);
  assert.equal(mem.dv.getUint16(tblBase + 26 * 2 - 0x02000000, true), newPartyCrc);
  assert.equal(mem.dv.getUint16(tblBase + 0xa2 - 0x02000000, true), crc16ccitt(mem.read(tblBase, 0x94), 0, 0x94));

  // Second run: nothing left to clamp
  const res2 = planGen5ExpClamp(entry, mem.read, { partyAddr }, {}, 13);
  assert.equal(res2.ok, true);
  assert.equal(res2.clamped.length, 0);
});
