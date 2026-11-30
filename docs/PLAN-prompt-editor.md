# Plan: Prompt editor — prompt se pravi i doteruje na kompjuteru, a ostvaruje na Stvoriju

**Datum:** 2026-11-07
**Grana:** `wip/session-cb9327ac` (samo ovaj dokument; nijedna linija koda nije napisana)
**Vlasnikov cilj, njegovim rečima:** *„da mogu da promptujem i kad promptujem da on generiše
prompt za što mu ja kažem i da mi otvori kao page i unutar page-a da mi prikaže prompt sa
sve pilovima … da selektujem nešto, da highlightujem delove koji mi smetaju … da ih sačuvam
highlightovane i da onda kažem e ovi highlightovani delovi su problematični, molim te obradi
ih … i na kraju kad kažem u redu je, apdejtuj prompt i okačiš na Stvoriju apdejtovan prompt
spreman za mene."*

Cilj u jednoj rečenici: **prompt se piše, čita i doteruje na jednoj Senkinoj stranici na
kompjuteru, a na Stvorio odlazi tek gotov, jednom komandom.**

---

## 0. Šta već postoji — ništa novo se ne izmišlja za transport

Izmereno u repou 2026-11-07 (grana `development`, `a0cdde9`):

| Deo | Gde | Šta radi danas |
|---|---|---|
| **Ulaz Stvorio → Senka** | `src/copilot-bridge.ts`, `config/copilot-bridge.json` | Stvorio stavi Copilot potez u red, Senka ga preuzme (outbound claim), odgovori akcijama. Akcija `set_prompt {text}` nosi ceo prompt, **max 900 znakova**. Reference se citiraju tagovima koje Stvorio sam koristi: `@Name`, `#startFrame`, `#endFrame`, `#ref1..N`, `#image1..N`, `#video1..N`, storyboard `#N` (odluka 2026-10-18). Jedna Senkina sesija po Stvorio folderu (`folder:<id>`). |
| **Izlaz kompjuter → Stvorio** | Stvorio MCP alat `create_stvorio_prompt` (nema koda u Senki; `src/copilot-tools.ts:58` ga zove „prompt-handoff tool") | Upiše prompt u **vlasnikovu Copilot sesiju** zadatog foldera i generatora (`image` ili `video`) kao poruku koju je odgovorila Senka, i zabeleži ga tako da ga stranica generatora **primeni JEDNOM kad se otvori**: tekst (**max 4000 znakova**), do **16 referentnih slika** (https url), opcioni `note` i `summary`. Vraća `open_path`. Prompt koji još čeka u toj sesiji se **zamenjuje** (`replaced_pending_prompt`). To je tačno odluka iz vaulta 2026-10-27 („Senkine izmene idu u aktivnu Copilot sesiju foldera kao serverski red"). |
| **Lokalni fajl → url** | `src/copilot-tools.ts` `put_file` + Stvorio `upload_asset` (init → PUT → complete) | Slika sa diska postane https url koji `create_stvorio_prompt` prima kao referencu. |
| **Stranica koju Senka objavi** | `src/pages.ts`, `web/pages-ui.js` | `publish_page` (html, isti `id` = nova verzija, `v1.html … vN.html` se čuvaju), `page_data get/set/merge` nad `state/pages/<id>/data.json` (**256 KB**, brojač `rev`). U stranici `window.senkaPage.get/set/merge/onChange` (poll na **5 s**). Stranica je u sandbox-u: ne vidi Senku, ne vidi token, sme samo da menja svoje deljene podatke. Vlasnik je otvara iz bočnog panela bez tokena. |
| **Dugme u četu** | `web/app.js:877`, `src/agent-loop.ts:295` | `<!-- senka:action {"label","send"} -->` u odgovoru = dugme koje pošalje rečenicu kao vlasnikovu poruku. Najviše tri po odgovoru. |
| **Znanje o promptovanju** | `kit/room/stvorio-core`, `stvorio-video`, `stvorio-image` … (`src/copilot-room.ts`) | Kako se piše prompt za svaki generator i model, pravila citiranja tagova („izmišljen `#imageN` može da obori prompt"), SeeDance shot-lista, Omni `#refN` po trenutku. |

Zaključak: **transport u oba smera postoji.** Nedostaje samo sredina — mesto gde se prompt
vidi sa pilovima, označava i vraća Senki na obradu — i to mesto je obična objavljena
stranica sa deljenim podacima.

---

## 1. Tok — pet koraka, jedna stranica

```
(1) „napravi prompt za …"        Senka piše prompt po room skillu generatora,
      + fajlovi / url-ovi          lokalne slike → upload_asset + put_file → url
            │
            ▼
(2) stranica /p/prompt-<slug>    prompt + pilovi (tag → sličica → uloga → pozicija u tekstu),
                                 upozorenja (tag bez reference, referenca bez citata, limit)
            │
            ▼
(3) označavanje na stranici      selekcija → „Označi" → komentar → čuva se u page data
                                 (preživi reload, vidi se i u drugoj sesiji / na telefonu)
            │
            ▼
(4) „obradi označeno" (+ uputstvo)   Senka čita označeno, prepisuje SAMO te delove,
                                     nova verzija prompta, stranica pokaže staro/novo
            │  (petlja 3 ↔ 4 dok vlasnik ne kaže OK)
            ▼
(5) „OK, apdejtuj"               create_stvorio_prompt(folder, generator, tekst, reference)
                                 → Stvorio primeni kad se generator otvori; stranica beleži
                                   koja verzija je otišla, kada i gde (open_path)
```

Koraci 1, 4 i 5 su rečenice u Senkinom četu (ili dugmad koja Senka ponudi na kraju odgovora:
„Obradi označeno", „OK, pošalji na Stvorio"). Korak 3 je jedino što se dešava na stranici.

---

## 2. Šta se gradi, a šta ne

**Gradi se (minimum, tri stvari):**

1. **Jedan HTML šablon stranice** — `kit/pages/prompt-editor.html` (jedan fajl, sav CSS i JS
   unutra po `docs/page-design.md`). Senka ga objavljuje kao `publish_page` sa `id`
   `prompt-<slug>`, a sav sadržaj (prompt, reference, verzije, označeno) ide kroz page data,
   ne kroz HTML. Tako svaki prompt izgleda isto i kod za označavanje se piše i testira jednom.
2. **Jedan skill** `prompt-editor` (procedura za Senkinu sesiju): kako se pravi prompt, kako
   se puni page data, kako se čita označeno i prepisuje, kako se objavljuje na Stvorio. Bez
   izmene daemona — sve što skill zove već postoji (`publish_page`, `page_data`, `put_file`,
   `mcp__stvorio__*`).
3. **Jedan mali test** za ponovno nalaženje označenog dela posle izmene teksta (re-anchor),
   jer je to jedina logika u kojoj greška tiho uništava vlasnikov rad.

**Ne gradi se (namerno):** nov transport ka Stvoriju · nov tip zapisa u Senkinom state-u ·
izmena Stvorio koda · nov panel u Senkinom UI-ju · kucanje teksta direktno na stranici
(otvoreno pitanje 1) · online kopija stranice (otvoreno pitanje 2).

---

## 3. Format podataka — page data je jedini zapis nacrta

Sve živi u `state/pages/prompt-<slug>/data.json`, kroz postojeći `page_data`. Jedan JSON:

```jsonc
{
  "draft": {
    "generator": "video",                       // image | video (ono što create_stvorio_prompt prima)
    "projectId": "<Stvorio folder id>",         // iz list_projects / list_copilot_sessions
    "folderTitle": "Kampanja X / Teaser",
    "model": "seedance-2.5",                    // informativno: po njemu se bira room skill
    "limit": 900                                // limit generatora za upozorenje na stranici (vidi 6.)
  },
  "versions": [                                 // SAMO dopisivanje, nikad prepisivanje
    { "n": 1, "text": "...", "at": "2026-11-07T14:10:00Z", "note": "prvi nacrt" },
    { "n": 2, "text": "...", "at": "...", "note": "obrađeno: h-3f9a, h-77c1" }
  ],
  "current": 2,
  "refs": [                                     // pilovi: tag → slika → uloga
    { "tag": "#startFrame", "url": "https://…", "thumb": "https://…?tr=w-240", "role": "prvi kadar", "from": "upload" },
    { "tag": "@Maya",       "url": "https://…", "thumb": "…", "role": "element (identitet)", "from": "element" },
    { "tag": "#ref1",       "url": "https://…", "thumb": "…", "role": "kompozicija", "from": "url" }
  ],
  "highlights": [ /* vidi ispod — piše ih STRANICA */ ],
  "resolved": { "h-3f9a": { "version": 2, "what": "ubrzan dolly, rez na 3 s" } },   // piše SENKA
  "note": "",                                   // slobodno uputstvo koje vlasnik ukuca na stranici (STRANICA)
  "published": [                                // piše SENKA posle create_stvorio_prompt
    { "version": 2, "at": "...", "projectId": "...", "generator": "video", "openPath": "/…", "replacedPending": false }
  ]
}
```

**Pravilo vlasništva po ključu (sprečava trku između stranice i Senke):** stranica piše
samo `highlights` i `note` (`senkaPage.set`), Senka piše sve ostalo (`page_data merge`).
`page_data` je plitak merge po ključu, pa niko ne gazi tuđ ključ. **Pri objavi nove verzije
HTML-a (`publish_page` sa istim `id`) `data` se NE šalje** — taj parametar zamenjuje ceo
objekat i obrisao bi označeno.

### Jedan highlight

```jsonc
{
  "id": "h-3f9a",                 // kratak slučajan id
  "version": 2,                   // verzija prompta na kojoj je označeno
  "start": 143, "end": 175,       // pozicija u versions[2].text (UTF-16 offseti, tekst NFC, \n)
  "quote": "slow dolly in toward the window",     // tačan označeni tekst
  "prefix": "the camera starts wide, ",            // do 32 znaka pre
  "suffix": ", then the light",                     // do 32 znaka posle
  "comment": "presporo, hoću brži rez",            // vlasnikov komentar (može prazan)
  "kind": "problem",              // problem | keep (ovo ne diraj) | question
  "status": "open",               // open | done | dropped  (done upisuje Senka kroz `resolved`)
  "at": "2026-11-07T14:12:00Z"
}
```

Ovo je oblik W3C Web Annotation selektora (TextQuoteSelector + TextPositionSelector):
**pozicija je samo prečica, citat sa okolinom je sidro.** Posle svake izmene teksta stranica
i Senka nalaze highlight ovim redom: (1) `prefix+quote+suffix` tačno → (2) samo `quote`,
jedinstven u tekstu → (3) `start/end` ako tekst na tom mestu i dalje jednak `quote` →
(4) **izgubljen**: prikazuje se ispod teksta kao „ne nalazi se više u verziji N", nikad se
tiho ne briše. Označavanje preko pila: pil je u tekstu i dalje tag (`@Maya`), pa je citat
stabilan i kad se sličica promeni.

**Verzije:** `versions[]` se samo dopisuje. 256 KB staje ~50 verzija prompta od 4000
znakova; skill drži poslednjih 30, starije sažima u jedan red (`{"n":1,"folded":true,"note":…}`)
i to kaže na stranici. Istorija HTML-a (`vN.html`) ostaje u `pages.ts` kao i do sad.

### Izvor istine

- **Nacrt i označeno:** page data u Senki, na ovom računaru. Stvorio ih ne vidi.
- **Objavljeno:** `published[]` na stranici kaže šta je otišlo; na Stvoriju trag je poruka u
  Copilot četu foldera (postojeće ponašanje `create_stvorio_prompt`, odluka 2026-10-27).
- Prompt koji vlasnik posle toga izmeni **u Stvoriju** ne vraća se sam na stranicu (faza 4,
  ako zatreba): stranica je istina do objave, Stvorio posle.

---

## 4. Faze — prva iteracija je 0 + 1 + 2 + 3

### Faza 0 — provera pretpostavki uživo (pre ijedne linije)

- Jedan poziv `create_stvorio_prompt` u probni folder sa kratkim tekstom i jednom
  referencom; otvoriti generator na Stvoriju i **videti polja popunjena** (ne verovati opisu
  alata). Zabeležiti: da li stranica generatora seče tekst na 900 (limit `set_prompt`) ili
  prima 4000 (limit alata) — to odlučuje `draft.limit` i upozorenje na stranici.
- Proveriti da `page_data set` iz stranice otvorene u desktop Senki (iframe, sandbox) prolazi
  i vraća nov `rev` — pages testovi to tvrde, ali uživo se meri jednom.
- Vlasnik dobija: potvrdu da put kompjuter → Stvorio radi od kraja do kraja, pre građenja.

### Faza 1 — prompt + stranica + označavanje (minimum koji se već koristi)

- Skill `prompt-editor`, deo „napravi": Senka iz zahteva izvuče generator, folder (pita
  samo ako ne može da ga nađe u `list_projects`), reference (lokalne slike kroz
  `upload_asset` + `put_file`), napiše prompt po `stvorio-<generator>` room skillu sa
  tagovima iz istog rečnika, objavi stranicu (šablon + page data) i odgovori linkom i
  dugmadima „Obradi označeno" / „OK, pošalji na Stvorio".
