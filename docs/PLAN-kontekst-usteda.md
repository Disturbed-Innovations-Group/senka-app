# Plan: manje tokena po poruci, bez gubitka kvaliteta

Cilj: Senka šalje modelu manje teksta i mnogo ređe iznova upisuje isti kontekst u keš
(prompt cache: čitanje iz keša je oko 0,1 cene ulaza, upis oko 1,25). Izveštaj sa svim
merenjima pre plana: Senka stranica „Kontekst i tokeni" (2026-12-22).

## Stanje primene

| Faza | Stanje |
|---|---|
| 0 — merenje | **urađeno 2026-12-22** za Claude: polazno stanje po pozivu na pravom Claude CLI (`scripts/context-cache-probe.ts`) i stabilnost početka prompta iz 605 parova uzastopnih poruka. Tokeni za Kimi, Gemini i većinu GPT poteza se i dalje ne beleže: TODO -688 (i -417). |
| 1 — keš između poruka | **urađeno 2026-12-22** (ovaj commit), izmereno pre i posle, niže. |
| 2 — skraćena kopija pravila | **urađeno 2026-12-22**: `config/senka-rules.md` (14.932 bajta prema 52.387; 173 reda tela prepisana doslovno iz vlasnikovog fajla, ništa prepravljeno; izvan javne kopije). Senka je čita kad je čitljiva i nije prazna; kad je vlasnikov fajl noviji javlja „RULES COPY OLDER"; kad kopije nema, čita ceo vlasnikov fajl. Cilj od oko 15 KB dostignut izbacivanjem celih redova (loop, silent-failure-hunter, SESSION.md, detalji mq.ps1 i priče o incidentima). |
| 3 — znanje po potrebi | **urađeno 2026-12-22**: Obsidian pregled do 4.096 bajtova, opis umesto celog teksta veštine, izgradnja mape koda tek na zahtev. U istoj probnoj poruci Obsidian blok je pao sa 17.487 na 2.703 bajtova. |
| 4 — alati po grupama | **urađeno 2026-12-22**: MCP alati se biraju po prvoj poruci sesije i alatima koje je sesija već koristila, pa je spisak isti od poruke do poruke; ostale grupe su jedan red u opisu alata `find_tools`, a `call_tool` pokreće izabrani alat kroz iste provere (niže). |
| 5 — kraći izlazi alata | **urađeno 2026-12-22**: rezultat alata ide modelu najviše 20.000 znakova (prvih i poslednjih 10.000, sa napomenom koliko je izbačeno); ceo izlaz ostaje u zapisu sesije i čita se alatom `history`. `read` je izuzet jer sam deli fajl na prozore. |
| 6 — sesijska beleška i svež start | **urađeno 2026-12-22**: kad jedan korak pređe 600.000 ulaznih tokena, sledeći korak sažima razgovor u internu belešku (sve osim najnovijih razmena), pušta živi proces i kreće svež iz beleške (niže). |

## Odluke vlasnika (2026-12-22, zaključene)

1. **Pravila:** posebna skraćena kopija opštih pravila samo za Senku. Vlasnikov
   `~/.claude/CLAUDE.md` se ne menja i dalje važi za Claude Code. Primenjuje se u Fazi 2:
   kopija je nov, poseban fajl; kad je vlasnikov fajl noviji od kopije, to se kaže na
   panelu; kad kopije nema ili je nečitljiva, Senka čita ceo vlasnikov fajl kao danas.
2. **Redosled:** prvo Faze 0 i 1, pa ostale redom.
3. **Sesijska beleška:** vodi se samo interno (Faza 6). Ne prikazuje se u panelu, na
   stranici sesije ni u odgovoru vlasniku.
4. **Svež start radnika:** tek kad kontekst jednog koraka pređe **600 hiljada tokena**
   (Faza 6). Prag se ne spušta niže bez nove odluke vlasnika.

## Faza 0 — polazno merenje (pre bilo kakve izmene)

### Po pozivu, pravi Claude CLI (`claude-sonnet-5-5`, effort low)

`SENKA_REAL_CLI=1 node --experimental-strip-types scripts/context-cache-probe.ts`: dve
uzastopne poruke iste sesije kroz pravi put (`cliProvider` → živi CLI proces), sa pravim
kontekstom ovog foldera (vlasnikova pravila, CLAUDE.md repoa, Obsidian mapa, memorije,
veštine, dodaci petlje). Jedinica: tokeni koje je prijavio Anthropic za poziv.

| Slučaj (druga poruka) | Ulaz | Iz keša | Upis u keš |
|---|---:|---:|---:|
| isti kontekst kao prva poruka (kontrola) | 57.377 | 56.475 | 900 |
| promenjen samo deo biran po poruci | 57.321 | 7.417 | 49.902 |
| promenjen i alat `skill` (kao u pravom potezu) | 57.325 | **0** | **57.323** |

