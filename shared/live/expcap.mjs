// Hard level cap for Gen 5 (Black, White, Black 2, White 2):
//
// 1. In-battle zero-EXP hook (`applyGen5BattleExpCap` / `restoreGen5BattleExpCap`):
//    Finds the loaded battle overlay's `calc_scaled_exp(BtlPoke*, baseExp, playerLv, enemyLv)` Thumb function by its
//    instruction signature (`PUSH {..., lr}`, `LSL rX, r3, #1`, `ADD rY, r3, r2`, and `+10` constants), installs a
//    24-byte trampoline at an unused Main RAM cave (`0x023FF000`), and replaces `site + 2..5` with `BL EXP_CAVE`.
//    Whenever `playerLv (r2) >= cap`, the trampoline returns `0` immediately so no EXP is awarded, no level-up occurs,
//    and no unwanted move-learn or evolution triggers.
//
// 2. Out-of-battle party EXP clamp (`planGen5ExpClamp` / `clampGen5PartyExp`):
//    Clamps any non-egg party Pokémon at `level === cap` whose EXP exceeds `expForLevel(growthRate, cap)` back to the
//    exact cap-level threshold, updating the PK5 checksum, party-block CRC16, and master checksum table.

import { pkMon, inBattleFlag, sameClone } from './parse.mjs';
import { decryptPK4, encryptPK4, crc16ccitt } from '../gen4save.mjs';

