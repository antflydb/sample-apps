# Standup Rolodex

Listen to a standup. When someone names a company, a contact, a product or anything else your team keeps records on, show a card: what it is, and what your team has open with it. Names on a card link to their own cards, so a thread can be followed from a company to a contact to the task they share.

It is a static site. Speech recognition, name recognition and the database all run in the browser tab; audio and transcripts are not uploaded.

**The data is half real and half invented.** The fifty companies are large members of the S&P 500 and their descriptions are factual. Everything else belongs to *Catfly*, a fictional company that sells flying harnesses for cats to enterprises. Its team, its 36 contacts, its eight cats, its products, suppliers, projects and sites, and its 195 tasks, events, deals and notes are made up. The 31 places are real and described factually; what Catfly is doing in them is not. None of the real companies has any such dealings, and any resemblance of an invented name to a real person or organization is unintended.

## Run

From this directory (`make` lists the commands):

```sh
make build    # package the models, Antfly and the entries into dist/ (about 1.1 GB)
make serve    # http://127.0.0.1:8767/
```

Open the page in Chrome. Click **Download & load models**, then **Start microphone**, and say something like "I sent the pricing to Solveig Halvorsen at Walmart, and Linde still owes us a purchase order." Cards appear on the left, newest first; the transcript on the right highlights what was heard. The search box in the header queries the same database by typing and needs no models.

Building needs Python 3.11+, Node.js 24+, `curl` and `tar`. The first build downloads Whisper base.en (279 MiB) from Hugging Face and reuses GLiNER from `~/.antfly/inference/models` if the pinned checkpoint is there; otherwise it downloads that too (747 MiB). `serve_static.py` sends the cross-origin isolation headers that WebGPU needs.

## How a name becomes a card

