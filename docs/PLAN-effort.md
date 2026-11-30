# Effort u Senki: cena, potrošnja, kvalitet i plan

Provereno: **13.10.2026**. Kod je napisan istog dana, redosledom iz plana: prve dve nedelje posle popravke merenja Senka radi kao pre plana i samo meri (vidi „Stanje primene“ odmah ispod).

## Stanje primene (13.10.2026)

| Faza | Stanje | Gde u kodu |
|---|---|---|
| **0 — merenje** | **urađeno.** Uzrok potvrđen: korak živog procesa koji završi pozivima alata nije nosio `usage`, a posle `done` proces se gasio pre `result`. Izmereno na pravom CLI-ju: `assistant` događaj nosi zastareo izlaz (6), tačan je tek `message_delta` (145 = `result` 145). Živi proces sada radi sa `--include-partial-messages` i broji tokene svake poruke iz `message_delta`. U scorecard se upisuju `effort`, `cacheWriteTokens`, `thinkingTokens`, `abArm` i `effortStage` (`cachedTokens` je već postojao). **Osnovno merenje: 14 dana** od prvog poteza koji ruta ovaj kod (početak se upisuje u `state/effort-baseline.json` i preživljava restart). Za to vreme ruta je ista kao pre plana (`BASELINE_PLAN`: light Sonnet low, standard Sonnet medium, hard Opus high, frontier Fable **max**), bez K2+, bez plan-mode light i bez A/B grane; razlog rute kaže „effort baseline: day N of 14“. | `src/cli-live.ts` (`messageDeltaUsage`, `take`, `handOver`), `src/cli-provider.ts`, `src/agent-loop.ts`, `src/scorecard.ts`, `src/daemon.ts` (`effortStageNow`), `src/classify.ts` (`BASELINE_PLAN`, `effortStage`) |
| **1 — klase** | **u kodu, uključuje se samo posle osnovnog merenja (15. dan).** `xhigh` postoji za Claude i Codex. Frontier sada radi Fable **xhigh**, a `max` dobija tek posle neuspeha na frontier-u. **K2+**: zahtev koji je hard samo zato što traži plan, dizajn ili pristup, bez reči rizika, debug-a i obima, i kraći od 600 znakova, ostaje klasa `hard` (Laya, sudije i supervizor rade kao pre), ali radi na Sonnet **high**. Dva neuspeha na K2+ vode na Opus high, ne na Fable. Plan mode bez znakova težine je K1 (light). | `src/classify.ts` (`PLAN`, `planShaped`, `rungFor`, `routeAfterFailures`), `src/providers.ts` (`Effort`, `effortFields`) |
| **2 — isti effort kroz sesiju** | **nije rađeno, po samom planu.** Faza 2 je uslovna: zaključavanje se uvodi tek ako merenje pokaže gubitak keša. Merenje sada postoji (`effort` + `cachedTokens` + `cacheWriteTokens` po potezu). A/B grana je po sesiji, pa se effort unutar iste klase u sesiji ne menja. | — |
| **3 — A/B** | **u kodu, uključuje se samo posle osnovnog merenja (15. dan), zajedno sa Fazom 1.** Grana se bira po sesiji (hash id-ja sesije), nije zapisana nigde drugde i preživljava restart. Grane: plan `sonnet-high` / `opus-medium`; hard `opus-high` / `opus-medium`; frontier `fable-xhigh` / `fable-max` / `opus-xhigh`. Isključuje se sa `SENKA_EFFORT_AB=0` (tada svaka klasa uzima prvu granu). `SENKA_EFFORT_STAGE=baseline` ili `plan` ručno zadaje fazu bez obzira na kalendar. Tabela po grani je u `/api/scorecard` → `arms`: broj sesija, `done`, proof na prvom pokretanju po sesiji (sesija koja je pala pa popravljena broji se kao pad; popravka ostaje u fix rundama i tokenima), fix runde, FIX presude, medijana i p90 tokena po sesiji. | `src/classify.ts` (`AB_ARMS`, `abArm`), `src/scorecard.ts` (`armScores`) |

