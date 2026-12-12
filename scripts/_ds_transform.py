"""렛츠뷰 디자인시스템 이행 변환 (2026-12-12).

저장소 루트에서 실행하면 5파일(index·quality·404 HTML +
css/style.css + css/lds-controls.css)을 변환한다.
순서: 진입 HTML 토큰 링크·캐시버스터 → style.css 루트 매핑·
리터럴 치환 → lds-controls 의미 충돌 수정 → 인라인 style 블록.
각 치환은 횟수를 assert로 검증하고, 마지막에 치환 횟수를 출력한다.
"""
import collections
import pathlib
import re

E = pathlib.Path('.')
counts = collections.Counter()

TOKENS_LINK = '<link rel="stylesheet" href="https://pyw31337.github.io/lets/sdk/lds-tokens.css?v=1.0.0">'
BASE_LINK = '<link rel="stylesheet" href="https://pyw31337.github.io/lets/sdk/lds-base.css?v=1.0.0">'


def exact(path, pairs, label):
    s = path.read_text()
    for old, new, want in pairs:
        got = s.count(old)
        assert got == want, f'{path}: {old!r} count {got} != {want}'
        s = s.replace(old, new)
        counts[label] += got
    path.write_text(s)


exact(E / 'index.html', [
    ('    <link rel="stylesheet" href="css/style.css?v=20261211-118d609e">\n'
     '    <link rel="stylesheet" href="css/lds-controls.css">',
     '    ' + TOKENS_LINK + '\n'
     '    ' + BASE_LINK + '\n'
     '    <link rel="stylesheet" href="css/style.css?v=20261212a">\n'
     '    <link rel="stylesheet" href="css/lds-controls.css?v=20261212a">', 1),
], 'index token links/cachebuster')
exact(E / 'quality.html', [
    ('    <style>', '    ' + TOKENS_LINK + '\n    ' + BASE_LINK + '\n    <style>', 1),
    ('main { width: min(1120px, calc(100% - 32px));',
     'main { width: min(var(--lds-page-max, 1320px), calc(100% - 32px));', 1),
    ('h1 { margin: 0; font-size: clamp(28px, 4vw, 44px);',
     'h1 { margin: 0; font-size: var(--lds-fs-display, clamp(32px, 5vw, 48px));', 1),
], 'quality token links/container')
exact(E / '404.html', [
    ('<style>', TOKENS_LINK + '\n' + BASE_LINK + '\n<style>', 1),
    ('h1{margin:8px 0 10px;font-size:clamp(22px,6vw,28px);line-height:1.35}',
     'h1{margin:8px 0 10px;font-size:clamp(20px,6vw,24px);line-height:1.35}', 1),
], '404 token links/clamp')

FS = {'12': 'fs-caption, 12', '12.5': 'fs-caption, 12',
      '13': 'fs-sm, 13', '13.5': 'fs-sm, 13',
      '14': 'fs-body, 15', '15': 'fs-body, 15',
      '16': 'fs-lg, 17', '16.5': 'fs-lg, 17', '17': 'fs-lg, 17',
      '18': 'fs-lg, 17', '19': 'fs-h3, 20', '20': 'fs-h3, 20',
      '22': 'fs-h2, 24', '23': 'fs-h2, 24', '24': 'fs-h2, 24',
      '26': 'fs-h2, 24', '28': 'fs-h1, 32',
      '32': 'fs-h1, 32', '36': 'fs-h1, 32'}
SP = {'4': 'sp-1, 4', '5': 'sp-1, 4',
      '6': 'sp-2, 8', '7': 'sp-2, 8', '8': 'sp-2, 8', '9': 'sp-2, 8',
      '10': 'sp-3, 12', '11': 'sp-3, 12', '12': 'sp-3, 12', '13': 'sp-3, 12',
      '14': 'sp-4, 16', '15': 'sp-4, 16', '16': 'sp-4, 16', '17': 'sp-4, 16',
      '18': 'sp-5, 20', '20': 'sp-5, 20',
      '22': 'sp-6, 24', '24': 'sp-6, 24', '26': 'sp-6, 24', '28': 'sp-6, 24',
      '30': 'sp-8, 32', '32': 'sp-8, 32', '34': 'sp-8, 32', '36': 'sp-8, 32',
      '38': 'sp-10, 40', '40': 'sp-10, 40',
      '44': 'sp-12, 48', '46': 'sp-12, 48', '48': 'sp-12, 48', '50': 'sp-12, 48',
      '56': 'sp-16, 64', '60': 'sp-16, 64', '64': 'sp-16, 64',
      '68': 'sp-16, 64', '72': 'sp-16, 64', '80': 'sp-16, 64'}
RADIUS = {'3': 'r-sm, 6', '4': 'r-sm, 6', '5': 'r-sm, 6', '6': 'r-sm, 6',
          '7': 'r-md, 10', '8': 'r-md, 10', '9': 'r-md, 10', '10': 'r-md, 10',
          '12': 'r-lg, 16', '13': 'r-lg, 16', '14': 'r-lg, 16',
          '15': 'r-lg, 16', '16': 'r-lg, 16', '18': 'r-lg, 16',
          '20': 'r-xl, 24', '22': 'r-xl, 24', '24': 'r-xl, 24',
          '99': 'r-full, 999', '999': 'r-full, 999'}
FW = {'650': '600', '750': '800', '850': '800', '900': '800'}


def tok(spec):
    name, val = spec.split(', ')
    return f'var(--lds-{name}, {val}px)'