Zaključak: početak prompta za Claude je (1) ceo sistem u jednom bloku, pa svaka promena
memorija, mape koda ili veština po poruci ponovo upisuje sve; (2) spisak alata ide pre
sistema, a opis alata `skill` se menjao sa rečima svake poruke, pa nova poruka nije
čitala iz keša ništa.

### Iz pravih zapisa sesija (200 najnovijih, 605 parova uzastopnih poruka)

- Ceo sistemski deo isti između dve poruke: 53 od 605 (9%).
- Stalni deo bez Obsidian mape isti: 510 od 605 (84%).
- Obsidian mapa se promenila između dve poruke: 275 od 605 (45%) — svaki `journal` bilo
  koje sesije projekta je prepisuje.
- Broj ponuđenih alata se promenio: 258 od 605 (43%); bajtovi alata: 559 od 605 (92%).

## Faza 1 — šta je urađeno

1. `src/cli-provider.ts` `liveStep`: sistem fajl Claude procesa je uvek samo stalni deo;
   deo biran po poruci ide uz poruku (isti put koji su do sada imali samo rezervni procesi
   Copilot chata). Važi i za hub (sistem ide u fajl, poruka kroz stdin).
2. `src/agent-loop.ts`: folder sesije, identitet radnika, oblik odgovora i jezik idu ISPRED
   granice keša (`beforeBoundary`, `src/cache-boundary.ts`): isti su cele sesije, pa se
   keširaju sa pravilima i ostaju u sistemskim uputstvima. Smer supervizora i budžet
   koraka ostaju iza granice.
3. `src/knowledge.ts`: Obsidian beleške projekta su iza granice keša.
4. `src/agent-loop.ts` `skillCatalogueWords`: spisak veština u alatu `skill` se bira po
   prvoj poruci sesije (bez bloka o grani), ne po svakoj poruci.

### Posle izmene, isto merenje

| Slučaj (druga poruka) | Iz keša pre → posle | Upis pre → posle |
|---|---:|---:|
| promenjen i alat `skill` (pravi potez) | 0 → **41.665** | 57.323 → **15.648** |
| promenjen samo deo biran po poruci | 7.417 → 41.659 | 49.902 → 15.650 |
| isti kontekst (kontrola) | 56.475 → 41.661 | 900 → 15.798 |

Po API cenama kao meri (čitanje 0,1, upis 1,25) druga poruka u pravom slučaju košta oko
23,7 hiljada umesto 71,7 hiljada „punih" tokena: oko 67% manje. Kontrolni slučaj je
skuplji nego pre (deo biran po poruci sada ide uz poruku i uvek se upisuje), ali se u
pravim zapisima dešava u 9% parova, i tada se ranije alati skoro uvek ipak razlikovali.

### Šta ostaje posle Faze 1

- **MCP alati po poruci (Faza 4):** izbor MCP alata po rečima poruke menja spisak alata
  u do 43% parova poruka; spisak ide pre sistema, pa tada keš ne pogađa ništa.
- **Deo biran po poruci se uvek upisuje:** sada oko 31 KB (Obsidian mapa 17 KB, memorije,
  mapa koda, veštine). Faza 3 ga smanjuje.
- **Retko:** kad context worker zakasni, upozorenje sa brojem sekundi ide na početak
  sistema (`context-service.ts withEarlierContext`) i taj potez ne pogađa keš.
- **Rezervni procesi Copilot chata:** stalni deo sada sadrži folder sesije, pa rezervni
  proces služi samo svoju sesiju (ranije je mogao i drugu sesiju iste sobe).

### Provera u produkciji (posle ship it)

`state/scorecard.jsonl`, laki Claude potezi: medijana `cacheWriteTokens` je pre Faze 1
bila 103.363 (397 poteza, 22.11–22.12.2026). Posle 7 dana rada očekuje se primetno niža;
uporediti istom skriptom, po modelu i klasi.

## Faza 3 — dohvatanje znanja

- Obsidian pregled šalje trenutno stanje, otvorene stavke i naslove relevantnih odluka
  i incidenata. Model preko `recall` traži jedan naslov, pretražuje naslove ili ih sve izlista (`?`). Beleške se
  otvaraju pojedinačno, a za duge beleške se kaže gde je odgovor skraćen.
- Za kod se mapa traži kroz `recall` (vrsta `repo-map`) i gradi u postojećem procesu za
  pripremu konteksta. Katalozi memorija i veština čitaju samo zaglavlja. Cela procedura
  stiže na poziv `skill` ili `recall`.
