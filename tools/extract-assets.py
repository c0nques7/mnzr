#!/usr/bin/env python3
"""Move heavy inline assets out of index.html so the page itself stays small (real-experience score / Core Web Vitals).

- Every base64 sound literal in the game script ('UklGR...', '//uQ...', 'SUQz...') becomes a file a/<hash>.<ext>,
  and the literal becomes the string 'a/<hash>.<ext>'. b64Audio() fetches such paths instead of decoding base64.
- The inline three.js bundle (window.__ZA3) becomes js/three-<hash>.js, loaded with a deferred classic script, which
  still runs before the game module.
File names carry a content hash, so vercel.json can cache them for a year. Safe to re-run: it only touches what is
still inline, so a new sound pasted in as base64 gets moved out the next time this runs.

Usage: python3 tools/extract-assets.py   (from the repo root)
"""
import base64, hashlib, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HTML = os.path.join(ROOT, 'index.html')
s = open(HTML, encoding='utf-8').read()
before = len(s.encode())

def h8(b): return hashlib.sha256(b).hexdigest()[:10]

# 1) three.js bundle
m = re.search(r'<script>(/\* three\.js r[\d.]+ .*?)</script>', s, re.S)
if m:
    body = m.group(1).encode()
    os.makedirs(os.path.join(ROOT, 'js'), exist_ok=True)
    name = 'js/three-%s.js' % h8(body)
    open(os.path.join(ROOT, name), 'wb').write(body)
    s = s[:m.start()] + ('<!-- three.js r186.1 + addons (window.__ZA3), see %s; deferred classic scripts run before the module -->\n'
                         '<script defer src="%s"></script>' % (name, name)) + s[m.end():]
    print('three.js ->', name, len(body))

# 2) base64 sounds inside the game module
mod = s.find('<script type="module">')
if mod < 0: sys.exit('game module not found')
MAGIC = [(b'RIFF', 'wav'), (b'ID3', 'mp3'), (b'\xff\xfb', 'mp3'), (b'\xff\xf3', 'mp3'), (b'\xff\xf2', 'mp3'), (b'OggS', 'ogg')]
os.makedirs(os.path.join(ROOT, 'a'), exist_ok=True)
count = 0; moved = 0
def repl(mt):
    global count, moved
    q, data = mt.group(1), mt.group(2)
    try: raw = base64.b64decode(data, validate=True)
    except Exception: return mt.group(0)
    ext = next((e for sig, e in MAGIC if raw.startswith(sig)), None)
    if not ext: return mt.group(0)
    name = 'a/%s.%s' % (h8(raw), ext)
    p = os.path.join(ROOT, name)
    if not os.path.exists(p): open(p, 'wb').write(raw)
    count += 1; moved += len(data)
    return q + name + q
head, tail = s[:mod], s[mod:]
tail = re.sub(r'([\'"])([A-Za-z0-9+/]{400,}={0,2})\1', repl, tail)
s = head + tail
print('sounds moved:', count, 'base64 chars:', moved)

# 3) loader: b64Audio() accepts a path made by step 2
OLD = 'function b64Audio(b64){const s=atob(b64)'
NEW = ('/* Sounds live in a/<hash>.mp3|wav files (tools/extract-assets.py) so the page loads fast; each file is fetched once '
       'and decoded on demand. A base64 string still works, so a sound can be pasted in inline and moved out later. */\n'
       'const AFILE=new Map();function audioFile(u){if(!AFILE.has(u))AFILE.set(u,fetch(u).then(r=>{if(!r.ok)throw new Error(\'HTTP \'+r.status+\' \'+u);return r.arrayBuffer();}).catch(e=>{AFILE.delete(u);throw e;}));return AFILE.get(u).then(a=>a.slice(0));}\n'
       'function b64Audio(b64){if(/^a\\/[\\w.-]+$/.test(b64))return audioFile(b64).then(a=>actx.decodeAudioData(a));const s=atob(b64)')
if OLD in s and 'function audioFile(' not in s: s = s.replace(OLD, NEW, 1)
BOLT = ('BOLT_WAV.forEach((b64,i)=>{const s=atob(b64),u=new Uint8Array(s.length);for(let j=0;j<s.length;j++)u[j]=s.charCodeAt(j);\n'
        '    actx.decodeAudioData(u.buffer).then(')
if BOLT in s: s = s.replace(BOLT, 'BOLT_WAV.forEach((b64,i)=>{b64Audio(b64).then(', 1)
if s.count('atob(b64),u=new Uint8Array') > 1:
    print('WARNING: another inline base64 decoder is left; check it handles a/ paths')

open(HTML, 'w', encoding='utf-8').write(s)
print('index.html: %d -> %d bytes' % (before, len(s.encode())))
