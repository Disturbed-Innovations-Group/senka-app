# Plan: Odložene mogućnosti (15–17) i potvrda postojećih (18–20)

Ovaj dokument sadrži detaljan plan (bez izmena koda) za tri odložene mogućnosti prioriteta **P4** (stavke 15–17, koje se grade tek uz prvog konkretnog korisnika i izmeren signal potrebe) i potvrdu u kodu za tri mogućnosti koje u Senki već postoje i rade u produkciji (stavke 18–20).

---

## Deonica I — Odložene mogućnosti (P4, raditi tek uz prvog konkretnog korisnika)

---

## 15. Postavi pitanje uz liniju koda u editoru

### Cilj

Omogućiti korisniku da direktno u izvornom fajlu, u bilo kom editoru koji koristi (VS Code, Cursor, Neovim, Zed), ostavi jednolinijski ili blok komentar sa markerom `AI?` (pitanje o kodu na tom mestu) ili `AI!` (zahtev za izmenu koda na tom mestu, uz opciono skupljanje prethodnih `AI` komentara iz jednog ili više fajlova), nakon čega Senka prilikom čuvanja fajla automatski prepoznaje komentar, pokreće potez u aktivnoj sesiji tog repozitorijuma i vraća odgovor ili predlog izmene (uz uklanjanje privremenih `AI` markera iz koda).

### Postojeće stanje

Pročitane putanje i linije u repozitorijumu:

- `extension/package.json` (linije 1–82):
  - Definiše VS Code dodatak `senka` sa webview panelom `senka.chat` (linije 21–29) i komandama `senka.focus`, `senka.askAboutSelection` i `senka.newSession` (linije 31–45).
  - Kontekstni meni editora `editor/context` (linije 47–54) nudi komandu `senka.askAboutSelection` samo kada postoji aktivna selekcija (`"when": "editorHasSelection"`).
  - Podešavanje `senka.reviewWrites` (linije 75–79, podrazumevano `true`) uključuje prikaz svake izmene fajla kao diff-a u editoru pre prihvatanja.
- `extension/src/extension.ts` (linije 1–118, 200–592):
  - Dodatak je svesno dizajniran kao tanak klijent bez sopstvene logike odlučivanja (komentar na linijama 1–11); otkriva lokalni daemon čitanjem `~/.senka/daemon.json` (`discovery()`, linije 64–89) i preuzima deljeni web klijent (`html()`, linije 337–543).
  - `ChatView.askAboutSelection()` (linije 211–228) uzima `vscode.window.activeTextEditor`, proverava da `editor.selection` nije prazna, čita relativnu putanju (`asRelativePath`), raspon linija (`from`, `to`), označeni tekst i `languageId`, fokusira Senka panel i preko `this.post({ type: 'prefill', text: ... })` (linije 223–227) samo popunjava polje za unos poruke (composer) u webview-u — korisnik potom mora ručno da dopiše pitanje u panelu i pritisne slanje.
  - `ChatView.openFile()` (linije 236–256) otvara fajl i centrira traženu liniju u editoru, a `ChatView.reviewProposal()` (linije 264–314) otvara virtuelni diff preko `/api/proposal/${id}` i traži potvrdu (`Apply` / `Reject`) pre upisa na disk.
- `extension/src/inside.ts` (linije 1–12):
  - `insideFolder(folderPath, rel)` normalizuje POSIX putanju i odbija svaku relativnu putanju koja bi preko `../` izašla van korena otvorenog workspace foldera.
- `extension/src/diff.ts` (linije 1–55):
  - `ProposalProvider` i URI šema `SENKA_SCHEME = 'senka-proposal'` služe pre/posle strane predložene izmene u VS Code diff pregledaču bez upisa na disk pre prihvatanja.
- `src/background.ts` (linije 1–100, 780–859) i `docs/CAP-background-procs.md` (linije 1–59):
  - Senka ima pozadinske procese (`bg_start`, `bg_watch`), ali nema ugrađen file-watcher vezan za sesiju koji bi skenirao sačuvane fajlove u radnom stablu za `AI` / `AI?` / `AI!` komentare.

Preuzeti uzor (`https://raw.githubusercontent.com/Aider-AI/aider/HEAD/aider/website/docs/usage/watch.md`):

- Aider sa zastavicom `--watch-files` prati sve fajlove u repozitorijumu i traži jednolinijske komentare (`# ...`, `// ...`, `-- ...`) koji počinju ili se završavaju sa `AI`, `AI!` ili `AI?` (case-insensitive, pa rade i `ai`, `ai!`, `ai?`).
- Komentari sa `AI` (bez `!` i `?`) samo se beleže kao uputstva u kontekstu (i mogu se rasporediti na više mesta u istom ili u više fajlova, ili u višelinijski blok komentara gde bar jedna linija nosi marker).
- Kada korisnik sačuva fajl sa `AI?`, Aider skuplja sve `AI` komentare i odgovara na pitanje; kada sačuva fajl sa `AI!`, Aider skuplja sve `AI` komentare kao koordinisani nalog, menja kod i obavezno briše te `AI` komentare iz koda.

### Dizajn

1. **Dva ulazna puta (VS Code događaj čuvanja + opcioni daemon watcher za ostale editore):**
   - **Put A (primarni, kroz VS Code dodatak):** U `extension/src/extension.ts` registruje se `vscode.workspace.onDidSaveTextDocument` (kontrolisano novim podešavanjem `senka.watchAiComments`, podrazumevano `false` dok ga korisnik ne uključi). Pri čuvanju fajla unutar `workspaceFolders[0]`, dodatak proverava da li sačuvani dokument sadrži okidač (`AI?` ili `AI!`). Ako sadrži, skenira sačuvani fajl (i ostale otvorene/`git status` izmenjene tekstualne fajlove u radnom stablu) za sve prateće `AI` komentare i šalje strukturirani zahtev daemonu (`POST /api/session/<id>/watch-comment` ili kroz postojeći `send` tok u aktivnoj sesiji).
   - **Put B (daemon-side watcher za editore bez VS Code dodatka):** Opcioni prekidač po sesiji (`watchComments: boolean` na `{t: 'mode'}` zapisu u `src/state.ts`) koji u `src/` pokreće lagani watcher nad radnim folderom sesije (`ctx.workDir`), ignorišući `.git/`, `node_modules/`, `dist/`, `state/` i fajlove iz `.gitignore`.
2. **Parser komentara (u `extension/src/inside.ts` i `src/daemon.ts`):**
   - Prepoznaje jednolinijske komentare koji počinju sa `#`, `//` ili `--` i čiji tekst komentara počinje ili se završava tokenom `AI`, `AI?` ili `AI!` (case-insensitive: `/^(?:#|\/\/|--)\s*(?:(ai[!?]?)\b[:\s]*(.*)|(.*?)\s+(ai[!?]?))$/i`).
   - Grupiše uzastopne komentar-linije u jedan blok ako makar jedna linija u bloku nosi `AI`, `AI?` ili `AI!`.
   - Razlikuje tri vrste:
     - `note` (`AI`): čeka okidač; čuva `{ path, startLine, endLine, commentLines, contextAround }`.
     - `question` (`AI?`): okida potez u **read-only / odgovor** režimu (ili prosleđuje uputstvo radniku da samo odgovori na pitanje i opciono ukloni `AI?` komentar, odnosno ostavi kod neizmenjen).
     - `action` (`AI!`): okida potez za izmenu koda koji sakuplja sve aktivne `AI` i `AI!` blokove iz pratnje, prikazuje ih u promptu označene sa `█` uz okolne linije koda (po uzoru na Aiderov format) i nalaže radniku da izvrši tražene izmene i ukloni sve `AI` komentare koje je obradio.
