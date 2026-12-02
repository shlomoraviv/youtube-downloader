# מוריד יוטיוב — רביב דיגיטל

תוסף כרום שמוריד סרטון יוטיוב כווידאו או כשמע. ההורדה עוברת דרך Worker בענן, ולכן עובדת גם
ברשת שבה יוטיוב עצמו חסום (סינון אתרוג/נטפרי חוסמים את האתר, לא את הכתובת של השרת).

- אתר התדמית: <https://shlomoraviv.github.io/youtube-downloader/>
- הורדה: <https://github.com/shlomoraviv/youtube-downloader/releases/latest/download/youtube-downloader.zip>
- השרת החי: <https://video-dl.master-bot.workers.dev>

## למה זה בנוי ככה

לבדיקה ישירה מול יוטיוב הייתה בעיה כפולה מהמחשב הביתי: יוטיוב עונה "Sign in to confirm you're
not a bot" לכתובת הבית, וגם כשמקבלים קישור — הזרמים הגבוהים (720p/1080p, ופס קול נפרד) מוחזרים
`403` בלי אסימון מקור (PO token) שהדפדפן מקבל רק בנגן של יוטיוב עצמו.

מה שנשאר זמין תמיד הוא הקובץ המתקדם (itag 18): MP4 אחד עם תמונה וקול, 360p. לכן:

| מה | איך | למה |
|---|---|---|
| וידאו | העברת בייטים של itag 18 כמו שהם | קובץ אחד מוכן, בלי מיזוג |
| שמע | חילוץ פס הקול מתוך אותו קובץ (`worker/src/mp4.js`) | אין ffmpeg ב-Worker; הנה בנייה מחדש של `moov` + `mdat` עם פס הקול בלבד |

ההורדה של השמע מוגבלת ל־48MB, כי החילוץ מתבצע בזיכרון הבקשה.

## מבנה

```
worker/            ה-Worker (Cloudflare) — resolve + relay + חילוץ שמע
  src/index.js     נתיבים: /api/info, /api/file
  src/mp4.js       חילוץ פס הקול מ-MP4, ב-JS טהור
  wrangler.toml
extension/         תוסף ה-MV3
  manifest.json
  popup.html/.css/.js
  icons/
docs/              אתר התדמית (GitHub Pages)
```

## הרצה ותחזוקה

```bash
# פריסת השרת
cd worker && npx wrangler deploy

# בדיקה מהירה שהשרת עונה
curl "https://video-dl.master-bot.workers.dev/api/info?v=4TZ0pewbRGU"

# אריזת התוסף להפצה
cd extension && zip -r ../youtube-downloader.zip . -x '*.DS_Store'
```

אם השרת עובר לכתובת אחרת, מעדכנים את `host_permissions` ב־`manifest.json` ואת ברירת המחדל
ב־`popup.js` (`DEFAULT_SERVER`).

## מגבלות ידועות

- **360p בלבד** — זו האיכות היחידה שיוטיוב מוסרת כקובץ אחד עם קול. איכות גבוהה דורשת מיזוג של
  שני זרמים, וגם אלה נחסמים ב־`403` בלי אסימון.
- **עד 48MB לשמע** — חילוץ בזיכרון.
- **סרטונים ציבוריים בלבד** — אין גישה לחשבון, ולכן אין תוכן פרטי או בתשלום.
- **תלוי בשרת** — אם יוטיוב משנה את החוזה, צריך לעדכן את `worker/src/index.js`.

## רישיון

MIT. השימוש בתוסף הוא באחריות המשתמש ובכפוף לתנאי השימוש של יוטיוב.