**Tumačenja koja sam morao da donesem:**
- **K1, „ispod 200 znakova“:** tabela kaže „Danas: isto“, a današnje pravilo je *ispod 200 znakova **i** LIGHT obrazac*. Zadržao sam to pravilo. Da kratkoća sama spušta na light, većina standard zahteva bi pala na low, a to plan ne traži. Plan mode je dodat jer ga plan izričito imenuje.
- **Osnovno merenje pre Faze 1 i A/B:** prva verzija (commit `490ca1c`) je A/B pustila odmah. To je bilo odstupanje od redosleda plana bez odobrenja vlasnika i vraćeno je: 14 dana posle popravke merenja nema drugih promena, pa se tek onda uključuju Faza 1 i A/B. Za K2+ poređenje „pre i posle“ ide prema hard potezima sa rečju „plan“ iz osnovnog merenja.
- **Pod-zadaci (`delegate`)** dobijaju K2+ rung po svom tekstu, ali nemaju A/B granu, jer se grana meri na glavnim potezima sesije.

## TL;DR

- **Effort ne menja cenu po tokenu.** Menja koliko izlaznih tokena model napravi, a u to ulaze razmišljanje, tekst i pozivi alata.
- U Senki najviše košta **ulaz** (kontekst). Na Sonnetu izlaz čini samo 4–5% cene poteza, pa spuštanje efforta tamo skoro ništa ne štedi. Na Opusu izlaz čini oko 23% cene, na Fableu oko 35%.
- Klasa **hard** (Opus 5.5 high) nosi oko **74%** troška. Tu ušteda ima smisla.
- Nezavisno merenje (Artificial Analysis, tabela 3) pokazuje da **Fable 5.1 na `xhigh` ima isti rezultat kao na `max` (53 = 53), uz 37% manje izlaznih tokena**. To je najjači pojedinačni nalaz.
- Predlog: **plan bez rizičnih reči** ide na Sonnet 5.5 high, **hard** se A/B testira sa Opus medium, a **frontier** prelazi sa Fable max na Fable xhigh. Okvirna ušteda je **10–15%** limita pretplate. Pre svega toga treba popraviti merenje tokena (TODO -339).

---

## 1. Kako Senka danas bira effort (iz koda)

Effort ne bira ni čovek ni model. Fiksno je vezan za klasu zadatka u tabeli `CLASS_PLAN` (`src/classify.ts`), a konkretan model dolazi iz `tiers` (`src/providers.ts`).

| Klasa | Claude model | Effort | GPT (Codex) |
|---|---|---|---|
| light | claude-sonnet-5-5 | low | standardni model, low |
| standard | claude-sonnet-5-5 | medium | medium |
| hard | claude-opus-5-5 | high | gpt-5.6-sol, high |
| frontier | claude-fable-5-1 | **max** | gpt-6-astra, xhigh |

- Tip `Effort` ima samo četiri vrednosti, `low | medium | high | max` (`src/providers.ts:276`). Zato Claude nikad ne dobija `xhigh`.
- Supervizor uvek radi na `high` (`src/supervisor.ts:48`).
- `classify()` bira klasu po ključnim rečima i dužini zahteva. Laya i sudije klasu mogu samo da podignu. Posle dva neuspeha zaredom klasa ide stepen više (`escalateAfterFailures`).

## 2. Cene, USD po milion tokena (zvanične stranice, 13.10.2026)

