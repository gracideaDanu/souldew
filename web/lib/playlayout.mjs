// The big play view's layout (views/play.mjs, views/playdock.mjs): one dock next to the game – right of tall pictures
// (Game Boy, GBA, DS and 3DS screens on top of each other), under wide ones (DS / 3DS side by side, 3DS large) –
// wherever the picture comes out bigger. Pure, so the rule is tested without a page (test/playlayout.test.mjs).

/** The right dock's width (the column the session always had). */
export const DOCK_W = 300;
/** Between the game and the dock. */
export const DOCK_GAP = 14;
/** The game bar under the picture (36) and the gap above it (8). */
export const BAR_H = 44;
/** A folded dock: the strip's width on the right, its height at the bottom. */
export const FOLDED = 48;

/**
 * The bottom dock's height: enough for a linked group of every player to stay readable (one row per player in a
 * group's card), never less than the title card with the place and the level cap needs.
 */
export function dockHeight(players = 1) {
  const n = Math.max(1, Math.min(4, Number(players) || 1));
  return [196, 196, 196, 234, 266][n];
}

/** The biggest w×h of aspect `ar` inside w×h (whole pixels). */
export function fit(w, h, ar) {
  if (!(w > 0 && h > 0 && ar > 0)) return { w: 0, h: 0 };
  const pw = Math.min(w, h * ar);
  return { w: Math.floor(pw), h: Math.floor(pw / ar) };
}

/** Canonical play-view dock panel IDs (defines default order in the right dock). */
export const PANEL_IDS = ['raid', 'link', 'place', 'wild', 'battle', 'team', 'partners'];
/** Default panel arrangement: all panels stacked in the right dock. */
export const DEFAULT_LAYOUT = { left: [], right: [...PANEL_IDS], collapsed: {} };
/** Split preset: location & wild encounters on the left, live battle, link, team & partners on the right. */
export const SPLIT_LAYOUT = { left: ['place', 'wild'], right: ['raid', 'link', 'battle', 'team', 'partners'], collapsed: {} };
/** Minimum stage width before falling back from dual side docks to the bottom dock. */
export const MIN_STAGE_W = 420;
const VALID_PANEL = new Set(PANEL_IDS);

/**
 * The picture's size in the play area `area` ({ w, h }) with the dock on `side` – the dock's own room, the gap and the
 * game bar under the picture taken off. Supports optional left + right side docks.
 */
export function pictureFor(area, ar, side, { dockW = DOCK_W, dockH = dockHeight(1), gap = DOCK_GAP, bar = BAR_H, folded = false, leftW = 0, leftFolded = false, rightW = dockW, rightFolded = folded } = {}) {
  if (!area?.w || !area?.h) return { w: 0, h: 0 };
  if (side === 'bottom') {
    const room = folded ? FOLDED : dockH;
    return fit(area.w, area.h - room - gap - bar, ar);
  }
  const lw = leftW > 0 ? (leftFolded ? FOLDED : leftW) + gap : 0;
  const rw = rightW > 0 ? (rightFolded ? FOLDED : rightW) + gap : 0;
  return fit(Math.max(0, area.w - lw - rw), area.h - bar, ar);
}

/**
 * Where the dock goes for a picture of aspect `ar` in `area`: the side that leaves the bigger picture. Deterministic –
 * the same area and aspect always give the same side (no memory of the last one), and it is decided with the dock
 * open, so folding or unfolding it never moves it to the other side. Near a tie (within 2 %) the right side wins: a
 * column reads better than a strip. When both left and right docks are populated and the stage would squeeze below
 * MIN_STAGE_W, falls back to the bottom dock.
 */
export function dockSide(area, ar, opts = {}) {
  if (!area?.w || !area?.h || !(ar > 0)) return 'right';
  const gap = opts.gap ?? DOCK_GAP;
  if (opts.leftW > 0 && opts.rightW > 0 && area.w - opts.leftW - opts.rightW - 2 * gap < MIN_STAGE_W) return 'bottom';
  const size = (side) => {
    const p = pictureFor(area, ar, side, { ...opts, leftW: 0, leftFolded: false, rightW: opts.dockW ?? DOCK_W, rightFolded: false, folded: false });
    return p.w * p.h;
  };
  return size('bottom') > size('right') * 1.02 ? 'bottom' : 'right';
}

/** A partner tile's height for a width: header (28), borders and margins around the picture. */
export const tileHeight = (w, ar) => Math.round(36 + Math.max(0, w - 14) / ar);

/**
 * How many partner tiles side by side in a box of `box` ({ w, h }; h may be Infinity): the most width per tile with
 * every row still fitting the height, at most `n` – one column when nothing fits better.
 */
export function tileColumns(n, ar, box, gap = 8) {
  if (!(n > 0) || !(box?.w > 0) || !(ar > 0)) return 1;
  let best = null;
  for (let c = 1; c <= n; c++) {
    const w = (box.w - (c - 1) * gap) / c;
    const rows = Math.ceil(n / c);
    const h = rows * tileHeight(w, ar) + (rows - 1) * gap;
    const fits = !(box.h > 0) || h <= box.h;
    // the widest tiles that fit; while none fits, the arrangement that comes closest
    if (fits ? !best?.fits || w > best.w : !best || (!best.fits && h < best.h)) best = { c, w, h, fits };
  }
  return best.c;
}

