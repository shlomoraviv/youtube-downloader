import os, re, sys, html

try:
    from curl_cffi import requests as creq
except Exception as e:
    print('no curl_cffi', e)
    sys.exit(0)

item = sys.argv[1] if len(sys.argv) > 1 else '1005005680422056'
us = sys.argv[2] if len(sys.argv) > 2 else '3256805494107304'
proxy = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None

OUT = '/tmp/ae_pages'
os.makedirs(OUT, exist_ok=True)

urls = [
    ('he', f'https://he.aliexpress.com/item/{item}.html?gatewayAdapt=glo2isr'),
    ('us', f'https://www.aliexpress.us/item/{us}.html?gatewayAdapt=glo2usa4itemAdapt&_randl_shipto=US'),
    ('i', f'https://www.aliexpress.com/i/{item}.html'),
]

def scan(t):
    t = html.unescape(t).replace('\\u002F', '/').replace('\\/', '/')
    hits = []
    for pat in [
        r'https?://[^"\'\s<>]+\.(?:mp4|m3u8|webm)(?:\?[^"\'\s<>]*)?',
        r'"?(?:videoUrl|video_url|videoId|video_id|playUrl|play_url|mainVideo|videoUrlH265|videoUrlH264)"?\s*[:=]\s*"[^"]{0,500}"',
        r'video\.aliexpress-media\.com[^"\'\s<>]{0,300}',
        r'cloud\.video\.taobao\.com[^"\'\s<>]{0,300}',
    ]:
        for m in re.findall(pat, t, flags=re.I):
            if m not in hits:
                hits.append(m)
    return hits

for name, u in urls:
    for mode in ('direct', 'proxy') if proxy else ('direct',):
        kw = {}
        if mode == 'proxy':
            kw['proxies'] = {'http': proxy, 'https': proxy}
        try:
            r = creq.get(u, impersonate='chrome124', timeout=45,
                         headers={'Accept-Language': 'he-IL,he;q=0.9,en;q=0.8', 'Referer': 'https://www.google.com/'},
                         allow_redirects=True, **kw)
            t = r.text
            fn = f'{OUT}/{name}.{mode}.html'
            open(fn, 'w', errors='ignore').write(t)
            print(f'=== {mode} {u}')
            print(f'    status={r.status_code} len={len(t)} final={r.url}')
            low = t.lower()
            marks = [m for m in ['_____tmd_____', 'punish', 'captcha', 'nc_', 'slide', 'login', 'x5sec', 'risk', 'bot', 'puzzle'] if m in low]
            print('    marks:', marks)
            print('    title:', (re.findall(r'<title[^>]*>([^<]*)', t) or [''])[0][:120])
            print('    scripts:', (re.findall(r'<script[^>]+src=["\']([^"\']+)', t)[:10]))
            print('    bodytext:', re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', ' ', t))[:500])
            hits = scan(t)
            print('    hits:', len(hits))
            for h in hits[:35]:
                print('     -', h[:500])
        except Exception as e:
            print(f'=== {mode} {u} ERR {str(e)[:150]}')
