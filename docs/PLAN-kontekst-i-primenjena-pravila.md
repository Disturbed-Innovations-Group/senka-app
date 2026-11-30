# Plan: Kontekst razgovora i primenjena pravila po potezu (`(5)` i `(6)`)

**Datum:** 2026-11-28
**Grana:** `wip/session-cc77b9e2`
**Opseg:** Detaljan plan (bez izmena koda) za dve povezane mogućnosti vidljivosti na stranici poteza (turn):
- **(5) „Vidi šta zauzima prostor u razgovoru"** — po uzoru na Claude Code `/context` (`https://code.claude.com/docs/en/context-window.md`): raspodela konteksta po kategorijama (sistemska uputstva, alati, projektna pravila, istorija, učitani fajlovi).
- **(6) „Pročitaj koja su uputstva stvarno važila"** — po uzoru na Gemini CLI `/memory show` (`https://raw.githubusercontent.com/google-gemini/gemini-cli/HEAD/docs/cli/gemini-md.md`): tačan tekst primenjenih pravila i njihov izvor za odabrani potez.

---

## 1. Cilj

Vlasniku omogućiti da za svaki potez (turn) na stranici poteza i sesije (`src/plan-doc.ts`, `/p/plan-<sessionId>`) na jednom mestu vidi:
1. **Raspodelu prostora u razgovoru po kategorijama (5):** koliko bajtova (`bytes`) i znakova (`chars`) zauzimaju sistemska uputstva, ponuđeni alati (built-in i MCP JSON šeme), projektna i globalna pravila (uključujući Playbook, Obsidian vault mapu, indeks i tela učitanih skill-ova i memorija, context hook-ove), istorija razgovora pre i posle kompakcije (`compact`), i učitani fajlovi / rezultati alata u toku samog poteza (`read`, `read_many`, `grep`, `glob`, `bash`).
2. **Tačan tekst i izvor svih uputstava koja su stvarno važila u tom potezu (6):** spisak svih izvora pravila sa putanjom na disku, statusom učitavanja (sveže, keširano iz prethodnog poteza ili preskočeno uz upozorenje), veličinom i tačnim, redigovanim tekstom koji je model primio u `system` promptu.
3. **Strogu granicu između izmerenog i procenjenog:** sve veličine pripremljenog teksta u bajtovima (`Buffer.byteLength(..., 'utf8')`) i znakovima (`string.length`), kao i stvarna potrošnja tokena koju provajder vrati na kraju poteza (`inputTokens`, `outputTokens`, `cachedTokens`, `cacheWriteTokens`, `thinkingTokens`), prikazuju se kao **izmereno**. Broj tokena po pojedinačnoj kategoriji pre ili bez odgovora provajdera (računat bez modela-specifičnog tokenizer-a, npr. `Math.ceil(bytes / 4)`) mora biti jasno označen kao **procena (`~`)**.

---

## 2. Postojeće stanje (putanje i linije)

Sve putanje i brojevi linija ispod su izmereni u trenutnom radnom stablu (`wip/session-cc77b9e2`):

### 2.1 Sastavljanje sistemskog prompta i pravila (`src/knowledge.ts`, `src/context-engine.ts`, `src/context-service.ts`)
- **`src/knowledge.ts:26-58`** — interfejsi `Doc` (`name`, `description`, `body`, `path`, `bytes`) i `KnowledgeSet` (`rules`, `memories`, `skills`, `skipped`, `projectRules`, `vaultProject`, `room`).
- **`src/knowledge.ts:93-165`** — `loadVaultProject(vaultDir, repoDir)` i `vaultSection(v)` učitavaju Obsidian mapu projekta (`Projects/<name>/<name>.md`, skraćenu na `VAULT_MAP_CAP = 8192` znakova na liniji `72`) i nazive beleški u `Decisions/` i `Incidents/` (do `VAULT_LIST_CAP = 50` na liniji `73`).
- **`src/knowledge.ts:184-205`** — `loadProjectRules(root, exclude)` čita `CLAUDE.md`, `.claude/CLAUDE.md` i `CLAUDE.local.md` iz vrha radnog foldera/worktree-a i vraća `{ rules: { path, text }[], skipped }` (testirano u **`src/project-rules.test.ts:14-54`**).
- **`src/knowledge.ts:305-327`** — `load(paths)` čita globalni `rulesFile` (`~/.claude/CLAUDE.md`), memorije iz `memoryDir` i skill-ove iz `skillsDir`.
- **`src/knowledge.ts:723-729`** — `ContextPack` trenutno čuva samo zbirna polja: `system: string`, `loadedSkills: readonly string[]`, `loadedMemories: readonly string[]`, `bytes: number`, `warnings: readonly string[]`. Ne čuva pojedinačne veličine sekcija niti razdvojene blokove sa izvorima.
- **`src/knowledge.ts:762-905`** — `buildContext(knowledge, request, baseSystem, pins, budgetBytes = 120_000)` spaja blokove u `parts`:
  - `baseSystem` (linija `769`),
  - `# Playbook: <pins.path>` (linije `776-799`),
  - `# <room.title>` za Copilot sobu ili `# Standing rules` + `# Compass in this panel` za kodersku sesiju (linije `801-815`),
  - `# Project rules (<r.path>)` za svaki fajl iz `knowledge.projectRules` (linije `820-822`),
  - `# Obsidian project notes (project: <v.name>)` iz `vaultSection` (linija `826`),
  - `# Skills readable with recall` — spisak imena svih skill-ova (linije `833-836`),
  - `CACHE_BOUNDARY` (`<!-- senka:cache-boundary -->` iz **`src/cache-boundary.ts:19`**, ubačen na liniji `842`),
  - `# Relevant measured findings` — opisi (`description`) pinovanih i izabranih memorija (`selectMemories`, linije `844-861`),
  - `# Skill: <s.name>` — puna tela (`body`) pinovanih i izabranih skill-ova (`selectSkills`) dok staju u `budgetBytes = 120_000` (linije `863-894`),
  - `bytes: Buffer.byteLength(system, 'utf8')` (linija `903`).
- **`src/context-engine.ts:67-196`** — `ContextEngine.prepare(input)` u worker niti poziva `knowledgeFor`, `loadProjectRules` (linija `109`), `loadVaultProject` (linija `125`), `buildContext` (linija `138`), a na prvom potezu sesije (`input.firstTurn`) meri radno stablo preko `measureScope(here)` (**`src/scope-guard.ts:56-77`**) i dopisuje `# Session start` upozorenje (`scopeNotice`, **`src/context-engine.ts:146-164`**). Za Copilot sobu koristi `prepareRoom` (**`src/context-engine.ts:204-266`**) i pravila iz **`src/copilot-room.ts:1-120`**.
- **`src/context-service.ts:96-259`** — `ContextService.prepare(input)` izvršava pripremu u `context-worker` niti uz rokove `CONTEXT_DEADLINE_MS` i `CONTEXT_COLD_DEADLINE_MS` (linije `72-81`), kešira poslednji uspešan paket u `lastGood` (linija `103`) i pri prekoračenju roka vraća `withEarlierContext` (linije `245-258`, sa upozorenjem `RULES NOT LOADED fresh`) ili `fallback` bez pravila (linije `175-210`, sa upozorenjem `RULES NOT LOADED` / `ROOM SKILLS NOT LOADED`).

