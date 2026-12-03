// Gen 6–style Exp. Share for Gen 5 (Black, White, Black 2, White 2):
//
// Patches 6 halfwords inside the loaded battle overlay's `BtlServer_CalcExp` routine in DS Main RAM:
//   1. `BEQ` after `CMP r7, #0` -> `NOP` (always run the bench share loop even with 0 Exp. Share holders)
//   2. `SUB r1, r1, r0` -> `NOP` (keep the participant EXP pool at 100% instead of halving it)
//   3. `MOV r1, r7` -> `MOV r1, #1` (give each bench mon the full 50% unsplit)
//   4. `BNE` after `CMP r0, #0xD8` -> `NOP` (every living non-egg bench mon receives 50%, no item needed)
//   5. `MOV r1, r6` -> `MOV r1, #1` (give each living participant 100% unsplit)
//   6. `ADD r0, r1, r0` -> `NOP` (overwrite participant slot with 100% instead of adding to 50%, preventing 150%)

const u16le = (b, o) => b[o] | (b[o + 1] << 8);
const le16 = (v) => Uint8Array.from([v & 0xff, (v >> 8) & 0xff]);
const sameBytes = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

const NOP = le16(0x46c0);
const MOV_R1_1 = le16(0x2101);

export function expShareSupported(entry) {
  return !!entry && entry.gen === 5 && /^(black|white|black2|white2)_/.test(String(entry.id || ''));
}

/**
 * Scan the loaded Gen 5 battle overlay (`0x02190000..0x02200000`) for `BtlServer_CalcExp`'s 6 Exp. Share sites.
 * Returns `{ patches: [{ addr, orig, next }, ...] }` (6 entries) or `null`.
 */
export function findGen5ExpShareHook(read) {
  const base = 0x02190000;
  const blk = read(base, 0x70000);
  if (!blk || blk.length < 0x200) return null;
  for (let o = 12; o + 260 <= blk.length; o += 2) {
    // Anchor on the 50/50 split: LSR r0, r0, #1 (0x0840); SUB r1, r1, r0 (0x1a09);
    // followed by STR r1, [sp, #poolImm] (0x91xx: #32/0x9108 in BW1, #40/0x910a in BW2).
    if (u16le(blk, o) !== 0x0840 || u16le(blk, o + 2) !== 0x1a09) continue;
    const poolStr = u16le(blk, o + 4);
    if ((poolStr & 0xff00) !== 0x9100) continue;
    const poolLdr = 0x9800 | (poolStr & 0xff);

    // Site 1: CMP r7, #0 (0x2f00); BEQ (0xd0xx) in o-12..o-4
    let beqOff = -1;
    for (let k = o - 12; k <= o - 4; k += 2) {
      if (u16le(blk, k) === 0x2f00 && (u16le(blk, k + 2) & 0xff00) === 0xd000) {
        beqOff = k + 2;
        break;
      }
    }
    if (beqOff < 0) continue;

    // Site 2: SUB r1, r1, r0 at o + 2
    const subOff = o + 2;

    // Site 3: MOV r1, r7 (0x1c39) in o+4..o+8
    let divShareOff = -1;
    for (let k = o + 4; k <= o + 8; k += 2) {
      if (u16le(blk, k) === 0x1c39) { divShareOff = k; break; }
    }
    if (divShareOff < 0) continue;

    // Site 4: CMP r0, #0xD8 (0x28d8); BNE (0xd1xx) in o+20..o+80
    let itemBneOff = -1;
    for (let k = o + 20; k <= o + 80; k += 2) {
      if (u16le(blk, k) === 0x28d8 && (u16le(blk, k + 2) & 0xff00) === 0xd100) {
        itemBneOff = k + 2;
        break;
      }
    }
    if (itemBneOff < 0) continue;

    // Site 5: LDR r0, [sp, #poolImm] (0x9808 in BW1, 0x980a in BW2); MOV r1, r6 (0x1c31) in o+80..o+180
    let divPartOff = -1;
    for (let k = o + 80; k <= o + 180; k += 2) {
      if (u16le(blk, k) === poolLdr && u16le(blk, k + 2) === 0x1c31) {
        divPartOff = k + 2;
        break;
      }
    }
    if (divPartOff < 0) continue;

    // Site 6: LDR r1, [r5, r6] (0x59a9); LDR r0, [sp, #partImm] (0x9806 in BW1, 0x9808 in BW2); ADD r0, r1, r0 (0x1808); STR r0, [r5, r6] (0x51a8)
    let addPartOff = -1;
    for (let k = o + 150; k <= o + 260; k += 2) {
      if (u16le(blk, k) === 0x59a9 && (u16le(blk, k + 2) & 0xff00) === 0x9800 && u16le(blk, k + 4) === 0x1808 && u16le(blk, k + 6) === 0x51a8) {
        addPartOff = k + 4;
        break;
      }
    }
    if (addPartOff < 0) continue;

    const patch = (off, next) => ({ addr: base + off, orig: blk.slice(off, off + 2), next });
    return {
      patches: [
        patch(beqOff, NOP),
        patch(subOff, NOP),
        patch(divShareOff, MOV_R1_1),
        patch(itemBneOff, NOP),
        patch(divPartOff, MOV_R1_1),
        patch(addPartOff, NOP),
      ],
    };
  }
  return null;
}

/** Install the Gen 6–style Exp. Share patch into the loaded Gen 5 battle overlay. */
export function applyGen5ExpShare(mem, hookState) {
  if (!mem?.read || !mem?.write || !hookState) return false;
  if (hookState.patches?.length) {
    const p0 = hookState.patches[0];
    if (sameBytes(mem.read(p0.addr, 2), p0.next)) return true;
    hookState.patches = null;
  }
  const found = findGen5ExpShareHook(mem.read);
  if (!found) return false;
  for (const p of found.patches) mem.write(p.addr, p.next);
  hookState.patches = found.patches;
  return true;
}

/** Restore the original Gen 5 battle overlay bytes for Exp. Share. */
export function restoreGen5ExpShare(mem, hookState) {
  if (!mem?.read || !mem?.write || !hookState?.patches?.length) return false;
  for (const p of hookState.patches) {
    if (sameBytes(mem.read(p.addr, 2), p.next)) mem.write(p.addr, p.orig);
  }
  hookState.patches = null;
  return true;
}