const hex = (v) => (typeof v === 'string' ? parseInt(v, 16) : Number(v));
const u16le = (b, o) => b[o] | (b[o + 1] << 8);
const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const le16 = (v) => Uint8Array.from([v & 0xff, (v >> 8) & 0xff]);
const le32 = (v) => Uint8Array.from([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);

export const EXP_CAVE = 0x023ff000;
const EXP_CAP_WORD = EXP_CAVE + 0x14;
const GEN5_TRAINER = 0x19400 - 0x18e00;
const GEN5_MISC = { bw: 0x21200 - 0x18e00, b2w2: 0x21100 - 0x18e00 };
const GEN5_TABLE = { bw: { off: 0x23f00, len: 0x8c, crcOff: 0x9a }, b2w2: { off: 0x25f00, len: 0x94, crcOff: 0xa2 } };

// Growth rate per National Dex species 1..649 from Gen 5 Personal NARC (`a/0/1/6`, byte +0x15):
// 0 = Medium Fast, 1 = Erratic, 2 = Fluctuating, 3 = Medium Slow, 4 = Fast, 5 = Slow.
export const GEN5_GROWTH =
  '03333333330000003330000000000333333440044003330000000000005533333333333355333000000000000055333000000055000000055400000055000005555500000000005555555553333333333000044440550444400333344033334330000030400000030440035300005540045555000054000005455555555333333333300000000033333333005550022555111333224044345550055001232255220004443333311124400220011111103444454300033311154555555555555555533333333333300333333311110003300000004220043444000000430555533555500511555300500040003505040055555555555535533333333300333000000004433300333000043333330033333300000333330000000000000033443333330055500000000040000333555003335550000003300000055550055555555555555555';

/** Exact Gen 3–5 total EXP at `level` (1..100) for growth rate `rate` (0..5). */
export function expForLevel(rate, level) {
  const n = Math.max(1, Math.min(100, level | 0));
  if (n <= 1) return 0;
  const n3 = n * n * n;
  switch (rate | 0) {
    case 0: return n3; // Medium Fast
    case 1: // Erratic
      if (n < 50) return Math.floor((n3 * (100 - n)) / 50);
      if (n < 68) return Math.floor((n3 * (150 - n)) / 100);
      if (n < 98) return Math.floor((n3 * Math.floor((1911 - 10 * n) / 3)) / 500);
      return Math.floor((n3 * (160 - n)) / 100);
    case 2: // Fluctuating
      if (n < 15) return Math.floor((n3 * (Math.floor((n + 1) / 3) + 24)) / 50);
      if (n < 36) return Math.floor((n3 * (n + 14)) / 50);
      return Math.floor((n3 * (Math.floor(n / 2) + 32)) / 50);
    case 3: // Medium Slow
      return Math.max(0, Math.floor((6 * n3) / 5) - 15 * n * n + 100 * n - 140);
    case 4: return Math.floor((4 * n3) / 5); // Fast
    case 5: return Math.floor((5 * n3) / 4); // Slow
    default: return n3;
  }
}

export function expCapSupported(entry) {
  return !!entry && entry.gen === 5 && /^(black|white|black2|white2)_/.test(String(entry.id || ''));
}

/** Encode a 4-byte little-endian Thumb BL from `from` to `to`. */
export function encodeThumbBl(from, to) {
  const off = (to - (from + 4)) | 0;
  const h1 = 0xf000 | ((off >> 12) & 0x7ff);
  const h2 = 0xf800 | ((off >> 1) & 0x7ff);
  return Uint8Array.from([h1 & 0xff, (h1 >> 8) & 0xff, h2 & 0xff, (h2 >> 8) & 0xff]);
}

/**
 * Scan the loaded Gen 5 battle overlay region (`0x02190000..0x02200000`) for `calc_scaled_exp`:
 *   PUSH {..., lr}
 *   LSL rX, r3, #1      ; 2 * enemyLv
 *   ADD rY, r3, r2      ; enemyLv + playerLv
 * followed within 6 halfwords by `ADD rX, #10` and `ADD rY, #10`.
 */
export function findGen5ExpHook(read) {
  const base = 0x02190000;
  const blk = read(base, 0x70000);
  if (!blk || blk.length < 0x20) return null;
  for (let o = 0; o + 0x14 <= blk.length; o += 2) {
    const h0 = u16le(blk, o);
    if ((h0 & 0xff00) !== 0xb500) continue; // PUSH {..., lr}
    const h1 = u16le(blk, o + 2);
    const h2 = u16le(blk, o + 4);
    if ((h1 & 0xfff8) !== 0x0058) continue; // LSL rX, r3, #1
    if ((h2 & 0xfff8) !== 0x1898) continue; // ADD rY, r3, r2
    const rx = h1 & 7;
    const ry = h2 & 7;
    let hasX10 = false;
    let hasY10 = false;
    for (let k = 6; k <= 16 && o + k + 2 <= blk.length; k += 2) {
      const h = u16le(blk, o + k);
      if (h === (0x300a | (rx << 8))) hasX10 = true;
      if (h === (0x300a | (ry << 8))) hasY10 = true;
    }
    if (hasX10 && hasY10) {
      return {
        site: base + o,
        push: h0,
        orig: blk.slice(o + 2, o + 6),
      };
    }
  }
  return null;
}

/**
 * Build the 24-byte Thumb trampoline placed at `EXP_CAVE`:
 *   +0x00: LDR r4, [pc, #16]  ; cap from EXP_CAVE + 0x14
 *   +0x02: CMP r4, #0
 *   +0x04: BEQ +6             ; skip cap check -> +0x0E
 *   +0x06: CMP r2, r4         ; playerLv >= cap?
 *   +0x08: BLO +2             ; below cap -> +0x0E
 *   +0x0A: MOV r0, #0         ; return 0 EXP
 *   +0x0C: POP {..., pc}      ; matches function's PUSH {..., lr}
 *   +0x0E: <orig4[0..3]>      ; original 2 instructions from site+2..5
 *   +0x12: BX lr
 *   +0x14: u32 cap
 */
export function buildExpTrampoline(push, orig4, cap) {
  const b = new Uint8Array(24);
  const words = [
    0x4c04,
    0x2c00,
    0xd003,
    0x42a2,
    0xd301,
    0x2000,
    0xbd00 | (push & 0xff),
  ];
  for (let i = 0; i < words.length; i++) {
    b[i * 2] = words[i] & 0xff;
    b[i * 2 + 1] = words[i] >> 8;
  }
  b.set(orig4.subarray(0, 4), 14);
  b[18] = 0x70;
  b[19] = 0x47;
  b.set(le32(cap >>> 0), 20);
  return b;
}

const sameBytes = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

/** Install or update the Gen 5 in-battle zero-EXP hook for `cap` (1..99). */
export function applyGen5BattleExpCap(mem, cap, hookState) {
  if (!mem?.read || !mem?.write || !hookState || !Number.isInteger(cap) || cap < 1 || cap >= 100) return false;
  if (hookState.site && hookState.bl) {
    const cur = mem.read(hookState.site + 2, 4);
    if (sameBytes(cur, hookState.bl)) {
      if (hookState.cap !== cap) {
        mem.write(EXP_CAP_WORD, le32(cap));
        hookState.cap = cap;
      }
      return true;
    }
    // Battle overlay was reloaded (new battle): re-scan and re-patch.
    hookState.site = 0;
  }
  const found = findGen5ExpHook(mem.read);
  if (!found) return false;
  const cave = mem.read(EXP_CAVE, 24);
  if (!cave) return false;
  const caveClean = cave.every((x) => x === 0) || (cave[0] === 0x04 && cave[1] === 0x4c && cave[2] === 0x00 && cave[3] === 0x2c);
  if (!caveClean) return false;
  const tramp = buildExpTrampoline(found.push, found.orig, cap);
  const bl = encodeThumbBl(found.site + 2, EXP_CAVE);
  mem.write(EXP_CAVE, tramp);
  mem.write(found.site + 2, bl);
  hookState.site = found.site;
  hookState.orig = found.orig;
  hookState.bl = bl;
  hookState.cap = cap;
  return true;
}

/** Restore the original Gen 5 battle overlay bytes and zero the cap word. */
export function restoreGen5BattleExpCap(mem, hookState) {
  if (!mem?.read || !mem?.write || !hookState?.site) return false;
  mem.write(EXP_CAP_WORD, le32(0));
  const cur = mem.read(hookState.site + 2, 4);
  if (sameBytes(cur, hookState.bl) && hookState.orig) mem.write(hookState.site + 2, hookState.orig);
  hookState.site = 0;
  hookState.orig = null;
  hookState.bl = null;
  hookState.cap = 0;
  return true;
}

/**
 * Plan out-of-battle party EXP clamping for Gen 5: any non-egg Pokémon at `level === cap` with EXP above
 * `expForLevel(growthRate, cap)` is clamped back to `capExp`, with PK5 checksum, party CRC16, and master table
 * CRC16 updated.
 */
export function planGen5ExpClamp(entry, read, state, T, cap, growthMap = null) {
  if (!expCapSupported(entry) || !Number.isInteger(cap) || cap < 1 || cap >= 100) return { error: 'unsupported' };
  const id = String(entry.id || '');
  if (inBattleFlag(entry, read)) return { error: 'busy' };
  if (/^(black|black2)_us$/.test(id) && entry.inBattle?.addr) {
    const f = read(hex(entry.inBattle.addr), 2);
    if (f && u16le(f, 0) === 0x88c2) return { error: 'busy' };
  }
  const partyAddr = state?.partyAddr || 0;
  if (partyAddr < 0x02018e00) return { error: 'notFound' };
  const saveBase = partyAddr - 0x18e00;
  const partyBlock = read(partyAddr, 0x538);
  if (!partyBlock) return { error: 'torn' };
  const capCount = u32le(partyBlock, 0);
  const count = u32le(partyBlock, 4);
  if (capCount !== 6 || count < 1 || count > 6) return { error: 'torn' };
  const party = [];
  for (let i = 0; i < count; i++) {
    const m = pkMon(partyBlock.subarray(8 + i * 220, 8 + (i + 1) * 220), 5, T);
    if (!m || party.some((x) => x.pid === m.pid && !sameClone(x, m))) return { error: 'torn' };
    party.push(m);
  }
  const b2w2 = /^(black2|white2)_/.test(id);
  const tr = read(partyAddr + GEN5_TRAINER + 0x14, 4);
  if (!tr || !party.some((m) => m.key?.endsWith(`-${u16le(tr, 0)}-${u16le(tr, 2)}`))) return { error: 'notFound' };
  const misc = read(partyAddr + (b2w2 ? GEN5_MISC.b2w2 : GEN5_MISC.bw), 4);
  if (!misc || u32le(misc, 0) > 9999999) return { error: 'notFound' };

  const nextParty = partyBlock.slice(8, 8 + 6 * 220);
  const clamped = [];
  for (let i = 0; i < count; i++) {
    const m = party[i];
    if (!m || m.isEgg || m.level !== cap) continue;
    const rate = growthMap?.[m.species] ?? Number(GEN5_GROWTH[m.species] ?? 0);
    const capExp = expForLevel(rate, cap);
    const slot = partyBlock.subarray(8 + i * 220, 8 + (i + 1) * 220);
    const { data, checksumOk } = decryptPK4(slot);
    if (!checksumOk) return { error: 'torn' };
    const curExp = u32le(data, 0x10);
    if (curExp <= capExp) continue;
    data.set(le32(capExp), 0x10);
    nextParty.set(encryptPK4(data), i * 220);
    clamped.push({ slot: i, species: m.species, from: curExp, to: capExp });
  }
  if (!clamped.length) return { ok: true, clamped: [] };

  const partyCopy = partyBlock.slice(0, 0x534);
  partyCopy.set(nextParty, 8);
  const newPartyCrc = crc16ccitt(partyCopy, 0, 0x534);
  const writes = [
    [partyAddr + 8, nextParty],
    [partyAddr + 0x536, le16(newPartyCrc)],
  ];
  const tblMeta = b2w2 ? GEN5_TABLE.b2w2 : GEN5_TABLE.bw;
  const tbl = read(saveBase + tblMeta.off, tblMeta.crcOff + 2);
  if (tbl && crc16ccitt(tbl, 0, tblMeta.len) === u16le(tbl, tblMeta.crcOff)) {
    const nextTbl = tbl.slice(0, tblMeta.len);
    const partyEntryOff = 26 * 2;
    nextTbl.set(le16(newPartyCrc), partyEntryOff);
    writes.push([saveBase + tblMeta.off + partyEntryOff, le16(newPartyCrc)]);
    writes.push([saveBase + tblMeta.off + tblMeta.crcOff, le16(crc16ccitt(nextTbl, 0, tblMeta.len))]);
  }
  return { ok: true, clamped, writes };
}

/** Execute out-of-battle Gen 5 party EXP clamping and verify read-back. */
export async function clampGen5PartyExp(entry, mem, state, T, cap, growthMap = null) {
  if (!mem?.read || !mem?.write) return { error: 'unsupported' };
  const plan = planGen5ExpClamp(entry, mem.read, state, T, cap, growthMap);
  if (!plan.ok || !plan.clamped.length) return plan;
  for (const [addr, bytes] of plan.writes) {
    const r = await mem.write(addr, bytes);
    if (r === false || (r && typeof r === 'object' && r.ok === false)) return { error: 'write' };
  }
  if (typeof mem.fresh === 'function') {
    const ok = await mem.fresh().catch(() => false);
    if (!ok) return { error: 'write' };
  }
  for (const [addr, bytes] of plan.writes) {
    const got = mem.read(addr, bytes.length);
    if (!got || bytes.some((x, i) => got[i] !== x)) return { error: 'write' };
  }
  return plan;
}