### 2.2 Dodaci na prompt u daemonu i petlji agenta (`src/daemon.ts`, `src/agent-loop.ts`, `src/toolset.ts`, `src/compact.ts`)
- **`src/daemon.ts:17206-17220`** — osnovni `this.opts.system` (14 linija osnovnih pravila radnika u Senki).
- **`src/daemon.ts:5032-5080`** — daemon poziva `this.contextService.prepare(...)`, i na linijama `5076-5079` emituje samo prolazni SSE događaj `{ type: 'context', skills: pack.loadedSkills, memories: pack.loadedMemories, bytes: pack.bytes, warnings: ... }`, koji **`web/app.js:10220-10227`** ispisuje kao kratku trace liniju (`skills: ... · N memories · X KB`), ali ga **`src/daemon.ts:4314-4366`** (`persist`) uopšte **ne upisuje u JSONL log sesije**.
- **`src/daemon.ts:5091-5101`** — `contextFromHooks` (**`src/hooks.ts:421-470`**) izvršava `session-start` i `prompt-submit` hook-ove (svaki skraćen na `MAX_CONTEXT_CHARS = 8000` znakova na liniji `409` u `src/hooks.ts`) i dodaje ih preko `appendVolatile(system, added.text)` (**`src/cache-boundary.ts:43-46`**).
- **`src/daemon.ts:5160-5162`** — ako je `snap.planOnly` uključen, dopisuje `PLAN MODE IS ON...`.
- **`src/daemon.ts:5261-5264`** — ako obična sesija radi sa Stvorio aplikacijom (`appTalk`), dopisuje `appMap(...)`.
- **`src/daemon.ts:5623`** — u fix rundi dopisuje `withSupervisorDirection(system, knownDirection)`.
- **`src/daemon.ts:5666-5707`** — `historyFor(providerId)` pretvara zapise u poruke preko `toMessages(snap, providerId)` (**`src/state.ts:1750-1842`**) i kompaktuje ih preko `compact(..., { budgetBytes: 400_000 })` (**`src/compact.ts:175-180`**).
- **`src/daemon.ts:5777-5792` i `6015`** — meri stanje grane (`measureBranchFacts` iz **`src/branch-facts.ts:53-113`**) i stavlja `BRANCH STATE FROM SENKA` ispred korisnikovog zadatka (`task`).
- **`src/daemon.ts:5879-5894`** — dopisuje `# Obsidian log and TODO list` i `# Media Library` u `system`.
- **`src/agent-loop.ts:1701-1742` i `1823-1840`** — sastavlja listu ugrađenih alata (`base`) i filtrira MCP alate preko `selectTools` (**`src/toolset.ts:154-226`**, gde `toolBytes(t)` na linijama `47-49` meri `JSON.stringify(t.parameters ?? {}).length + t.name.length + (t.description ?? '').length` uz budžet `MAX_MCP_TOOL_BYTES = 40_000` na liniji `44`).
- **`src/agent-loop.ts:1912-1944`** — u svakom koraku petlje proverava `sizeOf(messages) > budget` (**`src/compact.ts:36-43`**, gde je budžet `historyBudgetFor` iz **`src/agent-loop.ts:1059-1075`**: `200_000` bajtova za `kimi`, `gpt`, `gemini`, a `400_000` za ostale) i po potrebi preklapa starije poruke.
- **`src/agent-loop.ts:1957-1971`** — pred samo slanje provajderu (`opts.provider.send(messages, allTools, system, signal)` na liniji `1985`), na `system` dodaje:
  - `withSupervisorDirection` (ako je supervizor odgovorio),
  - `withWorkFolder` (**`src/agent-loop.ts:238-278`**: radni folder sesije, ostali repoi zadatka `multiRepoRule`, i folder za sačuvane fajlove `downloadsRule`),
  - `withIdentity` (**`src/agent-loop.ts:368-396`**: identitet radnika, `WORKER_NOTES`, `answerShapeInstruction` na linijama `298-323`, `replyLanguageInstruction`),
  - `stepBudgetNote` (**`src/agent-loop.ts:941-962`**).
- **`src/cli-provider.ts:67` i `src/ponytail.ts:43-45`** — za Claude CLI radnika dodaje `withPonytail(system)` (`PONYTAIL_NOTE` kada `SENKA_PONYTAIL !== '0'`).
- **`src/repro-full-context.test.ts:1-85`** — dokazuje da rezime rezultata alata za UI (`SHOWN = 300` znakova) važi samo za ekran, dok niz `messages` koji provajder prima u svakom koraku nosi **ceo tekst** pročitanih fajlova i izlaza alata (do `MAX_OUTPUT = 60_000` ili `READ_WINDOW` u **`src/tools.ts:79-120`**).

### 2.3 Beleženje ishoda, vremena, tokena i renderovanje stranice (`src/turn-timing.ts`, `src/state.ts`, `src/plan-doc.ts`, `src/prompt-page.ts`)
- **`src/turn-timing.ts:15-71`** — `TurnTiming` i `turnTiming(records, startMs, endMs)` mere raspodelu vremena poteza (`wallMs`, `modelMs`, `proofMs`, `testsMs`, `waitMs`, `toolsMs`) iz parova `tool`/`result` zapisa. Upisuje se u `outcome` zapis (**`src/daemon.ts:6525, 6623`**, **`src/state.ts:231-232`**) i u `scorecard.jsonl` (**`src/scorecard.ts:67-68`**), ali se trenutno **ne prikazuje** na stranici sesije/poteza.
- **`src/agent-loop.ts:2024-2039` i `src/cost.ts:12-30`** — u `tally` sabira `inputTokens`, `outputTokens`, `cachedTokens`, `cacheWriteTokens`, `thinkingTokens` kroz sve korake poteza. Na kraju poteza **`src/daemon.ts:6579`** u `outcome` zapis upisuje samo `tokens: tokensOrNull(sessionSpent)` (ukupan zbir tokena cele sesije do tog trenutka), dok pojedinačni tokeni samog poteza idu u `scorecard.jsonl` (**`src/daemon.ts:6653`**) i prolazni SSE događaj `cost` (**`src/daemon.ts:6392-6400`**).
- **`src/plan-doc.ts:42-78, 193-265, 302-375`** — `sessionDocParts(records)` i `planDocHtml(p)` grade statičku HTML stranicu sesije/poteza (`plan-<sessionId>`, koju piše **`src/daemon.ts:7575-7725`** `writeSessionDoc` pri svakoj promeni plana, na kraju `done` poteza i pri otvaranju sesije u `refreshSessionDoc`). Stranica trenutno prikazuje: izveštaj (`report`), dokaze (`evidence`) i korake rada (`steps`). Nema prikaz raspodele konteksta niti primenjenih pravila.
- **`src/prompt-page.ts:1-149`** — `PROMPT_PAGE_PREFIX = 'prompt-'` je posebna stranica za pregled i slanje Stvorio Copilot promptova po folderu (`versionsFromTurn`, `refsFromTurn`, `promptSend`, vezana u **`src/daemon.ts:202, 10387, 11333`**). Ona služi za kreativni prompt generatora, pa se vidljivost konteksta i pravila radnika (`(5)` i `(6)`) ne meša sa `prompt-page.ts`, već ide u `src/plan-doc.ts` (stranica izveštaja/poteza sesije).

---

## 3. Šta se beleži po potezu (model podataka, gde se čuva, koliko zauzima)

Da bi podaci bili dostupni pri svakom kasnijem otvaranju sesije i stranice poteza bez ponovnog čitanja fajlova sa diska (koji su se u međuvremenu mogli promeniti), snimak konteksta i pravila se beleži u okviru postojećeg append-only JSONL loga sesije (`<stateRoot>/sessions/<sessionId>.jsonl`) i po potrebi izdvaja za prikaz na stranici poteza.

### 3.1 Model podataka (`TurnContextSnapshot` u novom modulu `src/turn-context.ts`)

