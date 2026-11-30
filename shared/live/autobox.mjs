// Auto-boxing and auto-releasing dead Pokémon after battle in Gen 3 (GBA), Gen 4 (DS) and Gen 5 (DS, including BW2).
//
// In all three generations a PC box struct is the exact encrypted, checksummed prefix of the party struct (80 bytes in
// Gen 3, 136 bytes in Gen 4/5); releasing compacts the live party in RAM without touching PC storage. To keep the game
// consistent and avoid crashes:
//  - never run during a battle, a Gen 3 fade/menu/script, a Gen 5 summary screen, or a borrowed tutorial party;
//  - never leave 0 living non-egg Pokémon in the party;
//  - never auto-release a Pokémon holding an item (prevents losing items or corrupting Mail slots);
//  - when boxing, search backwards from the last *unlocked* box (Box 14 in Gen 3, Box 18 in Gen 4, BoxLayout[0x3DD] =
//    8/16/24 in Gen 5) so early BW/BW2 saves never hide boxed Pokémon in invisible locked boxes;
//  - update Gen 5 per-box CRC16 (when boxing), party-block CRC16, and the master checksum table when intact, then verify read-back.

import { parsePk3, pkMon, inBattleFlag, sameClone, gen3StatsOk, lentParty3, boxCount3, ownsTeam } from './parse.mjs';
import { decryptPK4, encryptPK4, crc16ccitt } from '../gen4save.mjs';
import { cheatIdle } from './cheats.mjs';

export const AUTO_BOX_SETTLE_MS = 2000;

