// A Pokémon of the board's live teams, opened from its party panel: level, held item and moves, and – where the game's
// data holds them and souldew read them – nature, ability, Hidden Power, IVs and EVs (Game Boy: DVs and stat
// experience, shared/monstats.mjs). "Copy for damage calc" puts it on the clipboard as a Pokémon Showdown set.
import { html, useState, useEffect, useLayoutEffect, useRef } from '/vendor/htm-preact.mjs';
import { useApp, Sprite, Types, Modal, copy } from '../lib/ui.mjs';
import { t } from '../lib/i18n.mjs';
import { speciesName, speciesFormName, itemName, moveName, abilityName, abilityDesc, loadAbilityDescs, natureName, typeLabel, baseStatsFor } from '../lib/data.mjs';
import { cleanSummary, hiddenPower, natureEffect, evTotal, showdownSet, statOverview } from '/shared/monstats.mjs';
import { shownLevel } from './party.mjs';

const statLabels = () => [t('mon.hp', 'HP'), t('mon.atk', 'Atk'), t('mon.def', 'Def'), t('mon.spa', 'SpA'), t('mon.spd', 'SpD'), t('mon.spe', 'Spe')];
const gbLabels = () => [t('mon.hp', 'HP'), t('mon.atk', 'Atk'), t('mon.def', 'Def'), t('mon.spe', 'Spe'), t('mon.spc', 'Spc')];

/** The held item's name in a language ('' when it has none souldew can name). */
function heldName(mon, gen, lang) {
  if (!mon.item) return '';
  if (typeof mon.item === 'string') return mon.item;
  return mon.itemOwn ? mon.itemName || '' : itemName(mon.item, gen, lang);
}

/** The Pokémon as a Showdown set (names in English, as Showdown and the calculators take them). */
export function damageCalcText(mon, gen) {
  return showdownSet(mon, gen, {
    species: (id) => speciesName(id, 'en'),
    item: (m) => heldName(m, gen, 'en'),
    move: (id) => moveName(id, 'en'),
    ability: (s) => s.abilityName || abilityName(s.ability, 'en'),
    nature: (n) => natureName(n, 'en'),
  });
}

/** One row of numbers under the stat names; `mark` = { up, down } (the nature's) marks two of them. */
function StatRow({ label, values, mark, total }) {
  return html`<tr><th scope="row">${label}</th>${values.map((v, i) => html`<td class=${mark?.up === i ? 'up' : mark?.down === i ? 'down' : ''}>${v}</td>`)}
    ${total !== undefined && html`<td class="mon-total">${total}</td>`}</tr>`;
}

/** The stats block: nature, ability, Hidden Power and the IV / EV table – only the lines souldew read. */
export function MonStats({ mon, gen }) {
  const s = cleanSummary(mon?.summary);
  if (!s) return null;
  const nature = gen >= 3 && s.nature !== undefined ? natureName(s.nature) : '';
  const eff = nature ? natureEffect(s.nature) : null;
  const ability = gen >= 3 && s.ability ? s.abilityName || abilityName(s.ability) : '';
  const hp = hiddenPower(s, gen);
  const labels = gen <= 2 ? gbLabels() : statLabels();
  const head = (mark) => html`<tr><th></th>${labels.map((l, i) => html`<th scope="col" class=${mark?.up === i ? 'up' : mark?.down === i ? 'down' : ''}>${l}${mark?.up === i ? '+' : mark?.down === i ? '−' : ''}</th>`)}
    ${gen >= 3 && s.evs && html`<th scope="col" class="mon-total">${t('mon.total', 'Total')}</th>`}</tr>`;
  const ivs = gen >= 3 ? s.ivs : s.dvs;
  const evs = gen >= 3 ? s.evs : s.statExp;
  return html`<div class="mon-stats">
    ${(nature || ability || hp) && html`<dl class="mon-facts">
      ${nature && html`<dt>${t('mon.nature', 'Nature')}</dt><dd>${nature}${eff ? html` <span class="faint">(+${labels[eff.up]} −${labels[eff.down]})</span>` : ''}</dd>`}
      ${ability && html`<dt>${t('mon.ability', 'Ability')}</dt><dd>${ability}</dd>`}
      ${hp && html`<dt>${t('mon.hiddenPower', 'Hidden Power')}</dt><dd><span class=${`type t-${hp.type}`}>${typeLabel(hp.type)}</span>${gen <= 5 ? html` <span class="faint num">${hp.power}</span>` : ''}</dd>`}
    </dl>`}
    ${(ivs || evs) && html`<table class="mon-table">
      <thead>${head(eff)}</thead>
      <tbody>
        ${ivs && html`<${StatRow} label=${gen >= 3 ? t('mon.ivs', 'IVs') : t('mon.dvs', 'DVs')} values=${ivs} mark=${eff} total=${gen >= 3 && s.evs ? '' : undefined} />`}
        ${evs && html`<${StatRow} label=${gen >= 3 ? t('mon.evs', 'EVs') : t('mon.statExp', 'Stat exp.')} values=${evs} mark=${eff} total=${gen >= 3 ? evTotal(s) : undefined} />`}
      </tbody>
    </table>`}
  </div>`;
}

