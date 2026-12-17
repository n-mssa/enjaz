#!/usr/bin/env python3
# Converts the factory's daily production sheets ("كشف الانتاج اليومي") into daily-import.json.
# Usage: python3 tools/sheets-to-daily.py <folder with DD-MM.xlsx files> daily-import.json   (needs openpyxl)
# The server loads daily-import.json once, when the daily report is empty (days already there are skipped).
# - The date comes from the file name (DD-MM, year 2026). The section comes from the title rows at the top:
#   «...التجليد ذكور» = تجليد ذكور, «...طباعة» or «...سراج» = سراج, no section written = تجليد إناث (the females line doesn't write it).
# - Columns are found by their header text in row 5, so both sheet layouts work.
# - If the same day and section appear twice, the most recently modified file wins.
import openpyxl, datetime, json, re, sys, glob, os

YEAR = 2026
def date_of(path):
    name = re.sub(r'^[0-9a-f]{8}-', '', os.path.basename(path))
    m = re.match(r'(\d{1,2})-+(\d{1,2})', name)
    return f'{YEAR}-{int(m.group(2)):02d}-{int(m.group(1)):02d}' if m else None

def section_of(ws):
    title = ' '.join(str(c.value) for r in ws.iter_rows(min_row=1, max_row=4) for c in r if isinstance(c.value, str))
    if 'ذكور' in title: return 'تجليد ذكور'
    if 'اناث' in title or 'إناث' in title: return 'تجليد إناث'
    if 'طباعة' in title or 'سراج' in title: return 'سراج'
    return 'تجليد إناث'

def clean(v):
    if isinstance(v, str):
        v = ' '.join(v.split())
        return None if v in ('', '*', '_', '-') else v
    return v

def num(v):
    v = clean(v)
    if v is None: return None
    if isinstance(v, (int, float)): return int(v)
    return int(v) if re.fullmatch(r'\d+', v) else v