1. **Capture.** The microphone (or a local file played at 1×) arrives as three-second pieces of 16 kHz PCM. Each piece's end is moved to the quietest moment in its last second.
2. **Overlapping windows.** Each window Whisper hears is two pieces long and starts one piece after the last, so every moment is heard twice. A name cut in half by one window is whole in the next, and a card appears within about three seconds of the name. Alternate windows supply the transcript; the ones between only add cards.
3. **Whisper base.en, one pass, with a dictionary** (Antfly's browser inference runtime, WebGPU). Every name and alias in the rolodex (197) is passed as `dictionary`. While Whisper decodes, a token that starts or continues one of those names may win over a slightly better-scoring one, so "Solvade Halverson" comes out as "Solveig Halvorsen". Without it (open the page with `?dictionary=off`) unfamiliar names come out wrong: "Linda", "Kalamabunathi".
4. **GLiNER 2.5** (the same runtime, WebGPU) marks the people and organizations in the transcript.
5. **Antfly** (the database, compiled to WASM, in memory) holds one document per entry (176: companies, contacts, places, cats, products and so on, plus 29 dates). Three kinds of full-text query run against it:
   - the whole window against each entry's names, for names that identify an entry on their own (`Costco`, `Zoltan Farkas`);
   - each GLiNER mention, with fuzzy matching, to absorb the mishearings that remain;
   - for a first name shared by two contacts (there are two Jareks), the nearby names and then the surrounding speech against each entry's text. One entry must clearly outscore the other, otherwise nothing is shown.
6. JavaScript checks each returned entry's names against what was said (`static/store.js`). A lowercase everyday word (`apple`, `visa`) and the team's own first names never match.

The dictionary is the whole rolodex. A text prompt, the usual way to give Whisper names, holds about forty and stops helping near ten; biasing the choice of tokens costs a few milliseconds and, in our measurements, worked as well with 390 names as with 40.

## The data

| File | What it is |
| --- | --- |
| `data/companies.json` | Fifty large S&P 500 companies: name, ticker, sector, a two-sentence description written for this sample, the names that identify the company (`aliases`), and short forms that need context (`weak_aliases`). The list is not an exact ranking. |
| `data/places.json` | Thirty-one real places with a factual sentence or two each: the ten most populous U.S. cities, ten large cities elsewhere (a selection, not a ranking), the places Catfly's records already mention, and a few chosen for their names or their cats. |
| `data/catfly.json` | Fictional. Catfly's team (first names that are never lookups); `entities`, everything invented that has a card of its own (suppliers and other organizations, cats, products, projects, sites, trade shows); `contacts` at the real and invented organizations; and `items`, the tasks, events, deals and notes. An item belongs to its `company`, its `contact` and every name in its `links`, and appears on each of their cards. `days` is an offset from today, so the dates never go stale. |

`build_entries.py` joins the three into the entries the page loads, and fails if a record names something that has no entry.

**Dates are entries too.** Saying "tomorrow", "Thursday", "next week", "January" or "Q1" shows a card listing the records that fall in it. These 29 entries are views over the same records, made in the page when it loads (`timeEntries` in `static/store.js`), because the records store day offsets. A weekday means its next occurrence; a month or quarter means the nearest one. They are matched exactly and never offered to Whisper as dictionary names. Edit either file and run `make page`.

## Antfly builds

No release ships either Antfly piece yet, so both are vendored builds. Each records its revision in a provenance file.

- **Database.** `vendor/antfly-db/antfly.wasm.gz` (16 MB, 56 MB unpacked) is Antfly's embedded database for the browser, built with `zig build wasm`. The page keeps the database in memory and rebuilds it on each load (about 0.3 s).
- **Inference runtime.** `vendor/antfly-web-runtime.tar.gz` (19 MB) holds the `@antfly/web` client, its runtime and the CPU and WebGPU WASM builds. The Whisper `dictionary` biasing is not on Antfly's main branch yet: it is on the `feat/browser-whisper-prompt` branch at the revision in `vendor/antfly-runtime-provenance.json`, which builds on [antflydb/antfly#2073](https://github.com/antflydb/antfly/pull/2073). `python3 vendor_antfly_runtime.py <antfly checkout>` re-vendors it from a checkout that has already built the web package and both WASM profiles; it does not build anything itself.

## Measured

Apple M5 Pro, Chromium 149 (Playwright, headless, Metal WebGPU), three 33-second standup clips synthesized with macOS `say`:

- Antfly opens and indexes the 176 entries in about 300 ms. A lookup for one window takes 1–4 ms.
- Models load in about 8 s when already downloaded.
- Per window: Whisper 160–400 ms, GLiNER 18–26 ms. A result is on screen 0.2–0.4 s after its window closes, and a window closes every three seconds.
- The clips name 41 entries. 39 produced the right card in each of three runs of each clip. Each run also showed zero or one wrong card, and not the same one each time. With `?dictionary=off`, 30 did, with one wrong card, in one run.
- The two misses: "Thandiwe Mokoena" was heard as "Tariwe Mireille", and "Jarek over at Qualcomm" as "Yuki Ostrich over a". The wrong cards came from a window hearing a word as a first name in the rolodex: "Linde" as "Linda", which showed Lucinda Abara.
- The dictionary sometimes damages ordinary words near a name: "Morning everyone" became "Mirening everyone".

`make test` runs 33 lookup cases against the real WASM database in Node, with hand-written transcripts.

Not tested: a real voice, a real meeting, or a physical microphone.

## Known limits

- The dictionary helps a name whose pieces Whisper nearly chose. A name it hears quite differently ("Tandiwe" for Thandiwe) still comes out wrong, and can come out as a different dictionary name.
- A word that sounds like a dictionary name can be written as that name ("Linda" as Linde).
- Whisper is base.en because Antfly's browser runtime cannot load Whisper small yet.
- Whisper on WebGPU does not always return the same text for the same audio.
- The microphone hears the room. Remote participants are heard only through speakers.
- English only. One tab at a time.
