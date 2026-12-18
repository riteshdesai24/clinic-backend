"""Bundle the Angular production build and Node service without private data."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import re

root = Path(__file__).resolve().parents[1]
web = root.parent.parent / 'clinic-frontend/clinic-frontend/dist/clinic-frontend'
assert (web / 'index.html').is_file()
with ZipFile(root / 'clinic-hostinger.zip', 'w', ZIP_DEFLATED) as archive:
    for name in ['index.js', 'package.json', 'package-lock.json']:
        archive.write(root / name, name)
    for directory in ['db', 'controllers', 'models', 'middlewares', 'routes', 'utils']:
        for path in (root / directory).rglob('*.js'):
            if path.name == "testDatabase.js": continue
            archive.write(path, path.relative_to(root))
    for path in web.rglob('*'):
        if not path.is_file() or path.suffix == '.map' or any(p.startswith('.') for p in path.relative_to(web).parts):
            continue
        data = path.read_bytes()
        if path.name == 'index.html':
            # Load styles directly so Angular needs no inline script under Helmet CSP.
            html = data.decode().replace('media="print" data-beasties-media="all"', 'media="all"')
            data = re.sub(r'<script>[^<]*beasties[^<]*</script>', '', html).encode()
        archive.writestr('public/' + str(path.relative_to(web)), data)
