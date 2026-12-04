import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HM_CUT, HM_SURF, HM_STRENGTH, HM_WATERFALL, HM_DIVE,
  hmFromBagSupported, readGen5HmMask, encodeThumbBl, decodeThumbBl,
  findGen5HmHook, applyGen5Hm, restoreGen5Hm,
} from '../shared/live/hm.mjs';
import { DEFAULT_RULES, NUZLOCKE_RULES, TOGETHER_RULE_KEYS, rulesWithDefaults } from '../shared/rules.mjs';
import { SOULLINK_RULE_KEYS } from '../shared/hostrules.mjs';

function makeMem(size = 0x400000) {
  const ram = new Uint8Array(size);
  const dv = new DataView(ram.buffer);
  const mem = {
    ram,
    dv,
    writes: [],
    read: (addr, len) => {
      const o = addr - 0x02000000;
      return o >= 0 && o + len <= ram.length ? ram.subarray(o, o + len) : null;
    },
    write: (addr, bytes) => {
      const o = addr - 0x02000000;
      if (o < 0 || o + bytes.length > ram.length) return false;
      ram.set(bytes, o);
      mem.writes.push({ addr, len: bytes.length });
      return true;
    },
    w16: (addr, v) => dv.setUint16(addr - 0x02000000, v & 0xffff, true),
    u16: (addr) => dv.getUint16(addr - 0x02000000, true),
  };
  return mem;
}

/** Write authentic BW1/BW2 `MonKnowsMove` (0x58 bytes) calling `pokeParaTarget` at +0x0c/+0x1e/+0x2c/+0x3a/+0x48. */
function writeOrigMonKnowsMove(mem, fnAddr, pokeParaTarget) {
  const bl = (rel) => encodeThumbBl(fnAddr + rel, pokeParaTarget);
  const words = [
    0xb570, 0x1c0c, 0x214c, 0x2200, 0x1c05, 0x2600, ...bl(0x0c), 0x2800, 0xd001, 0x1c30, 0xbd70,
    0x1c28, 0x2136, 0x1c32, ...bl(0x1e), 0x4284, 0xd014,
    0x1c28, 0x2137, 0x1c32, ...bl(0x2c), 0x4284, 0xd00d,
    0x1c28, 0x2138, 0x1c32, ...bl(0x3a), 0x4284, 0xd006,
    0x1c28, 0x2139, 0x1c32, ...bl(0x48), 0x4284, 0xd101,
    0x2001, 0xbd70, 0x1c30, 0xbd70,
  ];
  assert.equal(words.length, 0x58 / 2);
  words.forEach((w, i) => mem.w16(fnAddr + i * 2, w));
  return Uint8Array.from(mem.read(fnAddr, 0x58));
}

function writeTmPocket(mem, partyAddr, slots) {
  const tmAddr = partyAddr - 0xa00 + 0x624;
  mem.ram.fill(0, tmAddr - 0x02000000, tmAddr - 0x02000000 + 109 * 4);
  slots.forEach(([id, qty], i) => {
    mem.w16(tmAddr + i * 4, id);
    mem.w16(tmAddr + i * 4 + 2, qty);
  });
}