/**
 * The details of one Pokémon of a live team. `mon`: the run's live party shape (web/lib/run.mjs liveMon); `owner`: whose
 * it is (shown in the title in a group run); `caption`: where it was caught.
 */
export function MonDetail({ mon, gen, slot, owner, caption, onClose }) {
  const { runData, toast } = useApp();
  if (!mon) return null;
  const name = mon.nick || mon.nickname || speciesName(mon.species);
  const species = speciesFormName(mon.species, mon.form, gen);
  const lv = shownLevel(mon.level);
  const item = heldName(mon, gen);
  const moves = (mon.moves || []).map((id) => moveName(id)).filter(Boolean);
  const text = damageCalcText(mon, gen);
  const doCopy = () => {
    Promise.resolve(copy(text)).then(
      () => toast?.({ kind: 'ok', title: t('common.copied', 'Copied'), text: t('mon.copied', 'Paste it into a damage calculator’s import box (Pokémon Showdown format).') }),
      () => toast?.({ kind: 'warn', title: t('mon.copyFailed', 'Couldn’t copy'), text }),
    );
  };
  return html`<${Modal} open=${true} onClose=${onClose} title=${owner ? `${name} · ${owner}` : name}
    footer=${html`<button class="btn ghost" onClick=${onClose}>${t('common.close', 'Close')}</button>
      ${text && html`<button class="btn primary" onClick=${doCopy}>${t('mon.copyCalc', 'Copy for damage calc')}</button>`}`}>
    <div class="row mon-head">
      <${Sprite} id=${mon.species} form=${mon.form} shiny=${mon.shiny} size=${64} gen=${gen} />
      <div class="stack-s" style="min-width:0">
        <div>${name !== species && html`<b>${species}</b> `}<span class="muted">${lv ? `${t('common.lv', 'Lv')} ${lv}` : ''}${mon.shiny ? ` · ${t('common.shiny', 'shiny')}` : ''}</span></div>
        <${Types} types=${runData.types(mon.species, slot, mon.form || 0)} />
        ${item && html`<div class="small muted">${t('party.holds', 'holds {item}', { item })}</div>`}
        ${caption && html`<div class="small faint">${caption}</div>`}
      </div>
    </div>
    ${moves.length > 0 && html`<ul class="mon-moves" aria-label=${t('mon.moves', 'Moves')}>${moves.map((m, i) => html`<li key=${i} class="chip">${m}</li>`)}</ul>`}
    <${MonStats} mon=${mon} gen=${gen} />
  <//>`;
}

// ---- hover stat overview card for your Pokémon in the play view ----------------------------------------------------

let hoverCur = null; // { mon, gen, el } | null
let hoverTimer = 0;
const hoverSubs = new Set();
const notifyHover = () => hoverSubs.forEach((fn) => fn(hoverCur));

function showMonHover(mon, gen, el) {
  clearTimeout(hoverTimer);
  hoverTimer = 0;
  if (!mon?.species || !el) {
    if (hoverCur) {
      hoverCur = null;
      notifyHover();
    }
    return;
  }
  if (hoverCur) {
    hoverCur = { mon, gen, el };
    notifyHover();
    return;
  }
  hoverTimer = setTimeout(() => {
    hoverTimer = 0;
    if (!el.isConnected) return;
    hoverCur = { mon, gen, el };
    notifyHover();
  }, 80);
}

function hideMonHover(el = null) {
  clearTimeout(hoverTimer);
  hoverTimer = 0;
  if (el && hoverCur && hoverCur.el !== el) return;
  if (!hoverCur) return;
  hoverCur = null;
  notifyHover();
}

/** Pointer hover handlers that display the floating stat overview card for `mon`. */
export function monHoverProps(mon, gen) {
  if (!mon?.species) return {};
  return {
    onPointerEnter: (e) => showMonHover(mon, gen, e.currentTarget),
    onPointerLeave: (e) => hideMonHover(e.currentTarget),
  };
}

