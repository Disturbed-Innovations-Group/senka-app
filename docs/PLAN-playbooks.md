# Plan: Playbook — jedan klik, i sesija već zna koji je posao

**Datum:** 2026-09-26
**Grana:** `docs/playbooks-plan` (samo ovaj dokument; nijedna linija koda nije napisana)
**Vlasnikov cilj, njegovim rečima:** *„nešto između skila i automatizacije… kliknem na to i
on mi automatski učita sesiju, novu sesiju sa svim potrebnim razumevanjem, i ja krenem samo
kažem napravi mi video u kome će da bude Indijanac"* — plus kategorije i podkategorije
(`Marketing > TikTok`) i brzo filtriranje, jer će ih vremenom biti mnogo.

Ovaj plan je izveden kroz `consensus`: **4/4 predlagača** odgovorila nezavisno na isti
SPEC BRIEF, pa jedna rebuttal runda na jedini materijalan sukob.

| Predlagač | Repo pristup | Naziv koji je predložio | Mehanizam |
|---|---|---|---|
| **Fable** (`claude-fable-5`) | čita kod | **Desk** | id na head zapisu, razrešavanje **živo po turnu** |
| **Astra** (`gpt-6-astra`) | čita kod | **Playbook** | **nepromenljiv snapshot** (tela skilova) u head zapisu |
| **Kimi** (`k3`) | naslepo | **Beat** | zapis u logu + injekcija po turnu |
| **DeepSeek** (`deepseek-v4-pro`) | naslepo | **Brief** | tekst kroz `seedMessage` |

**DeepSeekov mehanizam je oboren merenjem, ne mišljenjem:** `seedMessage` se u celom repou
pojavljuje na **jednom mestu** — `src/daemon.ts:4774`, isključivo za izvođenje naslova
(`resolveTitleFrom`). Nikada ne stiže do modela. Predlog koji na njemu počiva ne bi radio.

---

## 1. Naziv: **Playbook**

Tri od četiri predlagača su ga imenovala (Astra primarno, Kimi i DeepSeek kao alternativu).

| Šta | Definicija u jednoj liniji |
|---|---|
| **Skill** | *kako* se nešto radi — procedura, pali se na reči, ne pripada nijednom repou |
| **Playbook** | *šta je ovaj posao* — vezuje jedan repo, postavlja skilove, memorije i trajni brief, pa čeka jednu ljudsku rečenicu |
| **Automatizacija** | radi *bez čoveka* |

Alternative ako vlasnik želi drugu reč: **Desk** (kao „sportski desk" u redakciji — stalno
mesto za jednu vrstu posla) i **Beat** (novinarski *beat*: stalna tema sa stalnom podlogom).

Reč je jedna i grep-abilna (`playbooks.json`, `playbookId`, `[data-playbooks]`), pa je
preimenovanje pre merge-a mehaničko.

---

## 2. Model podataka — jedan tip zapisa, drvo preko `parent`

```ts
// src/playbooks.ts (novo)
interface Playbook {
  readonly id: string;            // stabilan, generisan pri kreiranju
  readonly name: string;          // "TikTok sadržaj"
  readonly parent: string | null; // null = koren ("Marketing")
  readonly workDir?: string;      // repo koji ovaj posao gleda
  readonly brief?: string;        // trajni kontekst, vlasnikovim rečima
  readonly skills?: readonly string[];   // IMENA skilova, nikad kopije
  readonly memories?: readonly string[]; // IMENA memorija, nikad kopije
  readonly updatedAt?: string;
}
```

**Kategorija nije zaseban tip — kategorija je Playbook koji ima decu.** Time `Marketing`
može i sam da otvori sesiju ako imenuje repo, a ako ne imenuje, u listi je prikazan prigušeno
(nije klikabilan). Ovo je Fableov nalaz i sva tri predlagača sa repo pristupom su ga delila.

**Nasleđivanje se razrešava na serveru** (`resolvePlaybook(all, id)`, čista funkcija):

- hod **list → koren** sa `visited` setom i ograničenjem dubine (ručno editovan `parent`
  može da napravi ciklus; bez ovoga daemon visi);
- `brief` = brifovi predaka spojeni **koren → list** (kasniji je specifičniji, kao što
  `CLAUDE.md` repoa dolazi posle globalnih pravila);
