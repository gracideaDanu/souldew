// Overworld HM-from-bag support for Gen 5 (Black, White, Black 2, White 2):
//
// All five field-prompt HMs (Cut, Surf, Strength, Waterfall, Dive) query party slots via `ScrCmd_GetPartyPosByMove`
// (`0x0116`), which calls `MonKnowsMove(POKEMON_PARAM *mon, u16 moveId)` in the FieldScript overlay (`ov10` in BW1,
// `ov12` in BW2, within Main RAM `0x02150000..0x02174000`).
//
// `MonKnowsMove` checks Egg status via `PokeParaGet(mon, 0x4c, 0)` first, then unrolls 4 move-slot checks (`0x36..0x39`).
// Replacing the unrolled checks with a loop around the untouched `BL PokeParaGet` at `+0x2c` leaves room inside the
// 0x58-byte function to accept any enabled HM move bit in `mask` (each bit gated on carrying that HM in the bag's
// TM/HM pocket) while still returning `0` for Eggs and preserving exact move matching for all other moves and tutors.

export const HM_CUT = 1;
export const HM_SURF = 2;
export const HM_STRENGTH = 4;
export const HM_WATERFALL = 8;
export const HM_DIVE = 16;

// Gen 5 TM/HM pocket item IDs for the five overworld-prompt HMs (HM02 Fly = 421 is party-menu only).
export const GEN5_HM_ITEMS = {
  420: HM_CUT,
  422: HM_SURF,
  423: HM_STRENGTH,
  424: HM_WATERFALL,
  425: HM_DIVE,
};

const GEN5_SCAN_BASE = 0x02150000;
const GEN5_SCAN_LEN = 0x24000;
const GEN5_FN_LEN = 0x58;
const GEN5_BAG_FROM_PARTY = -0xa00;
const GEN5_TM_POCKET_OFF = 0x624;
const GEN5_TM_POCKET_SLOTS = 109;
const GEN5_BAG_SIZE = 0x898; // medicine pocket ends at 0x7d8 + 48 * 4 = 0x898
const PATCH_OFFSETS = [0x18, 0x34, 0x54];

const u16le = (b, o) => b[o] | (b[o + 1] << 8);
const sameBytes = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

function hwToBytes(words) {
  const out = new Uint8Array(words.length * 2);
  for (let i = 0; i < words.length; i++) {
    out[i * 2] = words[i] & 0xff;
    out[i * 2 + 1] = (words[i] >>> 8) & 0xff;
  }
  return out;
}

const isThumbBl = (h1, h2) => (h1 & 0xf800) === 0xf000 && (h2 & 0xf800) === 0xf800;

/** Encode a 2-halfword Thumb BL from `from` to `to`. */
export function encodeThumbBl(from, to) {
  const off = (to - (from + 4)) | 0;
  return [0xf000 | ((off >> 12) & 0x7ff), 0xf800 | ((off >> 1) & 0x7ff)];
}

/** Decode the target address of a 2-halfword Thumb BL at `from`. */
export function decodeThumbBl(from, h1, h2) {
  let imm = ((h1 & 0x7ff) << 12) | ((h2 & 0x7ff) << 1);
  if (imm & 0x400000) imm -= 0x800000;
  return (from + 4 + imm) >>> 0;
}

export function hmFromBagSupported(entry) {
  return !!entry && entry.gen === 5 && /^(black|white|black2|white2)_/.test(String(entry.id || ''));
}

const isGen5TmItem = (id) => (id >= 328 && id <= 427) || (id >= 618 && id <= 620);

/**
 * Read the Gen 5 TM/HM bag pocket in Main RAM and return the bitmask of carried overworld HMs (`HM_CUT`..`HM_DIVE`),
 * or `null` if `state.partyAddr` is unavailable or the pocket memory fails sanity validation.
 */
export function readGen5HmMask(read, state) {
  if (typeof read !== 'function' || !state?.partyAddr) return null;
  const bag = state.partyAddr + GEN5_BAG_FROM_PARTY;
  if (bag < 0x02000000 || bag + GEN5_BAG_SIZE > 0x02400000) return null;
  const buf = read(bag + GEN5_TM_POCKET_OFF, GEN5_TM_POCKET_SLOTS * 4);
  if (!buf || buf.length < GEN5_TM_POCKET_SLOTS * 4) return null;
  let mask = 0;
  for (let i = 0; i < GEN5_TM_POCKET_SLOTS; i++) {
    const id = u16le(buf, i * 4);
    const qty = u16le(buf, i * 4 + 2);
    if (!id) {
      if (qty) return null;
      continue;
    }
    if (qty < 1 || qty > 999 || !isGen5TmItem(id)) return null;
    const bit = GEN5_HM_ITEMS[id];
    if (bit) mask |= bit;
  }
  return mask;
}

