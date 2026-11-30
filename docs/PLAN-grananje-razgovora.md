# PLAN: grananje razgovora

Dve povezane mogućnosti razgovora, napisane kao plan bez izmena koda:

- **(4) Isprobaj drugu ideju od ranijeg odgovora** — uzor je Open WebUI kopiranje
  razgovora do izabrane poruke (https://docs.openwebui.com/features/chat-conversations/chat-features/).
- **(12) Nastavi od jednog od više odgovora** — uzor je Open WebUI multi-model chats
  (https://docs.openwebui.com/features/chat-conversations/chat-features/multi-model-chats/):
  izbor koji odgovor postaje polazište sledeće poruke, ostali ostaju sačuvani.

Sve reference na kod su na fajlove i linije koje su otvorene pri pisanju ovog plana
(stanje grane `wip/session-fa25226a`, 2026-11-28, isto kao `development`).

## Cilj

1. Vlasnik iz bilo koje svoje ranije poruke u sesiji otvori **kopiju razgovora do te
   poruke** (granu razgovora) i u njoj isproba drugu ideju, a originalna sesija ostaje
   netaknuta — i njen razgovor, i njeni fajlovi, i njena git grana.
2. Pre prve poruke u kopiji vlasnik vidi **od koje verzije koda kopija kreće** (grana i
   commit), da zna nad čim će radnik raditi.
3. Posle "Ask all" (consensus) ili fan-out runde, gde je više modela dalo nezavisne
   odgovore, vlasnik izabere **jedan odgovor kao polazište sledeće poruke**; ostali
   odgovori i njihove grane ostaju sačuvani i vidljivi, ne brišu se.
4. Bez novog paralelnog mehanizma: kopija je **podsesija** (`parent`), njen folder je
   **zaseban git worktree** napravljen istim putem kao `isolate`, a sečenje razgovora koristi
   isti `TURN_RECORDS`/`applyRewinds` model koji rewind već koristi.

## Postojeće stanje (putanje i linije)

### Podsesije (`src/subsessions.ts`, 182 linije)
- `src/subsessions.ts:13` `MAX_RUNNING_CHILDREN = 8`; `:16` `descendants()` — sve sesije
  ispod korena, ciklus se seče; `:42` `class ChildQueue` — red čekanja dece.
- `src/subsessions.ts:120` `treeTotals()`; `:141` `MAX_DEPTH = 3`; `:143` `MAX_SPLIT_ITEMS = 10`;
  `:145` `MAX_RUNNING_IN_TREE = 16`; `:148` `depthOf()`; `:159` `rootOf()`; `:174` `assignProviders()`.
- Veza roditelj–dete je jedno polje `parent` na zapisu sesije:
  `src/state.ts:909` `Store.create(...)` prima `parent` kao poslednji argument (`:929`) i upisuje
  ga u `session` zapis (`:953`); čitanje nazad u snapshot `src/state.ts:1281`.
- HTTP ulaz za podsesiju: `src/daemon.ts:16144`–`16156` (`POST /api/session`, polje `parent`):
  roditelj mora postojati, dubina se proverava `depthOf(...) >= MAX_DEPTH`, a bez sopstvenog
  foldera dete nasleđuje `psnap.workDir`.

### Prenos sesije (`src/session-transfer.ts`, 231 linija)
- Zaglavlje `src/session-transfer.ts:1`–`17`: prenos nosi **fajlove, ne patch-eve**; izvor se
  samo čita ("nothing is committed there, so a failure at any point leaves the old
  repository exactly as it was").
- `:40` `suffixed()` — ime sa sufiksom kad cilj već ima isti fajl drugog sadržaja;
  `:77` `carryWork(fromDir, toDir, tag)`; `:180` `ensureFirstCommit()`; `:208` `removeOldWorktree()`.
- Ruta: `src/daemon.ts:15736` `POST /api/session/<id>/transfer`.

### Worktree i polazna tačka (`src/worktree.ts`, 1397 linija)
- `src/worktree.ts:233` `makeWorktree(opts, workerId)` — worktree za fan-out radnike;
  `:252` `removeIfUntouched()` — briše samo worktree u koji niko nije pisao; `:269` `listFanoutBranches()`.
- `src/worktree.ts:1287` `sessionStartPoint(dir)` — odakle kreće sesijin worktree: vrh
  integracione grane kad je checkout detached/na integracionoj/na produkcijskoj grani, inače
  `HEAD`; svaki `HEAD` iz greške nosi `why`.
- `src/worktree.ts:1307` `branchStart(dir, branch)` — commit na kome je grana nastala (najstariji reflog).
- `src/worktree.ts:1374` `syncWithIntegration()`; `:1349` `checkouts()`.
- Pravljenje sesijinog worktree-a: `src/daemon.ts:3800` `isolate(sessionId, snap, force)`;
  `:3826`–`3836` slug, grana `wip/<slug>`, `sessionStartPoint(top)` pa
  `git worktree add <dir> -b <branch> <start>`; `:3838`–`3841` tekst "from ..." sa kratkim sha
  (to je **već postojeći prikaz polazne verzije**, ali tek posle prvog pisanja, kao NOTE radniku);
  `:3847` upis zapisa `moved` (tip `src/state.ts:481`), uz povlačenje worktree-a i grane ako upis padne (`:3848`–`3852`).
- Test: `src/session-start-point.test.ts` (98 linija) meri `sessionStartPoint` na pravom repou
  (zaglavlje `:1`–`9`: incident 2026-10-10, grana krenula 180 commitova iza).

### Rewind (vraćanje unazad)
- `src/checkpoints.ts:117` `class Checkpoints`: `:140` `sink()`, `:144` `record()` (snimak
  "pre" po fajlu i potezu), `:199` `turns()`, `:213` `rewind(sessionId, toAt, force)` — sve ili
  ništa osim uz `force`; `:48` `MAX_SNAPSHOT_BYTES`.
- `src/state.ts:1588` `TURN_RECORDS` — zapisi koji pripadaju potezu (user, assistant, tool,
  result, fanout, worker, ...); sve ostalo (head, rename, modovi, `moved`, baseline) je
  činjenica o SESIJI i preživljava.
- `src/state.ts:1616` `applyRewinds(records)` — iz loga izbacuje zapise poteza od `toAt` nadalje.
- `src/state.ts:1668` `toMessages(snap, forProvider)` — iz loga pravi poruke za model.
- Rute: `src/daemon.ts:15565` `GET /api/session/<id>/checkpoints` (lista korisničkih poruka sa
  `at`, tekstom i brojem fajlova), `src/daemon.ts:15585` `POST /api/session/<id>/rewind`
  (`toAt`, `force`; zauzima `busy` dok radi `:15602`; upis `rewind` zapisa `:15637`).
- Panel: `web/app.js:1975` dugme `pill-rewind`; `web/app.js:15216`–`15301` meni poteza
  (`fo-rewind-menu`, `fo-rewind-row`) i poziv `/rewind` (`:15279`).
- Test: `src/rewind-daemon.test.ts` (88 linija) — pravi daemon, radnik piše kroz tool loop,
  panelove dve rute vraćaju potez, dokaz je fajl na disku i log sesije.

### Više nezavisnih odgovora i poređenje
- `src/fanout.ts:306` `fanout(opts)`; modovi `consensus | fanout | scatter` (`:147` `FanoutRun`);
  fan-out bez `isolate()` se odbija (`:313`–`318`).
- `src/fanout.ts:87` `WorkerAnswer` — `provider`, `report`, a u fan-out modu `branch` i `dir`
  (`:95`–`96`) gde je rad tog radnika.
- Zapisi u logu: `src/state.ts:651` `fanout` (mod, provajderi), `src/state.ts:667` `worker`
  (provajder, ok, status, `branch`, `files`/`added`/`committed`).
- Daemon: `src/daemon.ts:9259` `await fanout(fanOpts)`; `:9263`–`9265` brišu se samo worktree-i
  u koje radnik nije pisao (ostali su "single copy of that worker's answer");
  `:9271` `settleRun(...)`; `:9350` pokreće `compareAnswers`; `:9411` `compareAnswers()`
  (read-only, `:9452`); `:9489` događaj `comparison`; `:9364` `answerAskAll()` — odgovor na
  pitanja radnika nastavlja SVAKOG radnika iz njegovog razgovora.
- `src/compare.ts:43` `Answer`, `:52` `Comparison`, `:105` `comparisonTask()`, `:127` `compare()`,
  `:199` `pickComparer()`.
- Panel: `web/app.js:13297` `askAll(mode)` (poziv `/api/session/<id>/fanout`), `web/app.js:10348`
  `renderFanout(e)`, trake po radniku `web/app.js:4311`–`4442` (`fo-lane`), događaji
  `comparing`/`comparison` `web/app.js:10104`–`10117`, `fanout-done` `web/app.js:10300`.

### Šta danas NE postoji (izmereno grep-om)
- Nema rute ni funkcije koja **kopira** log sesije do izabrane poruke u novu sesiju.
- Nema prikaza polazne verzije koda **pre** prve poruke (postoji samo NOTE u `isolate` posle).
- Nema zapisa ni rute "ovaj odgovor je polazište" posle consensus/fan-out runde; sledeća
  poruka danas vidi ceo log sa svim odgovorima.

## Faza 1 - kopija razgovora do izabrane poruke

**Šta vlasnik dobija:** u istom meniju gde je rewind, uz svaku svoju poruku, stavka
"Isprobaj drugu ideju odavde". Klik otvara **novu sesiju** (podsesiju originala) čiji razgovor
sadrži sve do te poruke (bez nje i bez onoga posle), u **sopstvenom git worktree-u**.
Pre nego što napiše prvu poruku, vidi traku: "Kopija od: <naslov originala>, poruka od <vreme>.
Kod kreće od: grana `<x>`, commit `<sha>` (<opis>)." Odmah ispod, uvek kad original ima
nekomitovane izmene (odluka vlasnika 2026-11-28, vidi 1.1): **"Nesačuvane (nekomitovane)
izmene originala nisu prenete u kopiju: N fajlova."** Napomena se ne skriva i ostaje vidljiva
u zaglavlju kopije i posle prve poruke.

### 1.1 Gde kopija kreće u kodu (polazna verzija)
Tri slučaja, odlučuje se pri pravljenju kopije i **prikazuje se pre prve poruke**:
- **A. Original je u sopstvenom worktree-u i radi na grani `wip/...`:** kopija kreće od stanja
  koda **u trenutku izabrane poruke**. Najbolja procena tog stanja je poslednji commit na grani
  originala čije je vreme <= `at` izabrane poruke (`git log -1 --before=<at> <branch>`), a
  ako takvog nema, `branchStart(dir, branch)` (`src/worktree.ts:1307`).
  **Odluka vlasnika (2026-11-28):** kopija kreće od poslednje sačuvane (komitovane) verzije;
  nekomitovane izmene originala se **ne nose**. Ruta `copy` pri pravljenju meri
  `dirtyPaths(<originalov workDir>)` (`src/worktree.ts:1202`) i broj upisuje u `copied` zapis
  (`uncommittedLeft: N`); panel iz tog polja crta napomenu. Kad `dirtyPaths` vrati `null`
  (git nije mogao da kaže), napomena glasi "nije izmereno da li original ima nesačuvane
  izmene" — nikad se ne prećuti kao da ih nema.
- **B. Original još nije pisao (nema `moved` zapisa):** kopija kreće od
  `sessionStartPoint(top)` (`src/worktree.ts:1287`), isto kao svaka nova sesija.
- **C. Original nije u git repou:** kopija dobija isti folder kao čitanje (bez worktree-a), a
  traka glasno kaže "folder nije git repo, kopija i original dele fajlove" i prvo pisanje se
  odbija dok vlasnik ne potvrdi. (Ne izmišlja se izolacija koje nema.)

Ako poruke posle izabrane nisu pisale fajlove (checkpoints `turns()` vraća 0 za taj raspon,
`src/checkpoints.ts:199`), slučaj A daje isti commit kao trenutni vrh — to se kaže na traci
("kod je isti kao sada u originalu").

### 1.2 Zaseban git worktree za kopiju
- Novi worktree pravi **isti put kao `isolate`** (`src/daemon.ts:3800`–`3852`): slug iz id-a
  kopije, grana `wip/<slug>`, `git worktree add <dir> -b <branch> <start>` gde je `<start>`
  commit iz 1.1, pa zapis `moved` pre nego što se folder koristi. Razlika: polazna tačka se
  ne računa iz `sessionStartPoint` nego se prosleđuje (izvući ovaj deo `isolate` u malu
  funkciju koja prima `start`, a `isolate` je zove sa `sessionStartPoint(top)` — jedan put, ne dva).
- Worktree se pravi **odmah pri kopiranju** (ne lenjo pri prvom pisanju), jer vlasnik mora da
  vidi polaznu verziju pre prve poruke, a ona mora biti stvarna, ne obećana.
- Zavisnosti: isti `installDeps(sessionId, dir)` koji `isolate` već poziva (`src/daemon.ts:3866`).

### 1.3 Kopija razgovora
- Nova sesija se pravi kroz `Store.create(..., parent = <original>)` (`src/state.ts:909`, `:929`),
  pa dubinu i brojanje dece ograničavaju postojeći `depthOf`/`MAX_DEPTH`
  (`src/subsessions.ts:148`, `:141`). Na MAX_DEPTH kopija se pravi kao sesija **bez** `parent`
  sa poljem `copiedFrom` (vidi 1.4), i to se kaže.
- Zapisi koji se kopiraju: `applyRewinds(original.records)` (`src/state.ts:1616`), pa od toga
  samo zapisi iz `TURN_RECORDS` (`src/state.ts:1588`) **pre** prvog `user` zapisa sa
  `at === toAt`. Sesijske činjenice (head, rename, `moved`, baseline, modovi) se **ne**
  kopiraju — kopija ima sopstvene. Kopiraju se modovi koji utiču na ponašanje (plan mode,
  reviewWrites, autoApprove) kao argumenti `create`.
- Tekst izabrane poruke se ubacuje u polje za unos (ne šalje se), da vlasnik može da ga izmeni
  i pošalje kao "drugu ideju".
- Checkpoints originala se **ne** kopiraju: kopija ima prazan checkpoint log, pa rewind u kopiji
  vraća samo ono što je kopija napisala (`src/checkpoints.ts:127` jedan fajl po `sessionId`).

### 1.4 Novi zapis i ruta
- Nov tip zapisa u `src/state.ts` uz `moved` (`:481`): `copied` sa `fromSession`, `fromAt`
  (vreme izabrane poruke), `startRef` i `startSha`, `startWhy` (slučaj A/B/C rečima) i
  `uncommittedLeft` (broj nekomitovanih fajlova originala koji nisu preneti, ili `null` kad
  nije izmereno). Ne ide u
  `TURN_RECORDS` (činjenica o sesiji, preživljava rewind u kopiji).
- Nova ruta `POST /api/session/<id>/copy` `{ toAt }` uz postojeće `checkpoints`/`rewind` rute
  (`src/daemon.ts:15565`–`15660`): iste provere (`404` nepoznata sesija, `400` nepostojeći
  `toAt`, `409` dok original radi potez — kopija usred poteza bi uhvatila polovinu poteza).
  Redosled: napravi sesiju → napravi worktree → upiši `copied` + `moved` → vrati
  `{ id, workDir, branch, startSha, startWhy }`. Pad posle worktree-a povlači worktree i granu,
  isto kao `isolate` (`src/daemon.ts:3848`–`3852`).
- Panel: u meniju `web/app.js:15243`–`15270` druga akcija po redu poteza; posle odgovora panel
  otvara novu sesiju i iznad polja za unos crta traku polazne verzije iz `copied` zapisa.

## Faza 2 - 'nastavi od ovog odgovora' nad postojećim poređenjem

**Šta vlasnik dobija:** posle consensus ili fan-out runde, na svakoj traci radnika
(`fo-lane`, `web/app.js:4311`) dugme "Nastavi od ovog". Izabrani odgovor postaje jedini
odgovor koji sledeća poruka vidi kao prethodni; ostali odgovori ostaju u logu i na ekranu
(označeni "sačuvano, nije izabrano"), a njihove grane (fan-out) se ne brišu.

### 2.1 Šta je "polazište"
- **Consensus (niko ne piše):** polazište je samo tekst izabranog odgovora. Novi zapis
  `pick` (`at`, `fanoutAt` — vreme `fanout` zapisa, `provider`). `toMessages`
  (`src/state.ts:1668`) za tu rundu u istoriju za model stavlja **samo izabrani odgovor** —
  bez neizabranih odgovora i bez teksta poređenja (`comparison`, `src/daemon.ts:9486`), po odluci
  vlasnika 2026-11-28. Ostali zapisi te runde ostaju u logu samo za panel.
- **Neizabrani ne cure u kontekst nijednim putem.** Kontekst za model sklapa jedno mesto,
  `toMessages`, pozvano iz `src/daemon.ts:5670` (običan potez) i `src/daemon.ts:9125`
  (istorija za fan-out/consensus); filter po `pick` ide u `toMessages`, pa važi za oba poziva.
  Sažimanje (`compact`, `src/daemon.ts:5670`) radi nad izlazom `toMessages`, pa sažetak ne
  može da uvuče neizabrane. Kopija iz Faze 1 pravi se iz zapisa, pa `recordsUpTo` takođe
  primenjuje `pick` (u kopiju ide samo izabrani odgovor runde koja je pre `toAt`).
- **Fan-out (svako u svom worktree-u):** polazište je i tekst i **kod**: sesija se prebacuje
  na granu izabranog radnika (`WorkerAnswer.branch`/`dir`, `src/fanout.ts:95`–`96`, sačuvano
  i u `worker` zapisu `src/state.ts:667`) kroz isti `moved` zapis koji koristi `isolate`
  (`src/state.ts:481`). Ostale grane ostaju; `removeIfUntouched` (`src/worktree.ts:252`) ih već
  ne dira kad imaju rad.
- **Scatter** se ne nudi: tamo su zadaci različiti, nema "jednog od više odgovora".

### 2.2 Bez novog mehanizma
- Izbor ne pravi novu sesiju. Ako vlasnik želi da isproba i drugi odgovor, koristi Fazu 1
  ("Isprobaj drugu ideju odavde") nad istom porukom, pa u kopiji izabere drugog — jedan
  mehanizam za grananje, ne dva.
- Ruta `POST /api/session/<id>/pick` `{ fanoutAt, provider }`: `409` dok radi potez; `400` ako
  runda nema tog radnika ili je radnik pao (`ok: false`); fan-out sa radnikom bez grane → `400`
  sa razlogom. Izbor se može promeniti dok nova poruka nije poslata (poslednji `pick` važi).
- Dok `answerAskAll` čeka odgovor na pitanja radnika (`src/daemon.ts:9364`), izbor se odbija:
  runda nije gotova.

## Garancije

Izmena u kopiji ne dira originalnu sesiju ni njene fajlove. Kojim mehanizmom:

1. **Fajlovi: zaseban git worktree i zasebna grana.** Kopija piše isključivo u svoj folder
   (`wip/<slug>`), napravljen sa `git worktree add -b`. Originalov worktree je drugi direktorijum;
   git ne dozvoljava da ista grana bude checkout-ovana u dva worktree-a.
   *Danas već obezbeđuje:* `isolate` pravi zaseban worktree i granu (`src/daemon.ts:3835`–`3836`),
   a `workRoots` vezuje sesiju za njen folder (`:3854`), pa se relativne putanje, shell i alati
   razrešavaju tamo. *Treba dodati:* da se kopiji worktree napravi pri kopiranju i sa zadatim
   `start`, i test da pisanje u kopiji ne menja nijedan fajl u originalovom folderu.
2. **Razgovor: kopija zapisa, ne referenca.** Zapisi se kopiraju u novi log sa novim `id`
   (`Store.create` daje `randomUUID`, `src/state.ts:931`); original se samo **čita**.
   *Danas već obezbeđuje:* log je jedan fajl po sesiji, `append` piše samo u svoj `id`.
   *Treba dodati:* da ruta `copy` ne upisuje ništa u original (ni `rewind`, ni marker) — samo
   eventualno događaj za panel; test koji poredi originalov log bajt-po-bajt pre i posle.
3. **Rewind u kopiji ne dira original.** Checkpoints su po `sessionId`
   (`src/checkpoints.ts:127`); kopija počinje praznim checkpoint logom.
   *Danas već obezbeđuje:* odvojen fajl po sesiji. *Treba dodati:* test da rewind u kopiji
   ostavlja originalov checkpoint fajl i fajlove netaknutim.
4. **Stop i brisanje — odluka vlasnika (2026-11-28): pita, pa briše original i sve njegove
   kopije zajedno.** Kopija je dete originala (`parent`), pa je `descendants()`
   (`src/subsessions.ts:16`) uvodi u Stop i brisanje stabla.
   *Danas već obezbeđuje:* ruta `DELETE /api/session/<id>` (`src/daemon.ts:16768`–`16810`) broji
   decu iz logova U TOM TRENUTKU i briše samo ako pozivalac pošalje isti broj (`?children=N`),
   inače `409` sa brojem; panel pre toga pita sa brojem (`web/app.js:7490`–`7497`), a otkaz u
   potvrdi vraća pre ikakvog poziva — ništa se ne briše. Brisanje ide od najdubljeg
   (`removeOne`, `src/daemon.ts:9925`), pa delimičan pad ostavlja manje stablo, nikad dete bez roditelja.
   *Treba dodati:* (a) potvrda posebno kaže koliko je **kopija** među decom ("Obrisati original
   i njegove 2 kopije (i 1 podsesiju)? Svi razgovori se brišu zauvek."), broj iz `copied` zapisa;
   (b) kopija napravljena na `MAX_DEPTH` nema `parent` (vidi 1.3) — zato brojanje u ruti uzima i
   sesije čiji `copied.fromSession` pokazuje na original ili na nekog iz njegovog stabla, da i
   one odu zajedno i da broj u potvrdi bude tačan; (c) ništa van tog skupa: skup je tačno
   `descendants(original)` ∪ kopije po `copiedFrom`, sestre i roditelj originala se ne dodiruju
   (test 7). Worktree-i kopija se pri brisanju ne brišu (`removeOne` ne dira foldere, isto kao danas
   za podsesije); ostaju kao folderi koje `findAbandoned` prijavljuje.
   Stop originala zaustavlja i kopiju; to je očekivano ponašanje stabla.
5. **Slučaj C (nije git repo):** izolacije nema i to se kaže; prvo pisanje se odbija bez potvrde.
6. **Faza 2:** izbor ne briše nijedan zapis ni granu. Ostali odgovori ostaju u logu
   (samo `toMessages` ih ne šalje modelu), a fan-out grane ostaju jer `removeIfUntouched`
   briše samo netaknute worktree-e (`src/daemon.ts:9263`–`9265`).

## Koraci izmene po fajlovima

| Fajl | Faza | Izmena |
|---|---|---|
| `src/state.ts` | 1, 2 | tipovi zapisa `copied` i `pick` uz `moved` (`:481`); van `TURN_RECORDS` (`:1588`); funkcija `recordsUpTo(records, toAt)` nad `applyRewinds` (`:1616`); `toMessages` (`:1668`) poštuje poslednji `pick` po rundi; snapshot čita `copiedFrom` |
| `src/worktree.ts` | 1 | `commitAtOrBefore(dir, branch, at)` (`git log -1 --before`) uz `branchStart` (`:1307`) |
| `src/daemon.ts` | 1 | iz `isolate` (`:3800`) izdvojiti pravljenje worktree-a sa zadatim `start`; ruta `POST /api/session/<id>/copy` uz `checkpoints`/`rewind` (`:15565`–`15660`) |
| `src/daemon.ts` | 2 | ruta `POST /api/session/<id>/pick`; za fan-out prebacivanje sesije na granu radnika kroz `moved` zapis i `workRoots` |
| `src/subsessions.ts` | 1 | `deleteSet(parentOf, copiedFrom, root)` = `descendants` ∪ kopije po `copiedFrom` (za sesije na `MAX_DEPTH`), uz broj kopija za potvrdu |
| `src/daemon.ts` | 1 | ruta `DELETE /api/session/<id>` (`:16768`) broji i briše `deleteSet` umesto samo `descendants`, i vraća `copies` uz `children` u `409` |
| `web/app.js` | 1 | potvrda brisanja (`:7490`–`7497`) imenuje broj kopija; napomena "nesačuvane izmene nisu prenete" iz `copied.uncommittedLeft` |
| `web/app.js` | 1 | stavka "Isprobaj drugu ideju odavde" u meniju poteza (`:15243`–`15270`); traka polazne verzije pre prve poruke; tekst poruke u polju za unos |
| `web/app.js` | 2 | dugme "Nastavi od ovog" na `fo-lane` (`:4311`–`4442`); oznaka "izabrano"/"sačuvano" iz `pick` zapisa pri `renderFanout` (`:10348`) i pri ponovnom otvaranju |
| `web/app.css` | 1, 2 | stil trake polazne verzije i oznake izbora (postojeće `fo-rewind-*` i `fo-lane-*` klase kao osnova) |

`src/session-transfer.ts` i `src/compare.ts` se ne menjaju: prenos ostaje za "pogrešan repo",
a poređenje ostaje read-only; Faza 2 samo čita rezultat runde.

## Testovi

Svi u stilu postojećih: pravi repo kao `src/session-start-point.test.ts`, pravi daemon kao
`src/rewind-daemon.test.ts`; dokaz je fajl na disku i log, ne izlaz funkcije.

1. Novi `src/conversation-branch.test.ts`: `recordsUpTo` — kopira
   samo zapise poteza pre `toAt`; poštuje raniji `rewind`; ne kopira `session`/`rename`/`moved`.
2. `src/worktree.test.ts`: `commitAtOrBefore` na repou sa tri commita u poznatim vremenima.
3. `src/branch-copy-daemon.test.ts` (novi, pravi daemon): radnik u originalu piše v1 pa v2 u
   dva poteza; `copy` od drugog poteza → kopija ima prvi potez u razgovoru, njen worktree ima v1,
   originalov fajl i dalje v2; pisanje u kopiji ne menja originalov folder ni log (bajt-po-bajt);
   rewind u kopiji ne dira originalov checkpoint fajl; `409` dok original radi potez; `400` za
   nepostojeći `toAt`; kad original ima nekomitovan fajl, kopija ga NEMA, a `copied` zapis i
   odgovor rute nose `uncommittedLeft: 1` (napomena), a kad nema — `0` i napomene nema.
4. Isti fajl: slučaj B (original nije pisao) → start je vrh integracione grane; slučaj C
   (nije repo) → traka kaže "deli fajlove" i pisanje traži potvrdu.
5. `src/pick-daemon.test.ts` (novi): consensus runda sa dva lažna provajdera → `pick` drugog →
   sledeći potez dobija u istoriji samo njegov odgovor; oba odgovora ostaju u logu; fan-out runda
   → `pick` prebacuje `workDir` na granu izabranog, druga grana i folder i dalje postoje;
   `400` za palog radnika; odbijanje dok `askAllWaiting` čeka. Dokaz da neizabrani ne cure:
   tekst neizabranog odgovora i tekst poređenja (jedinstveni markeri) ne postoje ni u jednoj
   poruci koju lažni provajder primi u sledećem potezu, ni posle ponovnog učitavanja sesije
   sa diska, ni u kopiji napravljenoj posle te runde.
7. `src/branch-copy-daemon.test.ts`, brisanje: original sa 2 kopije i jednom nepovezanom
   sesijom-sestrom. `DELETE` bez `?children` → `409` sa `children: 2, copies: 2`, ništa
   obrisano (sve tri sesije i dalje u `store.list()`); otkaz u panelu → nijedan `DELETE` poziv;
   `DELETE ?children=2` → original i obe kopije nestaju, sestra ostaje. Isto za kopiju sa
   `MAX_DEPTH` (bez `parent`, sa `copiedFrom`).
8. Postojeći `src/rewind-daemon.test.ts`, `src/checkpoints.test.ts` i
   `src/session-start-point.test.ts` moraju ostati zeleni (izdvajanje dela `isolate`).

## Provera prihvatanja

Faza 1 je prihvaćena kada, uživo u preview-u:
- iz menija poteza na sesiji sa bar dva poteza koja su pisala fajlove otvorim kopiju od druge
  poruke, i pre ikakvog kucanja vidim granu i commit od kog kopija kreće;
- u kopiji pošaljem drugu poruku i radnik izmeni fajl — originalov fajl, originalov razgovor i
  originalova grana su posle toga isti kao pre (`git -C <original> status` i `git log` bez promene);
- kopija je u listi sesija ispod originala i ima sopstveni worktree i granu `wip/...`;
- rewind u kopiji radi i ne dira original;
- kad original ima nesačuvan fajl, kopija ga nema i u njenom zaglavlju piše da nesačuvane izmene
  nisu prenete;
- brisanje originala sa kopijama pita i navodi broj kopija; otkaz ne briše ništa, potvrda briše
  original i sve kopije, a druge sesije ostaju.

Faza 2 je prihvaćena kada:
- posle "Ask all" sa dva modela izaberem drugi odgovor, i sledeći odgovor se jasno nastavlja na
  njega (ne na prvi), a prvi ostaje vidljiv kao "sačuvano"; u logu sesije (provajderov ulaz)
  sledećeg poteza nema teksta prvog odgovora ni poređenja;
- posle fan-out runde izbor prebaci sesiju na granu izabranog radnika, a ostale grane i dalje
  postoje u `git branch`;
- posle ponovnog otvaranja sesije izbor je i dalje vidljiv.

## Rizici

1. **Polazna verzija nije tačna za nekomitovan rad.** Slučaj A meri commit, a original je možda
   imao nekomitovane izmene u trenutku poruke. Rešenje u planu: traka to glasno kaže; dublje
   rešenje (rekonstrukcija iz checkpoints snimaka) je skuplje i nije u proceni.
2. **Vreme commita vs vreme poruke.** `--before` koristi committer date; Senka sama commituje
   pri `done`, pa je redosled obično dobar, ali ručni ili rebase-ovan commit može da zavara.
   Traka prikazuje i poruku commita da vlasnik vidi.
3. **Brisanje originala odnosi kopije nepovratno** (odluka vlasnika). Zaštita: potvrda sa brojem
   kopija, broj se ponovo meri na serveru (`?children=N`), otkaz ne šalje ništa, a skup za brisanje
   je samo stablo originala i njegove kopije — vidi Garancije 4 i test 7.
8. **Napomena o nesačuvanim izmenama izostane** (npr. `dirtyPaths` padne) — vlasnik bi mislio da
   kopija ima sve. Zato `null` daje napomenu "nije izmereno", nikad tišinu (1.1).
4. **Mnogo worktree-a.** Svaka kopija je novi folder sa `npm ci`; disk i vreme rastu. Postojeći
   `findAbandoned` (`src/worktree.ts:461`) ih prijavljuje, ali ih ne briše.
5. **`toMessages` sa `pick`-om** dira put kojim svaki potez dobija istoriju; greška tu kvari sve
   sesije sa consensus rundama. Pokriva se testom 5 i time što bez `pick` zapisa ponašanje ostaje
   identično današnjem.
6. **Compaction.** Ako je stari deo razgovora sažet (compaction), kopija do poruke iz sažetog dela
   ne može da se napravi tačno; ruta tada vraća `400` sa razlogom (isti obrazac kao rewind čiji
   potez nije nađen, `src/state.ts:1607`–`1615`).
7. **Fan-out prebacivanje foldera usred sesije** — isti rizik koji `isolate` već nosi (sesija piše u
   pogrešan folder ako upis `moved` ne uspe); rešava se istim redosledom "zapis pa folder".

## Procena

- **Faza 1: 4–8 dana.** Model zapisa i `recordsUpTo` (1 dan); izdvajanje worktree dela iz
  `isolate` i `commitAtOrBefore` (1–2 dana); ruta `copy` sa greškama i povlačenjem (1–2 dana);
  panel: meni, otvaranje kopije, traka polazne verzije (1–2 dana); testovi sa pravim daemonom i
  repoom (1 dan). Gornja granica uključuje slučaj C i brisanje kopija sa `MAX_DEPTH`.
- **Faza 2: 1–3 dana.** Zapis `pick` i `toMessages` (0.5–1 dan); ruta i fan-out prebacivanje
  (0.5–1 dan); dugme i oznake u `fo-lane` (0.5–1 dan), uz testove.

## Odluke vlasnika (2026-11-28)

1. Kopija kreće od poslednje sačuvane (komitovane) verzije, uz vidljivu napomenu da nesačuvane
   izmene nisu prenete (Faza 1, 1.1 i 1.4).
2. Brisanje originala koji ima kopije pita (sa brojem kopija), pa briše original i sve njegove
   kopije zajedno (Garancije 4).
3. Posle izbora jednog od više odgovora, u nastavak ide samo izabrani odgovor — bez ostalih i bez
   teksta poređenja (Faza 2, 2.1).

## Otvorena pitanja

Tehnička pitanja koja se mere pre rada (ne traže odluku vlasnika):

1. Da li kopija ima sopstveni naslov ("<naslov> — druga ideja") ili ga radnik imenuje posle prve
   poruke? Predlog: početni naslov "<naslov> — druga ideja", radnik ga sme preimenovati.
2. Da li se odgovor svakog radnika u consensus rundi danas trajno čuva u logu kao zapis sa tekstom?
   `worker` zapis (`src/state.ts:667`) nema polje sa tekstom odgovora, a put kojim `settleRun`
   upisuje tekstove nije pročitan u celini pri pisanju plana — to se meri pre Faze 2.
3. Fan-out izbor: posle prebacivanja na granu izabranog radnika ostale fan-out grane ostaju dok ih
   vlasnik ne obriše (kao danas); automatsko čišćenje nije u ovom planu.
4. Kopija iz sesije koja je već na `MAX_DEPTH` (3) pravi se kao samostalna sesija sa
   `copiedFrom`; brisanje je ipak hvata (Garancije 4b).