const hex = (v) => (typeof v === 'string' ? parseInt(v, 16) : Number(v));
const u16le = (b, o) => b[o] | (b[o + 1] << 8);
const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const le16 = (v) => Uint8Array.from([v & 0xff, (v >> 8) & 0xff]);
const le32 = (v) => Uint8Array.from([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);

const GBA_STORAGE = { rs: { at: 0x020300a0 }, e: { ptr: 0x03005d94 }, frlg: { ptr: 0x03005010 } };
const GEN5_TRAINER = 0x19400 - 0x18e00;
const GEN5_MISC = { bw: 0x21200 - 0x18e00, b2w2: 0x21100 - 0x18e00 };
const GEN5_TABLE = { bw: { off: 0x23f00, len: 0x8c, crcOff: 0x9a }, b2w2: { off: 0x25f00, len: 0x94, crcOff: 0xa2 } };

const EMPTY_PK4_PARTY = encryptPK4(new Uint8Array(236));
const EMPTY_PK5_PARTY = encryptPK4(new Uint8Array(220));

const validGen3Mon = (m) => !!m && !m.bad && m.level >= 1 && m.level <= 100 && m.hp <= m.maxHp;

function isEmptyPk45(raw) {
  if (raw.every((x) => x === 0)) return true;
  const { data, checksumOk } = decryptPK4(raw);
  return checksumOk && u16le(data, 0x08) === 0;
}

/** Can this game support auto-boxing dead Pokémon into PC storage via live RAM writes? */
export function autoBoxSupported(entry, T = null) {
  if (!entry || ![3, 4, 5].includes(entry.gen)) return false;
  const id = String(entry.id || '');
  if (entry.gen === 3) {
    if (T?.pk3 || (T?.expanded3 && !entry.scan3)) return false;
    if (entry.scan3) return true;
    return /^(ruby|sapphire)_(us|de)$|^emerald_|^(firered|leafgreen)_/.test(id) && !!entry.partyAddr && !!entry.partyCountAddr;
  }
  if (entry.gen === 4) {
    return /^(heartgold|soulsilver|platinum|diamond|pearl)_/.test(id) && !!entry.partyMonsOffset;
  }
  return /^(black|white|black2|white2)_/.test(id);
}

/** Build compacted party byte buffer: removes `idx`, shifts remaining up, fills tail with `emptySlot` (or zeros). */
function compactPartyBytes(raw, rawBase, count, slotSize, idx, emptySlot = null) {
  const out = new Uint8Array(6 * slotSize);
  let w = 0;
  for (let i = 0; i < count; i++) {
    if (i === idx) continue;
    out.set(raw.subarray(rawBase + i * slotSize, rawBase + (i + 1) * slotSize), w * slotSize);
    w++;
  }
  if (emptySlot) {
    for (; w < 6; w++) out.set(emptySlot, w * slotSize);
  }
  return out;
}

function matchTarget(party, monKey, mode = 'box') {
  const hits = [];
  for (let i = 0; i < party.length; i++) {
    if (party[i]?.key === monKey) hits.push(i);
  }
  if (!hits.length) return { error: 'notFound' };
  if (hits.length > 1) return { error: 'ambiguous' };
  const idx = hits[0];
  const aliveLeft = party.filter((m, i) => i !== idx && !m.isEgg && m.hp > 0).length;
  if (aliveLeft < 1) return { error: 'lastMon' };
  if (mode === 'release' && party[idx].item > 0) return { error: 'heldItem' };
  return { idx };
}

function planGen3(entry, read, state, T, monKey, mode = 'box') {
  if (!cheatIdle(entry, read)) return { error: 'busy' };
  const kept = !!entry.scan3;
  const partyAddr = kept ? state?.party3 : hex(entry.partyAddr);
  const countAddr = kept ? state?.count3 : hex(entry.partyCountAddr);
  if (!partyAddr || !countAddr || (mode === 'box' && kept && !state?.sb1PtrAddr)) return { error: 'unsupported' };
  const count = read(countAddr, 1)?.[0] ?? 0;
  if (count < 1 || count > 6) return { error: 'torn' };
  const partyRaw = read(partyAddr, 600);
  if (!partyRaw) return { error: 'torn' };
  const pids = [];
  const party = [];
  for (let i = 0; i < count; i++) {
    const d = partyRaw.subarray(i * 100, i * 100 + 100);
    const m = parsePk3(d, T);
    if (!validGen3Mon(m) || !gen3StatsOk(d, m.isEgg)) return { error: 'torn' };
    if (pids.includes(m.pid) && !party.some((x) => sameClone(x, m))) return { error: 'torn' };
    pids.push(m.pid);
    party.push(m);
  }
  if (!kept && lentParty3(entry, read, T, party)) return { error: 'busy' };
  const target = matchTarget(party, monKey, mode);
  if (target.error) return target;

  const nextParty = compactPartyBytes(partyRaw, 0, count, 100, target.idx);
  const newCount = count - 1;
  if (mode === 'release') {
    return {
      ok: true,
      mode: 'release',
      gen: 3,
      slotsAddr: partyAddr,
      slotSize: 100,
      countAddr,
      countBytes: 1,
      newCount,
      monKey,
      writes: [
        [partyAddr, nextParty],
        [countAddr, Uint8Array.of(newCount)],
      ],
    };
  }

  const id = String(entry.id || '');
  const L = kept ? { ptr: state.sb1PtrAddr + 8 } : GBA_STORAGE[/^(ruby|sapphire)_(us|de)$/.test(id) ? 'rs' : /^emerald_/.test(id) ? 'e' : 'frlg'];
  if (!L) return { error: 'unsupported' };
  let storageAddr = L.at;
  if (!storageAddr) {
    const p = read(entry.saveBlockPtrs?.sb2 && !kept ? hex(entry.saveBlockPtrs.sb2) + 4 : L.ptr, 4);
    storageAddr = p ? u32le(p, 0) : 0;
  }
  if (!(storageAddr >= 0x02000000 && storageAddr < 0x02040000)) return { error: 'notFound' };
  const nBoxes = kept ? state?.box3N || boxCount3(read, storageAddr) : 14;
  if (!nBoxes) return { error: 'notFound' };
  const totalSlots = nBoxes * 30;
  const len = 4 + totalSlots * 80;
  if (storageAddr + len > 0x02040000) return { error: 'notFound' };
  const raw = read(storageAddr, len);
  if (!raw || raw[0] >= nBoxes) return { error: 'notFound' };

  const buf = new Uint8Array(100);
  let occupied = 0;
  let bad = 0;
  let pick = null;
  for (let b = nBoxes - 1; b >= 0; b--) {
    for (let s = 0; s < 30; s++) {
      const idxSlot = b * 30 + s;
      const slot = raw.subarray(4 + idxSlot * 80, 4 + idxSlot * 80 + 80);
      if (slot.every((x) => x === 0)) {
        if (!pick) pick = { b, s };
        continue;
      }
      buf.fill(0);
      buf.set(slot);
      const m = parsePk3(buf, T);
      if (!m && kept) return { error: 'notFound' };
      if (!m) continue;
      if (m.bad) {
        if (kept) return { error: 'notFound' };
        bad++;
        continue;
      }
      occupied++;
    }
  }
  if (bad > 20 && occupied < bad) return { error: 'notFound' };
  if (!pick) return { error: 'pcFull' };

  const boxBytes = partyRaw.slice(target.idx * 100, target.idx * 100 + 80);
  const boxAddr = storageAddr + 4 + (pick.b * 30 + pick.s) * 80;
  return {
    ok: true,
    mode: 'box',
    gen: 3,
    box: pick.b,
    slot: pick.s,
    boxAddr,
    boxBytes,
    slotsAddr: partyAddr,
    slotSize: 100,
    countAddr,
    countBytes: 1,
    newCount,
    monKey,
    writes: [
      [boxAddr, boxBytes],
      [partyAddr, nextParty],
      [countAddr, Uint8Array.of(newCount)],
    ],
    invalidate: () => { if (state) state.box3At = 0; },
  };
}

function planGen4(entry, read, state, T, monKey, mode = 'box') {
  const saveBase = state?.saveBase || 0;
  const partyAddr = state?.partyAddr || 0;
  if (saveBase < 0x02000000 || !partyAddr || partyAddr !== saveBase + hex(entry.partyMonsOffset) - 8) {
    return { error: 'notFound' };
  }
  const head = read(partyAddr, 8);
  if (!head) return { error: 'torn' };
  const cap = u32le(head, 0);
  const count = u32le(head, 4);
  if (cap !== 6 || count < 1 || count > 6) return { error: 'torn' };
  const partyRaw = read(partyAddr + 8, 6 * 236);
  if (!partyRaw) return { error: 'torn' };
  const party = [];
  for (let i = 0; i < count; i++) {
    const m = pkMon(partyRaw.subarray(i * 236, (i + 1) * 236), 4, T);
    if (!m || party.some((x) => x.pid === m.pid && !sameClone(x, m))) return { error: 'torn' };
    party.push(m);
  }
  if (!ownsTeam(entry, read, saveBase, party)) return { error: 'notFound' };
  const target = matchTarget(party, monKey, mode);
  if (target.error) return target;

  const nextParty = compactPartyBytes(partyRaw, 0, count, 236, target.idx, EMPTY_PK4_PARTY);
  const newCount = count - 1;
  if (mode === 'release') {
    return {
      ok: true,
      mode: 'release',
      gen: 4,
      slotsAddr: partyAddr + 8,
      slotSize: 236,
      countAddr: partyAddr + 4,
      countBytes: 4,
      newCount,
      monKey,
      writes: [
        [partyAddr + 8, nextParty],
        [partyAddr + 4, le32(newCount)],
      ],
    };
  }

  const id = String(entry.id || '');
  const isPt = id.startsWith('platinum');
  const isDp = id.startsWith('diamond') || id.startsWith('pearl');
  const isHgss = id.startsWith('heartgold') || id.startsWith('soulsilver');
  const general = saveBase + (isPt ? 0x14 : isDp ? 0x214 : 0x10);
  const storageAddr = general + (isHgss ? 0xf700 : isPt ? 0xcf2c : 0xc100);
  const boxSize = isHgss ? 0x1000 : 0xff0;
  const slotOffset = isHgss ? 0 : 4;
  const storage = read(storageAddr, slotOffset + 18 * boxSize);
  if (!storage) return { error: 'notFound' };

  let occupied = 0;
  let bad = 0;
  let pick = null;
  for (let b = 17; b >= 0; b--) {
    for (let s = 0; s < 30; s++) {
      const o = slotOffset + b * boxSize + s * 136;
      const slot = storage.subarray(o, o + 136);
      if (isEmptyPk45(slot)) {
        if (!pick) pick = { b, s };
        continue;
      }
      const m = pkMon(slot, 4, T);
      if (!m) bad++;
      else occupied++;
    }
  }
  if (bad > 20 && occupied < bad) return { error: 'notFound' };
  if (!pick) return { error: 'pcFull' };

  const boxBytes = partyRaw.slice(target.idx * 236, target.idx * 236 + 136);
  const boxAddr = storageAddr + slotOffset + pick.b * boxSize + pick.s * 136;
  return {
    ok: true,
    mode: 'box',
    gen: 4,
    box: pick.b,
    slot: pick.s,
    boxAddr,
    boxBytes,
    slotsAddr: partyAddr + 8,
    slotSize: 236,
    countAddr: partyAddr + 4,
    countBytes: 4,
    newCount,
    monKey,
    writes: [
      [boxAddr, boxBytes],
      [partyAddr + 8, nextParty],
      [partyAddr + 4, le32(newCount)],
    ],
    invalidate: () => { if (state) state.boxCacheAt = 0; },
  };
}

function planGen5(entry, read, state, T, monKey, mode = 'box') {
  const id = String(entry.id || '');
  if (/^(black|black2)_us$/.test(id) && entry.inBattle?.addr) {
    const f = read(hex(entry.inBattle.addr), 2);
    if (f && u16le(f, 0) === 0x88c2) return { error: 'busy' };
  }
  const partyAddr = state?.partyAddr || 0;
  if (partyAddr < 0x02018e00) return { error: 'notFound' };
  const saveBase = partyAddr - 0x18e00;
  const partyBlock = read(partyAddr, 0x538);
  if (!partyBlock) return { error: 'torn' };
  const cap = u32le(partyBlock, 0);
  const count = u32le(partyBlock, 4);
  if (cap !== 6 || count < 1 || count > 6) return { error: 'torn' };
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

  const target = matchTarget(party, monKey, mode);
  if (target.error) return target;

  let pick = null;
  let boxBytes = null;
  let boxAddr = 0;
  let newBoxCrc = 0;
  if (mode === 'box') {
    const boxLayout = read(saveBase, 0x3e4);
    if (!boxLayout || boxLayout[0] >= 24) return { error: 'notFound' };
    for (let w = 0x3c4; w < 0x3dc; w++) if (boxLayout[w] >= 32) return { error: 'notFound' };
    const unlocked = boxLayout[0x3dd];
    const maxBox = [8, 16, 24].includes(unlocked) ? unlocked : 8;

    for (let b = maxBox - 1; b >= 0; b--) {
      const boxBase = saveBase + 0x400 + b * 0x1000;
      const raw = read(boxBase, 0x1000);
      if (!raw) return { error: 'notFound' };
      let bad = 0;
      let firstEmpty = -1;
      for (let s = 0; s < 30; s++) {
        const slot = raw.subarray(s * 136, (s + 1) * 136);
        if (isEmptyPk45(slot)) {
          if (firstEmpty < 0) firstEmpty = s;
          continue;
        }
        if (!pkMon(slot, 5, T)) bad++;
      }
      if (bad > 3) return { error: 'notFound' };
      if (firstEmpty >= 0) {
        pick = { b, s: firstEmpty, boxBase, raw };
        break;
      }
    }
    if (!pick) return { error: 'pcFull' };

    boxBytes = partyBlock.slice(8 + target.idx * 220, 8 + target.idx * 220 + 136);
    boxAddr = pick.boxBase + pick.s * 136;
    const boxCopy = pick.raw.slice(0, 0xff0);
    boxCopy.set(boxBytes, pick.s * 136);
    newBoxCrc = crc16ccitt(boxCopy, 0, 0xff0);
  }

  const nextParty = compactPartyBytes(partyBlock, 8, count, 220, target.idx, EMPTY_PK5_PARTY);
  const newCount = count - 1;
  const partyCopy = partyBlock.slice(0, 0x534);
  partyCopy.set(le32(newCount), 4);
  partyCopy.set(nextParty, 8);
  const newPartyCrc = crc16ccitt(partyCopy, 0, 0x534);

  const writes = [
    ...(pick ? [[boxAddr, boxBytes], [pick.boxBase + 0xff2, le16(newBoxCrc)]] : []),
    [partyAddr + 8, nextParty],
    [partyAddr + 4, le32(newCount)],
    [partyAddr + 0x536, le16(newPartyCrc)],
  ];

  const tblMeta = b2w2 ? GEN5_TABLE.b2w2 : GEN5_TABLE.bw;
  const tbl = read(saveBase + tblMeta.off, tblMeta.crcOff + 2);
  if (tbl && crc16ccitt(tbl, 0, tblMeta.len) === u16le(tbl, tblMeta.crcOff)) {
    const nextTbl = tbl.slice(0, tblMeta.len);
    const partyEntryOff = 26 * 2;
    if (pick) {
      const boxEntryOff = (1 + pick.b) * 2;
      nextTbl.set(le16(newBoxCrc), boxEntryOff);
      writes.push([saveBase + tblMeta.off + boxEntryOff, le16(newBoxCrc)]);
    }
    nextTbl.set(le16(newPartyCrc), partyEntryOff);
    const newTblCrc = crc16ccitt(nextTbl, 0, tblMeta.len);
    writes.push(
      [saveBase + tblMeta.off + partyEntryOff, le16(newPartyCrc)],
      [saveBase + tblMeta.off + tblMeta.crcOff, le16(newTblCrc)],
    );
  }

  return {
    ok: true,
    mode,
    gen: 5,
    ...(pick ? {
      box: pick.b,
      slot: pick.s,
      boxAddr,
      boxBytes,
      invalidate: () => { if (state) state.box5At = 0; },
    } : {}),
    slotsAddr: partyAddr + 8,
    slotSize: 220,
    countAddr: partyAddr + 4,
    countBytes: 4,
    newCount,
    monKey,
    writes,
  };
}

/**
 * Pure read-only planner: checks safety preconditions and computes exact RAM writes to box or release `monKey`
 * without touching memory. `opts.mode` is `'box'` (default) or `'release'`.
 */
export function autoBoxPlan(entry, read, state, T, monKey, opts = {}) {
  if (!autoBoxSupported(entry, T) || typeof read !== 'function' || !monKey) return { error: 'unsupported' };
  if (String(monKey).includes('~')) return { error: 'ambiguous' };
  if (inBattleFlag(entry, read)) return { error: 'busy' };
  const mode = opts?.mode === 'release' ? 'release' : 'box';
  if (entry.gen === 3) return planGen3(entry, read, state, T, monKey, mode);
  if (entry.gen === 4) return planGen4(entry, read, state, T, monKey, mode);
  if (entry.gen === 5) return planGen5(entry, read, state, T, monKey, mode);
  return { error: 'unsupported' };
}

const refusal = (r) => (r === false ? 'write' : r && typeof r === 'object' && r.ok === false ? r.why || 'write' : null);

function verifyReadBack(plan, read, T) {
  if (plan.mode !== 'release') {
    const boxGot = read(plan.boxAddr, plan.boxBytes.length);
    if (!boxGot || plan.boxBytes.some((x, i) => boxGot[i] !== x)) return false;
  }
  const countBuf = read(plan.countAddr, plan.countBytes);
  if (!countBuf) return false;
  const count = plan.countBytes === 1 ? countBuf[0] : u32le(countBuf, 0);
  if (count !== plan.newCount) return false;
  const slotsBuf = read(plan.slotsAddr, (count + 1) * plan.slotSize);
  if (!slotsBuf) return false;
  for (let i = 0; i < count; i++) {
    const raw = slotsBuf.subarray(i * plan.slotSize, (i + 1) * plan.slotSize);
    const m = plan.gen === 3 ? parsePk3(raw, T) : pkMon(raw, plan.gen, T);
    if (!m || m.bad || m.key === plan.monKey) return false;
  }
  const trail = slotsBuf.subarray(count * plan.slotSize, (count + 1) * plan.slotSize);
  if (plan.gen === 3 ? !trail.every((x) => x === 0) : !isEmptyPk45(trail)) return false;
  return true;
}

/**
 * Execute an auto-box or auto-release of `monKey` in RAM, flush/resync when supported (`mem.fresh`), and verify
 * read-back. Returns `{ ok: true, mode: 'box', box, slot }`, `{ ok: true, mode: 'release' }`, or `{ error }`.
 */
export async function autoBoxMon(entry, mem, state, T, monKey, opts = {}) {
  if (!mem?.read || !mem?.write) return { error: 'unsupported' };
  const plan = autoBoxPlan(entry, mem.read, state, T, monKey, opts);
  if (!plan.ok) return plan;

  const results = [];
  for (const [addr, bytes] of plan.writes) {
    const r = mem.write(addr, Uint8Array.from(bytes));
    if (refusal(r)) return { error: 'write' };
    results.push(r);
  }
  try {
    const resolved = await Promise.all(results);
    if (resolved.some((r) => !!refusal(r))) return { error: 'write' };
    if (typeof mem.fresh === 'function') {
      const synced = await mem.fresh().catch(() => false);
      if (!synced) return { error: 'write', why: 'unverified' };
    }
  } catch {
    return { error: 'write' };
  }
  if (!verifyReadBack(plan, mem.read, T)) return { error: 'write', why: 'verify' };
  plan.invalidate?.();
  return plan.mode === 'release'
    ? { ok: true, mode: 'release' }
    : { ok: true, mode: 'box', box: plan.box, slot: plan.slot };
}