- `skills` / `memories` = **unija, predak prvi**, bez duplikata;
- `workDir` = **najbliži** postavljen (dete pobeđuje roditelja);
- `path` = `"Marketing > TikTok sadržaj"` (za prikaz i za filter).

### Playbook je kontekst, nikad dozvola

**Nijedno polje za gardove** (`planOnly`, `autoApprove`, `proveBeforeDone`) ne sme da postoji
na Playbooku. `state/` je folder u koji radnik na ovoj mašini može da piše, a pravilo repoa
je da ništa što radnik može da edituje ne sme da postane garda. Gardovi ostaju tamo gde su
danas: na `session` zapisu i na `{t:'mode'}` zapisima. Sva četiri predlagača su ovo rekla
nezavisno — najjači signal ovog konsenzusa.

---

## 3. Gde kontekst ulazi — **na svakom turnu**, ne pri kreiranju

Ovo je najvažnija odluka i ona je izmerena, ne pretpostavljena:

- `src/daemon.ts:1370` — `buildContext(withProject, text, this.opts.system)` gradi sistemski
  prompt **iz teksta zahteva, po turnu**. Ništa ne ostaje rezidentno između turnova.
- `src/knowledge.ts:419` `selectSkills` puni telo skila samo ako se **trigger reč** pojavi u
  poruci (limit 3, budžet 120 KB). Poruka „napravi mi video sa Indijancem" **ne sadrži ni
  jednu reč** koja bi zapalila TikTok skil. To je cela rupa koju Playbook zatvara.
- `src/knowledge.ts:468` `selectMemories` daje samo **ime + opis**, po preseku reči.

Zato:

1. `buildContext` dobija **opcioni peti argument** `pins?: { title, brief, skills, memories }`.
   `selectSkills`/`selectMemories` se **ne diraju** (ograničenje SPEC-a i pravilo repoa).
