# Plan: pravila po folderu (11) i LSP definition/references (10)

Dva odvojena dela. Svaki deo je samostalan: može se raditi, testirati i
isporučiti bez drugog. Deo (11) menja KADA se projektna pravila učitavaju
(tek kad radnik uđe u folder), deo (10) dodaje NOV alat za pronalaženje
stvarnih poziva jedne funkcije preko jezičkog servera.

Reference na postojeći kod su proverene čitanjem fajlova na grani
`wip/session-99ad8c83` (2026-11-28). Brojevi linija važe za to stanje.

---

# Deo 1 — (11) Učitaj pravila tek kad radnik uđe u konkretan folder

Uzor: Gemini CLI — pri pristupu fajlu pronalazi uputstva (`GEMINI.md`) za
njegov direktorijum, umesto da sve uputstva projekta drži stalno u kontekstu
(https://raw.githubusercontent.com/google-gemini/gemini-cli/HEAD/docs/cli/gemini-md.md).

## Cilj

Radnik koji čita ili menja fajl u `frontend/` dobije uputstva za `frontend/`,
a radnik koji radi u `baza/` dobije uputstva za `baza/` — u trenutku kad
folder prvi put dodirne, bez da oba skupa uputstava stoje u kontekstu cele
sesije. Danas se učitavaju samo tri fajla sa korena repozitorijuma; pravilo
koje važi samo za jedan podfolder (npr. „migracije se pišu samo kroz
scripts/migrate.ps1" u `baza/`) radnik nikad ne vidi, ili bi moralo da stoji
u korenskom fajlu i troši kontekst svakoj sesiji.

## Postojeće stanje (putanje i linije)

- `src/knowledge.ts:169-206` — dokumentacioni komentar i funkcija
  `loadProjectRules(root, exclude)` (potpis na `src/knowledge.ts:184`).
  Čita TAČNO tri fajla, sva na korenu: `<root>/CLAUDE.md`,
  `<root>/.claude/CLAUDE.md`, `<root>/CLAUDE.local.md`. Podfolderi se ne
  posećuju. `exclude` sprečava dvostruko učitavanje globalnog
  `~/.claude/CLAUDE.md` kad sesija radi unutar samog `~/.claude`.
- `src/context-engine.ts:85-140` — `ContextEngine.prepare()` učitava ta
  pravila SVEŽA NA SVAKI POTEZ (`prepare` se zove po potezu): `topOf(here)`
  na liniji 100 (checkout top, ne main checkout, sa deadline-om), poziv
  `loadProjectRules(topDir, ...)` na liniji 109, keš poslednjeg uspešnog
  učitavanja `lastRules` na liniji 340 kao fallback kad git ne odgovori.
- `src/deadline.ts:60-61` — `PREP_DEADLINE_MS.projectRules = 10_000`.
- `src/knowledge.ts:820-822` — `buildContext` ubacuje svaki fajl pravila kao
  sekciju `# Project rules (<path>)`, celu, posle stajaćih pravila.
- `src/project-rules.test.ts` — postojeći testovi: redosled tri fajla,
  odsustvo je normalno, globalni fajl se ne učitava dvaput, sekcija u pack-u.
- `src/tools.ts:792` — `execute()`: jedna tačka kroz koju prolaze svi
  fajl-alati (`read`, `edit`, `write`, `grep`, `glob`, `list`); putanje se
  razrešavaju relativno na `ctx.workDir`.
- `src/agent-loop.ts:3215` — mesto gde loop poziva `execute()` za svaki tool
  call; alternativna, jedna jedina tačka za hvatanje „ulaska u folder".

Zaključak stanja: mehanizam učitavanja postoji i radi per-folder bez izmene
(`loadProjectRules` prima bilo koji `root`), ali se zove samo za koren
checkouta, jednom po potezu, pre bilo kakvog rada.

## Dizajn

**Odluke vlasnika (2026-11-28).** Po folderu važe `CLAUDE.md`, `AGENTS.md`
i `GEMINI.md`, a `.claude/CLAUDE.md` važi i u podfolderu, isto kao na
korenu. Redosled i prioritet unutar jednog foldera prepisuju se iz
ponašanja na korenu, ne izmišljaju se.

**Ne piše se paralelni učitavač.** Postojeći `loadProjectRules(root,
exclude)` (`src/knowledge.ts:183-206`) već radi za bilo koji folder; on se
proširuje jednim opcionim parametrom: spisak imena fajlova. Bez tog
parametra spisak je današnja korenska trojka, pa koren ostaje bajt za bajt
isti (isti fajlovi, isti redosled, isti `skipped`, isti `exclude`). Za
podfolder se prosleđuje spisak `FOLDER_RULE_FILES`:

1. `CLAUDE.md`
2. `.claude/CLAUDE.md`
3. `CLAUDE.local.md`
4. `AGENTS.md`
5. `GEMINI.md`

Prva tri su tačno korenski redosled (`src/knowledge.ts:189`). `AGENTS.md`
i `GEMINI.md` dolaze posle njih: na korenu se ne čitaju, pa nema korenskog
pravila koje bi ih stavilo ispred. Prioritet je onaj koji koren već ima —
kasnije učitan fajl je kasnije u kontekstu i, kao i projektna pravila
posle stajaćih (`src/knowledge.ts:816-818`), čita se kao specifičniji.
Prazan fajl se preskače, odsustvo nije upozorenje, svaka druga greška ide
u `skipped` — sve to već radi u `loadProjectRules`, ne piše se ponovo.

**Otkrivanje.** Nova tanka funkcija `folderRulesFor(checkoutTop, filePath,
seen)` u novom modulu: za putanju koju alat upravo dira prolazi foldere od
PRVOG PODFOLDERA ispod korena checkouta do foldera tog fajla (uključivo) i
za svaki zove `loadProjectRules(folder, exclude, FOLDER_RULE_FILES)`. Sam
koren se nikad ne posećuje — njega već učitava `prepare()`
(`src/context-engine.ts:109`), pa ne može biti duplikata korena.

**Bez duplikata.** Tri straže, sve u `seen` skupu po sesiji:
- ista putanja (normalizovana kao `norm` u `loadProjectRules`) se ne
  učitava dvaput — ni u istom folderu, ni pri ponovnom ulasku;
- ista stvarna datoteka (`realpath`) pod dva imena — čest obrazac je
  `AGENTS.md` kao symlink ili kopija na `CLAUDE.md` — učitava se jednom;
- isti tekst (hash sadržaja) u dva fajla istog foldera ide jednom, uz
  napomenu da drugi fajl ima isti sadržaj.
`exclude` (globalni `~/.claude/CLAUDE.md`) se prosleđuje i ovde, kao na
korenu.

**Kočnica za duboka stabla.** Pored limita po fajlu, ukupan budžet
folder-pravila po sesiji (predlog: isti red veličine kao korenska pravila
ovog repoa, ~8 KB); preko budžeta se ne seče tiho, nego se u rezultat upiše
imenovana linija „FOLDER RULES NOT ATTACHED: <putanja> (budžet sesije
potrošen)" i ista stavka u `skipped`, pa se vidi na panelu.

**Nasleđivanje i prioritet.** Korenska pravila (već učitana kroz
`prepare()`) važe svuda; folder-pravila se DODAJU, ne zamenjuju. Dublji
folder je specifičniji i pobeđuje na sukobu sa plićim — isti princip koji
globalni fajl već ima prema repozitorijumu (`src/knowledge.ts:816-818`
komentar: „the repo's word on its own facts is the later, more specific
one"). Ni jedan nivo ne sme da pregazi stajaća pravila vlasnika — ona su
binding iznad svega (isto pravilo koje danas štiti i projektna pravila).

**Kada se ubacuje.** Odmah, uz rezultat alata koji je folder prvi put
dodirao: na vrh rezultata ide označena sekcija
`FOLDER RULES (<putanja>/CLAUDE.md): ...` — isti obrazac kojim `diagnostics`
dodaje napomene uz rezultat. Radnik pravilo vidi U TRENUTKU ulaska, ne
tek sledećeg poteza. Ubrizgavanje kroz context pack sledećeg poteza je
odbačena varijanta: pravilo bi stiglo posle prvog editovanja.

**Keš.** Pravila se dodaju jednom u kontekst poteza. Posle sažimanja istorije alat može ponovo da ih priloži. Novi potez ponovo proverava verziju na zajedničkoj grani.

**Provera izvora.** Tekst ulazi u kontekst kad odgovara verziji na `development`, odnosno na `origin/HEAD` ako `development` ne postoji. Rezultat alata navodi koji fajl nije priložen kad zajednička grana nije dostupna ili se tekst razlikuje. Commit na radnoj grani sam po sebi ne menja projektna pravila. Uputstva iz `.git` i `node_modules` se preskaču.

**Bezbednost.** Sadržaj folder-fajla je sadržaj repozitorijuma — ista klasa
prompt-injection površine kao korenski CLAUDE.md, samo veća: zato sekcija
nosi jasnu oznaku izvora (putanju), veličina po fajlu se seče na isti
limit koji `buildContext` već primenjuje na korenska pravila, a foldere van
checkouta sesije (drugi repoi, `..` izlasci, junction-i) otkrivanje ne
posećuje — isto ograničenje koje `execute()` već sprovodi kroz `abs()` i
policy.

**Šta se NE menja.** `prepare()` i korenska trojka fajlova ostaju kakvi jesu
— korenska pravila su i dalje učitana unapred, jer važe za ceo repo.
`loadProjectRules` dobija samo opcioni parametar sa spiskom imena; bez
njega radi tačno kao danas, pa se postojeći pozivi (`context-engine.ts:109`,
`context-service.test.ts:71`) ne diraju.

## Koraci izmene po fajlovima

0. `src/knowledge.ts` (`loadProjectRules`, linija 183) — opcioni treći
   parametar `files` (podrazumevano današnja trojka) i izvezena konstanta
   `FOLDER_RULE_FILES` (pet imena gore). Petlja na liniji 189 ide po
   `files` umesto po ugrađenom nizu. Ništa drugo.
1. `src/folder-rules.ts` (novo) — `folderRulesFor()`: lanac foldera od
   prvog podfoldera do fajla, za svaki poziv proširenog
   `loadProjectRules`, `seen` skup (putanja, realpath, hash teksta),
   budžet sesije, keš sa `mtimeMs` poništavanjem, formatiranje sekcije za
   ubrizgavanje.
2. `src/tools.ts` (`execute()`, linija 792) — posle uspešnog `read`, `edit`,
   `write`, `grep`, `glob`, `list` poziva sa putanjom: poziv
   `folderRulesFor()` za tu putanju; ako vrati nova pravila, prependovati
   sekciju na `content` rezultata. Alati bez putanje (`bash`, `diagnostics`
   bez paths) se ne diraju.
3. `src/tools.ts` (definicije alata, ~linija 321 oblast) — jedna rečenica u
   opisima fajl-alata: „entering a folder may attach its CLAUDE.md rules to
   the result".
4. `src/agent-loop.ts` — bez izmene ako se hvata u `execute()` (korak 2);
   linija 3215 ostaje jedina tačka kroz koju sve prolazi, što je i razlog
   što hook u `execute()` pokriva sve alate odjednom.
5. `src/folder-rules.test.ts` (novo) — testovi ispod.
6. `src/project-rules.test.ts` — jedan novi test: korenska pravila i
   folder-pravila stižu zajedno, koren prvi.

Bez novih zavisnosti, bez migracija, bez izmene `policy.ts` (otkrivanje je
read-only, unutar već dozvoljenog foldera).

## Testovi

- Lanac foldera: fajl u `a/b/c.ts` prijavljuje pravila iz `a/` pa `a/b/`,
  redom od plićeg ka dubljem; koren se ne prijavljuje (već je u `prepare()`).
- Svako ime u podfolderu: po jedan test da se u podfolderu učita
  `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` i `.claude/CLAUDE.md`, i jedan da
  se sva četiri (plus `CLAUDE.local.md`) u istom folderu učitaju tačno
  redosledom `FOLDER_RULE_FILES`.
- Bez duplikata: (a) ponovni ulazak u isti folder ne vraća ništa; (b)
  `AGENTS.md` sa istim tekstom kao `CLAUDE.md` u istom folderu ide jednom;
  (c) fajl u korenu se nikad ne pojavljuje kao folder-pravilo; (d) isti
  fajl dohvaćen preko dve putanje (`a/../a/x.ts`) ide jednom.
- Koren nepromenjen: postojeća četiri testa u `src/project-rules.test.ts`
  prolaze bez izmene, plus jedan nov: `AGENTS.md` i `GEMINI.md` na korenu
  se i dalje NE čitaju kroz `loadProjectRules(root)` bez parametra.
- Budžet sesije: deset foldera sa pravilima preko budžeta daje imenovanu
  liniju i `skipped` stavku, ne tiho sečenje.
- Keš: drugi ulazak u isti folder ne vraća ništa; promenjen `mtimeMs`
  vraća ponovo samo taj folder.
- Odsustvo je normalno: folder bez CLAUDE.md ne daje ništa i ne upozorava
  (isto pravilo kao `project-rules.test.ts:26-29`).
- Globalni fajl se ne pojavljuje kao folder-pravilo kad sesija radi u
  `~/.claude` (proširenje postojećeg `exclude` mehanizma).
- Limit veličine: predugačak folder-fajl je sečen i sečenje je naznačeno.
- Putanja van checkouta (npr. `../drugi-repo/x.ts`) ne okida otkrivanje.
- Integracioni: `execute()` nad `read` u fixture repo-u sa ugnježdenim
  CLAUDE.md vraća rezultat sa FOLDER RULES sekcijom na početku.

## Provera prihvatanja

Fixture projekat sa dva STVARNO različita skupa uputstava:

- `frontend/CLAUDE.md`: „komponente se pišu samo kao function components;
  stil isključivo kroz Tailwind klase, nikad inline style"
- `baza/CLAUDE.md`: „migracije se pišu samo kroz scripts/migrate.ps1; nikad
  ručno u Supabase SQL editoru"

Scenariji koji moraju da prođu:

1. Radnik otvori `frontend/src/App.tsx` → u rezultatu stižu frontend
   uputstva; uputstvo o migracijama NIJE nigde u potezu.
2. Radnik zatim otvori `baza/migrations/001.sql` → stižu uputstva za bazu;
   frontend uputstva se NE ponavljaju.
3. Radnik koji ne dodirne nijedan podfolder ne vidi nijedno folder-pravilo
   (kontekst se ne uvećava besplatno).
4. Oba skupa su u kontekstu istovremeno samo ako je radnik stvarno ušao u
   oba foldera.

## Rizici

- **Prompt injection kroz više fajlova.** Veća površina nego danas: svaki
  podfolder može nositi tekst koji model čita kao pravilo. Ublaženo
  oznakom izvora i istim tretmanom kao postojeća projektna pravila, ali ne
  otklonjeno — kao i danas za korenski fajl.
- **Konfliktna pravila.** Dva foldera sa suprotnim uputstvima: radnik mora
  da zna da dublje pobeđuje; bez jasne oznake redosleda u sekciji ovo je
  tihi izvor pogrešnih odluka.
- **Rast konteksta kod „skakanja" po repo-u.** Sesija koja dira deset
  foldera nosi deset sekcija. Keš sprečava ponavljanje, ali ne i zbir;
  limit po fajlu je jedina kočnica.
- **Lažni osećaj pokrivenosti.** Folder bez CLAUDE.md izgleda isto kao
  folder čija pravila nisu učitana zbog greške — greške čitanja moraju ići
  u `skipped` i na panel, isto kao danas (`knowledge.ts:199-204`).

## Procena

3–5 dana: novi modul sa kešom (1–1.5 d), hook u `execute()` i format
sekcije (0.5–1 d), testovi uključujući fixture sa dva skupa uputstava
(1 d), mjerenje rasta konteksta na stvarnim sesijama i doterivanje limita
(0.5–1.5 d).

## Uslov za početak

Preduslova nema: deo (11) se može početi odmah i ne zavisi od dela (10)
(različiti fajlovi, različiti mehanizmi). Imena fajlova i `.claude/CLAUDE.md`
po podfolderu vlasnik je odlučio 2026-11-28 (vidi Dizajn), pa nijedno
pitanje ne blokira početak.

Dokaz da je (11) gotov: testovi iz sekcije Testovi (svako od četiri imena
u podfolderu, nema duplikata, koren nepromenjen) i zelen postojeći test
paket.

## Otvorena pitanja

Rešeno 2026-11-28: imena su `CLAUDE.md` + `AGENTS.md` + `GEMINI.md`;
`.claude/CLAUDE.md` važi i po podfolderu, isto kao na korenu.

Ostaje otvoreno:

1. Da li i KOREN treba da čita `AGENTS.md` i `GEMINI.md`? Ovaj plan to ne
   radi, da bi ponašanje na korenu ostalo nepromenjeno; to bi bila posebna,
   mala izmena podrazumevanog spiska u `loadProjectRules`.
2. Budžet folder-pravila po sesiji: predlog ~8 KB ukupno — izmeriti na
   stvarnim sesijama pre nego što se zaključa.
3. Da li `bash` komanda koja menja fajl u novom folderu treba da okine
   otkrivanje, ili ostaje samo na fajl-alatima (predlog: samo fajl-alati)?
4. `AGENTS.override.md` (Codex ga čita, `src/box-runner.ts:408`): ostaje
   van spiska dok ga neki repo stvarno ne koristi.

---

# Deo 2 — (10) Nađi sva stvarna mesta upotrebe jedne funkcije

Uzor: OpenCode eksperimentalni `lsp` alat — upit jezičkom serveru za
definiciju i pozivaoce, tako da se razlikuju dve funkcije istog imena
(https://opencode.ai/v1/docs/tools.md).

## Cilj

Radnik pita „gde je definisana ova funkcija" i „ko je sve poziva" i dobije
odgovor koji RAZLIKUJE dve funkcije istog imena — po poziciji (fajl, linija,
kolona), ne po tekstu. Današnji `grep` na ime funkcije vraća i pozive
istimennjaka, komentare i stringove; radnik onda ručno filtrira, i to je
korak gde se gube stvarni pozivi ili uhvate lažni.

## Postojeće stanje (putanje i linije)

- `src/diagnostics.ts` (ceo fajl, 240 linija) — postojeća veza sa
  „jezičkim" alatima: `runDiagnostics()` (linija 226) pokreće repo-ov
  `tsc` i `eslint` kroz `runProcess` i parsira njihov tekstualni izlaz.
  Čita samo GREŠKE; nema upita o simbolima. Komentar na liniji 4
  (`diagnostics.ts:4`) pominje language server samo kao poređenje sa VS
  Code-om — Senka ga ne koristi.
- `src/tools.ts:321-330` — definicija alata `diagnostics` (ime, opis,
  parametar `paths`).
- `src/tools.ts:901-905` — dispatch `case 'diagnostics'` u `execute()`.
- `src/policy.ts:343-344` — `diagnostics` je dozvoljen i u plan modu
  (read-only alat).
- `src/diagnostics.test.ts` — testovi parsiranja i pokrivenosti programa.
- LSP: u repou NE POSTOJI nikakav klijent ni pokretanje jezičkog servera —
  grep za `language server|languageServer|lsp|LSP` kroz `src/` pogađa samo
  pomenuti komentar u `diagnostics.ts:4`. Sve što ovaj deo dodaje je novo.

Zaključak stanja: Senka već zna da pokrene repo-ove binarne alate iz
`node_modules` i da njihov izlaz čita kao tekst; ne zna da vodi
dvosmerni JSON-RPC razgovor sa serverom ni da pita za simbole.

## Dizajn

**Odluke vlasnika (2026-11-28).** (a) Prvo merenje, pa odluka — vidi
„Uslov za početak"; ništa iz ovog Dizajna se ne gradi pre tabele
merenja. (b) Ako merenje i odluka budu potvrdni: `typescript-language-server`
je Senkina zavisnost (u Senkinom `package.json`), nikad globalna instalacija
i nikad iz korisnikovog projekta. (c) Alat se uključuje odmah za sve sesije,
bez eksperimentalne zastavice.

**Pokretanje servera.** Novi modul `src/lsp-client.ts`: po radnom folderu
sesije lenjo pokreće `typescript-language-server` iz Senkinog
`node_modules` (nikad iz repoa koji se pregleda) preko stdio. TypeScript
koji server koristi je takođe Senkin (`typescript` je već Senkina
zavisnost, `package.json:21`, a `tsserver` je već u `node_modules/.bin`),
pa odgovor ne zavisi od toga šta je korisnik instalirao, govori LSP (JSON-RPC):
`initialize` sa `rootUri` radnog foldera, `textDocument/definition`,
`textDocument/references` i `shutdown` + `exit`. Server se pokreće na prvi
upit i gasi posle perioda mirovanja ili pri gašenju daemona.

**Capability i fallback.** Posle `initialize` rukovanja čita se
`ServerCapabilities`: ako server ne nudi `definitionProvider` /
`referencesProvider`, alat to kaže kao svoj izlaz („server X ne nudi
references") — isti princip kao `diagnostics`: svaki način da se ne odgovori
se imenuje, nikad tiho „nema rezultata". Ako server ne postoji, ne može da
se pokrene, ili poziv istekne, alat vraća fallback: današnji grep po imenu,
JASNO označen kao „tekstualna pretraga, nije provereno jezičkim serverom" —
da se lažna pozitivna pogađanja istoimennjaka ne prodaju kao stvarni pozivi.

**Razlikovanje istoimenih funkcija.** Ulaz alata je pozicija
(`path`, `line`, `col` — npr. mesto poziva ili ime u definiciji), ne gol
string. `definition` sa te pozicije vraća TAČAN simbol; `references` sa iste
pozicije vraća samo pozivaoce TOG simbola. Dve funkcije `format` u
`a.ts` i `b.ts` daju različite odgovore jer server radi po simbolu, ne po
tekstu. Bez `path:line:col` alat odbija sa uputstvom da se prvo nađe
definicija (grep-om ili `definition` sa pozicije poziva).

**Novo oruđe, ne proširenje `diagnostics`.** `diagnostics` odgovara „šta je
pokvareno" i to radi dobro; simboli su drugo pitanje. Nov alat `symbol`
(akcije: `definition`, `references`) u `src/tools.ts`, dozvoljen i u plan
modu (read-only, ista klasa kao `diagnostics` u `policy.ts:343`).

**Životni ciklus i granice.** Jedan server po radnom folderu, u mapi
procesa uz ostale Senkine procese; gasi se sa sesijom i podleže istim
pravilima čišćenja kao pozadinski procesi. Timeout po zahtevu (kao
`tscTimeoutMs` u `diagnostics.ts`); server koji ne odgovori se ubija i
prijavljuje, ne čeka se beskonačno. Dokument se serveru šalje kao
`textDocument/didOpen` sa sadržajem sa diska u trenutku upita — bez keširanja
stanja fajla, da odgovor ne zaostaje za editovanim kodom.

## Koraci izmene po fajlovima

1. `src/lsp-client.ts` (novo) — stdio JSON-RPC klijent: spawn, `initialize`,
   `definition`, `references`, timeout, gašenje; mapa servera po folderu.
2. `src/symbol.ts` (novo) — logika alata: validacija pozicije, poziv klijenta,
   formatiranje odgovora (fajl:linija:kolona + okolni red koda), fallback na
   grep sa oznakom, imenovanje svakog neuspeha.
3. `src/tools.ts` — definicija alata `symbol` (pored `diagnostics`, ~linija
   321) i dispatch u `execute()` (pored linije 901).
4. `src/policy.ts` — `symbol` u listu read-only alata dozvoljenih i u plan
   modu (pored `diagnostics`, linija 344).
5. `src/agent-loop.ts:111` — `symbol` u listu alata koja se tamo vodi
   (ista lista koja danas imenuje `diagnostics`).
6. `src/lsp-client.test.ts`, `src/symbol.test.ts` (novo) — testovi ispod.
7. `docs/BOUNDARIES.md` — jedna rečenica: Senka sada vodi LSP razgovor
   (dokument koji `diagnostics.ts:6-8` pominje kao razlog zašto nema editora;
   odluka se menja svesno, ne ćutke).

8. `package.json` / `package-lock.json` — `typescript-language-server` kao
   Senkina zavisnost (odluka vlasnika). Dodaje se TEK posle potvrdnog
   merenja; danas ga nema ni u Senki ni u `node_modules/.bin` (provereno
   2026-11-28: tu su samo `tsc` i `tsserver`).

Bez eksperimentalne zastavice: alat je u spisku alata svih sesija od prvog
commita (odluka vlasnika). Zato fallback na imenovan grep mora raditi od
prvog dana — sesija u repou bez TypeScript-a ne sme dobiti grešku umesto
odgovora.

## Testovi

- Fake LSP server (mali node skript u testu koji govori JSON-RPC po stdio):
  `initialize` handshake, `definition` i `references` odgovori, timeout,
  server koji umre usred poziva — svaki slučaj ima imenovan izlaz.
- Dve istoimene funkcije: fixture sa `export function format(...)` u `a.ts`
  i `b.ts`; `references` sa pozicije u `a.ts` vraća samo pozivaoce iz `a.ts`
  (i fajlove koji uvoze `a.ts`), ne pozivaoce `b.ts` verzije.
- Fallback: folder bez servera → grep odgovor sa oznakom da nije provereno
  jezičkim serverom.
- Capability: server bez `referencesProvider` → imenovan odgovor, ne
  prazan spisak.
- Integracioni (označen kao spor, po uzoru na
  `diagnostics.test.ts:77` koji zavisi od instaliranog typescripta):
  pravi `typescript-language-server` nad fixture repo-om.

## Provera prihvatanja

Fixture repo sa dve STVARNO istoimene funkcije:

- `src/invoice/format.ts` — `export function format(amount: number): string`
  (formatira novac), pozvana iz `src/invoice/print.ts` i `src/invoice/pdf.ts`.
- `src/date/format.ts` — `export function format(d: Date): string`
  (formatira datum), pozvana iz `src/date/header.ts`.

Scenariji koji moraju da prođu:

1. `symbol references` na poziciji unutar `src/invoice/format.ts` vraća
   TAČNO `print.ts` i `pdf.ts` — i ne vraća `header.ts`.
2. `symbol definition` sa pozicije poziva u `header.ts` vraća
   `src/date/format.ts`, ne `src/invoice/format.ts`.
3. `grep format` bi u istom repo-u vratio sve četiri lokacije pomešano —
   razlika između toga i odgovora alata je upravo ono što se dokazuje.
4. Ugašen/nepostojeći server → odgovor koji to imenuje, sa grep fallback-om
   označenim kao neproveren.

## Rizici

- **Ugraditi server pre merenja.** Nova zavisnost i nov alat u svim
  sesijama bez zastavice teško se vraćaju. Zato redosled nije pregovaran:
  tabela merenja, odluka vlasnika, tek onda `package.json` i kod.
- **Merenje na nameštenim primerima.** Ne vredi; funkcije moraju biti iz
  stvarnog koda, sa ručno proverenim stvarnim pozivima.
- **Zamišljen LSP.** Ne izvoditi mogućnost pozivanja servera
  iz čitanja `diagnostics` grešaka — `tsc` izlaz ne dokazuje da server radi.
  Zato prvi korak implementacije je spike: pokrenuti server nad Stvorio
  repo-om (veliki, `tsc -b` sa references) i izmeriti vreme do prvog
  odgovora; ako je minuti, dizajn keširanja projekta se menja pre pisanja
  ostatka.
- **Životni ciklus procesa na Windowsu.** Serveri koji prežive sesiju su
  poznata klasa problema na ovoj mašini (zabeleženi node lanci, incident
  2026-09-29 sa MCP serverima). Gašenje mora biti dokazano testom, ne
  pretpostavljeno.
- **Memorija po radnom folderu.** Više paralelnih sesija × tsserver po
  folderu: svaki server drži ceo program u memoriji. Granica: jedan server
  po folderu, deljen između sesija nad istim folderom, ili tvrd limit.
- **Zastarelo stanje.** Fajl editovan nakon `didOpen` — server odgovara nad
  starim sadržajem. Slanje svežeg sadržaja po upitu ublažava, ali otvara
  pitanje sinkronizacije tokom dužeg upita.
- **Ne-TS fajlovi.** `.sql`, `.md`, edge funkcije u Deno stilu — server ih
  ne pokriva; alat mora reći „nema servera za ovaj fajl", ne grešku.
- **Lažno poverenje.** Odgovor servera izgleda autoritativno i kad je
  projekat delimično učitan (veliki repo, prvi upit). Odgovor treba da
  nosi napomenu dok server ne prijavi da je projekat učitan.

## Procena

4–8 dana: spike sa stvarnim serverom nad velikim repo-om (0.5–1 d), LSP
klijent sa životnim ciklusom (1.5–2 d), alat + format + fallback (1 d),
testovi sa fake serverom i fixture sa istoimenim funkcijama (1 d),
integracioni test i podešavanje timeouta/keširanja (0.5–1.5 d), rezerva za
Windows čišćenje procesa (0.5–1 d).

## Uslov za početak

Vlasnik je izabrao (2026-11-28): prvo merenje, pa odluka. Deo (10) se NE
počinje dok se ne izmeri da postojeći načini i dalje propuštaju stvarne
pozive. Postojeći načini: `grep` po imenu i mapa projekta (graphify graf
znanja, skill `graphify`). Pre merenja se NE dodaje
`typescript-language-server` u zavisnosti i NE pravi se alat.

Procedura merenja (jedini posao prve faze, bez koda u `src/`):

1. Izabrati 5–10 funkcija iz STVARNOG koda Senke i Stvorija koje imaju bar
   jednog istoimenjaka u istom repou (npr. dve `execute`, dve `load`, više
   `norm`/`normPath`). Nameštene primere iz testova ne uzimati.
2. Za svaku utvrditi stvarne pozive: ručno, uz kompajler (TypeScript
   „find references" kroz `tsserver` koji Senka već ima), i svaki poziv
   pogledati okom — taj spisak je merilo.
3. Za istu funkciju zabeležiti šta nađe `grep` po imenu i šta nađe mapa
   projekta (graphify graf repoa; ako grafa nema, to se upiše, ne izmišlja).
4. Rezultat je tabela, jedan red po funkciji:

   | funkcija (fajl) | stvarni pozivi | grep našao | mapa našla | propušteno | lažno pogođeno |
   |---|---|---|---|---|---|

5. Posle tabele se STAJE i odluka ide vlasniku. Ako grep uz mapu nađe sve
   stvarne pozive bez suštinskog šuma, deo (10) se ne radi i nalaz se
   zabeleži. Ako propuštaju ili mešaju istoimenjake, gradi se po Dizajnu,
   sa odlukama (b) i (c) iznad.

Bez te tabele nema koda za alat.

### Merenje (2026-11-28, Senka repo, `src/` bez testova)

Stvarni pozivi su iz TypeScript language service-a (`findReferences`, isti
`typescript` paket koji Senka već ima, bez novih zavisnosti; broje se i
import specifikatori). Pretraga je `\bime\(` kroz iste fajlove. Graphify graf
repoa NE postoji (nema `graphify-out/`), a Senkina mapa projekta
(`src/repo-map.ts`) nosi deklaracije, ne mesta poziva — obe kolone za mapu
su zato „nema podatka", ne nula.

| funkcija (fajl) | stvarni pozivi | grep našao | mapa našla | propušteno | lažno pogođeno |
|---|---|---|---|---|---|
| `load` (knowledge.ts) | 7 | 156 | nema podatka | 2 (`loadKnowledge(` — poziv kroz drugo ime) | 148 |
| `load` (hooks.ts) | 3 | 156 | nema podatka | nije izmereno po imenu uvoza | 152 |
| `load` (agents.ts) | 3 | 156 | nema podatka | nije izmereno po imenu uvoza | 152 |
| `load` (images.ts) | 6 | 156 | nema podatka | nije izmereno po imenu uvoza | 149 |
| `parse` (plan.ts) | 6 | 253 | nema podatka | nije izmereno po imenu uvoza | 246 |
| `execute` (tools.ts) | 2 | 12 | nema podatka | 0 | 9 |

**Nalaz:** pretraga po imenu meša istoimenjake (za `load` 148–152 lažna od
156, za `parse` 246 od 253) i promašuje pozive kroz uvoz pod drugim imenom
(`load as loadKnowledge`). To je slučaj „propuštaju ili mešaju istoimenjake"
iz koraka 5. Po ovom planu se ovde STAJE: odluka da se deo (10) gradi je
vlasnikova. Merna skripta je bila privremena (`.scratch/lsp-measure.mjs`).

### Dopunsko merenje (2026-11-28, Stvorio)

Na čistom razvojnom kodu Stvorija (`f94a822a`) TypeScript language service
je povezao simbole sa stvarnim direktnim pozivima u `src/`, bez testova.
Tekstualno brojanje je koristilo ime iza kog sledi otvorena zagrada, bez
deklaracija funkcija. Mapa deklaracija ne daje pozivaoce, a Graphify graf
nije pronađen u pregledanoj radnoj kopiji.

| Funkcija | Direktni pozivi | Tekstualni pogoci | Mapa | Propušteni direktni | Lažni pogoci |
|---|---:|---:|---|---:|---:|
| `formatBytes` (`convert-gate.ts`) | 2 | 11 | nema podatka | 0 | 9 |
| `isWasabiUrl` (`cors-safe-image.ts`) | 4 | 13 | nema podatka | 0 | 9 |
| `isFlux3Draft` (`seedance-draft-ui.ts`) | 4 | 7 | nema podatka | 0 | 3 |
| `needsMeasurement` (`video-measure-queue.ts`) | 0 | 1 | nema podatka | 0 | 1 |

Provereni su svi pronađeni direktni pozivi i njihovi uvozi. U poslednjem
redu postoji i stvarna upotreba funkcije kao argumenta za `filter`, što
pretraga sa otvorenom zagradom propušta. Dopuna potvrđuje razlog za LSP.
Nastavak plana odobrio je ugradnju. Prva verzija je vratila definiciju na malom
projektu za 3,5 s, a na Stvoriju su pojedini hladni upiti istekli i sa 75 s.
Naknadna proba je vratila reference na radnoj kopiji za 31,3 s, od čega je oko
30 s otišlo na učitavanje projekta. Na čistom Stvorio checkout-u (`f94a822a`)
prvi upit kroz alat trajao je 21,9 s. Ponovljeni upiti vratili su iste lokacije
za 411 ms i 192 ms, uključujući oba direktna poziva.

U prototipu na zasebnoj radnoj grani server se ponovo koristi u istom radnom folderu. Upiti su redom, sadržaj
otvorenog dokumenta se osvežava pri svakom upitu, a proces se gasi posle 90 s
mirovanja ili kod neuspeha. Istovremeno mogu raditi najviše tri servera. Rok od
60 s obuhvata čekanje i rad upita. Ako se veliki projekat ne učita u roku, alat
prikazuje tekstualnu rezervu sa oznakom.

## Otvorena pitanja

Rešeno 2026-11-28: server je `typescript-language-server` kao Senkina
zavisnost; alat ide odmah za sve sesije, bez zastavice; prvo merenje, pa
odluka.

Ostaje otvoreno (tek ako merenje bude potvrdno):

1. Imena alata: `symbol` (predlog ovde), `lsp` (kao OpenCode), ili
   proširiti `diagnostics` akcijama?
2. Deljenje jednog servera između sesija nad istim folderom: da (štedi
   memoriju, komplikuje gašenje) ili ne (jednostavnije, skuplje)?