/**
 * Build the 3 patch regions (`+0x18` [20B], `+0x34` [28B], `+0x54` [2B]) for `MonKnowsMove` for a given HM `mask`
 * (`HM_CUT | HM_SURF | HM_STRENGTH | HM_WATERFALL | HM_DIVE`). Leaves the Egg check and `+0x2c` `BL PokeParaGet` intact.
 */
export function buildGen5HmRegions(mask) {
  const m = mask & 0x1f;
  const r1 = [
    // +0x18..+0x23: Dive check (move 291 = 0x123) or NOPs -> beq +0x50
    ...(m & HM_DIVE ? [0x2001, 0x0200, 0x3023, 0x4284, 0xd016, 0x46c0] : [0x46c0, 0x46c0, 0x46c0, 0x46c0, 0x46c0, 0x46c0]),
    // +0x24..+0x2b: r6 = 0x36; loop body sets r0 = mon, r1 = r6, r2 = 0 before bl PokeParaGet at +0x2c
    0x2636, 0x1c28, 0x1c31, 0x2200,
  ];
  const r2 = [
    // +0x34..+0x39: r6 += 1; if r6 <= 0x39 branch back to +0x26
    0x3601, 0x2e39, 0xddf5,
    // +0x3a..+0x49: Cut (15), Surf (57), Strength (70), Waterfall (127) -> beq +0x50
    ...(m & HM_CUT ? [0x2c0f, 0xd008] : [0x46c0, 0x46c0]),
    ...(m & HM_SURF ? [0x2c39, 0xd006] : [0x46c0, 0x46c0]),
    ...(m & HM_STRENGTH ? [0x2c46, 0xd004] : [0x46c0, 0x46c0]),
    ...(m & HM_WATERFALL ? [0x2c7f, 0xd002] : [0x46c0, 0x46c0]),
    // +0x4a..+0x4f: branch to return-false at +0x54
    0xe003, 0x46c0, 0x46c0,
  ];
  const r3 = [0x2000]; // +0x54: mov r0, #0 (loop leaves r6 = 0x3a)
  return [hwToBytes(r1), hwToBytes(r2), hwToBytes(r3)];
}

/**
 * Reconstruct the exact original 3 patch regions of `MonKnowsMove` at `fnAddr` using the untouched `BL PokeParaGet`
 * halfwords at `fnAddr + 0x2c`.
 */
export function reconstructOrigRegions(fnAddr, blAt2cH1, blAt2cH2) {
  const target = decodeThumbBl(fnAddr + 0x2c, blAt2cH1, blAt2cH2);
  const bl1e = encodeThumbBl(fnAddr + 0x1e, target);
  const bl3a = encodeThumbBl(fnAddr + 0x3a, target);
  const bl48 = encodeThumbBl(fnAddr + 0x48, target);
  const r1 = [0x1c28, 0x2136, 0x1c32, bl1e[0], bl1e[1], 0x4284, 0xd014, 0x1c28, 0x2137, 0x1c32];
  const r2 = [0x1c28, 0x2138, 0x1c32, bl3a[0], bl3a[1], 0x4284, 0xd006, 0x1c28, 0x2139, 0x1c32, bl48[0], bl48[1], 0x4284, 0xd101];
  const r3 = [0x1c30];
  return [hwToBytes(r1), hwToBytes(r2), hwToBytes(r3)];
}

function matchHw(blk, baseOff, groups) {
  for (const [rel, seq] of groups) {
    for (let i = 0; i < seq.length; i++) {
      if (u16le(blk, baseOff + rel + i * 2) !== seq[i]) return false;
    }
  }
  return true;
}

const ANCHOR_GROUPS = [
  [0x00, [0xb570, 0x1c0c, 0x214c, 0x2200, 0x1c05, 0x2600]],
  [0x10, [0x2800, 0xd001, 0x1c30, 0xbd70]],
  [0x30, [0x4284, 0xd00d]],
  [0x50, [0x2001, 0xbd70]],
  [0x56, [0xbd70]],
];

const UNPATCHED_GROUPS = [
  [0x18, [0x1c28, 0x2136, 0x1c32]],
  [0x22, [0x4284, 0xd014, 0x1c28, 0x2137, 0x1c32]],
  [0x34, [0x1c28, 0x2138, 0x1c32]],
  [0x3e, [0x4284, 0xd006, 0x1c28, 0x2139, 0x1c32]],
  [0x4c, [0x4284, 0xd101]],
  [0x54, [0x1c30]],
];

const PATCHED_GROUPS = [
  [0x24, [0x2636, 0x1c28, 0x1c31, 0x2200]],
  [0x34, [0x3601, 0x2e39, 0xddf5]],
  [0x4a, [0xe003, 0x46c0, 0x46c0]],
  [0x54, [0x2000]],
];