2. Redosled u paketu: standing rules → `CLAUDE.md` repoa → **`# Playbook: Marketing > TikTok
   sadržaj`** + dve linije predgovora („trajni kontekst koji je vlasnik postavio za ovu
   sesiju; njegova poruka može biti kratka — čitaj je kao jedan slučaj ovog posla") + brief →
   indeks nalaza (pinovane memorije **bez obzira na preklapanje reči**, pa zahtevom izabrane)
   → imena skilova → **tela pinovanih skilova prvo**, pa tela koja je zapalio zahtev.
3. `ContextPack` dobija `pinnedSkills` i **`missing`** (pinovano ime koje više ne postoji).
   Razrešavanje imena ide kroz **`findDoc`** (`src/owner-tools.ts:44`), pa delimično i
   case-insensitive ime radi isto kao u `recall`.
4. **Brief se dopisuje i kad `buildContext` ne radi.** `knowledgeFor` može da vrati `null`
   (`src/daemon.ts:1341`) i tada se ceo paket preskače — Fable je ovu rupu u svom predlogu
   sam našao u rebuttal rundi. Brief tada ide direktno na `system`, istim kanalom kao
   `# Session start` notice.

### Pinovane memorije idu **celim telom**

Komentar u `src/knowledge.ts:~500` kaže *„Memories contribute their description only: 257 of
them are an index, not a library to recite"* — i to je tačno za **neizabranu masu**. Memorija
koju je vlasnik ručno pinovao **jeste** ta eksplicitna selekcija. `recall` postoji, ali radi
samo ako model **odluči** da ga pozove; trajni pin ne sme da visi na toj odluci. Memorije su
nalazi (kratki), ne procedure — ulaze cele, u isti budžetski krug kao skilovi. Memorije
izabrane po zahtevu ostaju samo opis, kao danas.

*(Ovo je Astrina pozicija; Fable ju je u rundi 2 prihvatio i to zapisao kao ustupak.)*

---

## 4. Četiri sporne točke i kako su rešene

### CP1 — živo razrešavanje vs nepromenljiv snapshot → **hibrid**

| | Astra | Fable |
|---|---|---|
| Šta nosi log | ceo snapshot: brief + **tela** skilova i memorija + hash-evi | samo `playbookId` |
| Kad se razrešava | pri kreiranju, jednom | pri **svakom** send-u, iz fajla |

Izmereno u repou, oba smera:

- **Za živo:** `CLAUDE.md` repoa se **već čita svež na svakom turnu**, i komentar kaže zašto
  (`src/daemon.ts:~1346`): *„they are small, the owner edits them mid-session, and a cached
  copy would keep a worker on yesterday's deploy rule"*. Brief je tačno ta klasa teksta.
  „Izmena važi samo za nove sesije" znači da se za ispravku tipfelera otvara nova sesija.
- **Protiv snapshota:** `Store.list()` (`src/state.ts:617`) poziva `load()` za **svaku**
  sesiju da bi nacrtao rail (`:627`), a fajl se nikad ne smanjuje — `Store` ima samo
  `append/load/remove/list`. Tri pinovana skila od 20–40 KB (najveći na ovoj mašini:
  `graphify` 37 KB, `seedance-blocking` 34 KB) su 60–120 KB na **prvoj liniji** svake
  Playbook sesije, pročitano pri svakom osvežavanju rail-a i svakom startu daemona.
- **Za snapshot:** obrisan Playbook ne sme da ostavi otvorenu sesiju bez konteksta, i mora
  se moći odgovoriti na pitanje *„koji brief je video turn N".*

**Odluka:** živo razrešavanje je primarno; ono što snapshot rešava, rešava se **jeftino**:

1. Na `session` head zapis se pri kreiranju upisuju **`playbookId`, razrešen `brief` i imena
   pinova** — nekoliko stotina bajtova, **bez tela**. To je fallback kad Playbook nestane
   (uz imenovano upozorenje u `context` frame-u), i preživljava restart.
2. Na **`{t:'route'}`** zapis po turnu (`src/state.ts:47-50`, „Never replayed to a model")
   ide `playbook: { id, briefHash, pins }` — desetine bajtova po turnu, i time se može
   nacrtati „Playbook se promenio od prošlog turna".
3. Tela skilova i memorija se **nikad ne upisuju u log**. Ona su ionako keširana po repou za
   život daemona (`knowledgeFor`, `src/daemon.ts:3388`), pa je živo čitanje unutar jednog
   daemona jednako stabilno kao snapshot — za nula bajtova u logu.

### CP2 — memorije → **tela za pinove** (vidi 3. sekciju). Astra dobila, Fable ustupio.

### CP3 — kad pinovi ne stanu u 120 KB → **400 pri kreiranju, glasno degradiranje u toku rada**

- **Pri kreiranju** (Astrina pozicija, Fable ustupio): Playbook čiji pinovi + pravila ne mogu
  da stanu je pogrešno podešen, i `POST /api/session` je mesto da to odbije — **400 koje
  imenuje skil koji ne staje**, pre nego što ijedan turn potroši novac.
- **U toku rada** (Fableova pozicija, zadržana): `buildContext` **već** pušta turn bez
  vlasnikovih pravila i to glasno kaže (`RULES NOT LOADED`, `src/knowledge.ts:~515`). Ako
  najobavezniji kontekst degradira glasno, jedan pinovan skil degradira glasno. Tvrdo
  blokiranje bi napravilo sesiju koja **nikad ne može da nastavi**: provera pri kreiranju
  prođe, pa `CLAUDE.md` naraste, pa se svaki sledeći turn odbija — a izlaz je izmena
  Playbooka, koja pod snapshotom važi samo za *nove* sesije. To je Fableov `NEW RISK` 1.

### CP4 — klijentov `workDir` vs Playbookov repo

`startSession` (`web/app.js:3008`) danas **uvek** šalje `workDir`, a
`src/repo-picker-ui.test.ts:84-85` pinuje da `checkRepoPath(` u `daemon.ts` ima **tačno jedno**
pozivno mesto (verifikovano: `src/daemon.ts:4755`).

**Odluka:** Playbookov efektivni `workDir` se razreši **pre** i ubaci **u taj jedan postojeći
poziv** — nikad drugi poziv. Klijent pri Playbook kliku `workDir` **ne šalje**. Ako oba ipak
dođu i `sameRepo(workDir, playbook.workDir)` (`src/daemon.ts:325`) je `false` → **400**, nikad
tiho otvaranje drugog repoa. Astrin „expected revision" na launch-u se **ne uzima**: pod
živim razrešavanjem prvi turn ionako čita tekuću definiciju, pa revizija čuva nešto što ne
postoji. `revision` ostaje korisna za `PUT` u fazi 2 (dva prozora koja pišu).

---

## 5. Skladištenje: `state/playbooks.json`

Politika je **`src/profiles.ts`, ne `people.json`**: `sanitise` po zapisu (ograničene
dužine, samo nizovi stringova, nepoznata polja se odbacuju), **pokvaren fajl = prazna lista +
`problem` string koji UI prikaže**, nikad `throw`; upis cele liste kroz **tmp + rename**
(`src/profiles.ts:299-301`).

Zašto JSON pod `state/` a ne markdown kao skilovi:

- to su vlasnikovi UI podaci sa drvetom koje rail povlači, ne procedura za čitanje;
- **`~/.claude` se nikad ne dira** (`docs/BOUNDARIES.md`) — skilovi i memorije ostaju gde su,
  referenciraju se **samo po imenu**, ništa se ne kopira;
- `localStorage` otpada: browser tab i VS Code webview su **različiti storage origini** —
  tačno zbog čega su `typed-repos` preseljeni na server (`src/recent-repos.ts`).

`state/` je već u `.gitignore`, pa definicije ne odlaze u remote.

---

## 6. UI — sekcija u levom donjem delu rail-a

Markup ide u template u `web/app.js`, **između `.fo-rail-scroll` (kraj na :448) i
`.fo-rail-foot` (:472)** — dakle iznad identity čipa i zupčanika, u donjem levom delu, kao
što je vlasnik tražio:

```html
<details class="fo-playbooks" data-playbooks hidden>
  <summary>Playbooks</summary>
  <input class="fo-rail-find" data-playbook-find type="search" placeholder="Filter">
  <div data-playbook-list></div>
</details>
```

Funkcije (sve kao **hoisted `function` deklaracije** — `repo-picker-ui.test.ts` pinuje taj
oblik zbog izmerenog TDZ pada):

- `loadPlaybooks()` — `GET /api/playbooks`; **feature-detect po obrascu `showIdentity`**
  (`web/app.js:5904-5907`): 404 → sekcija ostaje `hidden`, rail netaknut. Ostale greške →
  inline poruka, ne skrivanje (prolazna 500 nije star daemon).
- `renderPlaybooks()` — ugnježdeni `<details>` po kategoriji, dugme po klikabilnom čvoru.
- `filterPlaybooks(list, word)` — **čista** funkcija, poredi **ceo put** (`Marketing > TikTok`)
  preko `fold()` obrasca, po uzoru na `filterSessions` (`web/app.js:1932`), da bi test mogao
  da je izvuče po imenu i pokrene.
- `openPlaybook(id)` — `newSession()` reset (`:3032`), pa `startSession(workDir, { playbookId })`
  (`:3008` dobija opcioni drugi argument koji se raširi u telo), pa isti post-create koraci
  koje `createSession` već radi (`:2981` sessionId, `:2994` openRepo iz **vraćenog** workDir-a,
  `:2997` listen, `:2998` refreshStatus) — najbolje izdvojeni u jedan `adoptSession(id, workDir)`
  koji koriste oba puta. Na kraju fokus u composer.
- `case 'context'` (`web/app.js:3297`) dobija prefiks `playbook: <put>` i `(missing: …)`.

CSS pored `.fo-rail-foot` (`web/app.css:~1046`): `max-height: 38vh; overflow-y: auto;
border-top`, plus **`.fo-playbooks[hidden] { display: none }`** (lekcija `.fo-me[hidden]`,
`web/app.css:1013` — `display: grid` pregazi UA `[hidden]`). Otvoreno/zatvoreno se pamti kroz
`key('playbooks-open')`. `[data-sessions]` i `renderSessions()` se **ne diraju**.

---

## 7. Faze

### Faza 1 — „klik → sesija koja zna posao" (najmanji rez koji to dokazuje)

`state/playbooks.json` se piše **rukom**, ruta je samo `GET`, pinuju se brief + skilovi.

1. `src/playbooks.ts` — tipovi, tolerantno čitanje, `resolvePlaybook`, `playbookPath`.
2. `src/state.ts` — `playbookId?`, `playbookBrief?`, `playbookPins?` na `session` zapisu
   (`:47`), 7. opcioni parametar `Store.create` (`:428`), polja na `SessionSnapshot` i
   `SessionListing` (`:663`) iz head zapisa.
3. `src/knowledge.ts` — `pins` u `buildContext` (`:506`), `pinnedSkills` + `missing` u
   `ContextPack`.
4. `src/daemon.ts` — `playbooks` store pored `profiles`; send path `1365-1392`; `playbookId`
   na `POST /api/session` (`:4737`, jedan `checkRepoPath`); `GET /api/playbooks` pored
   `/api/repos` (`:4826`); `playbook` na `{t:'route'}` zapisu.
5. `web/app.js` + `web/app.css` — sekcija, render, filter, klik, `context` linija.

**Gotovo kad:** klik na `Marketing > TikTok`, poruka „napravi mi video sa Indijancem", i
`context` linija ispod turna **imenuje TikTok skil** iako nijedna njegova trigger reč nije
napisana — i to isto važi na **drugom** turnu.
Veličina: ~1 dan.

### Faza 2 — vlasnik ih pravi iz UI-ja

`PUT /api/playbooks` (cela lista, po obrascu `/api/providers` `:4083-4103`, uz `revision`
protiv dva prozora) + tab **Playbooks** u `web/settings-ui.js` (niz tabova `:1226-1235`):
ime / roditelj / repo (iz `/api/repos` + upisan put) / brief / čekboksi skilova iz daemonove
liste. `+` u rail-u otvara taj tab sa izabranom kategorijom. Veličina: ~1 dan.

### Faza 3 — sitno, korisno

Pinovi memorija kroz `GET /api/knowledge/memories?workDir=` (ponovo `memoryDirFor` `:3360` +
`knowledgeFor` `:3388`), Playbook oznaka na redu sesije iz `SessionListing`, `filterSessions`
dobija opcioni 4. argument (aditivno — postojeći test ga zove sa tri). Veličina: ~pola dana.

---

## 8. Dokaz po fazi — mora da PADNE ako mehanizam ne radi

```
npm run typecheck
node --test src/playbooks.test.ts
node --test src/playbook-routes.test.ts
node --test src/playbook-rail.test.ts src/repo-picker-ui.test.ts src/rail-profile.test.ts
npm test ; pwsh scripts/proof.ps1
```

- `playbooks.test.ts` — redosled brifova koren→list; unija skilova predak-prvi; najbliži
  `workDir`; **ciklus `parent` se završava** (bez `visited` seta test visi); pokvaren JSON →
  prazna lista + `problem`, nikad `throw`.
- `playbook-routes.test.ts` — daemon sa `knowledge.skillsDir` u tempu, u kome skil
  `tiktok-content` ima opis **bez ijedne reči iz zahteva**; `playbooks.json`:
  `Marketing{brief A} > TikTok{brief B, skills:[tiktok-content], workDir: temp repo}`.
  `POST /api/session {playbookId}` → 200, `workDir` je Playbookov, head zapis nosi
  `playbookId`. Zatim `send` jedne kratke poruke → **uhvaćen sistemski prompt** (obrazac
  `src/worker-folder.test.ts:46`, gde test double beleži `system`) sadrži
  `# Playbook: Marketing > TikTok sadržaj`, brief A **pre** brief B, i `# Skill: tiktok-content`
  → **pada** ako se ostavi samo učitavanje po zahtevu. **Drugi** `send` ih i dalje sadrži →
  **pada** ako je injekcija samo na prvom turnu. Playbook izbrisan iz fajla → treći `send` je
  200, a `context` frame imenuje `missing` i koristi zapisan brief sa head zapisa.
  `playbookId: "nope"` → 400. Pinovi koji ne staju u budžet → **400 pri kreiranju**, sa
  imenom skila.
- `playbook-rail.test.ts` — `[data-playbooks]` stoji **posle** `.fo-rail-scroll` i **pre**
  `.fo-rail-foot`, unutar `<aside>`, `hidden` po defaultu; `loadPlaybooks()` prema hostu koji
  vraća 404 ostavlja sekciju skrivenu (ručno sastavljen DOM, obrazac `rail-profile.test.ts`);
  `filterPlaybooks` izvučen po imenu i pokrenut („tik" hvata `Marketing > TikTok`, ne „Sales");
  `checkRepoPath` i dalje ima **jedno** pozivno mesto.
- **Uživo, na pravom `~/.claude`:** Playbook koji pinuje pravi skil → klik → jedna kratka
  rečenica → `context` linija imenuje taj skil.

Pravilo repoa: `silent-failure-hunter` na diff pre commita (dira `try/catch` i tok grešaka).

---

## 9. Rizici

1. **Budžet.** Pinovana tela idu pre onih koje bi zahtev zapalio, u istih 120 KB. Playbook sa
   tri skila od 37 KB ućutkuje sve ostalo. Mera: **najviše 3 pinovana skila**, zadržano
   postojeće „did not fit" upozorenje, i `context` linija koja razdvaja *pinovano* od
   *zapaljeno*.
2. **Odlutalo ime.** Skil preimenovan u `~/.claude` tiho isprazni Playbook — kvar koji izgleda
   kao „model me ignoriše". Mera: `missing` se prijavljuje **po turnu** (context frame) i **po
   Playbooku** (`GET /api/playbooks`, obojeno kao upozorenje).
3. **Živo razrešavanje menja OTVORENU sesiju** na sledećem turnu. To je i namera (postavi
   jednom, doradi), ali mora da se **vidi**: `briefHash` na `route` zapisu i „playbook
   updated" u `context` liniji.
4. **Mesto u rail-u.** Drvo koje raste jede redove sesija na laptopu. Mera: ograničena visina
   sa sopstvenim skrolom, sklopivo, stanje se pamti.
5. **`{t:'route'}` i head polja moraju biti aditivna** — stariji log bez njih se čita
   nepromenjeno, a nepoznat tip zapisa se ignoriše (testom pokriveno).

---

## 10. Odbačeno, i zašto

- **`seedMessage` / lažna prva poruka korisnika** (DeepSeek) — `seedMessage` ide **samo** u
  naslov (`daemon.ts:4774`); čak i da ide dalje, brief bi bio lažan vlasnikov turn koji se
  ponavlja zauvek, skilovi se na drugom turnu ne bi učitali, a svi naslovi bi bili brief.
- **Injekcija samo na prvom turnu** — „ništa ne ostaje rezidentno između turnova" je izmereno
  ponašanje ovog koda, ne ograda.
- **Trik sa rezultatom skorovanja** (prefiks `/skill` u tekst zahteva da `selectSkills` plane)
  — ne dira `buildContext`, ali se bori za 3 slota, ne može časno da pinuje memorije i
  nevidljiv je u `context` frame-u.
- **Playbook kao markdown+frontmatter** — `~/.claude` je read-only po pravilu, drvo u ravnim
  fajlovima ipak traži isto razrešavanje po `parent`, a editor je forma, ne markdown editor.
- **Playbook kao agent** (`src/agents.ts`) — agent je opis podzadatka sa plafonom alata koji
  bira model; Playbook bira čovek i vezuje repo. Druga osa.
- **`localStorage`** — tab i webview su različiti origini (lekcija `typed-repos`).
- **Tela skilova u log** (Astrin snapshot) i **tvrdo blokiranje turna** — vidi CP1 i CP3.
- **Gardovi na Playbooku** — `state/` je upisiv za radnika; kontekst ne sme da bude dozvola.

---

## 11. Otvoreno za vlasnika

1. **Naziv:** `Playbook` (predlog) · `Desk` · `Beat`. Preimenovanje je mehaničko dok kod ne
   postoji, i skupo posle.
2. **Da li memorije ulaze celim telom** (plan kaže da) ili samo kao ime + opis uz `recall`.
   Prva opcija je sigurnija, druga jeftinija po budžetu.
3. **Da li `Marketing` bez repoa sme da otvori sesiju** (plan: ne može, prikazan prigušeno).

---

## 12. Napomena o samom consensusu

`CONSENSUS: 4/4 predlagača — runda 2 (rebuttal) delimična.`
Fableov REBUTTAL je pun (6 ustupaka, 3 zadržane pozicije, 3 nova rizika i to je uhvatilo rupu
u njegovom sopstvenom predlogu: `buildContext` se preskače kad `knowledgeFor` vrati `null`).
**Astrin rebuttal teret nije poslat** — poziv je odbijen na granici veličine komande, pa njena
runda 1 stoji nepromenjena; svaka njena pozicija u ovom planu je sudena po **kodu**, ne po
njenom neodbranjenom argumentu. Kimi i DeepSeek nisu bili strana u materijalnom sukobu, pa
teret nisu ni dobili (protokol: najviše jedan teret po predlagaču, tačno jedna runda).