- Šablon stranice prikazuje: naslov i folder; **prompt sa pilovima** umesto golih tagova
  (sličica + tag + uloga, klik na pil skroluje na referencu); **traku referenci** sa
  pozicijama u tekstu („#ref1 — rečenica 2 i 5"); upozorenja: tag u tekstu bez reference,
  referenca bez citata, broj znakova preko `limit`; birač verzija; brojač znakova.
- Označavanje: selekcija teksta → dugme „Označi" → komentar + vrsta → upis u `highlights`.
  Lista označenog ispod teksta sa komentarom, statusom i dugmetom „Ukloni". Polje „Napomena
  za Senku" → `note`. Re-render iz `onChange` se **ne dešava dok postoji selekcija** (poll
  od 5 s bi inače poništio ono što vlasnik upravo označava).
- Test: re-anchor funkcija (slučajevi: tekst pomeren ispred, citat promenjen, dva ista
  citata, izgubljen).
- Vlasnik dobija: prompt koji vidi ceo, sa slikama na mestu gde su u tekstu, i označeno koje
  ostaje i posle zatvaranja stranice.

### Faza 2 — „obradi označeno"

- Skill, deo „obradi": Senka `page_data get` → re-anchor svih `open` highlight-a na
  `current` → prepiše **samo** označene delove po komentarima i `note` (sa `keep` se ne
  dira; ostatak teksta ostaje doslovno isti, osim kad vlasnik u komandi traži šire) →
  dopiše novu verziju → `publish_page` iste stranice (bez `data`) → `page_data merge`
  `{versions, current, resolved}` → odgovor: po highlight-u jedan red „bilo → sad".
