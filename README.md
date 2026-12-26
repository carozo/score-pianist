# Score Pianist

Upload a score (PDF, photos or MusicXML), sing, and a sampled grand piano plays the accompaniment, setting its dynamics from your voice in real time. The score scrolls along with a cursor and the current bar highlighted.

## Run

```bash
cd score-pianist
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python app.py                # → http://localhost:5173  (use Chrome)
```

The microphone only works on `localhost` or HTTPS.

### Install an OMR engine (to read images/PDFs)

You need at least one. You don't need any if you upload MusicXML or .mxl exported from MuseScore.

| Engine | Best for | Install |
|---|---|---|
| **Audiveris** | clean printed PDFs, multi-page scores (most accurate) | Download the installer from github.com/Audiveris/audiveris/releases. If it isn't on your PATH, set `AUDIVERIS_BIN=/Applications/Audiveris.app/Contents/MacOS/Audiveris` |
| **homr** | phone photos of sheet music | `pip install homr` (downloads its models on first run) |
| **oemer** | fallback | `pip install oemer` |

`auto` tries Audiveris → homr → oemer. The script also works on its own:

```bash
python omr.py score.pdf -o score.musicxml
python omr.py p1.jpg p2.jpg --engine homr -o song.musicxml
```

OMR is never perfect. If notes come out wrong, open the downloaded MusicXML in MuseScore, fix it, and upload it again.

## Practice with feedback (🎯 Practice tab)

