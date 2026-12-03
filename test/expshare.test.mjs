import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expShareSupported, findGen5ExpShareHook, applyGen5ExpShare, restoreGen5ExpShare } from '../shared/live/expshare.mjs';
import { applyGen5BattleExpCap } from '../shared/live/expcap.mjs';
import { DEFAULT_RULES, TOGETHER_FIXED } from '../shared/rules.mjs';
import { SOULLINK_RULE_KEYS } from '../shared/hostrules.mjs';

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
    u16: (addr) => dv.getUint16(addr - 0x02000000, true),
  };
}

test('gen6ExpShare rule defaults and expShareSupported', () => {
  assert.equal(DEFAULT_RULES.gen6ExpShare, false);
  assert.equal(TOGETHER_FIXED.gen6ExpShare, false);
  assert.ok(SOULLINK_RULE_KEYS.includes('gen6ExpShare'));
  assert.equal(expShareSupported({ id: 'black2_us', gen: 5 }), true);
  assert.equal(expShareSupported({ id: 'white_us', gen: 5 }), true);
  assert.equal(expShareSupported({ id: 'platinum_us', gen: 4 }), false);
});

test('findGen5ExpShareHook, applyGen5ExpShare, idempotency, restore, and disjointness with expcap', () => {
  const mem = makeMem();
  const base = 0x021aee0c;
  // Synthetic BtlServer_CalcExp layout matching Black 2 / Gen 5 signature:
  // +0x9e: CMP r7, #0 (0x2f00); BEQ +0x26 (0xd026)
  mem.w16(base + 0x9e, 0x2f00);
  mem.w16(base + 0xa0, 0xd026);
  // +0xa6: LSR r0, r0, #1 (0x0840); SUB r1, r1, r0 (0x1a09); STR r1, [sp, #40] (0x910a); MOV r1, r7 (0x1c39)
  mem.w16(base + 0xa6, 0x0840);
  mem.w16(base + 0xa8, 0x1a09);
  mem.w16(base + 0xaa, 0x910a);
  mem.w16(base + 0xac, 0x1c39);
  // +0xd6: CMP r0, #0xD8 (0x28d8); BNE +2 (0xd102)
  mem.w16(base + 0xd6, 0x28d8);
  mem.w16(base + 0xd8, 0xd102);
  // +0x128: LDR r0, [sp, #40] (0x980a); MOV r1, r6 (0x1c31)
  mem.w16(base + 0x128, 0x980a);
  mem.w16(base + 0x12a, 0x1c31);
  // +0x17e: LDR r1, [r5, r6] (0x59a9); LDR r0, [sp, #32] (0x9808); ADD r0, r1, r0 (0x1808); STR r0, [r5, r6] (0x51a8)
  mem.w16(base + 0x17e, 0x59a9);
  mem.w16(base + 0x180, 0x9808);
  mem.w16(base + 0x182, 0x1808);
  mem.w16(base + 0x184, 0x51a8);

  // Also place calc_scaled_exp at 0x021af0cc to verify zero address overlap with expcap
  const capSite = 0x021af0cc;
  [0xb5f8, 0x005d, 0x189c, 0x350a, 0x1c07, 0x340a].forEach((w, i) => mem.w16(capSite + i * 2, w));

  const found = findGen5ExpShareHook(mem.read);
  assert.ok(found);
  assert.equal(found.patches.length, 6);

  const shareState = {};
  assert.equal(applyGen5ExpShare(mem, shareState), true);
  assert.equal(mem.u16(base + 0xa0), 0x46c0); // NOP
  assert.equal(mem.u16(base + 0xa8), 0x46c0); // NOP
  assert.equal(mem.u16(base + 0xac), 0x2101); // MOV r1, #1
  assert.equal(mem.u16(base + 0xd8), 0x46c0); // NOP
  assert.equal(mem.u16(base + 0x12a), 0x2101); // MOV r1, #1
  assert.equal(mem.u16(base + 0x182), 0x46c0); // NOP

  // Idempotent re-apply
  assert.equal(applyGen5ExpShare(mem, shareState), true);

  // Disjoint from expcap hook
  const capState = {};
  assert.equal(applyGen5BattleExpCap(mem, 13, capState), true);
  const shareAddrs = new Set(shareState.patches.map((p) => p.addr));
  assert.equal(shareAddrs.has(capSite + 2), false);
  assert.equal(shareAddrs.has(capSite + 4), false);

  // Restore original instructions
  assert.equal(restoreGen5ExpShare(mem, shareState), true);
  assert.equal(shareState.patches, null);
  assert.equal(mem.u16(base + 0xa0), 0xd026);
  assert.equal(mem.u16(base + 0xa8), 0x1a09);
  assert.equal(mem.u16(base + 0xac), 0x1c39);
  assert.equal(mem.u16(base + 0xd8), 0xd102);
  assert.equal(mem.u16(base + 0x12a), 0x1c31);
  assert.equal(mem.u16(base + 0x182), 0x1808);
});

test('findGen5ExpShareHook matches Black/White 1 (ov9/93) layout and restores cleanly', () => {
  const mem = makeMem();
  const base = 0x021cb2d4;
  // Synthetic BtlServer_CalcExp layout matching Black/White 1 ov9/93:
  const words = [
    [0x8a, [0x2f00, 0xd026]],             // CMP r7, #0; BEQ +0x26
    [0x92, [0x0840, 0x1a09, 0x9108, 0x1c39]], // LSR; SUB; STR r1,[sp,#32]; MOV r1,r7
    [0xc6, [0x28d8, 0xd102]],             // CMP r0, #0xD8; BNE +2
    [0x118, [0x9808, 0x1c31]],            // LDR r0, [sp,#32]; MOV r1, r6
    [0x16e, [0x59a9, 0x9806, 0x1808, 0x51a8]], // LDR; LDR r0,[sp,#24]; ADD; STR
  ];
  for (const [off, seq] of words) {
    seq.forEach((w, i) => mem.w16(base + off + i * 2, w));
  }

  const found = findGen5ExpShareHook(mem.read);
  assert.ok(found);
  assert.deepEqual(
    found.patches.map((p) => p.addr),
    [0x021cb360, 0x021cb368, 0x021cb36c, 0x021cb39c, 0x021cb3ee, 0x021cb446],
  );

  const expected = [
    [base + 0x8c, 0xd026, 0x46c0],
    [base + 0x94, 0x1a09, 0x46c0],
    [base + 0x98, 0x1c39, 0x2101],
    [base + 0xc8, 0xd102, 0x46c0],
    [base + 0x11a, 0x1c31, 0x2101],
    [base + 0x172, 0x1808, 0x46c0],
  ];

  const shareState = {};
  assert.equal(applyGen5ExpShare(mem, shareState), true);
  for (const [addr, , patched] of expected) assert.equal(mem.u16(addr), patched);

  // Idempotent re-apply
  assert.equal(applyGen5ExpShare(mem, shareState), true);

  // Restore original instructions
  assert.equal(restoreGen5ExpShare(mem, shareState), true);
  assert.equal(shareState.patches, null);
  for (const [addr, orig] of expected) assert.equal(mem.u16(addr), orig);
});