/** The right dock's width: the spare room next to the picture (the game bar's width and any left dock count), DOCK_W … max. */
export function rightDockWidth(area, stageW, max = 660, { leftSpace = 0 } = {}) {
  if (!area?.w) return DOCK_W;
  return Math.max(DOCK_W, Math.min(max, Math.floor(area.w - stageW - DOCK_GAP - leftSpace)));
}

/** Validates and normalizes persisted dock layout `{ left, right, collapsed }`. */
export function normalizeDockLayout(raw) {
  const seen = new Set();
  const left = [];
  const right = [];
  for (const id of Array.isArray(raw?.left) ? raw.left : []) {
    if (VALID_PANEL.has(id) && !seen.has(id)) {
      seen.add(id);
      left.push(id);
    }
  }
  for (const id of Array.isArray(raw?.right) ? raw.right : []) {
    if (VALID_PANEL.has(id) && !seen.has(id)) {
      seen.add(id);
      right.push(id);
    }
  }
  for (const id of PANEL_IDS) {
    if (!seen.has(id)) {
      seen.add(id);
      right.push(id);
    }
  }
  const collapsed = {};
  if (raw?.collapsed && typeof raw.collapsed === 'object') {
    for (const id of PANEL_IDS) {
      if (raw.collapsed[id] === true) collapsed[id] = true;
    }
  }
  return { left, right, collapsed };
}

/** Which side dock (`'left'` | `'right'`) holds `id`. */
export const panelSideOf = (layout, id) => (layout?.left?.includes(id) ? 'left' : 'right');

/** Moves `id` to `targetSide` (`'left'` | `'right'`), or swaps sides when `targetSide` is omitted. */
export function movePanelSide(layout, id, targetSide = null) {
  if (!VALID_PANEL.has(id)) return layout;
  const norm = normalizeDockLayout(layout);
  const cur = panelSideOf(norm, id);
  const dest = targetSide === 'left' || targetSide === 'right' ? targetSide : cur === 'left' ? 'right' : 'left';
  if (dest === cur) return layout;
  const left = norm.left.filter((x) => x !== id);
  const right = norm.right.filter((x) => x !== id);
  if (dest === 'left') left.push(id);
  else right.push(id);
  return { left, right, collapsed: norm.collapsed };
}

/** Moves `id` up (`dir < 0`) or down (`dir > 0`) within its side list, skipping hidden IDs when `visibleIds` is given. */
export function reorderPanel(layout, id, dir, visibleIds = null) {
  if (!VALID_PANEL.has(id) || !dir) return layout;
  const norm = normalizeDockLayout(layout);
  const side = panelSideOf(norm, id);
  const list = [...norm[side]];
  const idx = list.indexOf(id);
  if (idx < 0) return layout;
  const step = dir < 0 ? -1 : 1;
  const vis = visibleIds ? (visibleIds instanceof Set ? visibleIds : new Set(visibleIds)) : null;
  let target = idx + step;
  while (target >= 0 && target < list.length && vis && !vis.has(list[target])) target += step;
  if (target < 0 || target >= list.length) return layout;
  [list[idx], list[target]] = [list[target], list[idx]];
  return { ...norm, [side]: list };
}

/** Toggles or explicitly sets the collapsed flag for one panel id. */
export function togglePanelCollapsed(layout, id, force = null) {
  if (!VALID_PANEL.has(id)) return layout;
  const norm = normalizeDockLayout(layout);
  const collapsed = { ...norm.collapsed };
  const next = typeof force === 'boolean' ? force : !collapsed[id];
  if (next) collapsed[id] = true;
  else delete collapsed[id];
  return { ...norm, collapsed };
}

/** Applies a built-in layout preset (`'right'`, `'split'`, or `'reset'`). */
export function applyLayoutPreset(layout, preset) {
  const norm = normalizeDockLayout(layout);
  if (preset === 'reset') return { left: [], right: [...PANEL_IDS], collapsed: {} };
  if (preset === 'split') return { left: [...SPLIT_LAYOUT.left], right: [...SPLIT_LAYOUT.right], collapsed: norm.collapsed };
  if (preset === 'right') return { left: [], right: [...PANEL_IDS], collapsed: norm.collapsed };
  return norm;
}

/**
 * The partners' marks on the folded strip: the first letter of each name – two letters for names that share their first
 * one ("Mi", "Ma"), the colour tells them apart as well.
 */
export function initials(names) {
  const first = names.map((n) => String(n || '').trim().slice(0, 1).toUpperCase());
  return names.map((n, i) => {
    const s = String(n || '').trim();
    if (first.filter((f) => f === first[i]).length < 2 || s.length < 2) return first[i];
    return first[i] + s.slice(1, 2).toLowerCase();
  });
}