/** Minimal Thumb interpreter covering every instruction in original and patched `MonKnowsMove`. */
function runMonKnowsMove(mem, fnAddr, mon, moveId, pokeParaTarget) {
  const r = [1, moveId, 0, 0, 0xaaaa, 0xbbbb, 0xcccc, 0];
  const stack = [];
  let pc = fnAddr;
  let Z = 0;
  let N = 0;
  let V = 0;
  const setNZ = (v) => {
    const s = v | 0;
    Z = s === 0 ? 1 : 0;
    N = s < 0 ? 1 : 0;
  };
  const setSub = (a, b) => {
    const res = (a - b) | 0;
    setNZ(res);
    V = ((a ^ b) & (a ^ res)) < 0 ? 1 : 0;
  };
  for (let steps = 0; steps < 200; steps++) {
    const h1 = mem.u16(pc);
    if ((h1 & 0xf800) === 0xf000) {
      const h2 = mem.u16(pc + 2);
      assert.equal(decodeThumbBl(pc, h1, h2), pokeParaTarget);
      assert.equal(r[0], 1);
      assert.equal(r[2], 0);
      if (r[1] === 0x4c) r[0] = mon.isEgg ? 1 : 0;
      else if (r[1] >= 0x36 && r[1] <= 0x39) r[0] = mon.moves[r[1] - 0x36] || 0;
      else throw new Error(`Unexpected PokeParaGet field 0x${r[1].toString(16)}`);
      pc += 4;
      continue;
    }
    pc += 2;
    if (h1 === 0xb570) {
      stack.push(r[4], r[5], r[6], 0xdeadbeef);
      continue;
    }
    if (h1 === 0xbd70) {
      assert.equal(stack.pop(), 0xdeadbeef);
      r[6] = stack.pop();
      r[5] = stack.pop();
      r[4] = stack.pop();
      assert.deepEqual([r[4], r[5], r[6]], [0xaaaa, 0xbbbb, 0xcccc]);
      return r[0];
    }
    if (h1 === 0x46c0) continue; // NOP
    const op5 = h1 >>> 11;
    const rd = h1 & 7;
    const rn = (h1 >>> 3) & 7;
    const rm = (h1 >>> 6) & 7;
    if (op5 === 4) { r[(h1 >>> 8) & 7] = h1 & 0xff; setNZ(r[(h1 >>> 8) & 7]); }
    else if (op5 === 5) setSub(r[(h1 >>> 8) & 7], h1 & 0xff);
    else if (op5 === 6) { r[(h1 >>> 8) & 7] = (r[(h1 >>> 8) & 7] + (h1 & 0xff)) >>> 0; setNZ(r[(h1 >>> 8) & 7]); }
    else if ((h1 & 0xf800) === 0x0000) { r[rd] = (r[rn] << ((h1 >>> 6) & 31)) >>> 0; setNZ(r[rd]); }
    else if ((h1 & 0xfe00) === 0x1c00) { r[rd] = (r[rn] + rm) >>> 0; setNZ(r[rd]); }
    else if ((h1 & 0xfc00) === 0x4000 && ((h1 >>> 6) & 15) === 10) setSub(r[rd], r[rn]);
    else if ((h1 & 0xf000) === 0xd000) {
      const cond = (h1 >>> 8) & 15;
      let s8 = h1 & 0xff;
      if (s8 & 0x80) s8 -= 256;
      const take = cond === 0 ? Z === 1 : cond === 1 ? Z === 0 : cond === 13 ? (Z === 1 || N !== V) : null;
      assert.notEqual(take, null, `Unsupported cond ${cond}`);
      if (take) pc = (pc - 2) + 4 + s8 * 2;
    } else if ((h1 & 0xf800) === 0xe000) {
      let s11 = h1 & 0x7ff;
      if (s11 & 0x400) s11 -= 2048;
      pc = (pc - 2) + 4 + s11 * 2;
    } else {
      throw new Error(`Unhandled instruction 0x${h1.toString(16)} at 0x${(pc - 2).toString(16)}`);
    }
  }
  throw new Error('Infinite loop in Thumb simulation');
}

test('hmFromBag rule defaults and hmFromBagSupported', () => {
  assert.equal(DEFAULT_RULES.hmFromBag, true);
  assert.equal(NUZLOCKE_RULES.hmFromBag, true);
  assert.ok(SOULLINK_RULE_KEYS.includes('hmFromBag'));
  assert.ok(TOGETHER_RULE_KEYS.includes('hmFromBag'));
  assert.equal(rulesWithDefaults({}, 'soullink').hmFromBag, true);
  assert.equal(rulesWithDefaults({}, 'nuzlocke').hmFromBag, true);
  assert.equal(rulesWithDefaults({}, 'together').hmFromBag, true);

  assert.equal(hmFromBagSupported({ id: 'black_us', gen: 5 }), true);
  assert.equal(hmFromBagSupported({ id: 'white_us', gen: 5 }), true);
  assert.equal(hmFromBagSupported({ id: 'black2_us', gen: 5 }), true);
  assert.equal(hmFromBagSupported({ id: 'white2_us', gen: 5 }), true);
  assert.equal(hmFromBagSupported({ id: 'black_us~IRBD', gen: 5 }), true);
  assert.equal(hmFromBagSupported({ id: 'platinum_us', gen: 4 }), false);
  assert.equal(hmFromBagSupported(null), false);
});

