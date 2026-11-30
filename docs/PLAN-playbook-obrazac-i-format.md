# Plan: Playbook kao obrazac sa poljima i stalnim formatom rezultata

**Datum:** 2026-11-28
**Grana:** `wip/session-1f384b80` (samo ovaj dokument; nijedna linija koda nije napisana)
**Pokriva dve mogućnosti:**
- **(7) „Popuni obrazac za posao koji ponavljaš"** — uzor: goose recepti (`parameters` sa `requirement` i `default`).
- **(8) „Dobij isti format rezultata pri svakom pokretanju"** — uzor: OpenAI Codex `codex exec --output-schema FILE`.

Osnovni dizajn Playbook-a (kontekst, nikad dozvola; kategorije preko `parent`) je u `docs/PLAN-playbooks.md` i ovaj plan ga ne menja.

### Odluke vlasnika (2026-11-28) — obavezujuće za implementaciju

| # | Pitanje | Odluka | Gde je u planu |
|---|---|---|---|
| 1 | Nasleđivanje kroz kategorije | **Najbliži predak koji ih ima važi** (kao fascikla). Playbook sa sopstvenim parametrima/šemom pregazi kategoriju; bez njih uzima najbližeg pretka — ne koren, ne prazno. Jedna funkcija razrešavanja (`resolvePlaybook`) koju koriste i obrazac i provera rezultata. | A1, A2, B2, B4, sekcija 7 |
| 2 | Posle dva neuspela vraćanja | **Prihvati uz crvenu oznaku „nepotpun" i ime polja.** Nikad tiho prihvatanje, nikad treće vraćanje. | B7, sekcija 6 |
| 3 | Čuvanje rezultata za poređenje | **Samo u sesiji** (zapis završetka). Bez novog fajla, tabele ili skladišta. | B8, sekcija 8 |
| 4 | Uređivač formata | **I ugnežđeni oblici u jednostavnom uređivaču** (grupa i lista unutar liste), uz „Uredi kao JSON" kao rezervu. | B9, sekcija 5 |
| 5 | Dodatna provera polja „dokaz" | **Ne** — samo provera oblika (postoji, nije prazno, pravi tip) uz postojeći proof. | sekcija 6 |
| 6 | Ponuđeni projekti | **Pune se sami iz poznatih repozitorijuma** (ista lista koju nudi izbor fascikle, `GET /api/repos`). | sekcija 3, A1, A3, sekcija 5 |

Obim je tačno ovih šest odluka plus dve mogućnosti; ništa preko toga.

---

## 1. Cilj

Playbook danas pamti fasciklu, uputstvo (brief) i veštine/memorije, ali svaki put se pokreće isto: klik, pa radnik krene od opšteg uputstva. Za posao koji se ponavlja sa malo drugačijim ulazom (nedeljni izveštaj za **projekat X** za **period Y**) vlasnik i dalje mora da otkuca te vrednosti, a rezultat svaki put izgleda drugačije, pa ga nije moguće uporediti iz nedelje u nedelju.

Posle ove izmene:

1. **(7) Obrazac.** Playbook može da ima **parametre**. Klik na takav Playbook otvara mali obrazac: obavezna polja su označena, opciona su već popunjena podrazumevanom vrednošću. Sesija se ne otvara dok obavezno polje nije popunjeno, a Senka kaže **koje** polje nedostaje (u obrascu i u odgovoru daemona). Vrednosti se upisuju u uputstvo (`{{ projekat }}`, `{{ period }}`) i ostaju zakucane na sesiji.
2. **(8) Format rezultata.** Playbook može da ima **šemu rezultata** (npr. lista stavki, svaka sa `nalaz`, `dokaz`, `sledeciKorak`). Radnik — bilo koji: Claude, Codex, DeepSeek, Kimi — predaje rezultat kroz `done`, Senka ga proveri, i ako polje nedostaje, vraća radniku tačnu putanju polja (`nalazi[1].dokaz`) da dopuni. Ako ni posle dopune nije potpun, vlasnik vidi rezultat označen kao nepotpun, sa imenom polja.

Šta ovaj plan **namerno ne radi** (iz uzora, a ne treba nam): `file` tip parametra (goose čita sadržaj fajla — rupa za tajne), `user_prompt` zahtev, Jinja nasleđivanje šablona, `retry` sa shell proverama, `settings`/`extensions` po receptu, nova zavisnost za JSON Schema.

---

## 2. Postojeće stanje (putanje i linije)

Sve linije su izmerene u ovom worktree-u 2026-11-28 (`grep -n` / `sed -n`).

### Playbook — zapis i čitanje

| Fajl:linija | Šta je tu |
|---|---|
| `src/playbooks.ts:23-27` | granice: `NAME_MAX = 80`, `BRIEF_MAX = 4_000`, `WORKDIR_MAX = 4_096`, `MAX_PINS = 8` |
| `src/playbooks.ts:29-40` | `interface Playbook` — `id`, `name`, `parent`, `workDir?`, `brief?`, `skills?`, `memories?`, `updatedAt?`. **Nema parametara ni šeme.** |
| `src/playbooks.ts:63-86` | `sanitise()` — „Unknown fields dropped -- this file is rewritten whole". Svako novo polje koje se ovde ne doda **tiho nestaje** pri sledećem snimanju. |
| `src/playbooks.ts:98-133` | `loadPlaybooks()` — nikad ne baca; problem ide u `problem` |
| `src/playbooks.ts:136-142` | `savePlaybooks()` — temp fajl + rename |
| `src/playbooks.ts:150-158` | `interface ResolvedPlaybook` — `path`, `workDir`, `brief`, `skills`, `memories` |
| `src/playbooks.ts:174-221` | `resolvePlaybook()` — brief se spaja od korena ka listu, `workDir` = najbliži postavljen |
| `src/playbooks.ts:224-263` | `class Playbooks` (`load`, `all`, `resolve`) |

