import hashlib, json, os, re, sys, time, html

from curl_cffi import requests as creq

ITEM = sys.argv[1] if len(sys.argv) > 1 else '3256805494107304'
OUT = '/tmp/ae_pages'
os.makedirs(OUT, exist_ok=True)

UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

def md5(s):
    return hashlib.md5(s.encode('utf-8')).hexdigest()

def scan(t):
    t = html.unescape(t).replace('\\u002F', '/').replace('\\/', '/')
    hits = []
    for pat in [
        r'https?://[^"\'\s<>]+\.(?:mp4|m3u8|webm)(?:\?[^"\'\s<>]*)?',
        r'"?(?:videoUrl|video_url|videoId|video_id|playUrl|play_url|mainVideo|videoUrlH265|videoUrlH264)"?\s*[:=]\s*"[^"]{0,500}"',
        r'video\.aliexpress-media\.com[^"\'\s<>]{0,300}',
        r'cloud\.video\.taobao\.com[^"\'\s<>]{0,300}',
    ]:
        for m in re.finditer(pat, t, flags=re.I):
            g = m.group(0)
            if g not in hits:
                hits.append(g)
    return hits

ext = {"foreverRandomToken": "", "site": "usa", "crawler": False, "x-m-biz-bx-region": "", "signedIn": False, "host": "www.aliexpress.us"}
data_obj = {
    'productId': ITEM,
    '_lang': 'en_US',
    '_currency': 'USD',
    'country': 'US',
    'province': '',
    'city': '',
    'channel': '',
    'pdp_ext_f': '',
    'pdpNPI': '',
    'sourceType': '',
    'clientType': 'pc',
    'ext': json.dumps(ext),
}
data = json.dumps(data_obj, separators=(',', ':'), ensure_ascii=False)
appKey = '12574478'

hosts = [
    'https://acs.aliexpress.com',
    'https://acs.aliexpress.us',
    'https://h5api.m.aliexpress.com',
    'https://www.aliexpress.us',
    'https://www.aliexpress.com',
]

for host in hosts:
    print('##### HOST', host)
    try:
        s = creq.Session(impersonate='chrome124', headers={
            'User-Agent': UA,
            'Accept-Language': 'en-US,en;q=0.9',
            'Origin': 'https://www.aliexpress.us',
            'Referer': 'https://www.aliexpress.us/',
        })
        # warm cookies from the item page
        try:
            r0 = s.get(f'https://www.aliexpress.us/item/{ITEM}.html', timeout=30)
            print('warm', r0.status_code, len(r0.text), 'cookies', list(s.cookies.get_dict().keys())[:12])
        except Exception as e:
            print('warm err', str(e)[:120])

        api = 'mtop.aliexpress.pdp.pc.query'
        url = f'{host}/h5/{api.lower()}/1.0/'
        t = str(int(time.time() * 1000))
        base = {
            'jsv': '2.5.1', 'appKey': appKey, 't': t,
            'api': api, 'v': '1.0', 'type': 'originaljsonp', 'dataType': 'json',
            'data': data, 'callback': 'mtopjsonp1',
        }
        r1 = s.get(url, params=base, timeout=30)
        print('first', r1.status_code, len(r1.content), r1.text[:200].replace('\n', ' '))
        tk_cookie = s.cookies.get('_m_h5_tk') or ''
        if not tk_cookie:
            for c in s.cookies.jar:
                if c.name == '_m_h5_tk':
                    tk_cookie = c.value
        print('tk_cookie?', bool(tk_cookie), tk_cookie[:20])
        token = tk_cookie.split('_')[0] if tk_cookie else ''
        sign = md5(f'{token}&{t}&{appKey}&{data}')
        base['sign'] = sign
        r2 = s.get(url, params=base, timeout=40)
        txt = r2.text
        print('second', r2.status_code, len(txt), 'head:', txt[:300].replace('\n', ' '))
        fn = f'{OUT}/mtop_{host.split("//")[1].replace(".", "_")}.txt'
        open(fn, 'w', errors='ignore').write(txt)
        hits = scan(txt)
        print('hits', len(hits))
        for h in hits[:30]:
            print('  -', h[:400])
        if '"video"' in txt.lower() or 'videoUrl' in txt or len(hits) > 0:
            print('VIDEO-FOUND-IN', host)
            break
    except Exception as e:
        print('ERR', host, str(e)[:200])
