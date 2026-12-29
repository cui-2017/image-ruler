"""Build the standalone app or synthetic browser checks. Python 3.9+, no downloads."""

import argparse
import hashlib
import html
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
VERSION = (ROOT / 'VERSION').read_text(encoding='utf-8').strip()
REPOSITORY = 'cui-2017/image-ruler'
SCRIPTS = {
    'PAKO': 'vendor/pako.min.js',
    'UTIF': 'vendor/UTIF.js',
    'DETECT': 'src/detect.js',
    'APP': 'src/app.js',
}


def script(path):
    text = (ROOT / path).read_text(encoding='utf-8')
    if '</script' in text.lower():
        raise ValueError(f'Embedded script closing tag found in {path}')
    return '\n' + text + '\n'


def repository_entry(repository):
    if not repository:
        return '<span>cui-2017/image-ruler</span><small>待公开</small>'
    if not re.fullmatch(r'cui-2017/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}', repository):
        raise ValueError('Expected a repository name of the form cui-2017/image-ruler')
    return (f'<a href="https://github.com/{repository}" target="_blank" '
            f'rel="noopener noreferrer" referrerpolicy="no-referrer">{repository} ↗</a>')


def render(repository=REPOSITORY, test=False):
    if not re.fullmatch(r'V\d+\.\d+(?:\.\d+)?', VERSION):
        raise ValueError('Invalid VERSION')
    page = (ROOT / 'src/template.html').read_text(encoding='utf-8')
    license_text = (ROOT / 'LICENSE').read_text(encoding='utf-8')
    notices = (ROOT / 'THIRD_PARTY_NOTICES.txt').read_text(encoding='utf-8')
    if not license_text.startswith('MIT License\n') or 'Copyright (c) 2026 cui-2017' not in license_text:
        raise ValueError('Project license or copyright notice missing')
    if page.count('{{VERSION}}') != 3:
        raise ValueError('Expected three version positions')
    page = page.replace('{{VERSION}}', VERSION)
    entries = {'{{REPOSITORY}}': repository_entry(repository),
               '{{LICENSE}}': html.escape(license_text, quote=False),
               '{{NOTICES}}': html.escape(notices, quote=False)}
    entries.update({f'/*__{key}__*/': script(path) for key, path in SCRIPTS.items()})
    for marker, content in entries.items():
        if page.count(marker) != 1:
            raise ValueError(f'Expected exactly one {marker}')
        page = page.replace(marker, content)
    if test:
        page = page.replace('</body>', '<script>' + script('tests/regression.js') + '</script>\n</body>')
    return page.encode('utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=ROOT / 'build', help='Output directory')
    parser.add_argument('--repository', default=REPOSITORY, help='GitHub repository, e.g. cui-2017/image-ruler')
    parser.add_argument('--pending', action='store_true', help='Preview without an active repository link')
    parser.add_argument('--test', action='store_true', help='Create a separate page with synthetic regression checks')
    args = parser.parse_args()
    data = render(None if args.pending else args.repository, args.test)
    args.out.mkdir(parents=True, exist_ok=True)
    name = '浏览器回归' if args.test else '图片比例尺量测工具'
    target = args.out / f'{name}_{VERSION}.html'
    if target.is_symlink():
        raise SystemExit('Refusing to overwrite a symbolic link')
    target.write_bytes(data)
    print(target.name, len(data), 'SHA-256', hashlib.sha256(data).hexdigest())


if __name__ == '__main__':
    main()