/**
 * Scan the loaded Gen 5 FieldScript overlay (`0x02150000..0x02174000`) for `MonKnowsMove` (either unpatched or
 * already patched by us, e.g. after loading a save state). Returns `{ addr, patched, anchor0, anchor1, orig }` or `null`.
 */
export function findGen5HmHook(read) {
  if (typeof read !== 'function') return null;
  const blk = read(GEN5_SCAN_BASE, GEN5_SCAN_LEN);
  if (!blk || blk.length < GEN5_FN_LEN) return null;
  for (let o = 0; o + GEN5_FN_LEN <= blk.length; o += 2) {
    if (!matchHw(blk, o, ANCHOR_GROUPS)) continue;
    const h0c = u16le(blk, o + 0x0c);
    const h0e = u16le(blk, o + 0x0e);
    const h2c = u16le(blk, o + 0x2c);
    const h2e = u16le(blk, o + 0x2e);
    if (!isThumbBl(h0c, h0e) || !isThumbBl(h2c, h2e)) continue;
    const addr = GEN5_SCAN_BASE + o;
    const target = decodeThumbBl(addr + 0x0c, h0c, h0e);
    if (decodeThumbBl(addr + 0x2c, h2c, h2e) !== target) continue;

    if (matchHw(blk, o, UNPATCHED_GROUPS)) {
      const orig = [
        blk.slice(o + 0x18, o + 0x2c),
        blk.slice(o + 0x34, o + 0x50),
        blk.slice(o + 0x54, o + 0x56),
      ];
      return { addr, patched: false, anchor0: blk.slice(o, o + 0x18), anchor1: blk.slice(o + 0x2c, o + 0x34), orig };
    }
    if (matchHw(blk, o, PATCHED_GROUPS)) {
      const orig = reconstructOrigRegions(addr, h2c, h2e);
      return { addr, patched: true, anchor0: blk.slice(o, o + 0x18), anchor1: blk.slice(o + 0x2c, o + 0x34), orig };
    }
  }
  return null;
}

function anchorsMatch(read, addr, anchor0, anchor1) {
  return !!anchor0 && !!anchor1 && sameBytes(read(addr, anchor0.length), anchor0)
    && sameBytes(read(addr + 0x2c, anchor1.length), anchor1);
}

function syncRegions(mem, addr, regions) {
  let wrote = false;
  for (let i = 0; i < PATCH_OFFSETS.length; i++) {
    const pAddr = addr + PATCH_OFFSETS[i];
    if (!sameBytes(mem.read(pAddr, regions[i].length), regions[i])) {
      mem.write(pAddr, regions[i]);
      wrote = true;
    }
  }
  return wrote;
}

function clearHook(hookState) {
  hookState.addr = 0;
  hookState.anchor0 = null;
  hookState.anchor1 = null;
  hookState.orig = null;
  hookState.mask = 0;
}

/** Install or update the Gen 5 HM-from-bag patch in the loaded FieldScript overlay (`ov10` / `ov12`). */
export function applyGen5Hm(mem, mask, hookState) {
  if (!mem?.read || !mem?.write || !hookState) return false;
  const m = mask & 0x1f;
  if (m === 0) {
    restoreGen5Hm(mem, hookState);
    return false;
  }
  hookState.clean = false;
  const next = buildGen5HmRegions(m);
  if (hookState.addr) {
    if (anchorsMatch(mem.read, hookState.addr, hookState.anchor0, hookState.anchor1)) {
      syncRegions(mem, hookState.addr, next);
      hookState.mask = m;
      return true;
    }
    clearHook(hookState);
  }
  const found = findGen5HmHook(mem.read);
  if (!found) return false;
  hookState.addr = found.addr;
  hookState.anchor0 = found.anchor0;
  hookState.anchor1 = found.anchor1;
  hookState.orig = found.orig;
  syncRegions(mem, found.addr, next);
  hookState.mask = m;
  return true;
}

/** Restore the original `MonKnowsMove` bytes if our patch is currently loaded in `ov10` / `ov12`. */
export function restoreGen5Hm(mem, hookState) {
  if (!mem?.read || !mem?.write || !hookState) return false;
  if (hookState.addr && hookState.orig) {
    const sameOverlay = anchorsMatch(mem.read, hookState.addr, hookState.anchor0, hookState.anchor1);
    const addr = hookState.addr;
    const orig = hookState.orig;
    clearHook(hookState);
    if (!sameOverlay) return false;
    syncRegions(mem, addr, orig);
    hookState.clean = true;
    return true;
  }
  if (!hookState.clean) {
    const found = findGen5HmHook(mem.read);
    if (!found) return false;
    hookState.clean = true;
    if (found.patched) {
      syncRegions(mem, found.addr, found.orig);
      return true;
    }
  }
  return false;
}