| Model (klasa u Senki) | Ulaz | Čitanje iz keša | Upis u keš (5 min) | Izlaz | Izvor i doslovan red |
|---|---|---|---|---|---|
| Claude Sonnet 5.5 (light, standard) | 2,00 | 0,10 | 2,50 | 10 | [1] `Claude Sonnet 5.5 \| $2 / MTok \| $2.50 / MTok \| $4 / MTok \| $0.10 / MTok \| $10 / MTok` |
| Claude Opus 5.5 (hard) | 4,00 | 0,20 | 5,00 | 20 | [1] `Claude Opus 5.5 \| $4 / MTok \| $5 / MTok \| $8 / MTok \| $0.20 / MTok \| $20 / MTok` |
| Claude Fable 5.1 (frontier) | 10,00 | 0,25 | 12,50 | 50 | [1] `Claude Fable 5.1 \| $10 / MTok \| $12.50 / MTok \| $20 / MTok \| $0.25 / MTok \| $50 / MTok` |
| Claude Opus 5 (stari hard) | 5,00 | 0,50 | 6,25 | 25 | [1] `Claude Opus 5 \| $5 / MTok \| $6.25 / MTok \| $10 / MTok \| $0.50 / MTok \| $25 / MTok` |
| gpt-5.6-terra (Codex standard) | 2,00 | 0,20 | 2,50 | 12 | [2] `"gpt-5.6-terra"],[0,2],[0,0.2],[0,2.5],[0,12]` |
| gpt-5.6-sol (Codex hard) | 4,00 | 0,40 | 5,00 | 20 | [2] `gpt-5.6-sol $4.00 $0.40 $5.00 $20.00`. ⚠ Ovo je **promotivna cena**: „GPT-5.6 Sol’s promotional pricing is available at least through November 21, 2026." |
| gpt-6-astra (Codex frontier) | 10,00 | 1,00 | 12,50 | 50 | [2] `gpt-6-astra $10.00 $1.00 $12.50 $50.00` (kratak kontekst; za dugi kontekst važi 20 / 2 / 25 / 75) |

**Tokeni razmišljanja nemaju posebnu cenu.** Naplaćuju se kao izlaz, i to ceo tok, ne samo sažetak koji se vidi. Iz [3]: „Tokens Claude uses while thinking (billed as output tokens)" i „Output tokens (billed): The full thinking tokens Claude generated internally".

**Za Senku:** Claude radi preko pretplate (`usd: 0` u scorecard-u), a Codex preko ChatGPT pretplate. Dolari su ovde samo jedinica za poređenje. Stvarno ograničenje su limiti pretplate (petočasovni i sedmodnevni), a tokeni troše upravo njih.

## 3. Effort → tokeni → kvalitet

### 3a. Nezavisno merenje: Artificial Analysis Intelligence Index v4.3.2 (stranice otvorene 13.10.2026)