- Proba s postojećim Senkinim Obsidian projektom i porukom „kontekst tokeni” meri
  17.487 → 2.703 bajtova za Obsidian pregled. Ovo je merenje veličine teksta.
  Potrošnja tokena u živom radu meri se posle objave.

## Faza 4 — alati po grupama

- `src/agent-loop.ts`: reči za izbor MCP alata su prva poruka sesije (`skillCatalogueWords`),
  ne svaka poruka; alati koje je sesija koristila ostaju na spisku redom prvog korišćenja.
- `src/toolset.ts`: kad deo alata ostane van spiska, model dobija `find_tools` (u opisu
  jedan red grupa, npr. „db (2), rea (170)") i `call_tool`, koji se izvršava kao alat koji
  imenuje, pa ga čeka ista provera ovlašćenja. Copilot potez i laki modovi ih ne dobijaju.
  Spisak se ne menja usred poteza jer živi proces dobija alate jednom po potezu.
- Test (`src/toolset.test.ts`): druga poruka sa sasvim drugim rečima dobija isti spisak, a
  `call_tool` pokreće alat koji nije na spisku. Promašaj keša zbog alata u živom radu meri
  se posle objave (`toolBytes`/`toolCount` u zapisima, isti način kao 605 parova gore).

## Faza 5 — kraći izlazi alata

- `src/toolset.ts` `forModel`: rezultat duži od 20.000 znakova ide modelu kao početak i
  kraj (po 10.000) sa napomenom u sredini. Primenjuje se u tekućem potezu
  (`src/agent-loop.ts`, poruka alata) i kad se istorija sesije ponovo čita za sledeću
  poruku (`src/state.ts`). Zapis sesije (događaj `result`, polje `full`) ostaje ceo.
- Ranije je granica bila 60.000 znakova (`src/tools.ts` `clip`), i ona i dalje važi za sam
  alat; model sada od toga vidi najviše trećinu.
- Test (`src/toolset.test.ts`): početak i kraj ostaju, napomena kaže koliko je izbačeno,
  `read` i kratki rezultati ostaju netaknuti.

## Faza 6 — sesijska beleška i svež start

- Beleška je postojeći mehanički sažetak (`src/compact.ts`): prva poruka, dodirnuti fajlovi,
  pokrenute komande, poruke vlasnika i poslednji zaključak. Ide samo modelu; panel vidi
  jedan red traga („a step passed 600000 tokens: folded N earlier messages into a note and
  started the worker fresh"), ne sadržaj beleške.
- `src/agent-loop.ts` `FRESH_START_TOKENS = 600_000` (odluka vlasnika): kad korak prijavi više
  ulaznih tokena, sledeći korak sažima sa budžetom 0 i poziva `releaseParked`, pa svaki živi
  radnik (Claude, Codex, Kimi, DeepSeek, Gemini) kreće nov proces iz beleške.
- Nova poruka u dugoj sesiji već dobija istu belešku umesto starog razgovora kad zapis pređe
  budžet istorije (`src/daemon.ts`, `compact` pri početku poteza, 400 KB); to nije menjano.
- Test (`src/agent-loop.test.ts`): iznad praga drugi korak dobija manje poruka i trag, na samom
  pragu ništa se ne sažima.
- Granica: brojka je ulaz koraka kako ga prijavi radnik; korak živog procesa sa više poruka
  modela unutra sabira ih, pa prag može da se dostigne malo ranije nego po veličini konteksta.

## Faze 2–6 (opis; rade se tek po redu)

- **Faza 2 — skraćena kopija pravila:** nov fajl samo za Senku (oko 15 KB umesto 51 KB):
  pravila koja važe u svakom repou; izostaju delovi za Claude Code (kompas, imenovanje
  sesija, okidači skillova), Netlify/HyperMe idu u repo gde važe. Vlasnikov fajl netaknut
  (heš pre i posle). Upozorenje kad je vlasnikov fajl noviji od kopije.
- **Faza 3 — znanje po potrebi:** Obsidian 17 → oko 4 KB (stanje, otvoreno, odluke po
  rečima), mapa koda na zahtev, veštine prvo kao opis.
- **Faza 4 — alati po grupama:** spisak alata odlučen na početku sesije ili poruke i
  stabilan od poruke do poruke; jednoredni spisak grupa i način da se grupa otključa.
- **Faza 5 — kraći izlazi alata:** 60.000 → 15–20.000 znakova (početak i kraj), ceo izlaz
  ostaje u zapisu sesije (`history`).
- **Faza 6 — sesijska beleška i svež start:** beleška samo interna; nova poruka u dugoj
  sesiji dobija belešku umesto starog razgovora; živi proces se zatvara i pokreće iz
  beleške tek kad korak pređe 600 hiljada tokena.
