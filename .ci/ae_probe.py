import re, sys, html

try:
    from curl_cffi import requests as creq
except Exception as e:
    print('no curl_cffi', e)
    sys.exit(0)

item = sys.argv[1] if len(sys.argv) > 1 else '1005005680422056'
us = sys.argv[2] if len(sys.argv) > 2 else '3256805494107304'
proxy = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None

urls = [
    f'https://he.aliexpress.com/item/{item}.html?gatewayAdapt=glo2isr',
    f'https://www.aliexpress.com/item/{item}.html?gatewayAdapt=glo2isr',
    f'https://www.aliexpress.us/item/{us}.html?gatewayAdapt=glo2usa4itemAdapt&_randl_shipto=US',
    f'https://m.aliexpress.us/item/{us}.html?gatewayAdapt=glo2usa4itemAdapt&_randl_shipto=US',
    f'https://www.aliexpress.com/i/{item}.html',
]

UA_HE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

def scan(t):
    t = html.unescape(t).replace('\\u002F', '/').replace('\\/', '/')
    hits = []
    for pat in [
        r'https?://[^"\'\s<>]+\.(?:mp4|m3u8|webm)(?:\?[^"\'\s<>]*)?',
        r'"?(?:videoUrl|video_url|videoId|video_id|playUrl|play_url|mainVideo|videoUrlH265|videoUrlH264|videoUrlH265|vid)"?\s*[:=]\s*"[^"]{0,500}"',
        r'video\.aliexpress-media\.com[^"\'\s<>]{0,300}',
        r'cloud\.video\.taobao\.com[^"\'\s<>]{0,300}',
        r'alicdn\.com[^"\'\s<>]+\.mp4[^"\'\s<>]*',
    ]:
        for m in re.findall(pat, t, flags=re.I):
            if m not in hits:
                hits.append(m)
    return hits

for u in urls:
    for mode in ('direct', 'proxy') if proxy else ('direct',):
        kw = {}
        if mode == 'proxy':
            kw['proxies'] = {'http': proxy, 'https': proxy}
        try:
            r = creq.get(u, impersonate='chrome124', timeout=45,
                         headers={'Accept-Language': 'he-IL,he;q=0.9,en;q=0.8', 'Referer': 'https://www.google.com/'},
                         allow_redirects=True, **kw)
            t = r.text
            print(f'=== {mode} {u}')
            print(f'    status={r.status_code} len={len(t)} final={r.url}')
            print('    head:', t[:400].replace('\n', ' '))
            print('    title:', (re.findall(r'<title[^>]*>([^<]*)', t) or [''])[0][:120])
            hits = scan(t)
            print('    hits:', len(hits))
            for h in hits[:35]:
                print('     -', h[:500])
            for m in re.finditer(r'.{80}(?:itemVideo|videoUrl|videoId|playAddress|videoInfo|"video")\b.{160}', t, flags=re.I):
                print('    CTX:', m.group(0).replace('\n', ' ')[:320])
                break
        except Exception as e:
            print(f'=== {mode} {u} ERR {str(e)[:150]}')