Stranica za svaki model i effort: `https://artificialanalysis.ai/models/<slug>` [7]. Brojevi su doslovno preuzeti iz rečenica na stranici („scores N on the Artificial Analysis Intelligence Index", „generated N tokens", „costs $N per task").

| Model / effort | Skor (više je bolje) | Izlazni tokeni za ceo indeks | $ po zadatku | Slug |
|---|---|---|---|---|
| Sonnet 5.5 low | 36 | 23M | 0,35 | `claude-sonnet-5-5-low` |
| Sonnet 5.5 medium | 41 | 31M | 0,48 | `claude-sonnet-5-5-medium` |
| Sonnet 5.5 high | 47 | 52M | 0,88 | `claude-sonnet-5-5-high` |
| Sonnet 5.5 xhigh | 52 | 110M | 2,01 | `claude-sonnet-5-5-xhigh` |
| Sonnet 5.5 max | 56 | 420M | 5,46 | `claude-sonnet-5-5` |
| Opus 5.5 low | 42 | 20M | 0,55 | `claude-opus-5-5-low` |
| Opus 5.5 medium | 51 | 38M | 1,34 | `claude-opus-5-5-medium` |
| **Opus 5.5 high (današnji hard)** | **54** | **53M** | **1,82** | `claude-opus-5-5-high` |
| Opus 5.5 xhigh | 56 | 100M | 3,46 | `claude-opus-5-5-xhigh` |
| Opus 5.5 max | 58 | 260M | 5,98 | `claude-opus-5-5` |
| Fable 5.1 medium | 49 | 44M | 2,98 | `claude-fable-5-1-medium` |
| Fable 5.1 high | 51 | 62M | 3,91 | `claude-fable-5-1-high` |
| Fable 5.1 xhigh | 53 | 120M | 5,98 | `claude-fable-5-1-xhigh` |
| **Fable 5.1 max (današnji frontier)** | **53** | **190M** | **7,63** | `claude-fable-5-1` |
| GPT-5.6 Sol max | 47 | 90M | 1,99 | `gpt-5-6-sol` |
| GPT-6 Astra max | 53 | 60M | 3,26 | `gpt-6-astra` |

Šta iz ovoga sledi:
1. **Svaki stepen efforta naviše otprilike udvostruči izlazne tokene, a kvalitet raste sve sporije.** Opus high → xhigh daje +2 poena za 1,9× više tokena, a xhigh → max +2 poena za 2,6× više.
2. **Fable 5.1 max ne donosi ništa preko xhigh** (53 = 53), a troši 190M umesto 120M tokena (−37%) i 7,63 umesto 5,98 $ po zadatku (−22%).
3. **Opus 5.5 high → medium:** −3 poena, −28% izlaznih tokena, −26% $ po zadatku.
4. **Sonnet 5.5 high (47) je slabiji od Opus 5.5 medium (51)**, ali je jeftiniji (0,88 naspram 1,34 $).
5. ⚠ Na ovom indeksu **Opus 5.5 xhigh (56) i max (58) imaju bolji rezultat od Fable 5.1 max (53)**, a jeftiniji su. To protivreči pretpostavci da je Fable najjači model u Senki. Treba ga proveriti A/B testom (Faza 3), a ne prihvatiti napamet.

**Ograničenja ovog izvora:**
- To je jedan opšti indeks. **Sastav indeksa nisam proverio**, pa ne tvrdim da meri baš onakav posao kakav Senka radi (dugi agentni potezi sa alatima, kod i git).
- „$ po zadatku" je AA-ov trošak na njihovoj mešavini ulaza i izlaza. U Senki ulaz dominira, pa je ušteda u Senki **manja** od AA procenta (vidi deo 5).
- Oznaka „with fallback" je AA-ov naziv konfiguracije. Šta tačno znači nisam proverio.

**Pokušaji pretrage (zahtev supervizora, runda 2):** sva četiri `web_search` upita u ovoj rundi pala su na timeout. Upiti su bili: „independent benchmark Claude effort levels low medium high xhigh max SWE-bench…", „Artificial Analysis reasoning effort comparison low vs high accuracy and output tokens", „OpenAI reasoning_effort low medium high benchmark results independent evaluation token usage" i „Claude Opus 5.5 effort medium vs high benchmark". Isto se desilo i u pet ranijih pokušaja. Zato sam stranice Artificial Analysis otvorio direktno (`fetch` i `curl`, HTTP 200 za svih 16 stranica iz tabele). Perplexity u ovoj Senka sesiji nije dostupan kao alat.

### 3b. Šta kaže Anthropicova dokumentacija

- **Effort utiče na sve izlazne tokene.** Iz [4]: „The effort parameter affects **all tokens** in the response".
- **Effort je smernica, a ne budžet.** Iz [4]: „Effort is a behavioral signal, not a strict token budget. At lower effort levels, Claude still thinks on sufficiently difficult problems, but thinks less…"
- **Promena efforta poništava keš.** Iz [4]: „Changing the top-level effort value between requests invalidates prompt caching". Iz [3]: „The resolved effort value is rendered into the prompt".
- **`xhigh` postoji i za Claude.** Iz [4]: „`xhigh` … Available on Claude Fable 5.1, … Claude Opus 5.5, … Claude Sonnet 5.5".
- **Podrazumevani effort za Opus 5.5 je medium.** Iz [4]: „Claude Opus 5.5 supports all five effort levels, and `medium` is the default".
- ⚠ Anthropicova tvrdnja, bez brojeva, iz [5]: „at its default `medium` effort the model matched or beat Claude Opus 5 at `high` effort on such tasks, in fewer steps and with fewer tokens".
- ⚠ Za Sonnet 5.5, iz [6]: „At `low`, it keeps its thinking short and can skip verifying a change."

## 4. Šta je izmereno u samoj Senki (`state/scorecard.jsonl`, 25.9.–13.10.2026, 398 poteza)

Effort se ne upisuje u scorecard, pa je izveden iz klase (`CLASS_PLAN` je fiksan). Dolari su API-ekvivalent po cenama iz tabele 2.

| Klasa / model (effort) | Poteza sa tokenima | Izlaz p50 / p90 | $ po potezu p50 / p90 | Udeo izlaza u ceni | Završeno |
|---|---|---|---|---|---|
| light Sonnet 5.5 (low) | 23 | 667 / 1.583 | 0,17 / 0,41 | 4% | 91% |
| standard Sonnet 5.5 (medium) | 47 | 1.708 / 16.012 | 0,23 / 2,64 | 5% | 79% |
| hard Opus 5.5 (high) | 35 od 95 | 11.222 / 144.077 | 1,94 / 18,65 | 23% | 65% |
| frontier Fable 5.1 (max) | 4 od 16 | 16.583 / 16.717 | 1,36 / 2,82 | 35% | 81% |
| hard Opus 5 (high, staro) | 20 | 38.970 / 123.472 | 7,81 / 28,98 | 11% | 70% |

1. Na Sonnetu izlaz čini samo 4–5% cene. Ostatak je ulaz, a **78,5% ulaza dolazi iz keša**.
2. Klasa hard nosi oko **74%** troška sadašnje generacije modela (241 $ od 327 $ API-ekvivalenta).
3. **Mnogi zadaci završe u hard klasi iako nisu teški.** Od 141 hard i frontier rute, 31 je okinula sama reč „plan", a 24 dužina zahteva preko 600 znakova. Još 34 su ključne reči svrstale u standard, a Laya, sudije ili eskalacija su ih podigle.
4. **Rupa u merenju (TODO -339):** od 10.10. čak 86 od 175 poteza ima 0 tokena (Opus 5.5: 60 od 95, Fable: 12 od 16). Brojevi za Opus 5.5 i Fable zato počivaju na manjini poteza, a 4 poteza za Fable nisu dovoljna ni za kakav zaključak.
5. Kolona „Završeno" ne meri kvalitet, jer teže klase dobijaju teže zadatke. Upotrebljiva je samo za poređenje pre i posle promene unutar iste klase.

## 5. Plan

### Faza 0 — popraviti merenje (preduslov za sve ostalo)

- **Gde tražiti uzrok:** u `src/cli-provider.ts`, u delu koji parsira `usage` iz izlaza Claude CLI-ja (`result` poruka u stream-json), pa dalje kroz `src/daemon.ts` do upisa u `src/scorecard.ts`.
- **Prva hipoteza (nije proverena):** od 10.10. Claude radi kao jedan živ proces po zadatku. Potez koji se završi pozivom `done` ili prekidom procesa ne dočeka `result` sa `usage`, pa se upiše 0. To se slaže sa obrascem: najviše nula je kod Opusa i Fablea, koji imaju duge poteze sa `done`.
- **Prvi korak:** uzeti 5 poteza sa 0 tokena posle 10.10. i u logu sesije proveriti da li je `result` sa `usage` uopšte stigao.
- **Šta dodati u zapis o potezu:** `effort`, `cachedTokens`, `cacheWriteTokens` i `thinkingTokens` (poslednje samo ako ga CLI daje odvojeno).
- **Dokaz:** test koji simulira potez završen sa `done` i proverava da je `outputTokens > 0`, plus 20 novih pravih poteza bez ijedne nule i sa upisanim `effort`.
- **Osnovno merenje:** posle popravke dve nedelje bez drugih promena, po klasi: ulaz, keš, izlaz, `done`, `proof`, `fixRound` i odbijanja supervizora.

### Faza 1 — klase čiji se kriterijum proverava automatski, pre poteza

Svaki kriterijum se računa iz teksta zahteva, režima sesije ili istorije neuspeha. Ništa ne zavisi od procene modela, pa `classify()` može da ga primeni bez dodatnog poziva.

| Klasa | Kriterijum (automatski) | Model + effort | Danas | Kvalitet po AA [7] |
|---|---|---|---|---|
| **K1 trivijalno** | nema HARD ni FRONTIER signala, i važi bar jedno: zahtev ispod 200 znakova, LIGHT obrazac, ili režim plan-only/read-only | Sonnet 5.5 **low** | isto | 36 |
| **K2 rutinsko** | sve što ne spada u druge klase (podrazumevano) | Sonnet 5.5 **medium** | isto | 41 |
| **K2+ planiranje** | reči plan, dizajn, pristup, strategija, **bez** rizičnih reči (security, auth, migracija, baza, produkcija, naplata, kredit, concurrency), zahtev ispod 600 znakova | Sonnet 5.5 **high** (A/B protiv Opus 5.5 medium) | Opus 5.5 high | 47 (Opus medium: 51; danas: 54) |
| **K3 složeno** | rizična reč, debug (zašto, uzrok, ne radi), zahtev od 600 do 2500 znakova, ili 2 neuspeha u K2 | Opus 5.5 **high**, A/B protiv **medium** | Opus 5.5 high | 54 (medium: 51) |
| **K4 kritično** | FRONTIER reči, zahtev preko 2500 znakova, ili 2 neuspeha u K3 | Fable 5.1 **xhigh**; `max` tek posle neuspeha na xhigh | Fable 5.1 max | 53 (max: 53) |

- **Eskalacija postaje finija: prvo raste effort, pa tek onda model.** Redosled: Sonnet low → medium → high → Opus medium → Opus high → Fable xhigh → Fable max.
- Laya i dalje sme samo da podigne klasu. Supervizor ostaje na `high`.
- Za K4 se otvara i drugo pitanje: na AA je Opus 5.5 xhigh (56) bolji od Fable 5.1 max (53), a upola jeftiniji. Treća A/B grana u Fazi 3: **Fable xhigh protiv Opus xhigh**.

### Faza 2 — isti effort kroz celu sesiju (zbog keša)

Čitanje iz keša je 20 puta jeftinije od običnog ulaza (Sonnet 0,10 naspram 2,00 $), a promena efforta keš poništava [4]. **Da li to važi i za Claude CLI, nije provereno.** Kad Faza 0 počne da beleži `effort` i `cachedTokens`, treba uporediti udeo keša na prvom potezu posle promene klase sa udelom na potezima bez promene. Ako je gubitak potvrđen, effort se zaključava na najviši nivo dostignut u sesiji, ili se koristi beta opcija za effort po poruci tamo gde je CLI podržava.

### Faza 3 — kako sami izmeriti kvalitet (zatvara rupu koju nijedan izvor ne pokriva)

AA indeks je opšti benchmark, a ne Senkin posao. Odluka zato pada na meri u samoj Senki:

- **Grane:** K2+ Sonnet high ili Opus medium; K3 Opus high ili medium; K4 Fable xhigh, Fable max ili Opus xhigh.
- **Dodela:** naizmenično **po sesiji**, ne po potezu, da se keš ne kvari (Faza 2). Grana se upisuje u scorecard uz `effort`.
- **Uzorak:** najmanje **30 sesija po grani i klasi**, ili dve nedelje, šta god traje duže. Za K4 će verovatno trebati duže, jer je bilo samo 16 frontier poteza za 18 dana.
- **Mere po sesiji:**
  - tokeni: ulaz, keš, izlaz, i API-ekvivalent u $ po tabeli 2
  - `done` (završeno bez prekida)
  - `proof pass` na prvom pokušaju
  - `fixRound` (broj popravnih rundi supervizora)
  - odbijanja supervizora
  - signal vlasnika: da li u sledećoj poruci piše „ne radi", „nisi uradio" ili „pogrešno"
- **Pravilo odluke:** jeftinija grana se usvaja ako `done` padne najviše 5 procentnih poena, a `fixRound` i odbijanja supervizora ne porastu. Ako jeftinija grana traži više popravnih rundi, njena ušteda se poništava i to se računa u tokenima cele sesije, a ne po potezu.
- **Izveštaj:** jedna tabela po klasi sa medijanom i p90 tokena po sesiji, pre i posle, uz broj sesija u svakoj grani.

### Očekivana ušteda (procena, NIJE izmerena u Senki)

Računica: ušteda po potezu = (udeo izlaza u ceni poteza) × (smanjenje izlaza po AA) + (razlika u ceni ulaza ako se menja model).

| Promena | Ušteda po potezu u toj klasi | Udeo klase u trošku | Ušteda u ukupnom trošku | Pretpostavke |
|---|---|---|---|---|
| K2+: Opus high → Sonnet high | oko 50% (Sonnet je upola jeftiniji po tokenu; izlaz po AA isti, 52M naspram 53M) | 31 od 141 hard/frontier rute se pomera, oko 22% hard poteza | **oko 8%** | da „plan" rute troše kao prosečan hard potez; kvalitet po AA pada sa 54 na 47 |
| K3: Opus high → medium (ako A/B prođe) | 0,23 × 28% ≈ **6%** | ostatak hard klase, oko 55% troška | **oko 3–4%** | da se odnos izlaza po AA (38M naspram 53M) prenosi na Senku; kvalitet po AA pada sa 54 na 51 |
| K4: Fable max → xhigh | 0,35 × 37% ≈ **13%** | nepoznat: 12 od 16 Fable poteza nema tokene | ne može se izračunati dok se ne popravi Faza 0 | AA: isti skor, 37% manje izlaza |
| K1 i K2 | — | izlaz je 4–5% cene | < 1% | bez promene |
| **Ukupno** | | | **okvirno 10–15%** | važi tek kad Faza 3 potvrdi da kvalitet ne pada; u pretplati to znači sporije trošenje limita, ne dolare |

**Najveća poluga nije effort nego klasifikacija.** Effort pomera samo izlaz, a izlaz je manji deo cene. Svaki zadatak koji bez potrebe završi u hard klasi plaća dvostruku cenu ulaza, a ulaz je 77% cene hard poteza. Zato K2+ (pogrešno klasifikovani planovi) donosi više od spuštanja efforta u K3.

## 6. Fajlovi koje je plan dotakao (prvobitna procena; stvarno stanje je u „Stanje primene“)

| Fajl | Šta | Faza |
|---|---|---|
| `src/cli-provider.ts` | parsiranje `usage` posle `done` ili prekida; `effortArgs` za Claude dobija `xhigh` | 0, 1 |
| `src/scorecard.ts` | nova polja: `effort`, `cachedTokens`, `cacheWriteTokens`, `thinkingTokens`, `abArm` | 0, 3 |
| `src/daemon.ts` | upis tokena i polja u scorecard; dodela A/B grane po sesiji | 0, 3 |
| `src/providers.ts` | tip `Effort` dobija `xhigh`; `effortFields`, `tiers` | 1 |
| `src/classify.ts` | `CLASS_PLAN`, liste HARD i FRONTIER, nova lista rizičnih reči, `classify`, `escalate`, `escalateAfterFailures` | 1, 2 |
| `src/classify.test.ts`, `src/tiers.test.ts`, `src/agy.test.ts` | testovi novih klasa i eskalacije | 1 |
| nov test u `src/` | `usage` posle `done` daje `outputTokens > 0` | 0 |

## Izvori (svi otvoreni 13.10.2026)

- [1] https://platform.claude.com/docs/en/about-claude/pricing (`.md` verzija)
- [2] https://developers.openai.com/api/docs/pricing
- [3] https://platform.claude.com/docs/en/build-with-claude/thinking-steering-and-cost
- [4] https://platform.claude.com/docs/en/build-with-claude/effort
- [5] https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5
- [6] https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5
- [7] https://artificialanalysis.ai/models/<slug>, sa slugovima iz tabele 3a (Artificial Analysis Intelligence Index v4.3.2)
- Senka: `state/scorecard.jsonl` žive Senke (`senka-wt/live`), 398 poteza, 25.9.–13.10.2026