3. **Zaštita od petlje i sudara:**
   - Dok je u sesiji potez već u toku (`isRunning(sessionId)`), novi okidač se odbija sa tihim obaveštenjem u statusnoj traci editora („Senka već radi na potezu u ovoj sesiji").
   - Upisi koje sam Senkin radnik napravi kroz `write`/`edit` ili primenu `ProposalProvider` diff-a označavaju se internim vremenom/hash-om (`lastWorkerWriteAt`), tako da čuvanje fajla koje je izazvala sama Senka nikada ne okine novi krug.
   - Ako je u VS Code-u uključeno `senka.reviewWrites: true`, izmena koju `AI!` proizvede prolazi kroz postojeći `ProposalProvider` (`extension/src/diff.ts`) kao virtuelni diff na odobrenje.

### Koraci izmene po fajlovima

1. `extension/src/inside.ts` (postojeći fajl, linije 1–12, koji se već uvozi i testira iz glavnog test skupa kroz `src/extension-open-file.test.ts:9-11`):
   - Dodati čistu funkciju `extractAiComments(filePath: string, content: string): AiCommentBlock[]` za parsiranje `#`, `//` i `--` komentara sa `AI`, `AI?` i `AI!` na početku ili kraju, uključujući spajanje višelinijskih blokova.
   - Dodati funkciju `formatAiCommentPrompt(blocks: AiCommentBlock[], trigger: 'question' | 'action'): string` koja gradi prompt sa označenim (`█`) linijama komentara, brojevima linija, okolnim kontekstom (±15 linija) i pravilom da `AI!` mora ukloniti `AI` komentare, a `AI?` samo odgovoriti.
2. `extension/package.json` (postojeći fajl, linije 31–80):
   - Dodati podešavanje `senka.watchAiComments` (`boolean`, default `false`, opis: prati čuvanje fajlova sa `AI?` i `AI!` komentarima).
   - Dodati komandu `senka.toggleWatchAiComments` za brzo paljenje/gašenje iz Command Palette-a.
3. `extension/src/extension.ts` (postojeći fajl, linije 211–235 i `activate()` na linijama 574–587):
   - Registrovati `vscode.workspace.onDidSaveTextDocument` listener koji proverava `senka.watchAiComments`, proverava putanju preko `insideFolder`, poziva `extractAiComments`, pronalazi otvorene ili git-modifikovane fajlove sa `AI` komentarima i šalje formatiran nalog aktivnoj sesiji u panelu (`postMessage` / `/api/session/<id>/send`), uz debounce (`300 ms`) i pamćenje hash-a poslednjeg obrađenog okidača.
4. `src/daemon.ts` (postojeći fajl):
   - Podržati opcioni parametar `aiCommentTrigger?: 'question' | 'action'` na ruti slanja poruke sesiji kako bi `question` (`AI?`) automatski radio bez izmene fajlova (poput jednokratnog `planOnly` okvira za taj potez) i kako bi se odbilo duplo okidanje dok je potez u sesiji već u toku.

### Testovi

- `src/extension-open-file.test.ts` (postojeći fajl, linije 1–23, koji već uvozi `../extension/src/inside.ts`):
  - Jedinični testovi za `extractAiComments` i `formatAiCommentPrompt`: `# ... AI!`, `// AI? ...`, `-- ... ai!`, komentari sa malim slovima `ai`/`ai!`/`ai?`, višelinijski blokovi gde samo prva ili poslednja linija nosi `AI!`, kombinacija `AI` komentara u dva fajla gde drugi fajl nosi završni `AI!`.
  - Negativni testovi: reč `"AI"` usred običnog komentara (`// Ovo koristi OpenAI API za poziv`) ili unutar string literala (`const s = "// AI!";`) ne sme da okine parser.
  - Integracioni test za `aiCommentTrigger` protiv privremenog daemona sa stub provajderom: potvrda da `AI?` šalje pitanje bez izmene fajla, da `AI!` šalje sakupljene komentare iz više fajlova sa `█` markerima, i da se poziv odbija dok je potez u sesiji već u toku.

### Provera prihvatanja

1. Uključiti `senka.watchAiComments` u VS Code-u, u fajlu `extension/src/inside.ts` privremeno dopisati `// Šta vraća ova funkcija kada putanja izlazi van foldera? AI?` i sačuvati fajl (`Ctrl+S`).
2. Potvrditi da Senka automatski započinje potez u sesiji tog foldera bez ručnog kopiranja u chat i odgovara na pitanje.
3. U dva fajla dopisati `# AI: Izdvoj pomoćnu proveru...` i `# ...i pozovi je ovde. AI!`, sačuvati drugi fajl i potvrditi da jedan potez dobija oba mesta u promptu, pravi izmenu i briše oba `AI` komentara.

### Rizici

- **Lažni okidači u postojećim komentarima ili stringovima:** Kod koji u komentarima pominje skraćenicu `AI` (npr. `// AI model`) na početku ili kraju linije može slučajno okinuti potez pri čuvanju fajla. Zato samo eksplicitni `AI!` i `AI?` (sa znakom uzvika ili upitnikom na samom početku ili samom kraju linije komentara) smeju biti okidači, dok goli `AI` služi isključivo kao prateća beleška koja bez `AI!` ili `AI?` u tek sačuvanom fajlu ne radi ništa.
- **Beskonačna petlja čuvanja:** Ako radnik ne obriše `AI!` komentar iz fajla prilikom izmene, sledeće čuvanje može ponovo okinuti isti nalog. Daemon mora pamtiti hash poslednjeg obrađenog `(path, line, commentText)` okidača i ignorisati identičan nepromenjen okidač dok se tekst komentara ne promeni.
- **Potrošnja tokena bez nadzora:** Slučajno `Ctrl+S` sa ostavljenim `AI!` okida pravi model; zato je opcija podrazumevano isključena (`default: false`) i zahteva svesno uključenje.

### Procena

**2–4 dana** (1 dan parser i testovi graničnih slučajeva za `#`/`//`/`--` i blok komentare, 1 dan daemon ruta i integracija sa VS Code `onDidSaveTextDocument`, 0.5–2 dana zaštita od duplog okidanja, uklanjanje `AI?` komentara i UX u panelu).

### Signal koji opravdava početak

- Konkretan korisnik (vlasnik ili član tima) koji svakodnevno radi u VS Code-u ili drugom editoru bez otvorenog Senka bočnog panela zatraži rad direktno iz koda zato što mu postojeća komanda `Senka: Ask about the selection` (`extension/src/extension.ts:211-228`) traži previše prebacivanja fokusa između editora i chat polja, ili želi da koordinira izmenu na 3+ mesta u kodu pre jednog okidanja.

### Otvorena pitanja

1. Da li pri okidanju `AI?` (samo pitanje) Senka treba sama da ukloni `AI?` komentar iz fajla čim pročita pitanje, ili da fajl uopšte ne dira na disku kako ne bi pravila diff u editoru?
2. Da li `AI` beleške (bez `!` i `?`) treba tražiti u svim praćenim fajlovima repozitorijuma (`git ls-files`) ili samo u fajlovima koji imaju nekomitovane izmene (`git status`) i trenutno otvorenim tabovima editora (radi brzine na velikim repozitorijumima)?
3. Da li za korisnike van VS Code-a (npr. Neovim/Zed) odmah graditi i daemon-side `fs.watch` nad worktree-om, ili u prvoj iteraciji podržati samo VS Code `onDidSaveTextDocument`?

---

## 16. Sačuvaj imenovanu ulogu za radnika

### Cilj

Omogućiti vlasniku i timu da definišu, sačuvaju i u UI-ju ili kroz razgovor izaberu imenovanu ulogu (profil asistenta / agenta) koja spaja sopstveno sistemsko uputstvo, preferirani model (i dubinu razmišljanja), režim upotrebe (`primary` za celu sesiju, `subagent` za delegirane podzadatke ili `all` za oba) i suženi skup dozvoljenih alata — kako na nivou mašine tako i na nivou pojedinačnog repozitorijuma i tima.

### Postojeće stanje

Pročitane putanje i linije u repozitorijumu:

- `src/agents.ts` (linije 1–251):
  - Senka **već ima ugrađeno jezgro za imenovane sub-agente**! Modul čita direktorijum markdown fajlova (`<name>.md` ili `<name>/AGENT.md`, funkcija `load(dir)` na linijama 90–148) sa YAML frontmatter-om (`name`, `description`, `model`, `tools`) i telom dokumenta kao `instructions`.
  - Strogo bezbednosno pravilo na linijama 16–30 i u `narrowTools(line)` (linije 169–215): lista alata u agentu je **plafon, nikad proširenje dozvola** (*"THE TOOL LIST IS A CEILING, NEVER A GRANT"*). Može samo da suzi `DELEGATE_TOOLS` (linije 37–47: `read`, `read_many`, `list`, `grep`, `glob`, `fetch`, `plan`, `recall`, `done`) ili `DELEGATE_WRITE_TOOLS` (linija 50: dodaje `write`), i uvek zadržava `done`.
  - `find(agents, name)` (linije 225–238) traži tačno poklapanje, case-insensitive ili jedinstven prefiks; `catalogue(agents)` (linije 247–250) pravi sažet katalog (`ime -- opis`) za opis alata.
- `src/delegate.ts` (linije 1–400):
  - `DelegateOptions.agent` (linije 79–85), `READ_ONLY`, `READ_AND_WRITE`, `READ_WRITE_EDIT`, `WRITE_DELEGATE_TOOLS` (linije 124–154).
  - `delegateTool(agents, opts)` (linije 186–277) ugrađuje katalog imenovanih agenata u opis alata `delegate` i nudi `agent` enum parametar (linije 266–272).
  - `delegate(opts)` (linije 311–400) preseca dozvoljene alate pozivaoca sa `opts.agent.tools` (linije 323–336) i dodaje `--- You are acting as "<name>". ---` + `opts.agent.instructions` na **kraj** sistemskog prompta (linije 366–369), posle opštih pravila delegata, tako da uloga ne može da poništi osnovna pravila.
- `src/write-delegate.ts` (linije 1–200):
  - `WriteDelegateOptions` (linije 162–185) prihvata `agent?: DelegateOptions['agent']` i izvršava delegata koji menja kod u izolovanom git worktree-u i grani `delegate/<session>/<n>`, uz obavezni `runProof` posle završetka i `adopt` cherry-pick (`DelegateBranches`, linije 106–134).
- `src/daemon.ts` (linije 52, 682–685, 1357–1365, 2825–2830, 3870–3929, 10166–10171, 16545–16615, 17179–17180):
  - Pri pokretanju daemona (`linija 17180`), `agentsDir` je podešen na `join(claudeDir, 'agents')` (`~/.claude/agents`), a `loadAgents` se izvršava samo jednom pri `start()` (linije 10166–10171).
  - U `delegateFor()` (linije 3899–3925), daemon pronalazi imenovanog agenta i koristi `agent.model` kao preferirani provajder (`preferred`), sa automatskim fallback-om na dostupnog radnika ako preferirani provajder hladi ili nema ključ.
  - U `POST /api/session/<id>/mode` (linije 16555–16570), sesija već može da pinuje `pick: { provider, model?, effort? }` na `{t: 'mode'}` zapisu, ali ne može da pinuje imenovanu ulogu (`agent`).
- `src/supervisor.ts` (linije 1–80):
  - Fiksna ugrađena uloga supervizora (`SUPERVISOR_ORDER`, `gatePrompt`) za `hard` i `frontier` zadatke (DIRECTION pre rada, REVIEW posle rada).
- `src/skills.ts` (linije 1–200) i `src/team-skills.ts` (linije 1–100):
  - Za skilove već postoji višeslojno indeksiranje iz četiri izvora (`user`, `plugin`, `repo` u `.claude/skills`, `team` u `<stateRoot>/team-skills/<teamId>`) i alat `create_skill` za bezbedan atomični upis, dok za `agents` u `src/agents.ts` postoji samo čitanje iz jednog lokalnog foldera (`~/.claude/agents`).
- `docs/PLAN-playbooks.md` (linije 1–300) i `src/playbooks.ts` (linije 1–100):
  - Playbook (`state/playbooks.json`) vezuje sesiju za `workDir`, `brief`, `skills` i `memories`, ali nema polje za imenovanu ulogu radnika (`agent`), preferirani model ili maksimalan broj koraka.

Preuzeti uzor (`https://opencode.ai/docs/agents.md`):

- OpenCode definiše agente kao Markdown fajlove sa YAML frontmatter-om u `~/.config/opencode/agents/<name>.md` (globalno) i `.opencode/agents/<name>.md` (po projektu, uključujući podfoldere `team/reviewer`), ili u JSONC konfiguraciji.
- Svaki agent spaja: `description`, `mode` (`primary` za glavnog radnika sesije, `subagent` samo za podzadatke, `all` za oba), `model` (`provider/model#variant`), `system` prompt (telo Markdown fajla), `permissions` (pravila `action` / `resource` / `effect`: `allow` | `ask` | `deny`), `steps` (maksimalan broj koraka pre tekstualnog rezimea), `hidden`, `color` i `disabled`.

### Dizajn

Pošto Senka već ima `src/agents.ts` za `subagent` uloge iz `~/.claude/agents`, proširenje do punog koncepta imenovanih uloga gradi se nad postojećim `src/agents.ts` bez dupliranja mehanizma:

1. **Proširenje `Agent` modela u `src/agents.ts`:**
   - Dodati opciona frontmatter polja u `Agent` interfejs:
     - `mode?: 'primary' | 'subagent' | 'all'` (podrazumevano `'subagent'` radi 100% kompatibilnosti sa postojećim fajlovima u `~/.claude/agents`).
     - `effort?: 'low' | 'medium' | 'high' | 'max'` (ili sufiks `#high` na `model: provider/model#effort` po uzoru na OpenCode).
     - `maxSteps?: number` (pozitivan ceo broj, ograničen gornjim plafonom sesije/delegata, po uzoru na OpenCode `steps`).
     - `color?: string` (`#rrggbb` za prikaz bedža u UI-ju).
     - `source?: 'user' | 'repo' | 'team'` (odakle je uloga učitana).
   - Zadržati osnovno bezbednosno pravilo Senke: **uloga nikada ne proširuje `policy.ts` dozvole**. Lista `tools` u ulozi može samo da suzi alate koji su u tom režimu već dozvoljeni (za `subagent` presek sa `DELEGATE_TOOLS`/`WRITE_DELEGATE_TOOLS`; za `primary` sesiju presek sa alatima glavne petlje `TOOLS`). Nijedno polje u markdown fajlu ne može isključiti `policy.decide()` niti zaobići ogradu za tajne, git pravila ili `planOnly`.
2. **Višeslojno učitavanje (globalno + repo + tim) i osvežavanje bez restarta:**
   - Po uzoru na `src/skills.ts` (`SkillIndexPaths`), učitavati agente iz:
     1. `~/.claude/agents` (`source: 'user'`, najviši prioritet),
     2. `<repoRoot>/.claude/agents` (`source: 'repo'`, specifično za projekat, s tim da `repo` agent nikada ne može povećati ovlašćenja niti promeniti `policy.ts`),
     3. `<stateRoot>/team-agents/<teamId>` (`source: 'team'`, najniži prioritet).
   - Dodati alat `create_agent` (ili rutu `PUT /api/agents/<name>` samo za vlasnika, `isOwner`) koji atomično (`tmp + rename`, po uzoru na `create_skill` u `src/skills.ts` i `src/profiles.ts`) čuva `<name>.md` u `~/.claude/agents` i odmah ponovo učitava `this.agents` u daemonu bez čekanja na restart.
3. **Upotreba uloge na glavnoj sesiji (`mode: 'primary' | 'all'`) i u Playbook-u:**
   - Na `{t: 'mode'}` zapisu u `src/state.ts` (linija 428) i u `POST /api/session/<id>/mode` (`src/daemon.ts:16545`) dodati opciono polje `agent?: string | null`.
   - Kada sesija ima izabranu `primary` ili `all` ulogu:
     - Njeno `instructions` telo se dodaje na kraj sistemskog prompta sesije (posle `CLAUDE.md` i Playbook brief-a, tako da ne može da prepiše standing rules).
     - Njen `model` / `effort` služi kao podrazumevani izbor modela ako korisnik nije ručno zakucao drugi `pick` na sesiji.
     - Njen `tools` skup (ako je naveden) filtrira alate ponuđene modelu u `runAgentLoop`, a `maxSteps` snižava limit koraka poteza.
   - U `Playbook` (`src/playbooks.ts:28`) dodati opciono polje `agent?: string`, tako da klik na Playbook može odmah da otvori sesiju sa imenovanom ulogom.

### Koraci izmene po fajlovima

1. `src/agents.ts` (postojeći fajl, linije 52–251):
   - Proširiti `Agent` interfejs poljima `mode: 'primary' | 'subagent' | 'all'`, `effort?: string`, `maxSteps?: number`, `color?: string`, `source?: 'user' | 'repo' | 'team'`.
   - Proširiti parser u `load()` da čita `mode`, `steps` (`maxSteps`), `color` i `model` sa opcionim `#effort` sufiksom.
   - Dodati `loadAgentIndex(paths: { userDir: string; repoDir?: string; teamDir?: string }): Promise<AgentSet>` sa pravilom prvenstva `user > repo > team`.
   - Dodati `saveUserAgent(userDir: string, input: { name: string; description: string; instructions: string; mode?: string; model?: string; tools?: string[]; maxSteps?: number; color?: string })` uz validaciju imena (`^[a-z0-9][a-z0-9_-]{0,63}$`) i atomični `tmp + rename` upis.
2. `src/delegate.ts` (postojeći fajl, linije 186–277 i 311–395):
   - Filtrirati listu agenata koja se prosleđuje u `delegateTool()` tako da nudi samo agente čiji je `mode === 'subagent' || mode === 'all'`.
   - U `delegate()` primeniti `opts.agent.maxSteps` kao plafon (`Math.min(defaultMaxSteps, opts.agent.maxSteps)`).
3. `src/state.ts` (postojeći fajl, linije 428, 742, 1117–1150, 1262):
   - Dodati `readonly agent?: string | null` u `{t: 'mode'}` zapis i `SessionSnapshot` (poslednji zapis koji nosi `agent` pobeđuje; `null` ili `""` skida ulogu).
4. `src/playbooks.ts` (postojeći fajl, linije 28–86):
   - Dodati opciono polje `readonly agent?: string` u `Playbook` i `sanitise()`.
5. `src/daemon.ts` (postojeći fajl, linije 3870–3929, 5950–6220, 10166–10171, 16545–16615):
   - Dodati rute `GET /api/agents?workDir=` (vraća učitane uloge i `skipped` fajlove) i `PUT /api/agents` / `DELETE /api/agents/<name>` (samo za vlasnika, čuva u `~/.claude/agents` i osvežava memoriju).
   - U `POST /api/session/<id>/mode` podržati `agent: string | null`.
   - Pri pripremi poteza u `send()`, ako sesija (ili njen Playbook) nosi `agent`, pronaći ulogu (`mode === 'primary' || mode === 'all'`), dodati njene instrukcije na kraj sistemskog prompta, suziti ponuđene alate i primeniti preferirani `model`/`effort` i `maxSteps`.
6. `web/app.js` i `web/settings-ui.js` (postojeći fajlovi):
   - U Settings prozoru dodati pregled i formu za čuvanje imenovane uloge (ime, opis, režim `primary`/`subagent`/`all`, preferirani model, dozvoljeni alati kao čekboksi, uputstvo).
   - U zaglavlju sesije / composeru omogućiti izbor aktivne `primary` uloge pored izbora modela.

### Testovi

- `src/agents.test.ts` (postojeći fajl, linije 1–197):
  - Parsiranje `mode` (`primary`, `subagent`, `all`, podrazumevano `subagent`), `model: anthropic/claude-sonnet-5-5#high` (razdvajanje modela i `effort`-a), `steps` (`maxSteps`) i `color`.
  - Prvenstvo učitavanja `user > repo > team` kada isto ime postoji na više mesta.
  - Atomični upis `saveUserAgent` i odbijanje neispravnih imena (`../`, prazno `description` ili prazno telo).
  - Potvrda da `delegateTool()` ne oglašava agente sa `mode: 'primary'`, i da `narrowTools` i dalje nikada ne dozvoljava alat van dozvoljenog skupa.
- `src/agents-e2e.test.ts` (postojeći fajl, linije 1–170):
  - `POST /api/session/<id>/mode { agent: "reviewer" }` čuva `{t: 'mode', agent: 'reviewer'}` koji preživljava reload iz `Store.load()`.
  - Potez u sesiji sa `primary` ulogom koja ima `tools: [read, grep, done]` i `steps: 5` dobija uputstvo uloge na kraju sistemskog prompta, vidi samo ta tri alata i staje na maksimalno 5 koraka.

### Provera prihvatanja

1. Kreirati novu ulogu `migration-reviewer` kroz `PUT /api/agents` (ili UI u Settings-u) sa `mode: all`, `tools: [read, grep, glob, done]` i uputstvom za proveru SQL migracija.
2. Bez restarta daemona proveriti `GET /api/agents` i potvrditi da je `migration-reviewer` na listi i da postoji fajl `~/.claude/agents/migration-reviewer.md`.
3. U sesiji pozvati `delegate` sa `agent: "migration-reviewer"` (kao subagent) i proveriti da koristi uputstvo i samo čitačke alate; zatim u drugoj sesiji postaviti `migration-reviewer` kao glavnu ulogu sesije i potvrditi da radnik u toj sesiji nema `write`/`edit`/`bash` alate.

### Rizici

- **Trojanski `.claude/agents/` u kloniranom repozitorijumu:** Ako se uloge učitavaju i iz `<repoRoot>/.claude/agents`, maliciozan ili nepažljivo napisan fajl u repozitorijumu bi mogao pokušati da kroz `instructions` navede radnika na opasnu radnju ili da kroz `tools` traži `bash`. Odbrana: (1) `tools` je uvek samo presek sa već dozvoljenim alatima, nikad proširenje; (2) `policy.ts` ostaje nepromenjiv za sve alate; (3) `instructions` iz uloge uvek idu na sam kraj sistemskog prompta uz jasnu ogradu da ne mogu poništiti standing rules i `policy.ts`.
- **Preklapanje između Playbook-a, Skill-a i Agent uloge:** Korisnik može biti zbunjen šta ide u Skill (*kako* se radi procedura), šta u Playbook (*koji* je repo, brief i pinovani skilovi za vrstu posla), a šta u Agent ulogu (*ko* je radnik: model, plafon alata, limit koraka i uloga poput recenzenta ili istraživača). U UI-ju i dokumentaciji zadržati tu oštru podelu u jednoj rečenici.

### Procena

**3–5 dana** (1 dan proširenje `src/agents.ts` za `mode`, `steps`, `#effort`, multi-source `user/repo/team` i atomični upis; 1–2 dana povezivanje `primary` uloge sa `src/state.ts`, `src/daemon.ts` i `src/playbooks.ts`; 1–2 dana Settings UI, izbor uloge u sesiji i testovi).

### Signal koji opravdava početak

- Vlasnik ili član tima počne redovno da ručno pravi ili menja fajlove u `~/.claude/agents` i zatraži da istu ulogu (npr. strogi read-only recenzent, SQL auditor ili brzi istraživač sa fiksnim modelom i suženim alatima) može da uključi kao **glavnog radnika cele sesije** ili iz Playbook-a, odnosno da uloge deli kroz repozitorijum ili tim bez ručnog kopiranja fajlova po mašinama.

### Otvorena pitanja

1. Da li uloge iz samog repozitorijuma (`.claude/agents/`) treba učitavati automatski čim se sesija otvori u tom repou, ili tražiti jednokratnu potvrdu vlasnika pri prvom viđenju novog repo agenta?
2. Da li u `tools` polju uloge zadržati samo ravnu listu dozvoljenih alata (kao danas u `src/agents.ts:169` — jednostavnije i bezbednije), ili uvesti OpenCode-ov granulirani `permissions` niz sa `action` / `resource` globovima (`src/**`) i `effect` (`allow` | `ask` | `deny`)?
3. Da li imenovanu ulogu vezivati i za Playbook (`playbook.agent`), ili je držati isključivo kao nezavisan izbor u zaglavlju sesije i u `delegate` pozivu?

---

## 17. Koristi Senku iz drugih editora preko ACP protokola

### Cilj

Omogućiti korišćenje Senkinog daemona direktno iz drugih editora i okruženja koja podržavaju **Agent Client Protocol (ACP)** (kao što su Zed, JetBrains IDE-ovi, Neovim ACP klijenti i slični alati, po uzoru na Grok Build), tako da korisnik u tim editorima dobije pun razgovor sa Senkom, striming odgovora i koraka alata, pregled diff-ova i pitanja za odobrenje (`ask`), dok sva orkestracija, ruter modela, `policy.ts` i čuvanje sesija ostaju u Senkinom daemonu.

### Postojeće stanje

Pročitane putanje i linije u repozitorijumu:

- `docs/CAP-mcp-server.md` (linije 1–74) i `src/mcp-server.ts` (linije 1–100):
  - Senka već radi kao **MCP server** na `POST /mcp` (Streamable HTTP, JSON odgovori, verzije protokola `2025-11-25`, `2025-06-18`, `2025-03-26`, linija 38).
  - Nudi 7 alata (`senka_list_sessions`, `senka_start`, `senka_send`, `senka_status`, `senka_wait`, `senka_stop`, `senka_fanout`) koji su tanki omotači oko postojećih daemon ruta preko `routeInProcess` (linije 88–100), čime se čuva jedinstvena autentifikacija (`authorise()`) i autorstvo (`actor`).
  - Važno ograničenje MCP servera (`docs/CAP-mcp-server.md:24-28`, `src/mcp-server.ts:26-31`): MCP klijent je najčešće drugi model (npr. Claude Code ili Stvorio Copilot), pa `POST /mcp` **nema SSE striming** (`GET /mcp` vraća `405`) i **ne nudi odobravanje (`Approve`)** zaustavljenih radnji — odobrenje mora dati čovek u Senka panelu.
- `scripts/senka-mcp-stdio.mjs` (linije 1–100):
  - Zero-dependency Node skripta koja premošćuje `stdio` (newline-delimited JSON-RPC na `stdin`/`stdout`) ka `https://127.0.0.1:<port>/mcp`, čitajući šemu i port iz `~/.senka/daemon.json` (linije 45–57) i prihvatajući self-signed/Tailscale sertifikat isključivo za loopback (`isLoopbackHost`, linije 40–43, 78).
- `extension/package.json` (linije 1–82), `extension/src/extension.ts` (linije 1–118, 200–592), `extension/src/diff.ts` (linije 1–55) i `extension/src/inside.ts` (linije 1–12):
  - VS Code dodatak ne koristi ni MCP ni ACP, već u webview ugrađuje kompletan Senkin web interfejs (`app.js`, `app.css`, `settings.js`, `settings-ui.js`, linije 354–359), prati događaje sesije preko `EventSource` SSE strima `/api/session/<id>/events` (linije 509–516) i pruža tri nativne funkcije editora: `openFile` (linija 236), `reviewProposal` kroz `ProposalProvider` virtuelni diff (linija 264) i modalni dijalog `confirm` za destruktivne komande (linije 143–150, 526–532).

Preuzeti uzor (`https://docs.x.ai/build/overview.md`):

- Grok Build (`grok` CLI) podržava tri načina rada iz jedne binarne instalacije: interaktivni TUI u terminalu, headless izvršavanje u skriptama (`grok -p "..." --output-format streaming-json`) i integraciju u druge aplikacije i editore kroz **Agent Client Protocol (ACP)**.
- *Napomena o preuzetom uzoru:* Sama stranica `https://docs.x.ai/build/overview.md` imenuje podršku za Agent Client Protocol (ACP) u uvodnom pasusu, ali ne sadrži tehničku specifikaciju JSON-RPC metoda ACP protokola (detaljna šema ACP poruka mora se potvrditi prema zvaničnoj ACP specifikaciji / ciljnom editoru pre početka implementacije — navedeno u sekciji *Otvorena pitanja*).

### Dizajn

1. **Arhitektura — ACP režim u postojećem stdio mostu (`scripts/senka-mcp-stdio.mjs`) i serveru (`src/mcp-server.ts`):**
   - Editori koji govore ACP (poput Zed-a ili Neovim/JetBrains ACP klijenata) pokreću agenta kao lokalni podproces i komuniciraju sa njim preko `stdin`/`stdout` JSON-RPC 2.0 poruka.
   - Pošto `scripts/senka-mcp-stdio.mjs` već premošćuje JSON-RPC 2.0 sa `stdin`/`stdout` ka lokalnom daemonu (otkrivajući šemu i port iz `~/.senka/daemon.json`), a `src/mcp-server.ts` već koristi `routeInProcess` za ulazak u daemonove `/api/...` rute pod istom `authorise()` proverom, ACP podrška se dodaje kao ACP handler u `src/mcp-server.ts` (ruta `POST /acp` pored `POST /mcp`) i zastavica `--acp` u `scripts/senka-mcp-stdio.mjs`.
   - Time se poštuje osnovni zakon Senke (`extension/src/extension.ts:1-11`): editor nikada ne drži sopstvenu petlju agenta niti sopstvena pravila; svaki ACP razgovor je prava Senka sesija koja se istovremeno vidi i u Senka web/desktop panelu i na telefonu.
2. **Mapiranje ACP životnog ciklusa na Senka daemon (`src/mcp-server.ts`):**
   - **Inicijalizacija i otvaranje sesije (`initialize` / `session/new` ili `session/load`):** Most čita radni direktorijum koji editor pošalje (`cwd` / workspace root) i poziva `POST /api/session` sa `workDir` i `reviewWrites: true` (ako editor podržava ACP prikaz diff-a pre upisa), ili se kači na postojeću sesiju (`GET /api/session/<id>`).
   - **Slanje poruke i striming (`session/prompt`):** Most poziva `POST /api/session/<id>/send`, otvara SSE vezu na `/api/session/<id>/events` i u realnom vremenu prevodi Senkine događaje u ACP notifikacije ka editoru:
     - tekstualni delovi odgovora i status koraka → ACP `session/update` (`agent_message_chunk`, `thought_chunk`);
     - pozivi alata (`tool_call`, `tool_result`) i plan (`plan`) → ACP `tool_call` / `tool_call_update` i `plan` događaji;
     - predložene izmene fajlova (`proposal` iz `reviewWrites`) → ACP diff / file-edit zahtev editoru;
     - zaustavljanje na `ask` (`needsApproval` u `src/tools.ts:813`) → za razliku od MCP servera (gde je pozivalac drugi model), u ACP-u iza editora sedi **čovek** (overen lokalnim loopback pristupom ili ličnim tokenom), pa ACP adapter sme da prikaže ACP `session/request_permission` dijalog korisniku u editoru i prosledi potvrdu daemonu na `/api/session/<id>/approve` (odnosno `/api/proposal/<id>/accept` ili `reject` za diff).
   - **Prekid poteza (`session/cancel`):** Mapira se direktno na `POST /api/session/<id>/stop`.
3. **Bezbednosna granica za odobrenja:**
   - Odobravanje `ask` radnji kroz ACP dozvoljeno je samo kada ACP proces priča sa daemonom kao autentifikovani čovek (vlasnik na loopback-u ili lični token člana tima, uz iste granice koje `src/policy.ts` već postavlja za `shell: false` kod ne-vlasnika).

### Koraci izmene po fajlovima

1. `src/mcp-server.ts` (postojeći fajl, linije 1–768):
   - Dodati ACP JSON-RPC 2.0 handler (`handleAcp`) koji koristi isti `McpBackend` i `routeInProcess` (linije 55–100) za prevođenje između ACP metoda (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, odgovori na `session/request_permission`) i Senkinih HTTP ruta (`/api/session`, `/api/session/<id>/send`, `/api/session/<id>/stop`, `/api/session/<id>/approve`, `/api/proposal/<id>/accept|reject`).
2. `scripts/senka-mcp-stdio.mjs` (postojeći fajl, linije 1–183):
   - Podržati režim `--acp` (ili `SENKA_PROTOCOL=acp`) koji usmerava JSON-RPC poruke na `/acp` i drži otvorenu SSE vezu ka `/api/session/<id>/events` za striming `session/update` događaja na `stdout` tokom aktivnog `session/prompt` zahteva.
3. `src/daemon.ts` (postojeći fajl):
   - Pored `POST /mcp` izložiti `POST /acp` koji delegira na `src/mcp-server.ts` uz istu `authorise()` proveru, i proveriti da `/api/proposal/<id>` ruta (`extension/src/extension.ts:267`, `303`) pokriva sve podatke potrebne ACP `tool_call` diff prikazu.
4. `docs/CAP-mcp-server.md` (postojeći fajl, linije 1–74):
   - Dopuniti dokumentaciju sekcijom za registraciju `node <putanja>/scripts/senka-mcp-stdio.mjs --acp` u Zed-u (`settings.json` -> `agent_servers`), JetBrains-u i Neovim-u.

### Testovi

- `src/mcp-server.test.ts` (postojeći fajl opisan u `docs/CAP-mcp-server.md:67-73`):
  - Handshake (`initialize`), kreiranje sesije (`session/new`) za zadati `cwd`, slanje poruke (`session/prompt`) protiv privremenog daemona sa stub provajderom i provera da SSE događaji (`plan`, `tool_call`, završni `outcome`) izlaze kao validne JSON-RPC ACP notifikacije.
  - Test za `reviewWrites` i `needsApproval`: kada radnik zatraži upis fajla ili radnju koja traži potvrdu (`ask`), ACP klijent dobija zahtev za dozvolu; odgovor `allow`/`accept` nastavlja potez, a `deny`/`reject` ga odbija.
  - Test za `session/cancel`: prekid aktivnog poteza zaustavlja radnika u daemonu.
  - Spawn test za `scripts/senka-mcp-stdio.mjs --acp` kao pravi child proces.

### Provera prihvatanja

1. Podesiti `scripts/senka-mcp-stdio.mjs --acp` kao custom ACP agenta u editoru koji podržava ACP (npr. Zed).
2. Otvoriti projekat u editoru, započeti ACP razgovor i poslati zadatak koji čita i menja jedan fajl.
3. Potvrditi da se u editoru uživo vide koraci alata i plan, da se predložena izmena prikaže na odobrenje, i da se ista ta sesija sa kompletnim logom i kompasom istovremeno vidi u Senkinom desktop/web panelu.

### Rizici

- **Razlike u verzijama ACP specifikacije između editora:** ACP je mlad protokol čija se šema metoda i mogućnosti (`capabilities`) može razlikovati između Zed-a, JetBrains-a i CLI uzora kao što je Grok Build. Adapter mora pregovarati verziju pri `initialize` pozivu i jasno prijaviti nepodržane metode umesto tihog pada.
- **Konfuzija između MCP-a i ACP-a:** Korisnik može pokušati da registruje ACP zastavicu (`--acp`) kao MCP server ili obrnuto. Uvodna poruka na `stderr` u `scripts/senka-mcp-stdio.mjs` i odgovor na `initialize` moraju jasno imenovati aktivni protokol.
- **Zastoj sesije na neodgovorenom diff-u ili dozvoli:** Kao što je već izmereno i komentarisano u VS Code dodatku (`extension/src/extension.ts:261-263`), ako editor prikaže ne-modalni diff koji korisnik ignoriše, radnik u daemonu čeka. Zato status sesije u Senka panelu mora i dalje jasno pokazivati da sesija čeka potvrdu (`needs-approval` / `heldDiff`), uz mogućnost da se odobrenje klikne i iz samog Senka panela.

### Procena

**5–10 dana** (2 dana proučavanje tačne JSON-RPC šeme ciljnog ACP editora i pisanje ACP handlera u `src/mcp-server.ts`; 2–3 dana `--acp` SSE striming u `scripts/senka-mcp-stdio.mjs`, prekid i prenošenje diff/approval zahteva; 1–3 dana integraciono testiranje u živom ACP editoru i peglanje ivica oko nekomitovanih bafera i putanja na Windows-u; 1–2 dana testovi u `src/mcp-server.test.ts` i dopuna `docs/CAP-mcp-server.md`).

### Signal koji opravdava početak

- Vlasnik ili član tima pređe na editor koji nativno koristi ACP (npr. Zed, JetBrains ili Neovim sa ACP klijentom) kao svoj primarni editor za kodiranje, a postojeća dva vrata — VS Code ekstenzija (`extension/`) i MCP server (`src/mcp-server.ts`) — mu nisu dovoljna zato što u tom editoru želi puni interaktivni chat panel sa strimingom i diff odobrenjima umesto delegiranja u pozadini preko MCP-a.

### Otvorena pitanja

1. *Napomena iz preuzetog uzora:* Preuzeta stranica `https://docs.x.ai/build/overview.md` samo navodi da Grok Build radi kroz Agent Client Protocol (ACP), bez specifikacije JSON-RPC metoda. Koji konkretan ACP klijent/editor (Zed ACP specifikacija, JetBrains ili drugi) uzimamo kao referentnu ciljnu verziju protokola za prvi handshake i test prihvatanja?
2. Da li kroz ACP dozvoliti direktno odobravanje destruktivnih `ask` radnji (npr. SQL `DELETE FROM` / `DROP` iz `src/policy.ts:563-567`) u samom editoru, ili za nepovratne radnje ipak zahtevati potvrdu u glavnom Senka prozoru / na telefonu?
3. Da li ACP adapter treba da radi isključivo u `reviewWrites: true` režimu (svaka izmena ide kao predlog diff-a kroz editor), ili da poštuje podešavanje sesije na daemonu?

---

## Deonica II — Potvrda postojećih mogućnosti (18–20)

Ove tri mogućnosti su u Senki **već izgrađene, testirane i aktivne**. Nikakav dodatni razvoj nije potreban; ispod je potvrda sa tačnim putanjama i linijama u kodu i poređenjem sa spoljnim uzorima.

---

## 18. Provera radnje pre izvršenja alata (hooks / policy)

### Potvrda

Provera svake radnje pre izvršenja alata u Senki je u potpunosti implementirana kroz višeslojnu kapiju u samom daemonu:

- **Ugrađena centralna politika (`src/policy.ts`, linije 1–1100):**
  - Funkcija `decide(call, ctx)` (linije 798–1100) je čista, sinhrona kapija kroz koju prolazi **svaki** poziv alata svakog modela/provajdera pre izvršenja (`Decision` = `'allow' | 'deny' | 'ask'`, linije 30–33).
  - Bezuslovno odbija (`deny`): čitanje ili ispisivanje tajni (`SECRET_PATTERNS` na linijama 446–478, `looksSecret` na liniji 761, `printsSecretValue` na linijama 714–759), brisanje/premeštanje skladišta tajni (`storeOptions` i `STORE_DENY` na linijama 619–630, 1002, 1084), široki git staging (`BROAD_STAGING`: `git add -A / . / -u`, `git commit -a` na linijama 604–605, 1068–1070), zabranjene git komande (`GIT_FORBIDDEN`: `update-ref`, `--no-verify`, `-c core.hooksPath`, `config --unset`, `push --force`, sirov `merge`/`pull`/`rebase` van orkestratora na linijama 484–518, 1074–1076) i pristup van opsega u Copilot sesijama (`copilotReadScope`, `stateFenced`, `fencedOut` na linijama 633–703).
  - Zahteva eksplicitno odobrenje čoveka (`ask` sa stabilnim `fingerprint`-om na linijama 766–775): SQL komande koje brišu podatke (`IRREVERSIBLE`: `DROP TABLE/DATABASE/SCHEMA`, `DELETE FROM`, `TRUNCATE` u shell-u i u MCP argumentima na linijama 552–567, 1015–1029, 1047–1048, 1094–1095), izmene rasporeda (`SCHEDULE_MUTATIONS` na linijama 786, 845–857) i desktop radnje kada prekidač nije uključen (`DESKTOP_TOOLS` na linijama 386–395, 867–897).
- **Korisnički hookovi koji mogu samo da pooštre odluku (`src/hooks.ts`, linije 1–100):**
  - Modul izvršava eksterne programe za događaje `'before-tool'`, `'session-start'` i `'prompt-submit'` (`HookEvent`, linije 77–78).
  - `before-tool` hook dobija JSON na `stdin` sa ugrađenom odlukom (`HookRequest`, linije 45–53) i može **samo da je pooštri** (`allow` → `ask` ili `deny`; `ask` → `deny`; nikad obrnuto — komentar *"A HOOK MAY ONLY TIGHTEN"* na linijama 17–25).
  - Za razliku od Claude Code hookova, Senkini `before-tool` hookovi **padaju zatvoreno (fail closed)** (linije 27–34): neuspešan izlaz, nepostojeća skripta ili probijanje `DEFAULT_TIMEOUT_MS = 5000` (linija 94) rezultuju odbijanjem poziva alata.
- **Jedinstvena tačka izvršenja i kapija za dokaz pre commita (`src/tools.ts`, linije 633–655 i 803–820; `src/commit-gate.ts`, linije 1–100):**
  - `gate(call, ctx)` u `src/tools.ts:633-655` spaja tri provere redom za sve površine izvršenja (`execute` na liniji 805, `applyProposal` na liniji 520 i MCP pozive): (1) ugrađeni `decide(call, ctx)`, (2) `commitRefusal` iz `src/commit-gate.ts:80-100` koji za svaki `git commit` ili `--continue` u `bash`/`bg_start` poziva kanonski `~/.claude/hooks/deny-unproven-commit.ps1` (sa zapisom u `~/.claude/hook-failures.log` pri fail-open slučaju, linije 33–45), i (3) `consultHooks` iz `src/hooks.ts`.
- **Dodatni specijalizovani čuvari u kodu (`src/scope-guard.ts` i `src/queue-guard.ts`):**
  - `src/scope-guard.ts` (linije 1–91): `measureScope(dir)` i `scopeNotice(f)` na prvom potezu sesije mere da li je sesija u glavnom checkout-u (`mainCheckout`) i koliko tuđih nekomitovanih fajlova već postoji u stablu, pa ubacuju `SESSION SCOPE WARNING` ili `SESSION SCOPE NOTE` u kontekst (informiše na početku sesije po uzoru na `session-scope-guard.ps1`, dok stvarnu zabranu sprovodi `src/policy.ts`).
  - `src/queue-guard.ts` (linije 1–116): `measureBackmerge` (linije 41–46) posle svakog `main -> development` backmerge-a proverava `git merge-base --is-ancestor`, a `QueueCodeGuard.check()` (linije 53–101) zaustavlja nove merge poslove i traži restart daemona čim se na disku promeni `src/merge-*.ts` (`QUEUE_CODE`, linija 20), uz sopstveni log `state/queue-guard.log`.

**Razlika u odnosu na uzor (Claude Code hooks / OpenCode permissions):**
U Claude Code-u i OpenCode-u provera počiva na korisnički podešenim pravilima ili hook skriptama koje u Claude Code-u hvataju samo imena alata jednog vendora (`Read|Bash|PowerShell`), padaju otvoreno (fail open) i mogu se iz samog shell-a zaobići komandama poput `git commit --no-verify`, `git -c core.hooksPath=...` ili `git update-ref` (`src/policy.ts:4-14`). U Senki je osnovna sigurnosna politika (`src/policy.ts`) **ugrađena u sam daemon proces** i važi identično za sve modele i provajdere (Claude, GPT/Codex, Gemini, Kimi, DeepSeek), model nema direktan pristup shell-u mimo daemonovog `gate()`, a korisnički hookovi (`src/hooks.ts`) su samo dodatni sloj proširenja koji pada zatvoreno i može isključivo da pooštri ugrađenu odluku.

---

## 19. Razdvajanje plana od izvršenja (plan mode)

### Potvrda

Režim planiranja (`plan mode` / `planOnly`) koji strogo razdvaja istraživanje i pisanje plana od bilo kakve izmene u projektu je u potpunosti implementiran:

- **Mehanička zabrana svih alata koji menjaju stanje (`src/policy.ts`, linije 168–187, 323–373, 819–826):**
  - `PolicyContext.planOnly` (linija 187) proverava se **na samom početku** `decide(call, ctx)` (linije 819–826), pre bilo kakve analize putanja ili komandi: ako je `ctx.planOnly === true` i poziv nije na eksplicitnoj allow-listi `readOnlyCall(call)`, vraća se `{ kind: 'deny', reason: 'plan mode: <tool> would change something...' }`.
  - Allow-lista `READ_ONLY_TOOLS` (linije 323–366) i `readOnlyCall` (linije 371–373) propuštaju isključivo čitanje i pretragu: `read`, `read_many`, `list`, `grep`, `glob`, `fetch`, `view_media`, `diagnostics`, `web_search`, `research`, `plan`, `done`, `list_pages`, `page_design`, `skill`, `bg_output`, `bg_list`, `bg_wait`, `browser_open`, `browser_snapshot`, `browser_screenshot`, `browser_console`, kao i `page_data` samo sa `action === 'get'` i `schedule` samo sa `op === 'list'` (linija 848). Svaki `write`, `edit`, `remove`, `bash`, `powershell`, `bg_start`, `submit_merge`, `create_skill`, desktop alati i svi `mcp__*` alati su odbijeni.
- **Trajno čuvanje u logu sesije i HTTP ruta (`src/state.ts`, linije 428, 742, 1117–1124, 1262, 1364; `src/daemon.ts`, linije 16545–16615):**
  - Prekidač `planOnly` čuva se kao `{ t: 'mode', at, planOnly: boolean }` zapis u fajlu sesije (`src/state.ts:428`), a pri učitavanju sesije (`src/state.ts:1117-1124`) čita se poslednji zapis koji nosi `planOnly`, tako da restart daemona nikada ne gasi plan mode na sesiji koju je korisnik ostavio u tom režimu.
  - Ruta `POST /api/session/<id>/mode` (`src/daemon.ts:16545-16615`) zahteva striktan `boolean` (`typeof b['planOnly'] !== 'boolean'` vraća `400`, linije 16578–16580), upisuje zapis u log i emituje SSE događaj `{ type: 'mode', planOnly, ... }`.
- **Ponašanje petlje agenta i daemona u plan modu (`src/agent-loop.ts`, linije 314, 726, 824, 1486, 1526, 1749, 2071, 2096, 3396; `src/daemon.ts`, linije 5160, 5316, 5973–6008, 6049, 6064, 6710–6718, 7262, 7346, 8347):**
  - U `src/agent-loop.ts:314`, radnik dobija pravilo da u plan modu odgovor **jeste** sam plan u Markdown-u kroz argument `plan` alata `done`, zajedno sa pitanjima za odluku u `questions` argumentu, koji se prikazuju na posebnoj *Plan* stranici sesije.
  - U `src/agent-loop.ts:1486, 1526, 1749, 3396`, u plan modu su isključeni nasleđivanje otvorenih koraka (`inheritedPlan`), automatski `loop` nastavak (`autoContinue`) i proof gate pri pozivu `done` (jer nijedan fajl nije promenjen).
  - U `src/daemon.ts:5973-6008, 6049, 6716-6718, 7262, 7346`, u plan modu se ne pravi git worktree pre rada (`isolateBeforeWrite`), ne nude se `journal`, `todo` ni online objava stranica, preskaču se `autoCommit` i `autoMerge`, a po završetku poteza poziva se `notifyPlanReady(sessionId)`.

**Razlika u odnosu na uzor (OpenCode `plan` agent / Claude Code plan mode):**
U OpenCode-u (`https://opencode.ai/docs/agents.md`, sekcija *Built-ins*) `plan` je zaseban ugrađeni primarni agent koji i dalje sme da piše plan fajlove na disk i da pokreće shell komande pod kontrolom dozvola. U Senki `planOnly` nije samo promena prompta niti agent koji sme da koristi shell, već **tvrda, kriptografski čista zabrana u `policy.decide()` (`src/policy.ts:819-826`)** koja odbija svaki upis na disk, svaki shell i svaki MCP alat, dok se sam predlog plana i strukturirana pitanja za vlasnika isporučuju kroz `done(plan, questions)` direktno u log sesije i na *Plan* stranicu u Senka panelu (`src/state.ts:1364`, `src/daemon.ts:6715-6726`).

---

## 20. Praćenje dugog posla u pozadini i obaveštenje na telefon

### Potvrda

Pokretanje dugih procesa u pozadini, njihovo praćenje nakon završetka poteza i slanje šifrovanih obaveštenja na telefon vlasnika su u potpunosti implementirani:

- **Upravljanje pozadinskim procesima i `bg_watch` (`docs/CAP-background-procs.md`, linije 1–59; `src/background.ts`, linije 1–125, 780–865, 1072–1085):**
  - Alati `bg_start`, `bg_output`, `bg_list`, `bg_wait`, `bg_stop` i `bg_watch` (`BG_TOOL_DEFS` u `src/background.ts:47-125`) omogućavaju pokretanje procesa koji žive duže od 10-minutnog limita običnog `bash` alata, uz upis izlaza sa vremenskim oznakama u `<stateRoot>/bg/<id>.log` (rotacija na 20 MB) i čuvanje poslednjih 2000 linija u memoriji.
  - `bg_start` prolazi kroz istu `policy.ts` kapiju kao i `bash` (`src/policy.ts:1056`, `src/tools.ts:641`), a proces se pri gašenju ubija kao celo stablo (`killTree` / `taskkill /T /F`).
  - `addWatch` i `fire` u `src/background.ts:783-856` omogućavaju da `bg_watch(id, pattern, message?, resume?)` nadživi sam potez radnika: čim proces ispiše liniju koja odgovara regularnom izrazu `pattern` ili izađe sa kodom različitim od nule (`fireOnExit`, linije 810–825), okida se `onWatch(e)` callback, a ako je `resume: true`, u red `pendingResume` (linije 850–855) stavlja se automatski nastavak poteza u sesiji sa uhvaćenim linijama izlaza čim sesija postane slobodna.
  - Dok god proces ima postavljen `bg_watch` ili je sesija aktivna, on zadržava automatski restart daemona (`restartHolds`, opisano u `docs/CAP-background-procs.md:38-45`).
- **Web Push obaveštenja na telefon bez spoljnih zavisnosti (`src/push.ts`, linije 1–378; `src/daemon.ts`, linije 2362–2379, 6703–6718, 7791–7840):**
  - `src/push.ts` implementira Web Push isključivo nad ugrađenim `node:crypto` modulom: VAPID autentifikaciju po RFC 8292 (`vapidHeader`, linije 116–123, ključevi u `state/push/vapid.json` zaštićeni kroz `SECRET_PATTERNS` u `src/policy.ts:470-471`) i `aes128gcm` šifrovanje sadržaja poruke po RFC 8291 (`encrypt`, linije 76–113).
  - Dozvoljeni su samo pravi push servisi na allow-listi `PUSH_HOSTS` (`push.apple.com`, `fcm.googleapis.com`, `push.services\.mozilla.com`, `notify.windows.com`, linije 54–67).
  - `Push.send(msg)` (linije 317–376) šalje šifrovano obaveštenje svim pretplaćenim uređajima (`state/push/subscriptions.json`), automatski briše istekle pretplate (`404`/`410`) pod atomičnim lockom (`locked` + `writeAtomic`, linije 182–194, 362–368) i beleži ishod poslednjeg slanja u `state/push/status.json` i u `sentLog` za desktop notifikacije u uglu ekrana.
  - U `src/daemon.ts:2362-2379`, metoda `onBgWatch(e)` pri okidanju `bg_watch` upisuje `{ t: 'bg' }` zapis u log sesije, šalje SSE događaj klijentima i — za vlasnikove sesije kada je događaj `'match'` ili `'exit'` — poziva `this.push.send({ title: ..., body: ..., tag: 'bg-' + e.procId })`. Pored toga, `notifyOwner` (`src/daemon.ts:7791-7811`), `notifyPlanReady` (`src/daemon.ts:6716-6718`) i `shipFuseTick` (`src/daemon.ts:7835-7844`) obaveštavaju telefon kada sesija stane na pitanju, odobrenju, gotovom planu, padu ili zastoju.

**Razlika u odnosu na uzor:**
Standardni CLI agenti u terminalu drže pozadinski proces samo dok traje jedan poziv alata ili ga ostave kao nekontrolisani siroče proces (`&`) bez veze sa sesijom i bez kanala ka telefonu. U Senki je pozadinski proces (`src/background.ts`) prvorazredni resurs vezan za sesiju koji sprečava prevremeni restart daemona dok ga `bg_watch` čeka, može sam da probudi sesiju novim potezom (`resume: true`) kada se u logu pojavi traženi izraz, i direktno je povezan sa ugrađenim RFC 8291/8292 Web Push predajnikom (`src/push.ts`) koji vlasniku na iPhone/Android ili desktop šalje obaveštenje bez ijednog spoljnog npm paketa ili cloud posrednika.