```ts
export type RuleSourceKind =
  | 'base-system'        // src/daemon.ts opts.system
  | 'playbook'           // Playbook brief i pinovi (src/context-engine.ts)
  | 'standing-rules'     // ~/.claude/CLAUDE.md ili roomRules u Copilot sobi
  | 'compass-note'       // # Compass in this panel (src/knowledge.ts:814)
  | 'project-rules'      // <repo>/CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md
  | 'vault-project'      // Obsidian mapa projekta, Decisions i Incidents
  | 'skill-index'        // # Skills readable with recall (samo imena)
  | 'memories'           // # Relevant measured findings (opisi izabranih memorija)
  | 'loaded-skill'       // # Skill: <name> (puno telo aktiviranog skill-a)
  | 'session-scope'      // # Session start (scopeNotice na 1. potezu)
  | 'context-hook'       // # From hook "<name>" (session-start / prompt-submit)
  | 'daemon-rules'       // Plan mode, appMap, Obsidian/TODO, Media Library
  | 'supervisor-gate'    // SUPERVISOR DIRECTION (ako je stigao u potezu)
  | 'worker-identity';   // Identitet modela, WORKER_NOTES, 5 tačaka, jezik, Ponytail, stepBudgetNote

export interface AppliedRuleBlock {
  readonly kind: RuleSourceKind;
  /** Ljudski naziv izvora, npr. "Projektna pravila (CLAUDE.md)" ili "Skill: ship-it". */
  readonly title: string;
  /** Stvarna putanja fajla na disku ili identifikator ugrađenog izvora (npr. "builtin:base-system", "hook:vault-map"). */
  readonly source: string;
  /** Kako je izvor učitan u ovom potezu. */
  readonly status: 'fresh' | 'cached-fallback' | 'skipped';
  /** Razlog ako je status 'cached-fallback' ili 'skipped'. */
  readonly note?: string;
  /** Izmerena veličina bloka pre spajanja. */
  readonly bytes: number;
  readonly chars: number;
  /** Da li blok stoji pre CACHE_BOUNDARY markera (stabilni prefiks) ili posle njega (promenljivi deo). */
  readonly cachedPrefix: boolean;
  /** Redigovan tačan tekst koji je ušao u prompt (prazan string za 'skipped'). */
  readonly text: string;
  /** Broj tajni zamenjenih pri redakciji ovog bloka. */
  readonly redactedCount: number;
}

export interface ContextCategoryRow {
  readonly id: 'system' | 'tools' | 'rules' | 'history' | 'files';
  readonly label: string;
  /** Izmereni bajtovi (UTF-8) i znakovi. */
  readonly bytes: number;
  readonly chars: number;
  /** Procenjeni tokeni (~bytes / 4), uvek označeni kao procena. */
  readonly estimatedTokens: number;
  /** Kratak opis šta ulazi u ovu cifru (npr. "18 built-in + 12 MCP alata (43 zadržano)"). */
  readonly detail: string;
}

export interface LoadedFileEntry {
  readonly callId?: string;
  readonly tool: string;          // 'read' | 'read_many' | 'grep' | 'glob' | 'bash' | ...
  readonly target: string;        // putanja fajla ili skraćena komanda
  readonly bytes: number;         // izmerena veličina punog rezultata predatog modelu (r.full)
  readonly chars: number;
}

export interface TurnContextSnapshot {
  /** (5) Raspodela prostora po 5 glavnih kategorija. */
  readonly categories: readonly ContextCategoryRow[];
  /** Zbir izmerenih bajtova i znakova svih 5 kategorija na poslednjem koraku poteza. */
  readonly totalBytes: number;
  readonly totalChars: number;
  readonly totalEstimatedTokens: number;
  /** Podaci o alatima (iz toolset.ts i agent-loop.ts). */
  readonly tools: {
    readonly builtinCount: number;
    readonly builtinBytes: number;
    readonly mcpOfferedCount: number;
    readonly mcpWithheldCount: number;
    readonly mcpBytes: number;
  };
  /** Podaci o istoriji i kompakciji (iz compact.ts). */
  readonly history: {
    readonly messageCount: number;
    readonly beforeBytes: number;
    readonly afterBytes: number;
    readonly compacted: boolean;
    readonly droppedMessages: number;
    readonly budgetBytes: number;
  };
  /** Pojedinačni učitani fajlovi i izlazi alata tokom ovog poteza (top 25 po veličini + zbir ostalih). */
  readonly loadedFiles: {
    readonly totalCalls: number;
    readonly totalBytes: number;
    readonly totalChars: number;
    readonly items: readonly LoadedFileEntry[];
  };
  /** Izmereni tokeni iz odgovora provajdera za ovaj potez (prisutno kada provajder vrati usage). */
  readonly measuredUsage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly thinkingTokens?: number;
    readonly steps: number;
  };
  /** (6) Sva primenjena pravila i uputstva sa izvorom i redigovanim tekstom, u redosledu iz prompta. */
  readonly rules: readonly AppliedRuleBlock[];
  /** Upozorenja pri pripremi konteksta (npr. RULES NOT LOADED, prekoračen budžet skill-a). */
  readonly warnings: readonly string[];
}
```

### 3.2 Gde se čuva i koliko prostora zauzima
- **Mesto čuvanja:** Polje `readonly turnContext?: TurnContextSnapshot` dodaje se na `outcome` zapis u **`src/state.ts:226-348`**.
- **Zašto na `outcome` zapisu (uz odsecanje u `slimRecords`):**
  1. Stranica sesije/poteza (`src/plan-doc.ts` `sessionDocParts`) čita `records` sesije pri pisanju HTML stranice (`writeSessionDocNow` u **`src/daemon.ts:7687`**). Kada je `turnContext` na `outcome` zapisu, `sessionDocParts` ga čita direktno iz istog zapisa iz kog već čita `report`, `evidence` i `plan`, bez dodatnih fajlova na disku i bez desinhronizacije pri `rewind`-u (**`src/state.ts:575`**).
  2. **`src/session-slim.ts:29-46`** (`slimRecords`) za `GET /api/session/:id?slim=1` uklanja `turnContext.rules` (puni tekst pravila) ili ceo `turnContext` iz slim odgovora za glavni UI panel, tako da učitavanje sesije u browseru (`web/app.js:8875`) ne prenosi ~60–100 KB teksta pravila po potezu.
  3. **`src/state.ts:1801-1834`** (`toMessages`) ignoriše `turnContext`, pa on nikada ne ulazi u istoriju koja se šalje modelu u narednim potezima.
- **Veličina zapisa na disku i deduplikacija teksta pravila:**
  - Jedan puni sistemski prompt (globalni `CLAUDE.md` ~45 KB + projektni `CLAUDE.md` ~12 KB + Obsidian mapa ~8 KB + osnovna uputstva ~8 KB + 1-2 skill-a ~15 KB) iznosi **~65–90 KB** po potezu.
  - Kategorije, alati, istorija i lista učitanih fajlova (`categories`, `tools`, `history`, `loadedFiles`, `measuredUsage`) zauzimaju svega **~2–4 KB** po potezu.
  - Da sesija od 30 poteza ne bi ponovila identičnih 70 KB teksta pravila 30 puta (~2.1 MB), u okviru iste sesije koristi se **deduplikacija nepromenjenih blokova po SHA-256 otisku**: ako `AppliedRuleBlock` u potezu $N$ ima identičan `source` i SHA-256 hash redigovanog `text`-a kao u nekom prethodnom `outcome` zapisu iste sesije, na disku se čuva `textHash: "<sha256>"` umesto dupliranog `text` polja, a `sessionDocParts` pri čitanju `records` niza od početka sesije razrešava `textHash` iz prvog `outcome` zapisa koji nosi taj tekst. Time prvi potez u JSONL log dodaje ~75 KB, a svaki naredni potez u kom se `CLAUDE.md` nije menjao dodaje samo **~3–6 KB** (samo promenjeni dinamički blokovi i statistika kategorija).