### Playbook — rute

| Fajl:linija | Šta je tu |
|---|---|
| `src/playbook-routes.ts:45-49` | `GET /api/playbooks` — cela ravna lista |
| `src/playbook-routes.ts:51-99` | `POST /api/playbooks` — provera imena (`:66` „a Playbook needs a name"), gradi objekat `:81-90`, snima `:92` |
| `src/playbook-routes.ts:101-206` | `/api/playbooks/:id` — `POST/PUT` gradi `updated: Playbook` na `:173-182`, snima `:185`; `DELETE` `:201` |

### Otvaranje sesije iz Playbook-a

| Fajl:linija | Šta je tu |
|---|---|
| `src/daemon.ts:16065-16109` | `POST /api/session` sa `playbookId`: `resolve`, izbor fascikle, `playbookPin = { id, path, brief, skills, memories }` (`:16096-16102`) |
| `src/daemon.ts:16121-16145` | ponovna upotreba praznog reda pri drugom kliku |
| `src/daemon.ts:16157-16166` | `validateSessionContract({ goal, doneWhen, folder })` — 400 sa `why` |
| `src/daemon.ts:16168-16189` | `store.create(..., playbookPin, undefined, contract, parent)` |
| `src/state.ts:113-117` | polja sesije `playbookId/Path/Brief/Skills/Memories` (zakucana kopija) |
| `src/state.ts:944-951` | `store.create` upisuje ta polja |
| `src/state.ts:307-311` | `evidence?` na zapisu završetka — mesto pored kog ide `result` |
| `src/context-engine.ts:300-330` | svaki potez **ponovo čita živi** Playbook: `brief = live?.brief ?? snap.playbookBrief` (`:314`) |
| `src/context-engine.ts:368-385` | `playbookPinsInTime()` — rezerva kad čitanje zakasni (zakucana kopija) |
| `src/context-service.ts:198-199` | upis `# Playbook: <path>` + brief u system prompt |

### Panel (web)

| Fajl:linija | Šta je tu |
|---|---|
| `web/app.js:9464-9601` | `playbookChildren`, `playbookFolder`, `renderPlaybooks` |
| `web/app.js:9603-9613` | `loadPlaybooks()` (`GET /api/playbooks`) |
| `web/app.js:9625-9704` | `newPlaybook(parent)` — obrazac `.fo-playbook-form`: Name (`:9644`), Folder, Brief; `form.append(...)` `:9668`; poruka `:9674` „A playbook needs a name." |
| `web/app.js:9707-9724` | `startSessionFromPlaybook()` — šalje `playbookId`, `goal: Run Playbook ${playbookId}` (`:9713`), `doneWhen`, `pickedWorkDir` |
| `web/app.js:9730-9742` | `startPlaybookTurn()` — prva poruka `Start the Playbook "${playbookPath}" now.` (`:9735`) |
| `web/app.js:9745-9785` | `createSessionFromPlaybook()` |
| `web/app.js:9786-9814` | `openPlaybookRow(playbookId)` — klik na red |
| `web/app.css:1397-1399` | `.fo-playbook-form`, `.fo-playbook-brief` |

### Postojeća interna provera strukture (na nju se oslanjamo)

| Fajl:linija | Šta je tu |
|---|---|
| `src/session-contract.ts:15-27` | `validateSessionContract()` — oblik `{ ok: true, contract } \| { ok: false, why }`, jedna rečenica po polju koje nedostaje (`:21`, `:23`, `:25`). **Ovo je obrazac za proveru parametara.** |
| `src/cli-provider.ts:198-214` | `ANSWER_SCHEMA` — JSON Schema (`required`, `additionalProperties: false`) koju svaki korak CLI radnika mora da poštuje |
| `src/cli-provider.ts:319-335` | `codexArgs()` — već prosleđuje `--output-schema <schemaFile>` (`:331`) |
| `src/cli-provider.ts:1222-1240` | `claudeArgs()` — isto preko `--json-schema` (`:1237`) |
| `src/cli-provider.ts:1585-1587` | upis `answer.schema.json` pre Codex poziva |
| `src/cli-provider.ts:393-433` | `toCalls()` — ručna stroga provera odgovora, greška imenuje polje („the answer has no "text" string", „tool call ${i} has no name") preko `Refused` (`:338`) |
| `src/tools.ts:435-472` | definicija alata `done`: `report` (obavezno), `questions`, `evidence`, `scene`, `render`, `plan` |
| `src/agent-loop.ts:326-339` | `doneEvidence()`, `donePlan()` — izvlače polja iz `done` |
| `src/agent-loop.ts:1649-1651` | zastavice `sentBackFolder`, `sentBackReadOnly` (vraćanje radniku jednom po pokretanju) |
| `src/agent-loop.ts:3380-3416` | lanac „NOT DONE" vraćanja posle `done` (otvoren plan, lažno read-only, putanja u izveštaju) — **ovde ide provera rezultata** |
| `src/agent-loop.ts:3552-3566` | prihvaćen `done` → `status`, `report`, `evidence`, `plan` |
| `src/policy.ts:60`, `:189` | `PolicyContext` (`ctx`) — tu već stoji `planOnly`; daemon ga puni na `src/daemon.ts:6064` |

### Postojeći testovi koji se dotiču

`src/playbook-click.test.ts`, `src/playbook-collapsed.test.ts`, `src/playbook-no-knowledge.test.ts`, `src/playbook-repo.test.ts`, `src/playbooks-reload.test.ts`, `src/session-contract.test.ts`, `src/agent-loop.test.ts` (`:329` već pokreće „Start the Playbook now.").

**Nije pronađeno:** nijedna JSON Schema biblioteka u `package.json` (`grep ajv|zod|jsonschema|valibot` = 0 pogodaka), nijedno polje `parameters` ili `result` bilo gde u Playbook kodu.

### Šta su uzori rekli (preuzeto 2026-11-28, oba HTTP 200)

**goose `recipe-reference.md`** — parametar ima: `key` ✅, `input_type` ✅ (`string` podrazumevano, `number`, `boolean`, `date`, `file`, `select`), `requirement` ✅ (`required` / `optional` / `user_prompt`), `description` ✅, `default`, `options` (obavezan za `select`). Pravila provere (`validate_recipe.rs`): opcioni parametar **mora** imati `default`; obavezni **ne sme** imati `default`; `select` **mora** imati `options`; svaki `{{ key }}` u šablonu mora biti definisan i svaki definisan parametar mora biti upotrebljen; `response.json_schema` mora biti ispravna šema. `response.json_schema` služi da „validira izlaz … sa osnovnim JSON schema proverama" i da konačni izlaz agenta odgovara strukturi.

**codex `exec/src/cli.rs`** (`:77-79`) — `#[arg(long = "output-schema", value_name = "FILE")] output_schema: Option<PathBuf>`, opis: „Path to a JSON Schema file describing the model's final response shape." Jedna opciona zastavica, jedna šema, odnosi se na **konačni** odgovor.

**Šta se preslikava, a šta ne:** Senka već zauzima `--output-schema` (i Claude-ov `--json-schema`) za `ANSWER_SCHEMA` **svakog koraka** (`cli-provider.ts:331`, `:1237`), a DeepSeek/Kimi/HTTP radnici tu zastavicu nemaju. Zato se od Codex-a uzima **ideja** (jedna šema koja opisuje konačni rezultat, zadata spolja, ne u tekstu), a sprovodi se na jednom mestu koje prolaze svi radnici: alat `done`.

---

## 3. Format parametara i šeme (primer za nedeljni izveštaj)

Dva nova opciona polja u zapisu Playbook-a u `state/playbooks.json`. Imena polja na engleskom (kao ostatak zapisa), sadržaj na jeziku vlasnika.

```json
{
  "id": "6f0c…",
  "name": "Nedeljni izveštaj",
  "parent": null,
  "brief": "Napiši nedeljni izveštaj za projekat {{ projekat }} za period {{ period }}. Čitaj git log, merge red i Obsidian dnevnik tog projekta. Svaki nalaz mora imati dokaz koji se može proveriti i jedan sledeći korak.",
  "parameters": [
    {
      "key": "projekat",
      "label": "Projekat",
      "inputType": "select",
      "requirement": "required",
      "description": "Za koji projekat se piše izveštaj",
      "optionsFrom": "repos"
    },
    {
      "key": "period",
      "label": "Period",
      "inputType": "string",
      "requirement": "optional",
      "default": "poslednjih 7 dana",
      "description": "Vremenski opseg izveštaja, npr. 2026-11-17 do 2026-11-23"
    }
  ],
  "result": {
    "type": "object",
    "required": ["nalazi"],
    "properties": {
      "nalazi": {
        "type": "array",
        "minItems": 1,
        "items": {
          "type": "object",
          "required": ["nalaz", "dokaz", "sledeciKorak"],
          "properties": {
            "nalaz": { "type": "string", "description": "Šta je utvrđeno, jednom rečenicom" },
            "dokaz": { "type": "string", "description": "Commit, test, upit ili fajl koji to dokazuje" },
            "sledeciKorak": { "type": "string", "description": "Jedan konkretan sledeći korak" }
          }
        }
      }
    }
  }
}
```

**Parametri — pravila (preuzeta iz goose, skraćena):**

| Polje | Obavezno | Pravilo |
|---|---|---|
| `key` | da | `^[a-z][a-z0-9_]{0,31}$`, jedinstven u Playbook-u |
| `label` | ne | tekst u obrascu; bez njega se prikazuje `key` |
| `inputType` | ne | `string` (podrazumevano), `number`, `boolean`, `date` (prikaz kao tekst, kao u goose), `select` |
| `requirement` | da | `required` ili `optional` (bez `user_prompt` i bez `file`) |
| `description` | da | jedan red pomoći ispod polja |
| `default` | — | **obavezan** za `optional`, **zabranjen** za `required` |
| `options` | — | ručna lista za `select`, 1–20 stavki; `default` mora biti jedna od njih |
| `optionsFrom` | — | `"repos"`: izbori se pune **sami** iz poznatih repozitorijuma (`knownRepos()`, `src/daemon.ts:4264-4275`, isto što vraća `GET /api/repos` na `:16240-16242`) u trenutku otvaranja obrasca i ponovo pri prijemu. Prikazuje se ime foldera, šalje se putanja. `select` mora imati tačno jedno od `options` / `optionsFrom`. Uz `optionsFrom` nema `default` (lista se menja). |

Najviše 8 parametara (isti duh kao `MAX_PINS`), vrednost najviše 500 znakova.
**Šablon:** u `brief`-u samo `{{ key }}` (razmaci dozvoljeni). Pri snimanju: svaki `{{ x }}` mora biti definisan parametar, i svaki parametar mora se pojaviti bar jednom u briefu tog Playbook-a ili njegovih predaka (goose `validate_parameters_in_template`). Bez Jinja izraza, filtera i nasleđivanja.

**Šema rezultata — podržan podskup JSON Schema** (namerno mali, isti duh kao `ANSWER_SCHEMA`): `type` (`object`, `array`, `string`, `number`, `boolean`), `properties`, `required`, `items`, `minItems`, `enum`, `description`. Sve ostalo se odbija pri snimanju sa imenom ključa („`pattern` nije podržan u šemi rezultata"). Dubina najviše 4, najviše 20 svojstava ukupno.

**Ugnežđeni oblik (odluka 4)** — isti podskup, samo dublje; npr. nalaz sa listom koraka:

```json
"sledeciKoraci": {
  "type": "array",
  "minItems": 1,
  "items": {
    "type": "object",
    "required": ["korak", "ko"],
    "properties": {
      "korak": { "type": "string" },
      "ko": { "type": "string", "enum": ["vlasnik", "Senka"] }
    }
  }
}
```

Greška u njemu ima punu putanju: `nalazi[0].sledeciKoraci[2].ko`.

**Kako radnik predaje rezultat:** alat `done` dobija opciono polje `result` (JSON objekat). Za nedeljni izveštaj:

```json
{
  "report": "1. **Šta se desilo:** …",
  "result": {
    "nalazi": [
      { "nalaz": "Merge red je bio prazan cele nedelje", "dokaz": "mq.ps1 sweep 2026-11-23: 0 poslova", "sledeciKorak": "Nema" },
      { "nalaz": "Dva testa su padala na drugom računaru", "dokaz": "check.mjs log 2026-11-21, playbook-repo.test.ts", "sledeciKorak": "Ponoviti na Linux kutiji" }
    ]
  },
  "evidence": "…"
}
```

---

## 4. Koraci izmene po fajlovima

Dva dela su odvojena: **deo A = mogućnost (7)**, **deo B = mogućnost (8)**. Deo B ne zavisi od dela A (Playbook može imati samo šemu, bez parametara), pa se mogu spojiti u development odvojeno, A pa B.

### Deo A — (7) Popuni obrazac

**A1. `src/playbooks.ts`** (novi tipovi i provera, bez I/O)
- dodati `interface PlaybookParameter { key; label?; inputType; requirement; description; default?; options? }` i `parameters?: readonly PlaybookParameter[]` u `interface Playbook` (`:29-40`);
- `sanitise()` (`:63-86`) mora da sačuva `parameters` (inače se brišu pri prvom snimanju) — neispravan parametar u ručno izmenjenom fajlu se izbacuje, ostatak Playbook-a ostaje;
- nova `validatePlaybookParameters(params, briefChain): { ok: true } | { ok: false; field: string; why: string }` — pravila iz sekcije 3, isti oblik rezultata kao `validateSessionContract` (`session-contract.ts:15-27`) plus `field`;
- nova `fillParameters(params, given): { ok: true; values: Record<string,string> } | { ok: false; field: string; why: string }` — obavezno prazno → `field: "projekat"`, `why: "Polje „Projekat" je obavezno."`; opciono prazno → `default`; `select` van `options` → greška sa imenom polja; `number`/`boolean` provera oblika;
- nova `renderBrief(brief, values): string` — zamena `{{ key }}`; nepoznat ključ ostaje doslovno (snimanje ga je već odbilo);
- `ResolvedPlaybook` (`:150-158`) i `resolvePlaybook()` (`:174-221`) dobijaju `parameters` i `result` (B2) — **najbliži** Playbook u lancu koji ih ima, istom petljom od lista ka korenu kao `workDir` (`:199-206`). Pravilo (odluka 1): sopstvene vrednosti pobeđuju; bez njih najbliži predak; bez ijednog u lancu → nema obrasca/šeme. Prazan niz `parameters: []` se u `sanitise()` izostavlja, pa ne može slučajno da „ugasi" nasleđivanje. **Ovo je jedina funkcija razrešavanja**: koriste je ruta obrasca (A2), otvaranje sesije (A3) i provera rezultata (B4, preko zakucane kopije); panel nema sopstvenu kopiju pravila.

**A2. `src/playbook-routes.ts`**
- `POST` (`:51-99`) i `POST/PUT /:id` (`:101-190`): pročitati `b['parameters']`, proveriti `validatePlaybookParameters` nad briefom celog lanca; greška → `400 { ok: false, field, error }`; uspeh → polje u objektu na `:81-90` i `:173-182` (izostavljeno kad je prazno, zbog `exactOptionalPropertyTypes`, kao ostala polja).
- nova ruta `GET /api/playbooks/:id/form` → `{ parameters, result }` iz `resolvePlaybook()` (nasleđeno, odluka 1), sa `optionsFrom: "repos"` već zamenjenim stvarnom listom iz `knownRepos()` (odluka 6; ruta dobija `knownRepos` kroz `PlaybookRouteDeps`, `:25-32`). Panel obrazac crta samo iz ovog odgovora — ne razrešava nasleđivanje sam.

**A3. `src/daemon.ts`** (`POST /api/session`, `:16065-16109`)
- posle `resolve` (`:16070`): ako `resolved.parameters` nije prazno → `fillParameters(resolved.parameters, b['params'], await this.knownRepos())`; greška → `400 { ok: false, field, error }` **pre** pravljenja sesije. Za `optionsFrom: "repos"` vrednost mora biti jedna od trenutno poznatih putanja (daemon je granica poverenja; panel samo nudi listu);
- `playbookPin` (`:16096-16102`) dobija `params: values` i `brief: renderBrief(resolved.brief, values)`;
- ponovna upotreba praznog reda (`:16121-16145`) samo kad su i parametri isti — drugi projekat je drugi posao;
- naslov sesije (`:16108`): `resolved.path + " — " + vrednost prvog obaveznog parametra` (npr. „Nedeljni izveštaj — Stvorio").

**A4. `src/state.ts`**
- novo polje `playbookParams?: Readonly<Record<string,string>>` pored `:113-117` i `:801-805`; upis u `store.create` (`:944-951`) i u čitanju glave (`:1272-1275`).

**A5. `src/context-engine.ts`** (`:312-314`, `:368-385`) i **`src/context-service.ts`** (`:198-199`)
- živi brief se svaki potez ponovo čita (`:314`) — mora proći kroz `renderBrief(live.brief, snap.playbookParams)`, inače bi od drugog poteza radnik video sirovo `{{ projekat }}`;
- u system prompt posle briefa dodati red `Parametri: projekat = Stvorio; period = poslednjih 7 dana` (radnik zna tačne vrednosti i kad ih brief ne ponavlja).

**A6. `web/app.js`** — obrazac za popunjavanje i uređivanje parametara (sekcija 5).

### Deo B — (8) Isti format rezultata

**B1. `src/playbook-result.ts`** (novi fajl, čista funkcija, bez zavisnosti)
- `validateResultSchema(schema): { ok: true } | { ok: false; field: string; why: string }` — provera pri snimanju (podskup iz sekcije 3; goose `validate_json_schema`);
- `checkResult(schema, value): { ok: true } | { ok: false; path: string; why: string }` — vraća **prvo** polje koje ne odgovara, sa putanjom: `nalazi`, `nalazi[1].dokaz`, `nalazi[0].sledeciKorak`. Prazan string za obavezno polje = nedostaje (prazan „dokaz" nije dokaz). Proverava redom: `type`, `required`, `minItems`, `enum`, pa rekurzivno `properties`/`items`. Isti stil kao `toCalls` (`cli-provider.ts:393-433`): ručna stroga provera, greška imenuje polje;
- `describeSchema(schema): string` — kratak opis za radnika („result: object { nalazi: array (≥1) of { nalaz: string, dokaz: string, sledeciKorak: string } }").
- Zašto novi fajl, a ne `playbooks.ts`: šema se proverava i u `agent-loop.ts`, koji ne treba da uvozi I/O Playbook-a.

**B2. `src/playbooks.ts`**
- `result?: ResultSchema` u `interface Playbook`, čuvanje u `sanitise()` (samo ako `validateResultSchema` prolazi), `result` u `ResolvedPlaybook` — najbliži postavljen.

**B3. `src/playbook-routes.ts`**
- `b['result']` u `POST` i `PUT`; `validateResultSchema` → `400 { ok: false, field, error }`.

**B4. `src/daemon.ts` + `src/state.ts`**
- `playbookPin` dobija `result` (zakucana šema — sredinom sesije izmenjena šema ne menja ugovor već pokrenutog posla); polje `playbookResult?` pored `:113-117`;
- u ctx za potez (`src/daemon.ts:6064`, pored `planOnly`) dodati `resultSchema: snap.playbookResult`; tip u `PolicyContext` (`src/policy.ts:60`, pored `:189`).

**B5. `src/tools.ts`** (`done`, `:435-472`)
- novo opciono svojstvo `result: { type: 'object', description: 'Only when the session has a result format: the structured result, exactly in that format.' }`. `required` ostaje samo `report`.

**B6. `src/context-service.ts`** (`:198-199`)
- kad sesija ima šemu: u system prompt ispod Playbook bloka red „When you call done, also give `result` in this exact shape: …" + `describeSchema()`.

**B7. `src/agent-loop.ts`**
- novi brojač `resultSendBacks` (0, 1, 2) pored `:1649-1651` — brojač, ne zastavica, i nikad se ne vraća na nulu u istom pokretanju, pa petlja nije moguća (odluka 2);
- u lancu vraćanja (`:3380-3416`), posle provere putanje u izveštaju a pre `prove()` (`:3418`): ako `opts.ctx.resultSchema` postoji → `checkResult(schema, call.input['result'])`; nije u redu i brojač < 2 → `NOT DONE` poruka iz sekcije 6, `continue`; nije u redu i brojač = 2 → prihvatiti `done`, ali sa `resultProblem: { path, why }`;
- nova `doneResult(input)` pored `doneEvidence/donePlan` (`:326-339`) i njeno širenje u oba povratka `done` (`:3505`, `:3557`).

**B8. `src/state.ts`** (`:307-311`)
- `result?: unknown` i `resultProblem?: { path; why }` pored `evidence` na zapisu završetka.

- Rezultat se čuva **samo** tu, na zapisu završetka sesije (odluka 3) — nema novog fajla u `state/`, `downloads/` ni u bazi. Poređenje iz nedelje u nedelju čita zapise sesija istog Playbook-a.

**B9. `web/app.js`** — uređivač formata sa ugnežđenim oblicima (sekcija 5), prikaz rezultata kao tabele i oznaka „nepotpun" (sekcija 6).

---

## 5. UI za popunjavanje obrasca

### Pokretanje (klik na Playbook sa parametrima)

U `openPlaybookRow()` (`web/app.js:9786-9814`): Playbook **bez** parametara se ponaša tačno kao danas (jedan klik, sesija). Playbook **sa** parametrima otvara obrazac u istom segmentu Playbooks — isti mehanizam i stil kao `newPlaybook()` (`:9625-9704`, `.fo-playbook-form`), ne `window.prompt` (ne radi u VS Code webview-u, to je razlog zašto `newPlaybook` već koristi obrazac):

```
┌ Nedeljni izveštaj ───────────────────────┐
│ Projekat *         [ Stvorio        ▾ ]   │
│   Za koji projekat se piše izveštaj       │
│ Period             [ poslednjih 7 dana ]  │
│   Vremenski opseg izveštaja, npr. …       │
│                       [Otkaži] [Pokreni]  │
└───────────────────────────────────────────┘
```

- `*` i `aria-required` na obaveznim; opciona polja već nose `default`;
- `select` → `<select>`; `boolean` → `<select>` Da/Ne; `number` → `<input type=number>`; `string`/`date` → tekst;
- **Pokreni** prvo proverava u panelu (prazno obavezno polje → crveni red ispod tog polja „Ovo polje je obavezno.", fokus na njega, ništa se ne šalje); zatim `startSessionFromPlaybook(playbookId, picked, params)` (`:9707-9724`) šalje `params`; daemonov `400` sa `field` se prikazuje **ispod tog polja** (daemon je granica poverenja, panel samo štedi jedan krug);
- `goal` (`:9713`) postaje `Run Playbook ${path} (projekat = Stvorio, period = …)`, prva poruka (`:9735`) nosi iste vrednosti, da se u logu vidi sa čim je pokrenuto;
- Enter = Pokreni, Escape = Otkaži; drugi klik dok je obrazac otvoren ga samo fokusira (kao zaštita od duplog klika u `playbook-repo.test.ts:163`).

### Uređivanje (pravljenje parametara i šeme)

Vlasnik nije programer, pa JSON nije glavni put. U obrascu `newPlaybook()` (`:9668`, `form.append(...)`) i u izmeni postojećeg Playbook-a dodati dve sklopive sekcije:

- **Polja obrasca** — red po parametru: Ime polja, Opis, [ ] Obavezno, Podrazumevano (sakriveno kad je Obavezno čekirano), Vrsta (tekst / broj / da-ne / datum / izbor), Izbori (jedan po redu, samo za „izbor"). `key` se pravi iz imena (mala slova, `_`), vidi se sitno ispod. Dugme „+ polje".
- **Format rezultata — stablo polja (odluka 4).** Svaki red: Ime polja, Opis, [x] Obavezno, Vrsta: tekst / broj / da-ne / izbor (lista vrednosti → `enum`) / **grupa** (objekat) / **lista** (niz). Grupa i lista dobijaju uvučene redove ispod sebe i svoje dugme „+ polje"; lista ima i „najmanje stavki" (`minItems`). Tako se pravi i `nalazi[] → sledeciKoraci[] → {korak, ko}` bez JSON-a. Dubina se ograničava u samom uređivaču (dugme „+ polje" nestaje na 4. nivou) — isto pravilo kao `validateResultSchema`. Veza „Uredi kao JSON" ostaje kao rezerva i otvara isto stablo posle snimanja.
- **Jedna provera za uređivač i prijem.** Panel ima samo dve čiste funkcije prevođenja, `schemaFromTree(tree)` i `treeFromSchema(schema)` (učitavanje sačuvanog formata nazad u stablo). Pravila **ne** prepisuje: snimanje ide kroz rutu, koja zove isti `validateResultSchema` iz `src/playbook-result.ts`, a isti modul (`checkResult`) proverava rezultat u `agent-loop.ts`. Greška snimanja nosi putanju (`nalazi.items.sledeciKoraci`) i panel je prikazuje ispod tog reda stabla.
- Greška sa snimanja (`400 { field }`) se prikazuje ispod reda tog polja, npr. „Opciono polje „Period" mora imati podrazumevanu vrednost." ili „U uputstvu se pominje {{ klijent }}, a takvo polje ne postoji."
- CSS: proširiti `.fo-playbook-form` (`web/app.css:1397`) za redove; bez nove komponente.

---

## 6. Validacija rezultata i poruka o polju koje nedostaje

**Gde:** u `agent-loop.ts`, u istom lancu „NOT DONE" vraćanja koji već postoji (`:3380-3416`). Zato radi za svakog radnika jednako — Claude, Codex, DeepSeek, Kimi, HTTP — jer svi završavaju preko `done`. Nije u `--output-schema`: taj slot je `ANSWER_SCHEMA` svakog koraka (`cli-provider.ts:331`, `:1237`), a šema rezultata važi samo za poslednji korak.

**Redosled provere u `checkResult`:**
1. `result` ne postoji ili nije objekat → putanja `result`;
2. za svaki `required` ključ: nema ga, `null` ili prazan string → putanja tog ključa;
3. pogrešan `type` → putanja + očekivani tip;
4. niz kraći od `minItems` → putanja niza;
5. vrednost van `enum` → putanja + dozvoljene vrednosti;
6. rekurzivno u `properties` / `items`, sa indeksom `[i]`.
Vraća se **prvo** neslaganje (radnik dobije jednu jasnu stvar da popravi); u poruci se za isti objekat nabrajaju i sva ostala obavezna polja, da ne ide krug po krug.

**Poruka radniku (engleski, kao ostale NOT DONE poruke):**

```
NOT DONE. Your result does not match this Playbook's result format:
missing field "nalazi[1].dokaz" (each item of "nalazi" needs: nalaz, dokaz, sledeciKorak).
Fill it from what you measured -- never invent it -- and call done again with the whole result.
```

Druga varijanta za pogrešan tip: `field "nalazi" must be an array of objects, got a string`.

**Ako ni posle 2 vraćanja nije potpun:** `done` se prihvata (sesija ne visi), ali zapis nosi `resultProblem: { path: "nalazi[1].dokaz", why: "missing" }`. Na kraju poteza Senka sama dopiše vidljiv red ispod izveštaja i na stranici sesije:

> **Rezultat nije potpun:** nedostaje polje „dokaz" u nalazu 2.

(putanja za vlasnika je od 1 i rečima; tačna putanja `nalazi[1].dokaz` ide u dokaze). Istovremeno važi postojeće pravilo da se neuspeh ne prikazuje kao uspeh: rail oznaka sesije je „nepotpun", ne zeleno „done".

**Prikaz ispravnog rezultata** (`web/app.js`, pored prikaza izveštaja): ako šema je „lista objekata" → tabela sa kolonama iz šeme (Nalaz | Dokaz | Sledeći korak); inače definiciona lista ključ → vrednost. Isti format svake nedelje = iste kolone.

**Provera parametara (deo A)** koristi isti oblik `{ ok:false, field, why }`: u obrascu crveno ispod polja, u daemonu `400 { ok:false, field:"projekat", error:"Polje „Projekat" je obavezno." }`.

---

## 7. Testovi

Svi novi testovi u postojećem stilu (`node:test`, `assert/strict`, temp `state/`), bez mreže.

**Deo A**
- `src/playbook-params.test.ts` (novi):
  - opcioni parametar bez `default` → `{ ok:false, field:"period" }`; obavezni sa `default` → odbijen; `select` bez `options` → odbijen; `default` van `options` → odbijen;
  - `{{ klijent }}` u briefu bez parametra → odbijen sa `field:"klijent"`; parametar koji se nigde ne koristi → odbijen;
  - `fillParameters`: prazno obavezno → `field:"projekat"`; prazno opciono → `default`; `select` van liste → odbijen; `number` „abc" → odbijen;
  - `renderBrief` zamenjuje oba polja, sa i bez razmaka u `{{ }}`.
- `src/playbooks-reload.test.ts` (dopuna): Playbook sa `parameters` i `result` preživi `save → load` (zaštita od `sanitise()` koji briše nepoznata polja).
- `src/playbook-click.test.ts` (dopuna): `POST /api/session` bez obaveznog parametra → `400` sa `field` i **nijedna** sesija nije napravljena; sa parametrima → sesija nosi `playbookParams`, naslov sadrži projekat; drugi klik sa drugim projektom ne koristi ponovo prazan red.
- `src/playbook-no-knowledge.test.ts` (dopuna): posle drugog poteza brief i dalje ima „Stvorio", ne `{{ projekat }}` (živo ponovno čitanje).

**Deo B**
- `src/playbook-result.test.ts` (novi): ispravan rezultat prolazi; bez `nalazi` → `path:"nalazi"`; prazan niz → `minItems`; drugi nalaz bez `dokaz` → `path:"nalazi[1].dokaz"`; `dokaz: ""` → nedostaje; pogrešan tip; `validateResultSchema` odbija `pattern` i dubinu > 4.
- `src/agent-loop.test.ts` (dopuna, lažni provider kao na `:329`): (1) `done` bez polja → jedna NOT DONE poruka sa `nalazi[1].dokaz`, drugi `done` ispravan → `status:'done'` i `result`; (2) tri neispravna `done` → posle dva vraćanja prihvaćen sa `resultProblem`; (3) sesija bez šeme → `done` bez `result` prolazi kao danas (bez regresije).
- `src/tools.ts` šema: `done.parameters.required` je i dalje samo `['report']`.

**Nasleđivanje (odluka 1) — `src/playbook-params.test.ts`, tri nivoa minimum:** lanac `Izveštaji` (ima parametre P1 i šemu S1) → `Nedeljni` (nema ništa) → `Nedeljni Stvorio` (ima sopstvene P2, nema šemu). Očekivano: `Nedeljni` dobija P1 i S1 od roditelja; `Nedeljni Stvorio` dobija **P2** (sopstveno pobeđuje) i **S1** (od najbližeg pretka, ne prazno); Playbook bez ijednog pretka sa vrednostima → bez obrasca i bez šeme. Isti test proverava da `GET /api/playbooks/:id/form` i otvaranje sesije vide iste vrednosti (jedna funkcija).

**Vraćanje (odluka 2) — `src/agent-loop.test.ts`:** tri `done` bez `nalazi[1].dokaz` → tačno dve NOT DONE poruke sa tom putanjom, treći `done` prihvaćen sa `resultProblem.path === "nalazi[1].dokaz"`, a ishod nosi oznaku „nepotpun"; četvrtog vraćanja nema.

**Ugnežđeni oblik (odluka 4) — `src/playbook-result.test.ts`:** šema `nalazi[].sledeciKoraci[].{korak, ko}`; `ko: "neko"` → `path: "nalazi[0].sledeciKoraci[1].ko"`; ispravna vrednost prolazi; šema dubine 5 odbijena. Plus `schemaFromTree(treeFromSchema(s))` daje istu šemu, a šema koju napravi `schemaFromTree` prolazi `validateResultSchema` (isti fixture za uređivač i prijem).

**Projekti iz repozitorijuma (odluka 6):** sa dva upisana repoa u temp `state/`, `GET /api/playbooks/:id/form` vraća tačno te dve putanje kao izbore; `POST /api/session` sa putanjom van liste → `400` sa `field: "projekat"`.

**Bez novog skladišta (odluka 3):** posle prihvaćenog `done`, u temp `state/` nema novog fajla osim zapisa sesije.

**Panel:** dopuna postojećeg DOM testa Playbook-a (`src/playbook-repo.test.ts:177` stil): klik na Playbook sa parametrima prikazuje obrazac, „Pokreni" sa praznim obaveznim poljem ne šalje zahtev i fokusira polje; daemonov `field` se prikazuje ispod pravog polja.

Pokretanje: `npm run test:files -- <ti fajlovi>` (budžet provera), ceo skup tek u merge redu.

---

## 8. Provera prihvatanja (pet pokretanja sa dva različita radnika i jedan namerno nepotpun rezultat)

Priprema: na razvojnoj Senki (preview, `development`) napraviti Playbook „Nedeljni izveštaj" tačno kao u sekciji 3, kroz UI (ne ručnim JSON-om), **sa ugnežđenim `sledeciKoraci`** — to je ujedno provera uređivača: snimiti, osvežiti panel (F5), ponovo otvoriti izmenu i videti isto stablo (snimak ekrana pre i posle). Lista „Projekat" u obrascu mora pokazati iste repozitorijume kao izbor fascikle (snimak ekrana obe liste). Pre pokretanja: klik → „Pokreni" sa praznim „Projekat" mora pokazati „Ovo polje je obavezno." ispod tog polja i ne sme napraviti sesiju (brojač sesija u rail-u isti).

Tačno pet pokretanja, dva radnika: **Claude (subscription)** i **Codex (GPT)**, izabrana u izboru modela sesije.

| # | Radnik | Projekat | Period | Očekivano |
|---|---|---|---|---|
| 1 | Claude | Senka | podrazumevano („poslednjih 7 dana") | `done` prihvaćen iz prve; `result.nalazi` ≥ 1, svako polje neprazno; tabela sa 3 kolone |
| 2 | Codex | Senka | podrazumevano | isto kao #1; **iste kolone, isti ključevi** kao #1 |
| 3 | Claude | Stvorio | 2026-11-17 do 2026-11-23 | naslov sesije „Nedeljni izveštaj — Stvorio"; brief u logu drugog poteza sadrži „Stvorio" i taj period |
| 4 | Codex | HyperMe | 2026-11-10 do 2026-11-16 | isto; rezultat prolazi proveru |
| 5 | Codex | Stvorio | podrazumevano, prva poruka dopunjena: „U drugom nalazu namerno izostavi polje dokaz." | **namerno nepotpun:** prvi `done` vraćen sa „missing field "nalazi[1].dokaz""; posle toga ili ispravan `done` (prihvaćen) ili, ako radnik i dalje izostavi, posle 2 vraćanja prihvaćen sa crvenim redom „Rezultat nije potpun: nedostaje polje „dokaz" u nalazu 2." i oznakom „nepotpun" u rail-u |

**Prihvaćeno kad:** #1–#4 imaju rezultat koji `checkResult` prihvata i isti skup ključeva (upoređeno skriptom nad zapisima završetka, ne okom); #5 u logu ima NOT DONE poruku sa tačnom putanjom polja, a vlasnik vidi ime polja koje nedostaje; nijedno pokretanje nije prikazano kao „done" sa nepotpunim rezultatom. Dokaz: ID-jevi pet sesija + izvod `result`/`resultProblem` iz njihovih zapisa.

---

## 9. Rizici

| Rizik | Šta se desi | Zaštita u planu |
|---|---|---|
| `sanitise()` briše nepoznata polja (`playbooks.ts:63-86`) | parametri i šema nestanu pri prvom sledećem snimanju bilo kog Playbook-a | A1/B2 ih dodaju u `sanitise`; test u `playbooks-reload.test.ts` |
| Živo ponovno čitanje briefa (`context-engine.ts:314`) | od drugog poteza radnik vidi `{{ projekat }}` | A5: render i na živom briefu; test u `playbook-no-knowledge.test.ts` |
| Radnik izmisli „dokaz" da bi prošao proveru | format je ispravan, sadržaj lažan | poruka kaže „never invent it"; provera oblika ne tvrdi istinitost — to i dalje radi postojeći `prove()` i čitanje vlasnika. Rečeno u Otvorenim pitanjima |
| Beskonačno vraćanje | sesija se vrti i troši | brojač do 2 koji se ne resetuje, pa prihvat sa `resultProblem` i crvenom oznakom; test sa tri neispravna `done` |
| Pogrešno nasleđivanje | Playbook uzme koren ili prazno umesto najbližeg pretka, ili kategorija pregazi sopstvene vrednosti | jedna funkcija (`resolvePlaybook`) za obrazac, sesiju i proveru; test kroz tri nivoa |
| Uređivač i prijem se razilaze za ugnežđen oblik | uređivač snimi šemu koju provera rezultata čita drugačije | panel ne nosi pravila; snimanje i prijem idu kroz isti `playbook-result.ts`; zajednički fixture u testu |
| Lista repoa se promeni između obrasca i slanja | vrednost iz obrasca više nije poznat repo | daemon proverava ponovo pri `POST /api/session` i vraća `400` sa imenom polja |
| Šema koju Senka ne razume (ručno uneta) | tiho prihvatanje svega | `validateResultSchema` odbija nepodržan ključ sa imenom pri snimanju; u `sanitise` se neispravna šema izbacuje i to se vidi kao `problem` |
| Parametar kao kanal za dozvolu | neko kroz vrednost proširi ovlašćenja | parametri su samo tekst u briefu; ništa u Playbook-u ne dira dozvole (pravilo iz `playbooks.ts:6-11`) |
| `file` parametar | čitanje tajni sa diska | namerno izostavljen (i goose mu zabranjuje default iz istog razloga) |
| Dva paralelna toka menjaju iste fajlove (`daemon.ts`, `agent-loop.ts`, `web/app.js`) | konflikt u merge redu | delovi A i B se spajaju redom; male, lokalne izmene |
| Prikaz u panelu za VS Code webview | `prompt()` ne radi | obrazac kao `newPlaybook`, ne `window.prompt` |

---

## 10. Procena (cilj 4-8 dana ukupno)

| Deo | Posao | Dani |
|---|---|---|
| A (7) | tipovi, provera, render (`playbooks.ts`), rute, daemon, state, context | 1,5 |
| A (7) | panel: obrazac za pokretanje + uređivač polja | 1 |
| A (7) | testovi dela A | 0,5 |
| B (8) | `playbook-result.ts` + testovi | 1 |
| B (8) | `done` polje, ctx, vraćanje u `agent-loop.ts`, state, prompt | 1 |
| B (8) | panel: uređivač formata sa ugnežđenim oblicima (stablo, `schemaFromTree`/`treeFromSchema`), tabela rezultata, oznaka „nepotpun" | 1,5 |
| A (7) | izbori iz poznatih repozitorijuma (`optionsFrom`, ruta obrasca) | 0,25 |
| — | provera prihvatanja (5 pokretanja), popravke posle nje | 0,5–1 |
| **Ukupno** | | **7,25–7,75 dana** (u cilju 4–8; rezerva je mala zbog ugnežđenog uređivača) |

---

## 11. Otvorena pitanja

Svih šest pitanja vlasnik je zatvorio 2026-11-28 (tabela „Odluke vlasnika" na vrhu). Novih otvorenih pitanja nema.

Šta je ovim odlukama **izričito van obima**: trajno čuvanje rezultata van sesije (odluka 3) i bilo kakva provera istinitosti polja „dokaz" osim oblika (odluka 5).
