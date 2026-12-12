"""Regenerate the in-game national holiday dataset: pip install holidays==0.110."""
import gzip
import json
import re
from collections import defaultdict
from pathlib import Path
import holidays

START, END = 2026, 2030
root = Path(__file__).resolve().parents[1]
zones = defaultdict(list)
for row in Path('/usr/share/zoneinfo/zone.tab').read_text().splitlines():
    if row and not row.startswith('#'):
        code, _, zone, *_ = row.split('\t')
        zones[code].append(zone)
preferred = {
    'ES': 'Europe/Madrid', 'US': 'America/New_York', 'CA': 'America/Toronto',
    'MX': 'America/Mexico_City', 'BR': 'America/Sao_Paulo', 'AR': 'America/Argentina/Buenos_Aires',
    'CL': 'America/Santiago', 'AU': 'Australia/Sydney', 'CN': 'Asia/Shanghai',
    'RU': 'Europe/Moscow', 'PT': 'Europe/Lisbon', 'ID': 'Asia/Jakarta', 'KZ': 'Asia/Almaty',
    'NZ': 'Pacific/Auckland', 'CD': 'Africa/Kinshasa', 'GL': 'America/Nuuk',
    'MN': 'Asia/Ulaanbaatar', 'UZ': 'Asia/Tashkent', 'EC': 'America/Guayaquil',
}
table = {}
for code in sorted(holidays.list_supported_countries()):
    if not re.fullmatch(r'[A-Z]{2}', code) or code not in zones:
        continue
    year_rows = holidays.country_holidays(code, years=range(START, END + 1), categories='public', observed=True)
    by_year = defaultdict(list)
    for date, names in sorted(year_rows.items()):
        if START <= date.year <= END:
            by_year[date.year].append([int(date.strftime('%m%d')), names[:170]])
    if by_year:
        table[code] = [preferred.get(code, zones[code][0]), dict(by_year)]
body = json.dumps({'version': holidays.__version__, 'first': START, 'last': END, 'countries': table}, ensure_ascii=False, separators=(',', ':')).encode()
out = root / 'art/calendars' / 'national-2026-2030.json.gz'
out.write_bytes(gzip.compress(body, compresslevel=9, mtime=0))
print(len(table), len(body), out.stat().st_size)