---

## 4. Prikaz na stranici poteza

Stranica sesije/poteza (**`src/plan-doc.ts`**, `/p/plan-<sessionId>`) zadržava postojeći redosled na vrhu (izveštaj `report`, dokazi `evidence`, koraci rada `steps`), a ispod njih dobija dve nove pregledne sekcije u istom vizuelnom stilu (svetla i tamna tema, bez eksternih skripti, u skladu sa CSP `sandbox` zaglavljem iz **`src/pages.ts:65-72`**). Pored toga, na stranici se omogućava izbor poteza ako sesija ima više završenih poteza (padajući/tab izbor poteza `#1`, `#2`, ... ili `<details>` po potezu, gde je poslednji potez podrazumevano otvoren).

### 4.1 Sekcija (5): „Prostor u razgovoru" (po uzoru na Claude Code `/context`)
Ispod naslova `<h2>Prostor u razgovoru</h2>` (odnosno `Context window` kada je `lang === 'en'`):
1. **Zbirna traka (stacked progress bar) i zaglavlje:**
   - Prikazuje ukupan pripremljen kontekst poteza: npr. **`142.8 KB (140,120 znakova) · ~35,700 tokena (procena)`**.
   - Ako je provajder vratio `measuredUsage`, odmah pored stoji izmereni bilans celog poteza (kroz sve korake petlje): **`Izmereno kod provajdera (4 koraka): 158,420 ulaznih tokena (124,000 iz keša) / 3,210 izlaznih tokena`**.
   - Horizontalna višeslojna traka (`<div class="ctx-bar">`) gde širina svakog segmenta u procentima odgovara udelu kategorije u `totalBytes`.
