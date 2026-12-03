"""Packs the extension folder into the zip the landing page hands out."""

import os
import sys
import zipfile

root = sys.argv[1] if len(sys.argv) > 1 else 'extension'
out = sys.argv[2] if len(sys.argv) > 2 else 'youtube-downloader.zip'

if os.path.exists(out):
    os.remove(out)

with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as archive:
    for base, _dirs, files in os.walk(root):
        for name in sorted(files):
            full = os.path.join(base, name)
            inside = os.path.relpath(full, root).replace(os.sep, '/')
            archive.write(full, inside)

with zipfile.ZipFile(out) as archive:
    names = sorted(archive.namelist())

print(out, len(names), 'files')
for name in names:
    print(' ', name)