/** Floating stat overview card (`position: fixed`), showing ability + description, nature, base stats, IVs and EVs. */
export function MonHoverCard({ party = null } = {}) {
  const [cur, setCur] = useState(hoverCur);
  const [, bump] = useState(0);
  const [pos, setPos] = useState(null);
  const cardRef = useRef(null);

  useEffect(() => {
    hoverSubs.add(setCur);
    const hideAll = () => hideMonHover();
    addEventListener('scroll', hideAll, true);
    addEventListener('keydown', hideAll);
    addEventListener('blur', hideAll);
    return () => {
      hoverSubs.delete(setCur);
      removeEventListener('scroll', hideAll, true);
      removeEventListener('keydown', hideAll);
      removeEventListener('blur', hideAll);
      hideMonHover();
    };
  }, []);

  useEffect(() => {
    if (cur?.el && !cur.el.isConnected) hideMonHover();
  });

  const rawMon = cur?.mon;
  const mon = rawMon?.key && Array.isArray(party)
    ? party.find((m) => m && m.key === rawMon.key && m.species === rawMon.species) || rawMon
    : rawMon;
  const gen = cur?.gen ?? 4;
  const model = cur && mon?.species ? statOverview(mon, gen, { baseStats: baseStatsFor(mon.species, gen) }) : null;

  useEffect(() => {
    if (!model?.ability) return;
    let alive = true;
    loadAbilityDescs().then((d) => {
      if (alive && d) bump((n) => n + 1);
    });
    return () => { alive = false; };
  }, [model?.ability]);

  useLayoutEffect(() => {
    const el = cur?.el;
    const card = cardRef.current;
    if (!el || !card || !el.isConnected || !model) {
      setPos(null);
      return;
    }
    const ar = el.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 10;
    const gap = 8;
    const preferLeft = ar.left + ar.width / 2 > vw / 2;
    let left = preferLeft ? ar.left - gap - cr.width : ar.right + gap;
    if (left < pad) left = ar.right + gap;
    if (left + cr.width > vw - pad) left = ar.left - gap - cr.width;
    left = Math.max(pad, Math.min(vw - cr.width - pad, left));
    let top = ar.top;
    if (top + cr.height > vh - pad) top = Math.max(pad, ar.bottom - cr.height);
    top = Math.max(pad, Math.min(vh - cr.height - pad, top));
    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [cur, mon, model?.hasIv, model?.hasEv, model?.ability]);

  if (!cur || !mon || !model) return null;

  const nick = String(mon.nick || mon.nickname || '').trim();
  const species = speciesFormName(mon.species, mon.form, gen);
  const title = nick && species && nick.toLowerCase() !== species.toLowerCase() ? `${nick} (${species})` : (species || nick);
  const labels = gen === 1 ? gbLabels() : statLabels();
  const abName = !model.isGb && model.ability ? (model.abilityName || abilityName(model.ability)) : '';
  const abDesc = !model.isGb && model.ability ? abilityDesc(model.ability) : '';
  const natName = !model.isGb && model.nature !== null ? natureName(model.nature) : '';
  const gridCls = `mh-grid ${model.hasIv ? '' : 'no-iv'} ${model.hasEv ? '' : 'no-ev'}`.trim();
  const foot = [
    model.bst != null && t('mon.bst', 'BST {n}', { n: model.bst }),
    model.ivTotal != null && (model.isGb
      ? t('mon.dvsTotal', 'DVs {n}/{max}', { n: model.ivTotal, max: model.ivMaxTotal })
      : t('mon.ivsTotal', 'IVs {n}/{max}', { n: model.ivTotal, max: model.ivMaxTotal })),
    model.evTotal != null && t('mon.evsTotal', 'EVs {n}/{max}', { n: model.evTotal, max: model.evMaxTotal }),
  ].filter(Boolean);

  return html`<div ref=${cardRef} class="mon-hover" role="tooltip"
    style=${pos ? `left:${pos.left}px;top:${pos.top}px` : 'left:-9999px;top:-9999px;visibility:hidden'}>
    ${title && html`<div class="mh-species">${title}</div>`}
    ${abName && html`<div class="mh-ability"><b>${abName}</b>${abDesc && html` <span>${abDesc}</span>`}</div>`}
    ${(abName || natName) && html`<hr class="mh-sep" />`}
    ${natName && html`<div class="mh-nature"><b>${natName}</b> <span class="muted">${t('mon.natureWord', 'nature')}</span>${model.eff && html` <span class="mh-up">↑${labels[model.eff.up]}</span> <span class="mh-down">↓${labels[model.eff.down]}</span>`}</div>`}
    <div class=${gridCls}>
      <span></span>
      <span class="mh-h">${t('mon.base', 'Base')}</span>
      ${model.hasIv && html`<span class="mh-h mh-col-iv num">${model.isGb ? t('mon.dvMax', 'DV · max 15') : t('mon.ivMax', 'IV · max 31')}</span>`}
      ${model.hasEv && html`<span class="mh-h mh-col-ev num">${model.isGb ? t('mon.statExp', 'Stat exp.') : t('mon.evMax', 'EV · max 252')}</span>`}
      ${model.rows.map((r) => html`
        <span class=${`mh-stat ${r.dir ? `mh-${r.dir}` : ''}`}>${labels[r.idx]}${r.dir === 'up' ? ' ↑' : r.dir === 'down' ? ' ↓' : ''}</span>
        <span class="mh-base num">${r.base ?? '—'}</span>
        ${model.hasIv && html`<span class=${`mh-num num ${r.ivMaxed ? 'mh-max' : ''}`}>${r.iv}</span>`}
        ${model.hasIv && html`<span class="mh-bar iv"><i class=${r.iv > 0 ? 'nz' : ''} style=${`width:${r.ivPct}%`}></i></span>`}
        ${model.hasEv && html`<span class="mh-num num">${r.ev}</span>`}
        ${model.hasEv && html`<span class="mh-bar ev"><i class=${r.ev > 0 ? 'nz' : ''} style=${`width:${r.evPct}%`}></i></span>`}
      `)}
    </div>
    ${foot.length > 0 && html`<hr class="mh-sep" /><div class="mh-foot num">${foot.join(' · ')}</div>`}
  </div>`;
}