Sing your coloratura passages while the app listens. The passages, variations and tempos come from the Coloratura tab.
- **Live:** a pitch needle shows how close you are to the note you're singing. The vowels, count-in and step explanations are the same as in the Coloratura tab. ⛶ makes it full screen.
- **After each step:** every note is coloured: green = in tune (within 40¢), yellow = a bit off (40–65¢, still counts ¾), red = wrong note (shown with the note you sang), grey = not heard. ◂ / ▸ mark notes that came early or late, and you get a pitch % and rhythm %. Rhythm is judged on evenness, so a constant small delay (or the mic's latency) doesn't count against you. A run that speeds up or slows down is flagged as rushing or dragging.
- **Adaptive tempo** (on by default):
  - Each passage remembers the best tempo you've passed, and the legato ladder starts one tempo below it.
  - A tempo you don't pass gets up to 3 tries, and the climb stops there.
  - A learning variation you get right twice in a row skips its remaining repeats.
  - To pass: pitch ≥ 75 %, rhythm ≥ 75 %, and at least 70 % of the notes heard.
- **Saved sessions:** each session is saved with the score (`library/<id>/practice_log.json`), with a summary at the end and a history list.
- **Trouble notes** (⚠ on a passage) circles the notes you miss most across sessions. It names repeated false notes ("you often sing D♭ instead of D") and notes that are consistently flat or sharp, early or late.
- **No microphone?** Untick "Listen with the microphone" to practise along with the same steps, vowels and guide, without feedback or adaptive tempo.
- **Headphones** are best. Without them, echo cancellation takes the guide out of the mic, or you can set the melody guide to "first time only" or "off".

## MIDI files

You can upload a MIDI file (.mid/.midi/.kar) instead of a PDF. Each track becomes a part, and drums are skipped. Bars come from the MIDI's time signatures, and lyrics stored in the file are attached to their notes. A track named Voice/Soprano/etc. (or one that has lyrics) is treated as the singer. A piano track covering both clefs gets two staves, split at middle C.
- **MIDI + PDF together:** the notes come from the MIDI and the PDF pages are kept for the video.
- **For a score already in the library:** use ⟳ *Replace notes (MusicXML or MIDI)…* in its menu. The PDF stays, and the old notes are saved in `versions/`.

## Library

Every score you upload is saved automatically in `library/`. Each score has its own folder with the MusicXML, the original PDF/photos, and earlier versions. The **Library** panel lets you:
- open a score: it reopens with the parts, tempo and guide setting you used last
- rename, download the MusicXML, or open the original file
- **replace a score with a corrected MusicXML**: fix the recognition mistakes in MuseScore, then upload the fixed file (the old version is kept in `versions/`)
- delete a score: it's moved to `library/.trash/`, so you can recover it

The last score you opened loads automatically the next time you visit.

## Following you (score following)

Mark the part you sing as **🎤 I sing** and turn on **Listen**. The app works out which note of the vocal line you're on (`static/js/follower.js`).

**How the piano behaves (Follow me):**
- **It keeps its own steady tempo.** Set it with the Tempo slider.
- **It speeds up only when you lead**, i.e. when your notes start before the piano gets there (2 notes in a row). When you settle back, it eases back to its base tempo. It never drags behind a late singer.
- **It waits for you only where a real accompanist would.** These are computed from the score:
  - your entrances after a rest (and the first note after you press Play)
  - **fermatas in your line**: the piano waits for you to reach the note. While you hold it, it plays nothing new, even chords written under the held note. When you finish (stop singing or move on), its next chord comes right away (colla voce)
  - fermatas on your rests (pauses): it waits for your next entrance
  - breath marks and caesuras
  - text marks like *rit., rall., colla voce, ad lib., a piacere*
  - the end of a long held note
  - places where the piano part is silent

  - **fermatas in the piano part**: the piano holds them (about as long again as written)

  If you sing for 2 seconds and it still can't place you, it carries on, but only past the minor waiting points (a note you sing alone while the piano rests). It never skips your entrances, fermatas, or the piano coming back in with you.

**How it listens:**
- **Vibrato-proof pitch:** pitch is averaged over one vibrato cycle, it ignores scoops into a note, and it only counts a new note once the pitch has settled.
- **Repeated notes:** detected from the consonant or breath gap between syllables.
- **Never skips:** when you're ahead, the piano catches up by playing up to 30% faster for a moment, and every note is still played. If you seem more than 2 beats ahead, it treats that as a mishearing and ignores it.
- **Ignores its own sound:** on speakers, notes the piano just played are ignored (tick "I'm wearing headphones" if you are).

**Other timing modes:** "Wait for me at every note" (recitative, first read-through) and "Fixed tempo".

**🔍 What it hears** (in the live bar) shows a log of the notes it matched, the places it waited, and the notes it ignored. It's useful when something feels off.

`selftest-follow.html` runs simulated singers through the follower (operatic vibrato, scoops, rushing, rubato, holds, octave displacement, speaker bleed, OMR errors).

## Lyrics

Lyrics in the MusicXML are shown under the notes. Audiveris tries to read lyrics from printed PDFs. homr doesn't read lyrics. To add or fix lyrics, open a score from the library and click **✎ Lyrics…**:
- Paste the text. Separate syllables with `-` and use `_` to hold a syllable over the next note.
- **Split syllables** hyphenates Italian or Spanish automatically. Check it against the music: it writes "mio" as one syllable even when the music sets it as "mi-o".
- The counter tells you whether the syllables and notes line up. Saving keeps the previous version in `versions/`.

## Video & YouTube (section 5)

Some songs have no piano-only video on YouTube. For those:

1. **🔎 Is there a piano-only video already?** searches YouTube for “title composer piano accompaniment”. With YouTube connected, the results show in the app; otherwise a YouTube search opens in a new tab.
2. **🎬 Make a video of the piano part:**
   - The piano part plays **as written**: written tempo × the Tempo slider, written dynamics, and fermatas held. The same Salamander piano is rendered in your browser.
   - The video starts with a **title card** showing the title and composer. Both are taken from the score and the file name, and you can edit them.
   - Then come **your original PDF/photos**, so the lyrics are there. They're shown **half a page at a time**, cut between two lines of music and as large as fits the screen. The next half fades in just before its first bar (at most 1.5 s early), so you can read ahead.
   - There's no cursor in the video, just the page views changing in time with the music. Bars are found on the pages automatically (`layout.py`: staves, systems and barlines). A bar that score recognition merged with the next one (twice the time signature) is counted as the two bars printed on the page.
   - **🕒 Adjust page turns…** opens the timing editor, for when the cursor and the music don't line up (score recognition is never perfect):
     - It plays the recording **with the vocal line** sung by a soft choir (the video stays piano-only unless you tick "Include the melody"), and shows a live preview of the page view with the current bar highlighted. The highlight is only in the editor, to help you check and tap; it isn't in the video.
     - **Tap bars from here:** press Space on every downbeat. The bars you tap get your timing, and later bars move along with your last tap.
     - **Nudge** the current bar ±0.1 s / ±0.5 s; ◀ ▶ (or the arrow keys) move between bars; **All ±0.5 s** shifts everything.
     - Page turns follow the bars. You can also set them yourself under "Page views".
     - **✂ Crop** (per view): shows the whole page with the view's crop as a box. Drag the edges or corners to resize it, or the middle to move it. "Full width" and "Automatic crop" help.
     - **Save & re-make video** applies your timing and crops, using the same recording, so the piano isn't recorded again.
   - The result is saved to `library/<id>/video.mp4` (1080p). You can preview and download it in the app.
   - Tick **Include the melody (choir) in the video** for a sing-along version: the same video with a soft "aah" choir singing the vocal line. The title card then says "Piano accompaniment + melody". The app remembers the choice when you re-make the video.
3. **⬆ Upload** to your YouTube channel as Unlisted (default), Private or Public. It always asks before uploading.

**You need:**
- `brew install ffmpeg`
- `pip install -r requirements.txt`, for the Google libraries
- for YouTube, a one-time setup. You can also find these steps in the app (section 5 → "how to connect your channel"):
  1. Create a project at console.cloud.google.com.
  2. Enable **YouTube Data API v3**.
  3. Set up the OAuth consent screen (External) and add yourself as a test user.
  4. Create an **OAuth client ID** of type **Desktop app** and download the JSON.
  5. In the app, choose that file with **Choose client JSON…**, then click **Connect YouTube**.

  Your sign-in is saved in `youtube_token.json`. Both files are git-ignored.

Before you upload, check the score edition's copyright. Old music is public domain, but a modern engraving or edition may not be (IMSLP scans are usually safe).

## Coloratura practice (second tab)

Open **🎶 Coloratura practice** at the top. It uses the scores already in your library.

1. **Mark passages**: on the digital score, click and drag along the vocal line to mark a passage. Mark as many as you like. Click a passage to select it, rename it in its card, or delete it with ×.
2. **Lyrics (optional)**: if the score has lyrics, they're used. You can also type your own in the passage card: `glo*12 ri a` holds “glo” over 12 notes, and `_` holds the previous syllable for one more note. The card shows the vowel for each note (e.g. `O×12 I A×8`).
3. **Settings** apply to every passage. A passage can have its own settings instead (⚙ in its card).
   - Tempos: 50 %, 75 %, 90 %, normal.
   - **VOCALIZE (A or O)**.
   - **Just the vowels** and **Full lyrics** (only for passages with lyrics).
   - Repeats, which build up: the slowest tempo once, the next twice, then 3 times (the cap, adjustable). Also count-in and the melody (choir). There's no piano in this tab, only the vocal line.
   
   Every tempo is practised with every option you tick, slow to fast.
   - **Learning variations** come first, at one slower tempo (50 % by default), 3× each, sung on the VOCALIZE vowel:
     - backward chaining (always first): the last chunk, then the last two… then the whole run, in up to 4 chunks that start on a beat. Each stage is sung once.
     - long–short and short–long: dotted pairs within each beat
     - regrouped: accents every 3 notes when the run is in 4s, every 4 when it's in 3s or 6s
     - accent on the beat
     - staccato
     
     Accents (>) and staccato (•) are marked under the notes, on screen and in the video. After the variations comes legato through the tempos.
4. **Practice** plays the steps one after another, each with a count-in. The vowel you're singing appears in bright red over the note, with the upcoming vowels shown faintly. A big blue vowel at the top changes as you go. Click any step in the strip at the bottom to jump to it.
5. **Video**: makes an MP4 of the whole practice (or one passage) in a blue colour scheme, so it never looks like the accompaniment videos. It has the same red and blue vowels, and only the vocal line plays. You can download it or upload it to YouTube, using the connection you set up in the Pianist tab.

## How the pianist listens

`static/js/voice.js`: mic, then an 80 Hz high-pass filter, then RMS loudness (dBFS) and YIN pitch/clarity. Auto-gain and noise suppression are turned **off**, because they would flatten your dynamics.

`static/js/dynamics.js`: the "ear":
- **Calibrated**: loudness is measured against *your* soft and loud range ("Calibrate voice").
- **Voicing gate**: a sound only counts as singing if it's pitched (YIN clarity), so breaths, clicks and room noise are ignored.
- **Smoothing**: fast attack and slow release, so consonants and vibrato don't make the piano flicker.
- **Anticipation**: during a crescendo or diminuendo, the piano leans slightly ahead of you.
- **Accompanist mode**: stays a little under your voice, and fills in when you rest by holding the phrase level and then drifting back to the written dynamic.
- **Score blend**: the "Follow voice vs. score" slider mixes your voice with the *p / f / hairpins* written in the MusicXML.
- **Rate limit**: no jumps from pp to ff between two notes.
- **Speaker bleed**: without headphones, "Measure room" learns how much piano reaches the mic and subtracts it.

`static/js/pianist.js`: Salamander Grand Piano samples via Tone.js. It uses a look-ahead scheduler, so velocity is decided ~120 ms before each note. Chords are voiced (top note slightly louder), and softer playing also sounds darker (a low-pass filter follows velocity).

Tip: **headphones** give the cleanest result.

## Files

```
app.py          Flask server + job API
library.py      saved scores (library/<id>/…), titles & composers
layout.py       finds staves, systems and bars on the original pages
video.py        makes the piano-accompaniment video (title card + score pages, ffmpeg)
coloratura_video.py  makes the coloratura-practice video
static/session.html + js/session.js, js/scoring.js, js/scoreview.js   the Practice tab (listening, judging, history)
youtube.py      YouTube search + upload (OAuth)
lyrics.py       read/write lyrics in MusicXML
omr.py          image/PDF → MusicXML (CLI + module)
midi.py         MIDI → MusicXML (no extra libraries)
static/         web app (index.html = Pianist, coloratura.html = Coloratura practice; js/practice.js = practice plan & sound; vendor/ = Tone.js + OSMD)
static/samples/ sample voice+piano score
static/selftest.html  quick parser / pitch / dynamics self-test
```

## Known limits / next steps

- Repeats and D.S./coda aren't expanded: the score plays straight through.
- Score following needs the vocal line to be roughly right. Fix big OMR mistakes in MuseScore first.
- Only one verse of lyrics (verse 1) can be edited.