def clock(v):
    """Returns (hour, minute) from a sheet time (time, float, '7:30'), no AM/PM."""
    v = clean(v)
    if v is None: return None
    if isinstance(v, datetime.datetime): v = v.time()
    if isinstance(v, float): m = round(v * 1440); return (m // 60 % 24, m % 60)
    if isinstance(v, datetime.time): return (v.hour, v.minute)
    m = re.fullmatch(r'(\d{1,2})[:.](\d{2})(?::\d{2})?', str(v))
    return (int(m.group(1)), int(m.group(2))) if m else None

def minutes(v):
    v = clean(v)
    if v is None: return 0
    if isinstance(v, datetime.time): return v.hour * 60 + v.minute
    s = str(v)
    m = re.fullmatch(r'(\d*):(\d+)', s)
    if m: return int(m.group(1) or 0) * 60 + int(m.group(2))
    m = re.fullmatch(r'(\d+)\s*(m|د|دقيقة)?', s)
    if m: return int(m.group(1))
    raise ValueError(s)

def span(a, b):
    d = (b[0] * 60 + b[1]) - (a[0] * 60 + a[1]); return d if d > 0 else d + 1440
fmt = lambda t: f'{t[0]:02d}:{t[1]:02d}'

def pick_times(s, e, hours, downtime):
    """The sheets use a 12-hour clock. Prefer the reading whose length matches the sheet's own hours column;
    otherwise assume the day shift (before 8 = afternoon)."""
    day = lambda t: (t[0] + 12, t[1]) if t[0] < 8 else (t[0] % 24, t[1])
    default = (day(s), day(e))
    if hours:
        options = [default] + [((sh % 24, s[1]), (eh % 24, e[1])) for sh in (s[0], s[0] + 12) for eh in (e[0], e[0] + 12)]
        for a, b in options:
            if a[0] < 24 and b[0] < 24 and span(a, b) in (hours, hours + downtime): return a, b, True
    return default[0], default[1], hours is None or hours == 0

HEADERS = {  # field: header texts (row 5), first match wins
    'shift': ['الشفت'], 'line': ['اسم الخط / الماكينة', 'اسم الخط'], 'product': ['اسم المنتج'], 'job_no': ['رقم العمل', 'رقم أمر العمل'],
    'quantity': ['الكمية المنتجة'], 'start': ['بدء العمل'], 'end': ['انهاء العمل'], 'hours': ['ساعات التشغيل'],
    'downtime': ['مدة التوقف'], 'w_op': ['تالف تشغيلي'], 'w_ext': ['تالف خارجي (مراحل سابقة)'],
    'workers': ['عدد العمال', 'عدد العمل'], 'line_lead': ['مسؤول الخط / الماكينة', 'مسؤول الخط'],
    'operation': ['ملاحظات / ( # NCMR )'], 'item_status': ['الحالة'],
}
STATUS = {'WP': 'WP', 'W': 'WP', 'FG': 'FG', 'F': 'FG'}

def columns(ws):
    found = {}
    for c in range(1, ws.max_column + 1):
        h = clean(ws.cell(5, c).value)
        if not isinstance(h, str): continue
        for field, names in HEADERS.items():
            if field not in found and h in names: found[field] = c
    found.setdefault('shift', 3)  # some sheets lost the header but kept the column
    return found

def convert(path, log):
    ws = openpyxl.load_workbook(path, data_only=True).active
    col = columns(ws); date = date_of(path); section = section_of(ws)
    rows, notes = [], []; present = absent = 0; prev = None
    for r in range(6, ws.max_row + 1):
        g = lambda f: ws.cell(r, col[f]).value if f in col else None
        first = clean(ws.cell(r, 3).value)
        if isinstance(first, str) and 'توقيع' in first: break
        product = clean(g('product'))
        if isinstance(product, str) and 'حضور' in product:
            for m in re.finditer(r'(حضور|غياب)\s*(\d+)', product):
                if m.group(1) == 'حضور': present += int(m.group(2))
                else: absent += int(m.group(2))
            line = clean(g('line'))
            notes.append((f"{line.replace('JO', 'J0')}: " if line else '') + product.replace('//', '/'))
            continue
        op = clean(g('operation')); qty = num(g('quantity'))
        s, e = clock(g('start')), clock(g('end'))
        if not any([op, qty is not None, s, e]):
            if isinstance(product, str) and r < 30: notes.append(product)
            continue
        note = []
        line = clean(g('line')); line = line.replace('JO', 'J0') if isinstance(line, str) else line
        job = clean(g('job_no'))
        if not op:  # e.g. "قص شبر": the product column holds the operation, the product is the row above
            op = product or 'غير مذكورة في الورقة'; product = None
        if not product:
            product = prev['product'] if prev else 'غير مذكور'
            job = job or (prev and prev['job_no']); line = line or (prev and prev['line'])
        if qty is None: note.append('الكمية غير مسجلة في الورقة'); qty = 0
        elif isinstance(qty, str):
            n = re.sub(r'\D', '', qty); note.append(f'الكمية في الورقة: {qty}'); qty = int(n) if n and len(n) < 8 else 0
        try: dt = minutes(g('downtime'))
        except ValueError: note.append(f"التوقف في الورقة: {clean(g('downtime'))}"); dt = 0
        st = en = None
        if s and e:
            try: hours = minutes(g('hours')) if clean(g('hours')) is not None else None
            except ValueError: hours = None
            a, b, ok = pick_times(s, e, hours, dt)
            st, en = fmt(a), fmt(b)
            if not ok: log.append(('HOURS≠', date, section, r, op, st, en, hours))
            if dt >= span(a, b): note.append(f'التوقف في الورقة: {dt} د'); dt = 0
        else:
            raw = ' - '.join(str(clean(x)) for x in (g('start'), g('end')) if clean(x) is not None)
            if raw: note.append(f'الوقت في الورقة: {raw}')
            dt = 0
        def waste(f):
            v = clean(g(f))
            if v is None: return 0
            if isinstance(v, (int, float)): return int(v)
            if isinstance(v, datetime.datetime):
                note.append(f'التالف في الورقة: {v.month}/{v.day} (غير واضح، لم يُحتسب)'); return 0
            if re.fullmatch(r'\d+', v): return int(v)
            note.append(f'التالف في الورقة: {v}'); return sum(int(x) for x in re.findall(r'\d+', v))
        workers = clean(g('workers'))
        status = clean(g('item_status'))
        row = dict(shift=clean(g('shift')) or None, line=line, product=str(product), job_no=str(job) if job else None,
                   operation=str(op), quantity=int(qty), start_time=st, end_time=en, downtime_min=dt,
                   waste_operational=waste('w_op'), waste_external=waste('w_ext'),
                   workers=str(workers) if workers is not None else None,
                   line_lead=clean(g('line_lead')), item_status=STATUS.get(str(status).upper()) if status else None,
                   note=' · '.join(note) or None)
        if isinstance(row['line_lead'], (int, float)): row['line_lead'] = None
        rows.append(row); prev = row
    extra = any(re.search(r'[^\d\s/:]', re.sub(r'J0\d:|الحضور|حضور|غياب', '', n)) for n in notes)
    return dict(work_date=date, section=section, present=present or None, absent=absent or None,
                note=' · '.join(notes) if notes and (len(notes) > 1 or extra) else None, rows=rows)

if __name__ == '__main__':
    files = sorted(glob.glob(os.path.join(sys.argv[1], '*.xlsx')), key=os.path.getmtime)
    days, log = {}, []
    for p in files:
        d = convert(p, log)
        key = (d['work_date'], d['section'])
        if key in days: log.append(('REPLACED by newer file', *key, os.path.basename(p)))
        days[key] = d
    out = sorted(days.values(), key=lambda d: (d['work_date'], d['section']))
    for d in out: print(d['work_date'], d['section'], len(d['rows']), 'rows', d['present'], d['absent'], '|', d['note'] or '')
    for l in log: print(*l)
    print('total', sum(len(d['rows']) for d in out), 'rows in', len(out), 'day-sections')
    json.dump(out, open(sys.argv[2], 'w'), ensure_ascii=False, indent=1)