def decl_sub(s, props, mapping, label):
    def repl(m):
        if 'clamp(' in m.group(2) or 'var(' in m.group(2) or 'calc(' in m.group(2):
            return m.group(0)

        def one(mm):
            v = mm.group(1)
            if v in mapping:
                counts[f'{label} {v}'] += 1
                return tok(mapping[v])
            return mm.group(0)
        return m.group(1) + re.sub(r'(?<![0-9.\-])([0-9]+(?:\.[0-9]+)?)px\b', one, m.group(2))
    return re.sub(r'((?:' + props + r')\s*:\s*)([^;}]+)', repl, s)


def literal_rules(s):
    s = decl_sub(s, r'font-size', FS, 'font-size')
    s = decl_sub(s, r'(?:margin|padding)(?:-[a-z]+)?|gap|row-gap|column-gap', SP, 'spacing')
    s = decl_sub(s, r'border-radius', RADIUS, 'radius')

    def fw(m):
        if m.group(2) in FW:
            counts[f'font-weight {m.group(2)}'] += 1
            return m.group(1) + FW[m.group(2)]
        return m.group(0)
    s = re.sub(r'(font-weight\s*:\s*)([0-9]+)\b', fw, s)
    s, n = re.subn(r'(min-height\s*:\s*)44px\b', r'\g<1>var(--lds-hit, 44px)', s)
    counts['min-height 44'] += n
    return s


CLAMPS = [
    ('font-size: clamp(28px, 4vw, 44px)',
     'font-size: var(--lds-fs-display, clamp(32px, 5vw, 48px))', 1),
    ('font-size: clamp(26px, 3.4vw, 38px)', 'font-size: clamp(24px, 3.4vw, 32px)', 1),
    ('font-size: clamp(24px, 4vw, 42px)', 'font-size: clamp(24px, 4vw, 48px)', 1),
    ('font-size: clamp(20px, 2.8vw, 30px)', 'font-size: clamp(20px, 2.8vw, 32px)', 1),
    ('font-size: clamp(20px, 2.4vw, 26px)', 'font-size: clamp(20px, 2.4vw, 24px)', 1),
    ('font-size: clamp(18px, 2.4vw, 28px)', 'font-size: clamp(17px, 2.4vw, 32px)', 1),
    ('font-size: clamp(18px, 2.2vw, 26px)', 'font-size: clamp(17px, 2.2vw, 24px)', 1),
]


def apply_clamps(s, where):
    for old, new, want in CLAMPS:
        if old in s:
            assert s.count(old) == want, (where, old)
            s = s.replace(old, new)
            counts['clamp bounds'] += want
    return s


p = E / 'css/style.css'
exact(p, [
    ('    --radius-sm: 8px;\n    --radius-md: 12px;\n    --radius-full: 999px;\n'
     '    --control-height: 44px;',
     '    --radius-sm: var(--lds-r-md, 10px);\n'
     '    --radius-md: var(--lds-r-lg, 16px);\n'
     '    --radius-full: var(--lds-r-full, 999px);\n'
     '    --control-height: var(--lds-hit, 44px);\n'
     '    /* 디자인시스템 이행: 다크 고정 서비스라 토큰 색상을 다크 값으로\n'
     '       덮어쓴다(밝은 기본값이면 lds-controls가 밝게 뜬다).\n'
     '       액센트는 라이브 그린 배리에이션. */\n'
     '    --lds-accent: var(--accent); --lds-accent-deep: var(--accent-dark);\n'
     '    --lds-accent-soft: rgba(34, 197, 94, 0.16); --lds-focus: var(--accent);\n'
     '    --lds-bg: var(--bg-primary); --lds-surface: var(--bg-secondary);\n'
     '    --lds-surface-2: var(--bg-tertiary); --lds-surface-3: var(--bg-tertiary);\n'
     '    --lds-ink: var(--text-primary); --lds-ink-2: var(--text-secondary);\n'
     '    --lds-ink-3: var(--text-secondary); --lds-muted: var(--text-secondary);\n'
     '    --lds-line: var(--border-color); --lds-line-strong: var(--border-color);\n'
     '    --lds-surface-inverse: var(--text-primary);\n'
     '    --lds-ink-inverse: var(--bg-primary);\n'
     '    --accent-primary: var(--accent);', 1),
    ("    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;",
     '    font-family: var(--lds-font-sans, "Pretendard Variable", Pretendard, sans-serif);', 1),
    ('max-width: 1120px;', 'max-width: var(--lds-page-max, 1320px);', 5),
], 'style root mapping/container')
p.write_text(literal_rules(apply_clamps(p.read_text(), 'style.css')))

p = E / 'css/lds-controls.css'
s = p.read_text()
s, n = re.subn(r'var\(--lds-muted, #f1f3f6\)', 'var(--lds-surface-2, #334155)', s)
assert n == 7, f'lds-controls muted semantics: {n}'
counts['lds-controls muted->surface-2'] += n
p.write_text(literal_rules(s))

for name in ['index.html', 'quality.html', '404.html']:
    p = E / name
    s = p.read_text()

    def style_repl(m):
        counts['inline style blocks'] += 1
        return m.group(1) + literal_rules(m.group(2)) + m.group(3)
    s2 = re.sub(r'(<style[^>]*>)(.*?)(</style>)', style_repl, s, flags=re.S)
    assert s2 != s, name
    p.write_text(s2)

for k in sorted(counts):
    print(k, counts[k])
print('total', sum(counts.values()))