test('readGen5HmMask validates TM/HM pocket and builds HM bitmask', () => {
  const mem = makeMem();
  const partyAddr = 0x022349b4;
  assert.equal(readGen5HmMask(mem.read, {}), null);
  assert.equal(readGen5HmMask(mem.read, { partyAddr: 0x02000100 }), null); // bag below 0x02000000

  // Empty TM pocket -> 0
  writeTmPocket(mem, partyAddr, []);
  assert.equal(readGen5HmMask(mem.read, { partyAddr }), 0);

  // HM01 Cut only (plus TMs and HM02 Fly which is ignored) -> HM_CUT
  writeTmPocket(mem, partyAddr, [[328, 1], [420, 1], [421, 1], [618, 1]]);
  assert.equal(readGen5HmMask(mem.read, { partyAddr }), HM_CUT);

  // All 5 overworld HMs + valid TMs
  writeTmPocket(mem, partyAddr, [[420, 1], [421, 1], [422, 1], [423, 1], [424, 1], [425, 1], [620, 1]]);
  assert.equal(readGen5HmMask(mem.read, { partyAddr }), HM_CUT | HM_SURF | HM_STRENGTH | HM_WATERFALL | HM_DIVE);

  // Non-zero qty on empty slot -> null
  mem.w16(partyAddr - 0xa00 + 0x624 + 10 * 4 + 2, 1);
  assert.equal(readGen5HmMask(mem.read, { partyAddr }), null);

  // Non-TM item (Master Ball id 1) inside TM pocket -> null
  writeTmPocket(mem, partyAddr, [[1, 1]]);
  assert.equal(readGen5HmMask(mem.read, { partyAddr }), null);
});

test('applyGen5Hm, restoreGen5Hm, idempotency, transitions, overlay reload, save-state reload, and battle guard', () => {
  for (const [fnAddr, pokePara] of [
    [0x0215b500, 0x02017e1c], // BW1 ov10
    [0x021561c8, 0x0201ccf8], // BW2 ov12
  ]) {
    const mem = makeMem();
    const origBytes = writeOrigMonKnowsMove(mem, fnAddr, pokePara);
    const hookState = {};

    const found = findGen5HmHook(mem.read);
    assert.ok(found);
    assert.equal(found.addr, fnAddr);
    assert.equal(found.patched, false);

    // Mask 0 does not patch
    assert.equal(applyGen5Hm(mem, 0, hookState), false);
    assert.deepEqual(mem.read(fnAddr, 0x58), origBytes);

    // Apply HM_CUT -> idempotent re-apply performs 0 writes
    assert.equal(applyGen5Hm(mem, HM_CUT, hookState), true);
    assert.equal(hookState.mask, HM_CUT);
    const writesAfterApply = mem.writes.length;
    assert.equal(applyGen5Hm(mem, HM_CUT, hookState), true);
    assert.equal(mem.writes.length, writesAfterApply);

    // Transition: HM_CUT -> HM_CUT | HM_SURF -> all 5
    assert.equal(applyGen5Hm(mem, HM_CUT | HM_SURF, hookState), true);
    assert.equal(hookState.mask, HM_CUT | HM_SURF);
    const all5 = HM_CUT | HM_SURF | HM_STRENGTH | HM_WATERFALL | HM_DIVE;
    assert.equal(applyGen5Hm(mem, all5, hookState), true);
    assert.equal(hookState.mask, all5);

    // Save-state reload simulation: fresh hookState finds patched MonKnowsMove and reconstructs bit-exact orig
    const freshState = {};
    const foundPatched = findGen5HmHook(mem.read);
    assert.ok(foundPatched);
    assert.equal(foundPatched.addr, fnAddr);
    assert.equal(foundPatched.patched, true);
    assert.equal(restoreGen5Hm(mem, freshState), true);
    assert.deepEqual(mem.read(fnAddr, 0x58), origBytes);

    // Overlay reload simulation: patch, wipe with fresh orig (as when re-entering overworld), apply re-patches
    assert.equal(applyGen5Hm(mem, HM_CUT | HM_DIVE, hookState), true);
    mem.ram.set(origBytes, fnAddr - 0x02000000);
    assert.equal(applyGen5Hm(mem, HM_CUT | HM_DIVE, hookState), true);
    assert.equal(findGen5HmHook(mem.read)?.patched, true);

    // Battle-overlay safety guard: if ov9/ov11 overwrites fnAddr, restoreGen5Hm refuses to touch it
    const battleBytes = new Uint8Array(0x58).fill(0x5a);
    mem.ram.set(battleBytes, fnAddr - 0x02000000);
    assert.equal(restoreGen5Hm(mem, hookState), false);
    assert.deepEqual(mem.read(fnAddr, 0x58), battleBytes);

    // Restore on real patched ov10/ov12 works and restores bit-exact original bytes
    mem.ram.set(origBytes, fnAddr - 0x02000000);
    assert.equal(applyGen5Hm(mem, HM_CUT, hookState), true);
    assert.equal(applyGen5Hm(mem, 0, hookState), false); // mask 0 restores via applyGen5Hm
    assert.deepEqual(mem.read(fnAddr, 0x58), origBytes);
  }
});

