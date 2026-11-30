"""Ability flavor descriptions for the stat overview hover card (shared/data/abilities.json).

Usage:
  python3 scripts/build-ability-data.py [<pokeapi data/v2/csv dir>] [<out path>]

Prefers the concise XY/ORAS descriptions across en/de/fr/es/it, falling back to newer or older games.
"""
import csv, io, json, os, re, sys, urllib.request

MAX_ABILITY = 314
LANGS = {'en': 9, 'de': 6, 'fr': 5, 'es': 7, 'it': 8}
PREF_VGS = [16, 15, 18, 17, 20, 23, 25, 14, 11, 10, 8]
DEFAULT_URL = 'https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv/ability_flavor_text.csv'

csv_dir = sys.argv[1] if len(sys.argv) > 1 and os.path.isdir(sys.argv[1]) else None
out_path = sys.argv[2] if len(sys.argv) > 2 else (sys.argv[1] if len(sys.argv) > 1 and not csv_dir else 'shared/data/abilities.json')

if csv_dir:
    with open(os.path.join(csv_dir, 'ability_flavor_text.csv'), newline='', encoding='utf-8') as f:
        rows = list(csv.DictReader(f))
else:
    with urllib.request.urlopen(DEFAULT_URL, timeout=15) as res:
        text = res.read().decode('utf-8')
    rows = list(csv.DictReader(io.StringIO(text)))

by = {lang: {} for lang in LANGS}
for r in rows:
    aid = int(r['ability_id'])
    if aid < 1 or aid > MAX_ABILITY:
        continue
    lid = int(r['language_id'])
    vg = int(r['version_group_id'])
    txt = re.sub(r'\s+', ' ', r['flavor_text']).strip()
    if not txt:
        continue
    for lang, target_id in LANGS.items():
        if lid == target_id:
            by[lang].setdefault(aid, {})[vg] = txt

desc = {}
for lang in LANGS:
    arr = [''] * (MAX_ABILITY + 1)
    for aid in range(1, MAX_ABILITY + 1):
        m = by[lang].get(aid, {})
        pick = next((m[vg] for vg in PREF_VGS if vg in m), '')
        if not pick and m:
            pick = m[max(m)]
        arr[aid] = pick
    desc[lang] = arr

out = {
    'meta': {
        'source': 'PokeAPI (github.com/PokeAPI/pokeapi data/v2/csv: ability_flavor_text)',
        'maxAbility': MAX_ABILITY,
        'notes': 'desc[lang][id] is a concise in-game ability flavor description indexed by PokeAPI ability id.',
    },
    'desc': desc,
}
with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, separators=(',', ':'))

for lang in LANGS:
    print(lang, 'gen3-7:', sum(1 for x in desc[lang][1:234] if x), '/ 233, total:', sum(1 for x in desc[lang][1:] if x), f'/ {MAX_ABILITY}')