2. **Tabela raspodele po 5 kategorija:**
   - Kolone: **Kategorija** | **Izmereno (KB / znakova)** | **Udeo (%)** | **Tokeni (procena)** | **Šta ulazi u kategoriju (`detail`)**.
   - Redovi (tačno 5 traženih kategorija):
     1. **Sistemska uputstva (`system`)** — osnovni prompt (`opts.system`), uputstva daemona (Plan mode, Obsidian/TODO, Media Library), identitet modela, format odgovora u 5 tačaka, Ponytail, radni folder i budžet koraka.
     2. **Alati (`tools`)** — JSON šeme ugrađenih alata (`builtinCount`, `builtinBytes`) i ponuđenih MCP alata (`mcpOfferedCount`, `mcpBytes`, uz napomenu koliko je MCP alata zadržano filterom `mcpWithheldCount`).
     3. **Projektna i globalna pravila (`rules`)** — globalni `CLAUDE.md` (`Standing rules`), projektni `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md`, Playbook brief, Obsidian mapa projekta (`Decisions`/`Incidents`), indeks i tela učitanih skill-ova, opisi izabranih memorija, `# Session start` scope nalaz i context hook-ovi.
     4. **Istorija razgovora (`history`)** — prethodne poruke sesije predate u ovaj potez + početni zadatak poteza (`afterBytes`, broj poruka; ako je `compacted === true`, jasno piše: *„prelopljeno `droppedMessages` starijih poruka: sa X KB na Y KB, budžet Z KB"*).
     5. **Učitani fajlovi i rezultati alata (`files`)** — sav tekst koji su alati (`read`, `read_many`, `grep`, `glob`, `bash`, itd.) vratili modelu tokom koraka ovog poteza (`loadedFiles.totalBytes` iz `e.full`).
3. **Sklopiva lista pojedinačnih učitanih fajlova i izlaza alata (`<details>`):**
   - Tabela pojedinačnih poziva iz `loadedFiles.items` (alat, putanja fajla ili komanda, izmereno KB i znakova), sortirana po veličini opadajuće, kako bi vlasnik odmah video koji je fajl ili komanda zauzeo najviše prostora u potezu.

### 4.2 Sekcija (6): „Primenjena pravila i uputstva" (po uzoru na Gemini CLI `/memory show`)
Ispod naslova `<h2>Primenjena pravila i uputstva</h2>` (`Applied rules and instructions`):
1. **Sažetak izvora i upozorenja:**
   - Ako postoje `warnings` (npr. `RULES NOT LOADED`, `PROJECT RULES NOT LOADED fresh`, `VAULT MAP NOT LOADED`, ili skill koji nije stao u budžet od 120 KB), prikazuju se na vrhu sekcije u uočljivom okviru upozorenja.
   - Kratak pregled: koliko je izvora učitano, koliko je u stabilnom keširanom prefiksu (pre `CACHE_BOUNDARY`), a koliko u promenljivom delu po potezu, i koliko je tajni redigovano (`redactedCount`).
2. **Lista svih izvora po redosledu u kom ih model čita (svaki u `<details class="rule-block">`):**
   - `<summary>` svakog bloka prikazuje:
     - **Naziv i vrstu (`title`)**, npr. `Globalna pravila (Standing rules)`, `Projektna pravila (CLAUDE.md)`, `Obsidian beleške projekta (Senka)`, `Skill: ship-it`, `Identitet i oblik odgovora`.
     - **Tačnu putanju / izvor (`source`)**, npr. `C:\Users\Korisnik\.claude\CLAUDE.md` ili `C:\Users\Korisnik\senka\CLAUDE.md`.
     - **Bedž statusa (`status`)**: `sveže` (`fresh`), `keširana kopija` (`cached-fallback`, uz `note`), ili `preskočeno` (`skipped`, uz `note`).
     - **Oznaku keša**: `keš prefiks` (`cachedPrefix === true`) ili `po potezu` (`cachedPrefix === false`).
     - **Izmerenu veličinu**: `X.X KB · Y znakova` (i `~Z tok (procena)`).
   - U telu `<details>` elementa nalazi se `<pre><code>` sa **tačnim, redigovanim tekstom (`esc(block.text)`)** tog pravila ili uputstva, identičnim onome što je spojeno u `system` prompt za taj potez.

---

## 5. Izmereno naspram procenjenog

Da nikada ne bi došlo do mešanja stvarnih merenja i aproksimacija (posebno jer Senka radi sa 5 različitih provajdera i ne učitava lokalno tokenizer-e za Claude, GPT, Gemini, Kimi i DeepSeek), plan uvodi sledeću strogu podelu u kodu i u prikazu:

| Podatak | Kako nastaje u kodu | Status | Kako se prikazuje na stranici poteza |
|---|---|---|---|
| **Bajtovi (`bytes`) po kategoriji i bloku pravila** | `Buffer.byteLength(text, 'utf8')` u `src/knowledge.ts`, `src/toolset.ts`, `src/compact.ts`, `src/turn-context.ts` | **IZMERENO** | Tačan broj (`14.2 KB` / `14,540 B`), bez tilde |
| **Znakovi (`chars`) po kategoriji i bloku pravila** | `text.length` (UTF-16 code units, ista jedinica koju koriste `VAULT_MAP_CAP = 8192` i `MAX_OUTPUT = 60_000`) | **IZMERENO** | Tačan broj (`13,890 znakova`), bez tilde |
| **Veličina JSON šema alata (`toolBytes`)** | `Buffer.byteLength(JSON.stringify(t.parameters ?? {}), 'utf8') + Buffer.byteLength(t.name, 'utf8') + Buffer.byteLength(t.description ?? '', 'utf8')` | **IZMERENO** | Tačan broj (`28.4 KB · 31 alat`), bez tilde |
| **Veličina istorije pre/posle kompakcije** | `sizeOf(messages)` u `src/compact.ts:36-43` | **IZMERENO** | Tačan broj (`beforeBytes` / `afterBytes`), bez tilde |
| **Veličina pročitanih fajlova i izlaza alata** | `Buffer.byteLength(e.full ?? e.detail, 'utf8')` i `(e.full ?? e.detail).length` na svakom `result` događaju u potezu | **IZMERENO** | Tačan broj po fajlu/pozivu i u zbiru, bez tilde |
| **Potrošeni tokeni poteza (`inputTokens`, `outputTokens`, `cachedTokens`, `cacheWriteTokens`, `thinkingTokens`)** | Sabrani iz stvarnih odgovora provajdera u `src/agent-loop.ts:2024-2038` (`tally`) | **IZMERENO** (ili *„nije prijavljeno"* ako provajder nije vratio `usage`) | Poseban okvir: **`Izmereno (odgovor provajdera): ... tokena`**. Ako je `usage` odsutan, piše **`Tokeni provajdera: nije izmereno`** (nikada `0`) |
| **Tokeni po pojedinačnoj kategoriji ili pojedinačnom bloku pravila** | Provajderi vraćaju jedan ukupan `inputTokens` za ceo zahtev, ne po sekciji prompta; računa se kao `Math.ceil(bytes / 4)` | **PROCENJENO** | Uvek sa prefiksom `~` i oznakom `(procena)`, npr. **`~3,600 tok (procena, ~4 B/tok)`**, uz napomenu ispod tabele da je raspodela tokena po kategorijama procenjena iz izmerenih bajtova |

---

## 6. Zaštita tajni u prikazanom tekstu (redakcija)

Čuvanje i prikazivanje punog teksta primenjenih pravila (`projectRules`, `vaultProject`, `context-hook`, `memories`, `loaded-skill`) nosi rizik curenja tajni ako bi neka tajna greškom dospela u lokalni `CLAUDE.local.md`, izlaz `prompt-submit` hook-a ili tekst zadatka.

### 6.1 Gde se redakcija izvršava: pri UPISU i pri PRIKAZU (dvostruka zaštita)
1. **Pri upisu u `TurnContextSnapshot` (pre nego što zapis uopšte stigne u `sessions/<id>.jsonl` na disku):**
   - Svaki `AppliedRuleBlock.text` i svaki `LoadedFileEntry.target` (koji može sadržati bash komandu sa inline argumentima) prolazi kroz novu funkciju `redactRuleText(text: string): { text: string; redactedCount: number }` u **`src/turn-context.ts`**.
   - Zašto pri upisu: pravilo `secrets` iz `CLAUDE.md` izričito kaže da tajna nikada ne sme da završi u transkriptu sesije na disku. Ako bi se redakcija radila tek pri renderovanju HTML-a, sirova tajna bi ostala zapisana u `.jsonl` fajlu sesije.
2. **Pri prikazu u `planDocHtml` (`src/plan-doc.ts`):**
   - Pri generisanju HTML stranice poteza, tekst svakog bloka ponovo prolazi kroz `redactRuleText` (kako bi uhvatio i ključeve koji su eventualno naučeni kasnije tokom rada daemona preko `learnRunSecrets` u **`src/secret-learn.ts:132`** i `useKnownSecrets` u **`src/providers.ts:806`**), a zatim kroz HTML escaping `esc(...)` (**`src/plan-doc.ts:35-37`**).

### 6.2 Šta `redactRuleText` rediguje, a šta ZADRŽAVA
- Za razliku od `redactForShare` (**`src/share-redact.ts:191`**, koji je namenjen deljenju sesije sa drugim članom tima u oblaku i zato briše lokalne putanje `WIN_PATH`, `POSIX_PATH`, `HOME_PATH` u `basename`), stranica poteza je **lokalna dijagnostička stranica za vlasnika** čija je svrha upravo da pokaže **tačne putanje izvora pravila** (npr. `C:\Users\Korisnik\senka\CLAUDE.md`). Zato `redactRuleText` **NE briše putanje fajlova**, već primenjuje sve slojeve redakcije tajni iz `src/providers.ts` i `src/share-redact.ts`:
  1. **`redact(text)` iz `src/providers.ts:861-870`**: zamenjuje sve registrovane literalne vrednosti tajni iz `knownSecrets` (uključujući `envSecretValues(process.env)` iz `src/providers.ts:841`, zapečaćene MCP ključeve iz `src/daemon.ts:17108` i ključeve iz `KeyStore`-a), URL query parametre (`?key=...`, `&token=...`) i osnovne oblike ključeva (`sk-...`, `AIza...`).
  2. **Obrasce iz `src/share-redact.ts:87-121`** (izdvojene u deljenu, izvezenu funkciju `redactSecretsOnly(text: string): { text: string; count: number }` u `src/share-redact.ts` koju koriste i `cleanString` i `redactRuleText`):
     - `.env` linije (`ENV_LINE`) i inline dodele (`ENV_INLINE`) čije ime odgovara `CRED_NAME` (`/KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL/i`) — ime varijable ostaje vidljivo (u skladu sa pravilom „čitam IMENA, nikad vrednosti"), a vrednost postaje `[redacted]`,
     - CLI zastavice sa tajnama (`CLI_FLAG` + `FLAG_NAME`, npr. `--api-key [redacted]`, `--token=[redacted]`),
     - kredencijale u URL-ovima (`URL_CREDS`, `scheme://user:[redacted]@host`),
     - `Bearer [redacted]` tokene (`BEARER`),
     - sve `SECRET_SHAPES` (PEM privatne ključeve, JWT `eyJ...`, `sk-ant-...`, `sk-...`, Stripe `rk_live_`/`sk_live_`, GitHub `ghp_`/`github_pat_`, Slack `xox...`, `npm_...`, AWS `AKIA...`).
- **Deljenje sesije (`redactForShare` u `src/share-redact.ts:67-73`):** u `shareableRecord` polje `turnContext` se ili izostavlja pri slanju u oblak ili prolazi kroz postojeći `cleanDeep` + `capDeep` kako puni tekstovi lokalnih pravila ne bi probili limit deljene sesije.

---

## 7. Koraci izmene po fajlovima

Kada plan bude odobren za izvođenje, izmene se rade ovim redosledom:

1. **`src/share-redact.ts`**
   - Izdvojiti i izvesti čistu funkciju `redactSecretsOnly(s: string): { readonly text: string; readonly redactedCount: number }` koja izvršava redakciju tajni (`ENV_LINE`, `ENV_INLINE`, `CLI_FLAG`, `URL_CREDS`, `BEARER`, `redact` iz `providers.ts` i `SECRET_SHAPES`) bez skraćivanja putanja na `basename`.
   - `cleanString` (**`src/share-redact.ts:156-192`**) poziva `redactSecretsOnly` pa zatim skraćuje putanje (`UNC_PATH`, `WIN_PATH`, `HOME_PATH`, `POSIX_PATH`) kao i do sada.
   - U `shareableRecord` (**`src/share-redact.ts:67-73`**) izbaciti `turnContext` iz `outcome` zapisa koji se šalju u Senka Cloud (`const { images: _i, by: _b, proposalId: _p, proposalPath: _pp, turnContext: _tc, ...rest } = o;`), da deljena sesija u oblaku ostane mala i bez lokalnih pravila.

2. **`src/knowledge.ts`**
   - Proširiti `ContextPack` (**`src/knowledge.ts:723-729`**) opcionim poljem `readonly ruleBlocks?: readonly RawRuleBlock[]` gde `buildContext` (**`src/knowledge.ts:762-905`**) pri svakom `parts.push(...)` beleži pojedinačni blok sa metapodacima: `kind`, `title`, `source` (npr. putanja `paths.rulesFile` ako se prosledi u `KnowledgeSet.rulesPath`, putanja svakog `r.path` iz `projectRules`, `v.mapPath` iz `vaultProject`, `s.path` za svaki učitani skill), `status` (`'fresh'`), `cachedPrefix` (`true` pre `CACHE_BOUNDARY`, `false` posle njega) i `text`.
   - Za `knowledge.skipped` (**`src/knowledge.ts:896`**) dodati blokove sa `status: 'skipped'`, `bytes: 0`, `chars: 0`, `text: ''` i `note: s.why`, kako bi se na stranici poteza videlo i koje pravilo nije moglo biti pročitano i zašto.

3. **`src/context-engine.ts` i `src/context-service.ts`**
   - U `ContextEngine.prepare` (**`src/context-engine.ts:132-164`**) proslediti `rulesPath: this.opts.knowledge?.rulesFile` u `withProject`, a kada se na prvom potezu doda `# Session start` (`scopeNotice`), dopuniti `context.ruleBlocks` blokom `kind: 'session-scope'`, `source: here`, `cachedPrefix: false`.
   - U `withEarlierContext` (**`src/context-service.ts:245-258`**) i `fallback` (**`src/context-service.ts:175-210`**) označiti blokove u `ruleBlocks` sa `status: 'cached-fallback'` (uz `note: warning`), kako bi vlasnik na stranici poteza jasno video kada su pravila poslužena iz keša prethodnog poteza.

4. **`src/turn-context.ts` (novi modul)**
   - Definisati tipove `TurnContextSnapshot`, `AppliedRuleBlock`, `ContextCategoryRow`, `LoadedFileEntry`.
   - Implementirati `redactRuleText(text: string)` koristeći `redactSecretsOnly`.
   - Implementirati `buildTurnContextSnapshot(input): TurnContextSnapshot` koji:
     - prima `ruleBlocks` iz `ContextPack`-a + dodatne blokove koje dodaju `daemon.ts` i `agent-loop.ts` (`context-hook` iz `contextFromHooks`, `daemon-rules`, `supervisor-gate`, `worker-identity` uklj. `withWorkFolder`, `withIdentity`, `withPonytail`, `stepBudgetNote`),
     - rediguje tekst svakog bloka pravila i meri `bytes` (`Buffer.byteLength`) i `chars` (`text.length`),
     - odvaja blokove u kategoriju **Sistemska uputstva (`system`)** (`base-system`, `compass-note`, `daemon-rules`, `supervisor-gate`, `worker-identity`) i kategoriju **Projektna i globalna pravila (`rules`)** (`playbook`, `standing-rules`, `project-rules`, `vault-project`, `skill-index`, `memories`, `loaded-skill`, `session-scope`, `context-hook`),
     - meri kategoriju **Alati (`tools`)** iz ugrađenih i ponuđenih MCP alata (`toolBytes` iz `src/toolset.ts`),
     - meri kategoriju **Istorija (`history`)** iz `CompactionResult`-a (`src/compact.ts`) i početnog `task`-a poteza,
     - meri kategoriju **Učitani fajlovi i rezultati alata (`files`)** iz sakupljenih rezultata alata u toku poteza (`read`, `read_many`, `grep`, `glob`, `bash`, itd.),
     - računa `estimatedTokens: Math.ceil(bytes / 4)` po kategoriji i upisuje `measuredUsage` iz `LoopOutcome.usage`.
   - Implementirati `deduplicateTurnContext(snap: TurnContextSnapshot, priorOutcomes: readonly Record_[]): TurnContextSnapshot` i `hydrateTurnContext(records: readonly Record_[]): Map<number, TurnContextSnapshot>` za deduplikaciju nepromenjenih `text` polja po SHA-256 otisku unutar iste sesije.

5. **`src/agent-loop.ts` i `src/daemon.ts`**
   - U `src/agent-loop.ts`: u `LoopOutcome` (**`src/agent-loop.ts:451-537`**) dodati opciono polje `readonly contextStats?: { readonly tools: TurnContextSnapshot['tools']; readonly history: TurnContextSnapshot['history']; readonly loadedFiles: TurnContextSnapshot['loadedFiles']; readonly workerBlocks: readonly RawRuleBlock[] }` koje petlja popunjava iz izabranih alata (`allTools`, `picked.withheld` na linijama `1831-1832`), kompakcije istorije (`folded` na linijama `1913-1925`), rezultata alata (`redactResult` / `resultText` na linijama `1032-1049`) i završnih dodataka na `system` (`withWorkFolder`, `withIdentity`, `stepBudgetNote` na linijama `1958-1971`).
   - U `src/daemon.ts`: po završetku poteza (oko linije `6525`, pored `turnTiming`), spojiti `prepared.context` blokove, `contextFromHooks` blokove, daemon dodatke i `result.outcome.contextStats` u `buildTurnContextSnapshot(...)`, deduplikovati u odnosu na prethodne `outcome` zapise sesije i upisati `turnContext` u `outcome` zapis (**`src/daemon.ts:6574-6624`**).
   - U `src/daemon.ts:7636-7638` (`pageWorthWriting`): osigurati da se stranica sesije osvežava/piše kada postoji `turnContext`, odnosno da svaki završen potez koji ima stranicu sesije na njoj prikaže kontekst i pravila (i da dugme/link u panelu ili kompasu omogućava otvaranje stranice i za kratke razgovore).

6. **`src/state.ts` i `src/session-slim.ts`**
   - U `src/state.ts:226-348` na `outcome` zapis dodati `readonly turnContext?: import('./turn-context.ts').TurnContextSnapshot;`.
   - U `src/session-slim.ts:29-46` (`slimRecords`) za `r.t === 'outcome'` kada postoji `r['turnContext']`, iz slim kopije izostaviti teška polja `rules` i `loadedFiles.items` (ili zadržati samo `totalBytes` i `categories`), dok puni zapis na disku ostaje netaknut za `plan-doc.ts` i testove.

7. **`src/plan-doc.ts`**
   - Proširiti `PlanDocInput` (**`src/plan-doc.ts:42-78`**) i izlaz `sessionDocParts(records)` (**`src/plan-doc.ts:193-265`**) poljem `turns?: readonly { readonly turnNumber: number; readonly at: string; readonly provider: string; readonly model?: string; readonly promptPreview: string; readonly timing?: TurnTiming; readonly turnContext?: TurnContextSnapshot }[]` i `turnContext?: TurnContextSnapshot | null` (za poslednji/izabrani potez).
   - Uključiti otisak `turnContext`-a u `sessionDocFingerprint` (**`src/plan-doc.ts:280-293`**) samo kada je `turnContext` prisutan (da stare sesije bez ovog polja zadrže svoj postojeći fingerprint).
   - U `planDocHtml` (**`src/plan-doc.ts:302-375`**) dodati renderovanje sekcije **(5) „Prostor u razgovoru"** (zbirna traka, tabela 5 kategorija sa izmerenim KB/znakovima i procenjenim tokenima, okvir sa izmerenim tokenima provajdera ako postoje, `<details>` sa listom učitanih fajlova) i sekcije **(6) „Primenjena pravila i uputstva"** (okvir upozorenja ako ih ima, i `<details>` kartice za svaki `AppliedRuleBlock` sa izvorom, statusom, veličinom i redigovanim tekstom u `<pre><code>`). Ako sesija ima više poteza sa `turnContext`-om, prikazati poslednji potez otvoreno, a prethodne poteze u sklopivom `<details class="earlier-turns">Istorija konteksta po potezima (N)</details>` bloku kako bi vlasnik mogao da izabere i pročita pravila i raspodelu za bilo koji raniji potez u istoj sesiji.

---

## 8. Testovi

Svi novi i izmenjeni delovi pokrivaju se ciljanim unit i integracionim testovima (`node --test`):

1. **`src/turn-context.test.ts` (novi test fajl):**
   - **Raspodela po 5 kategorija (5):** proverava da `buildTurnContextSnapshot` tačno razvrstava bajtove i znakove u `system`, `tools`, `rules`, `history` i `files`, te da je `totalBytes` jednak zbiru svih 5 kategorija, a `totalChars` zbiru svih znakova.
   - **Izmereno naspram procenjenog:** proverava da se `bytes` i `chars` računaju egzaktno (`Buffer.byteLength` i `.length`), da je `estimatedTokens` uvek prisutan kao procena, a da je `measuredUsage` prisutan samo kada provajder stvarno prijavi `usage` (i odsutan kada ne prijavi, nikad lažna nula).
   - **Tačan tekst i izvor pravila (6):** proverava da su globalni `CLAUDE.md`, projektni `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, Obsidian mapa projekta, aktivirani skill-ovi i context hook-ovi zabeleženi svojim tačnim putanjama (`source`), statusom (`fresh` / `cached-fallback` / `skipped`), oznakom keš prefiksa (`cachedPrefix`) i tačnim tekstom.
   - **Redakcija tajni pri upisu i prikazu:** umeće u lažni `CLAUDE.local.md` i `prompt-submit` hook tekst više vrsta tajni (`.env` liniju `SUPABASE_SERVICE_ROLE_KEY=eyJhbGci...`, `sk-ant-api03-...`, `Bearer secret_token_12345`, URL sa lozinkom `postgres://user:pass123@host/db` i literalnu vrednost registrovanu kroz `useKnownSecrets`) Zajedno sa Windows putanjama (`C:\Users\Korisnik\senka\CLAUDE.md`). Dokazuje da su sve vrednosti tajni zamenjene sa `[redacted]` / `REDACTED`, da je `redactedCount` tačan, a da su **putanje fajlova i imena varijabli ostali čitljivi**.
   - **Deduplikacija kroz poteze:** proverava da `deduplicateTurnContext` i `hydrateTurnContext` u drugom potezu iste sesije ne dupliraju nepromenjeni tekst `Standing rules` i `Project rules` na disku, a da nakon hidratacije vraćaju identičan puni tekst za oba poteza.

2. **`src/plan-doc.test.ts` (dopuna postojećih testova):**
   - Proverava da `planDocHtml` sa prosleđenim `turnContext`-om renderuje obe sekcije (`Prostor u razgovoru` i `Primenjena pravila i uputstva`), tabelu sa svih 5 kategorija, oznaku `(procena)` uz procenjene tokene, okvir sa izmerenim tokenima provajdera, listu učitanih fajlova i `<details>` blokove sa putanjama i redigovanim tekstom pravila.
   - Proverava kompatibilnost unazad: stari zapisi bez `turnContext` polja zadržavaju nepromenjen `sessionDocFingerprint` i renderuju stranicu kao i pre.

3. **`src/session-slim.test.ts` (ili u okviru `src/turn-context.test.ts`):**
   - Proverava da `slimRecords` uklanja puni tekst pravila (`turnContext.rules`) iz `?slim=1` odgovora, čuvajući brzinu otvaranja sesije u UI-ju.

---

## 9. Provera prihvatanja (jedan kratak i jedan dug razgovor)

Pre zatvaranja implementacije izvršavaju se dva end-to-end scenarija prihvatanja (u testu sa lažnim provajderom i na razvojnom prikazu `http://127.0.0.1:7788/`):

### 9.1 Scenario A — Kratak razgovor (1 potez, bez alata za čitanje fajlova i bez kompakcije)
- **Ulaz:** Nova sesija u repozitorijumu sa `CLAUDE.md`, kratko pitanje vlasnika (npr. *„Koja je integraciona grana u ovom repou?"*), model odgovara u jednom koraku bez poziva `read`/`bash` alata.
- **Očekivani rezultat na stranici poteza (`/p/plan-<sessionId>`):**
  1. U sekciji **(5) Prostor u razgovoru**:
     - Kategorije `Sistemska uputstva`, `Alati`, `Projektna i globalna pravila` i `Istorija razgovora` imaju izmerene pozitivne vrednosti u KB i znakovima; kategorija `Učitani fajlovi i rezultati alata` iznosi tačno **`0 B (0 znakova)`**.
     - Kod `Istorija razgovora` stoji da kompakcija **nije** izvršena (`1 poruka`).
     - Svaka kategorija ima procenu tokena označenu sa `~... (procena)`, a u zaglavlju stoje izmereni `inputTokens` / `outputTokens` iz odgovora provajdera.
  2. U sekciji **(6) Primenjena pravila i uputstva**:
     - Prikazani su svi blokovi pravila sa tačnim putanjama (`~/.claude/CLAUDE.md`, `<repo>/CLAUDE.md`, Obsidian mapa projekta, `# Session start` scope nalaz jer je 1. potez, identitet modela).
     - Otvaranjem `<details>` za projektni `CLAUDE.md` vidi se kompletan tekst fajla, bez ijedne nezaštićene tajne.

### 9.2 Scenario B — Dug razgovor (više poteza, čitanje više velikih fajlova, aktiviran skill i kompakcija istorije)
- **Ulaz:** Sesija sa više poteza u kojoj istorija prelazi budžet kompakcije (`historyBudgetFor`, npr. >200 KB), trenutni zahtev aktivira skill (npr. pominje `"ship it"`), a radnik u toku poteza poziva `read`, `read_many`, `grep` i `bash` nad više fajlova.
- **Očekivani rezultat na stranici poteza (`/p/plan-<sessionId>`):**
  1. U sekciji **(5) Prostor u razgovoru**:
     - Kategorija `Istorija razgovora` prikazuje izmerenu veličinu posle preklapanja uz jasnu napomenu: *„prelopljeno N starijih poruka (sa X KB na Y KB)"*.
     - Kategorija `Učitani fajlovi i rezultati alata` prikazuje tačan zbir bajtova i znakova svih punih rezultata alata (`e.full`, a ne skraćenih 300 znakova za UI, u skladu sa `src/repro-full-context.test.ts`), a u sklopivoj listi ispod su nabrojani pročitani fajlovi po veličini.
     - Kategorija `Alati` prikazuje koliko je alata ponuđeno, koliko bajtova zauzimaju njihove šeme i koliko je MCP alata filtrirano (`withheld`).
  2. U sekciji **(6) Primenjena pravila i uputstva**:
     - Pored globalnih i projektnih pravila, kao zaseban izvor posle keš granice (`po potezu`) pojavljuje se aktivirani `# Skill: ship-it` sa svojom putanjom i punim tekstom procedure.
     - Vlasnik može da otvori i prethodne poteze u istoj sesiji (`Istorija konteksta po potezima`) i uporedi koja su pravila važila u 1. potezu (npr. `# Session start`), a koja u poslednjem potezu (aktivirani skill).
     - U JSONL fajlu sesije na disku nepromenjeni blokovi pravila iz 1. poteza nisu duplirani u narednim potezima (provereno veličinom `.jsonl` fajla).

---

## 10. Rizici

| # | Rizik | Verovatnoća / Uticaj | Mera zaštite u ovom planu |
|---|---|---|---|
| 1 | **Porast veličine `.jsonl` loga sesije i usporavanje `GET /api/session/:id`** zbog čuvanja punog teksta pravila (~70 KB) na svakom potezu | Visoka / Visok | 1) Deduplikacija blokova pravila po SHA-256 otisku unutar iste sesije (tekst nepromenjenog `CLAUDE.md` se upisuje samo u prvom `outcome` zapisu sesije). 2) `slimRecords` u `src/session-slim.ts` izbacuje `turnContext.rules` i `loadedFiles.items` iz `?slim=1` odgovora za glavni UI. |
| 2 | **Prekoračenje `PAGE_MAX_BYTES = 2 MB` (`src/pages.ts:51`)** na objavljenoj HTML stranici sesije sa mnogo poteza | Srednja / Srednji | Na stranici poteza (`src/plan-doc.ts`) puni tekstovi pravila (`<pre><code>`) renderuju se u celosti za **poslednja 3 poteza** (ili do ukupnog budžeta od 512 KB HTML-a za sekciju pravila), dok stariji potezi u sklopivoj istoriji prikazuju tabelu kategorija (5), listu izvora sa putanjama i veličinama, i samo one blokove pravila čiji se tekst razlikuje od poslednjeg poteza. |
| 3 | **Curenje tajni** kroz lokalni `CLAUDE.local.md`, izlaz context hook-a ili argumente bash komande u listi učitanih fajlova | Srednja / Kritičan | Dvostruka redakcija (`redactRuleText` = `useKnownSecrets` + `redact` + svi obrasci tajni iz `src/share-redact.ts`): prvo **pre upisa** u `.jsonl` log sesije, i drugi put **pri generisanju HTML stranice**, plus uklanjanje `turnContext` iz `shareableRecord` pri deljenju sesije u oblak. |
| 4 | **Mešanje izmerenih i procenjenih vrednosti** (prikazivanje `bytes / 4` kao stvarnih tokena) | Srednja / Srednji | Tipovi i UI strogo razdvajaju `bytes`/`chars` (izmereno), `measuredUsage` (izmereni tokeni iz odgovora provajdera, ili eksplicitno „nije izmereno") i `estimatedTokens` (uvek sa `~` i rečju `(procena)`). |
| 5 | **Nepotrebno prepisivanje stranica starih sesija pri otvaranju (`planDocBehind`)** | Niska / Niski | U `sessionDocFingerprint` (`src/plan-doc.ts:280`) polje `turnContext` se uključuje u JSON za hash samo kada je prisutno (isti obrazac kao `evidence` na liniji `288`), pa stare sesije zadržavaju svoj postojeći otisak. |

---

## 11. Procena (cilj 4–8 dana)

Ukupna procena za kompletnu implementaciju, verifikaciju i spajanje: **5 radnih dana** (u okviru ciljanog opsega od 4 do 8 dana).

- **Dan 1 — Redakcija tajni i hvatanje blokova pravila sa izvorima (`src/share-redact.ts`, `src/knowledge.ts`, `src/context-engine.ts`, `src/context-service.ts`):**
  Izdvajanje `redactSecretsOnly` bez gubitka putanja, proširenje `ContextPack`-a strukturiranim `ruleBlocks` nizom (sa tačnim putanjama, `cachedPrefix` zastavicom i statusima `fresh` / `cached-fallback` / `skipped`).
- **Dan 2 — Model podataka, merenje kategorija i deduplikacija (`src/turn-context.ts`, `src/agent-loop.ts`, `src/daemon.ts`):**
  Merenje svih 5 kategorija (`system`, `tools`, `rules`, `history`, `files`), sakupljanje veličina učitanih fajlova u petlji agenta, povezivanje sa `LoopOutcome.usage`, SHA-256 deduplikacija kroz poteze iste sesije i upis u `outcome` zapis (`src/state.ts`, `src/session-slim.ts`).
- **Dan 3 — Prikaz na stranici poteza (`src/plan-doc.ts`):**
  Renderovanje sekcije (5) (zbirna traka, tabela 5 kategorija, okvir izmerenih tokena provajdera, sklopiva lista učitanih fajlova) i sekcije (6) (upozorenja, `<details>` kartice primenjenih pravila sa izvorom, statusom, keš oznakom i redigovanim tekstom, plus pregled ranijih poteza i budžet stranice do `PAGE_MAX_BYTES`).
- **Dan 4 — Unit i integracioni testovi (`src/turn-context.test.ts`, `src/plan-doc.test.ts`):**
  Testovi za tačnost zbira kategorija, razlikovanje izmerenog i procenjenog, redakciju svih oblika tajni uz očuvanje putanja, deduplikaciju u `.jsonl` logu i kompatibilnost starih sesija.
- **Dan 5 — Provera prihvatanja (kratak i dug razgovor) i završni dokaz (`proof.ps1`):**
  Provera oba scenarija prihvatanja (kratak razgovor od 1 poteza i dug razgovor sa kompakcijom i čitanjem fajlova), provera veličine zapisa na disku i prolazak `SENKA_PROOF_SCOPE=affected` dokaza.

---

## 12. Otvorena pitanja

1. **Otvaranje stranice za kratke razgovore bez plana i bez `evidence`:**
   Danas `Daemon.pageWorthWriting` (**`src/daemon.ts:7636-7638`**) piše stranicu sesije (`plan-<sessionId>`) samo ako postoje koraci plana (`steps.length > 0`), dokazi (`hasReport(input.evidence)`) ili dugačak izveštaj (`report.length >= 800`).
   - **Predlog u planu:** Da bi vlasnik mogao da vidi kontekst (5) i primenjena pravila (6) i na kratkom razgovoru od jednog pitanja (Scenario A iz §9.1), promeniti `pageWorthWriting` tako da piše stranicu sesije za svaki završen potez koji ima `turnContext`, a u kompasu/zaglavlju poteza prikazati diskretan link *„Kontekst i pravila"* koji vodi direktno na tu sekciju stranice (`/p/plan-<sessionId>#context`). Da li ti ovaj pristup odgovara?
2. **Koliko prethodnih poteza na stranici čuva kompletan `<pre><code>` tekst nepromenjenih pravila:**
   - **Predlog u planu:** Poslednja 3 poteza na stranici imaju ugrađen kompletan tekst svih pravila u `<details>`, dok stariji potezi u istoj sesiji prikazuju punu tabelu raspodele prostora (5), spisak svih izvora sa putanjama i veličinama, i puni tekst samo onih blokova pravila koji su se u tom potezu razlikovali (npr. `# Session start` iz 1. poteza ili tada aktivirani skill). Da li je granica od poslednja 3 poteza u redu?
3. **Prikaz raspodele vremena poteza (`TurnTiming` iz `src/turn-timing.ts`):**
   Senka već meri i čuva `timing` (`wallMs`, `modelMs`, `proofMs`, `testsMs`, `waitMs`, `toolsMs`) na svakom `outcome` zapisu (**`src/daemon.ts:6525, 6623`**), ali ga nigde na stranici poteza ne iscrtava.
   - **Predlog u planu:** Uz sekciju (5) dodati i jedan kompaktan red sa već izmerenom raspodelom vremena tog poteza (npr. *„Vreme poteza: 42s (model 12s · testovi 18s · proof 8s · alati 4s)"*). Da li želiš da uključimo taj red na stranici poteza ili da stranica prikazuje isključivo prostor i pravila?
   - **Odluka vlasnika (2026-11-28):** da, jedan red uz prikazani potez (model kao ostatak, testovi, proof, čekanje, ostali alati).