- Stranica na novoj verziji prikazuje po highlight-u staro i novo (iz `resolved`), status
  `done`, i nudi dalje označavanje. Petlja 3 ↔ 4 nema ograničenje broja krugova.
- Vlasnik dobija: izmene tačno tamo gde je pokazao, bez prepisivanja celog prompta.

### Faza 3 — „OK, apdejtuj" → Stvorio

- Skill, deo „objavi": provera da nema `open` highlight-a vrste `problem` (ako ima — kaže ih
  i pita da li ipak šalje) → `create_stvorio_prompt(project_id, generator, prompt =
  versions[current].text, reference_images = refs[].url redom tagova, note, summary)` →
  upis u `published[]` → stranica pokaže „Objavljeno v3 u <folder> (<vreme>)" i link
  `open_path` → odgovor vlasniku: šta je otišlo i da se primeni kad otvori generator.
- Ako je alat vratio `replaced_pending_prompt`, to se kaže u odgovoru i upiše u `published[]`
  (`replacedPending: true`); ništa nije izgubljeno jer Stvorio čet čuva obe poruke.
- Vlasnik dobija: prompt na Stvoriju spreman, bez kopiranja.

### Faza 4 — kasnije, samo ako zatreba

- kucanje teksta direktno na stranici (nova verzija označena kao „vlasnikova");
- audio / 3D / storyboard — `create_stvorio_prompt` danas prima samo `image` i `video`, pa
  bi ovo tražilo izmenu na Stvorio strani;
- povratak izmena iz Stvorija na stranicu (prompt koji je vlasnik dalje menjao u generatoru);
- isti tok za člana tima (danas alat piše samo u VLASNIKOVE sesije).

---

## 5. Rizici i kako ih plan pokriva

| Rizik | Pokriće |
|---|---|
| Highlight „pobegne" kad se tekst pomeri | citat + okolina kao sidro, offset samo prečica; izgubljen se prikazuje, ne briše (§3) |
| Stranica i Senka pregaze jedna drugu | jedan vlasnik po ključu; `publish_page` bez `data` (§3) |
| Istorija prompta se prepiše | `versions[]` samo dopisivanje; `published[]` beleži šta je otišlo (§3) |
| Objava zameni prompt koji već čeka na Stvoriju | alat to javi (`replaced_pending_prompt`); upisuje se i kaže (faza 3; pitanje 3) |
| Tekst duži nego što generator prima | limit se meri u fazi 0, stranica upozorava pre objave |
| Izmišljen tag (`#image3` bez slike) obori prompt na Stvoriju | stranica upozorava „tag bez reference"; skill citira samo tagove iz `refs` |
| Poll od 5 s poništi selekciju | re-render se preskače dok traje selekcija (faza 1) |
| Dve kartice istovremeno (telefon + desktop) | poslednji upis `highlights` pobeđuje; prihvaćeno za prvu iteraciju, rečeno ovde |
| Plan preraste u kod pre odluke | ovaj dokument je jedini artefakt; kod tek posle odgovora na pitanja ispod |

---

## 6. Otvorena pitanja za vlasnika

1. **Ko menja tekst na stranici?** (a) samo Senka — ti označavaš i komentarišeš, Senka
   prepisuje (manje posla, prva iteracija); (b) i ti kucaš direktno u tekst, pa Senka radi
   nad tvojom verzijom (faza 4, više posla i još jedan izvor verzija). *Predlog: (a).*
2. **Gde stranica živi?** (a) samo lokalno u Senki (`/p/…`, radi i na telefonu kroz Senkin
   panel dok Senka radi); (b) i online kopija — ali ona je read-only, označavanje tamo ne
   radi. *Predlog: (a).*
3. **Kad na Stvoriju već čeka neprimenjen prompt u tom folderu**, objava ga zamenjuje:
   (a) zameni i kaži; (b) prvo pitaj. *Predlog: (a) — Stvorio čet čuva obe poruke.*
4. **Koji generator prvi?** (a) video; (b) slika; (c) oba odjednom. *Predlog: (a) video,
   slika u istom skillu odmah posle jer alat već prima oba.*

---

## 7a. Izmereno pri izvođenju (2026-11-07, vlasnikovi odgovori: Senka menja tekst · samo lokalno · zameni i kaži · oba generatora)

- **Stvorio drži JEDAN prompt koji čeka po folderu**, ne po generatoru: u svež folder su poslati prompt za sliku pa za video
  (paralelno, pa i redom) — sva tri poziva su završila u istoj sesiji foldera (ostala označena kao `image`), svaki sledeći
  je zamenio prethodni (`replaced_pending_prompt: true`). Zato „oba odjednom" = jedan nacrt za oba generatora na stranici,
  a objava ide **jedan generator po komandi** (video prvi, pa dugme „Pošalji i za sliku" kad video stranica povuče svoj);
  prompt koji čeka se uvek imenuje u odgovoru. Stvorio strana (sesija po folderu bez obzira na generator) je u TODO listi.
- `set_prompt` više nema limit 900 (`1d08a66` na development); jedini limit je `maxPromptLength` modela, a
  `create_stvorio_prompt` prima 4000 — `draft.limit` podrazumevano 4000.
- Izmena iz Copilot moda ulazi u isti zapis **iz mosta, ne čitanjem unazad**: `applied[].detail` u Copilot sesiji je
  skraćen („…"), pa se pun tekst ne može pouzdano pročitati kroz MCP; daemon (`observe` hook mosta → `src/prompt-page.ts`)
  dopisuje verziju `from: generator` (prompt kakav je bio u generatoru kad je vlasnik pitao Copilota) i `from: copilot`
  (prompt koji je Senkin odgovor postavio) na stranicu `prompt-<folder id>` kad ona postoji.
- Zalepljena slika u Senkin čet stiže modelu i kao putanja fajla (`[attached file(s): <putanja> (<mime>)]`), pa skill može
  da je pošalje na Stvorio (`upload_asset init` → `put_file`/`curl -T` → `complete`) i stavi u referentno polje.
- `publish_page` prima `html_file` (šablon iz fajla), pa 27 KB stranice ne putuje kroz poziv alata.

## 7. Šta je pregledano da bi plan stajao

- `src/copilot-bridge.ts` (1831 linija): `COPILOT_ACTIONS` (`set_prompt` max 900), `CopilotTurn`,
  `planCopilotSession` / `copilotSessionKey` (`folder:<id>`), `referenceMedia` i rečnik tagova
- `src/copilot-tools.ts`: `COPILOT_BUILTINS`, `put_file` i opis toka `upload_asset` → `put_file` → prompt-handoff
- `src/copilot-room.ts` i `kit/room/stvorio-core`, `stvorio-video` (pravila citiranja tagova)
- `src/pages.ts` (1317 linija): `PAGE_HEADERS` (sandbox), `DATA_MAX_BYTES`, `POLL_MS`, `change()`
  (plitak merge), verzije `vN.html`; `docs/page-design.md`
- `web/app.js:877` i `src/agent-loop.ts:295`: `senka:action` dugmad
- `config/copilot-bridge.json` (PROD bridge, `mcpServer: "stvorio"`)
- Stvorio MCP alat `create_stvorio_prompt` (opis alata u sesiji: generator image|video, prompt
  ≤ 4000, 16 referenci, primeni jednom, `replaced_pending_prompt`, `open_path`)
- Vault odluke: 2026-10-27 „Senkine izmene idu u aktivnu Copilot sesiju foldera kao serverski
  red", 2026-10-27 „Senkina izmena Stvorio stranice uvek ide uz poruku u četu označenu kao
  Senkina", 2026-10-18 „Copilot prilozi nose tagove ugrađenog Copilota"