test('patched MonKnowsMove Thumb execution returns exact results for HMs, learned moves, and Eggs (BW1 & BW2)', () => {
  const hmMoveBits = [
    [15, HM_CUT],
    [57, HM_SURF],
    [70, HM_STRENGTH],
    [127, HM_WATERFALL],
    [291, HM_DIVE],
  ];
  const nonHmMoves = [19, 33, 237, 249, 548]; // Fly, Tackle, Hidden Power, Rock Smash, Secret Sword

  for (const [fnAddr, pokePara] of [
    [0x0215b500, 0x02017e1c],
    [0x021561c8, 0x0201ccf8],
  ]) {
    const mem = makeMem();
    const origBytes = writeOrigMonKnowsMove(mem, fnAddr, pokePara);
    const hookState = {};

    // Representative single bits, combinations, and all 5 HMs enabled
    const masks = [HM_CUT, HM_SURF, HM_STRENGTH, HM_WATERFALL, HM_DIVE, HM_CUT | HM_SURF, HM_CUT | HM_DIVE, 31];
    for (const mask of masks) {
      assert.equal(applyGen5Hm(mem, mask, hookState), true);
      for (const isEgg of [false, true]) {
        for (const moves of [[33, 45, 0, 0], [15, 0, 0, 0], [0, 0, 0, 237], [548, 291, 57, 70]]) {
          for (const [mv, bit] of hmMoveBits) {
            const want = isEgg ? 0 : (moves.includes(mv) || (mask & bit) !== 0) ? 1 : 0;
            assert.equal(runMonKnowsMove(mem, fnAddr, { isEgg, moves }, mv, pokePara), want,
              `mask=${mask} egg=${isEgg} moves=${moves} hmMove=${mv}`);
          }
          for (const mv of nonHmMoves) {
            const want = isEgg ? 0 : moves.includes(mv) ? 1 : 0;
            assert.equal(runMonKnowsMove(mem, fnAddr, { isEgg, moves }, mv, pokePara), want,
              `mask=${mask} egg=${isEgg} moves=${moves} move=${mv}`);
          }
        }
      }
    }

    assert.equal(restoreGen5Hm(mem, hookState), true);
    assert.deepEqual(mem.read(fnAddr, 0x58), origBytes);
  }
});
