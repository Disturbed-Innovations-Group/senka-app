# Senka — plan izgradnje

**Datum:** 2026-09-17
**Cilj vlasnika, njegovim rečima:** *„hoću sistem u kome je sistem sistem i on je iznad
Claude Code-a, iznad bilo koga drugog, a svi ostali su u njemu samo agenti."* I,
precizirano: *„demon koji može da drži ceo sistem bar podjednako dobro kao što je danas."*

To nije rezervni ulaz za slučaj pada. To je **zamena istog nivoa**, u kojoj je Claude
jedan adapter među pet.

**Odluke vlasnika 2026-09-17:** TypeScript/Node · Web UI na localhost-u ·
prvi dokaz = jedan pravi task od početka do kraja.

---

## Šta demon NIJE

Demon nije AI. To je program: prima tekst, sklapa paket (pravila + memorije + stanje
repoa + rep razgovora), šalje ga **nekom modelu**, prima odgovor, pušta dokaz, upisuje
ishod. AI koji misli je i dalje model — samo više nije *jedan određeni* model.

Demon garantuje **kontinuitet**, ne jednakost suđenja. Kad Opus radi kroz demon to je
Opus; kad DeepSeek radi, to je DeepSeek. Demon ne diže ni jednog.

---

## Sedam podsistema koje Claude Code danas radi

Da bi demon bio „podjednako dobar", mora pokriti ovih sedam. Izmereno šta od toga
već postoji na ovoj mašini:

| # | Podsistem | Stanje danas | Napor |
|---|---|---|---|
| 1 | **Agentni loop** (model zove alate u krug) | `kimi-agent.ps1:125` već ima | mali — prepisati u TS |
| 2 | **Alati** (Read/Write/Edit/Bash/Grep/Glob) | Kimi/DeepSeek imaju **4**: `read_file`, `write_file`, `list_dir`, `done` | **srednji** — piše se jednom, dele svi |
| 3 | **Upravljanje kontekstom** (compact, šta ostaje) | ne postoji | **veliki** — prava stvar |
| 4 | **Subagenti / paralelizam** | `jobq.ps1` CAS + singleton već radi | mali — demon je ovde JAČI |
| 5 | **Skills** | **27 skills, 8 MB markdowna** | srednji — trigger matching |
| 6 | **Guard-ovi na tool calls** | 5× `deny-*`, **zaobilazni** (izmereno) | mali — demon je ovde JAČI |
| 7 | **MCP** (supabase, playwright, chrome…) | 31 unos u settings | **veliki** — protokol |

**Tri su skoro gotova. Dva su posao. Dva su prava stvar: kontekst i MCP.**

### Zašto je demon na #6 JAČI od Claude Code-a

Izmereno 2026-09-17, uživo, git 2.54, jednokratni repo:

```
git -c "core.hooksPath=<prazan>" update-ref refs/heads/protected <sha>  → PROŠLO
git commit --no-verify                                                  → PROŠLO
git config --unset core.hooksPath && git update-ref ...                 → PROŠLO
```

I: `settings.json:193,202` — matcher je `Read|Bash|PowerShell`, **imena Claude Code
alata**. Sol/Codex ne prolazi kroz guard-ove uopšte. `deny-unqueued-merge.ps1:285`
hvata samo `merge|pull|rebase`; `update-ref` se nikad ne proverava.

U demonu **demon sam izvršava alate**. Model traži `write_file`, demon odlučuje.
Model ne može da zaobiđe jer model nema ruke. To je jedina arhitektura u kojoj
tvojih 817 linija pravila prestaju da budu molba.

Vidi memoriju `guards-are-claude-code-only.md`.

---

## Znanje koje demon nosi (izmereno)

| Šta | Količina | Format |
|---|---|---|
| Pravila | 817 linija (`~/.claude/CLAUDE.md`) | markdown |
| Memorije | **257 fajlova** | markdown + frontmatter |
| Skills | **27, 8 MB** | `SKILL.md` + prilozi |
| MCP unosi | 31 | JSON |

Sve markdown i JSON. **Ništa od ovoga nije vezano za Claude Code** osim formata
učitavanja. To je najveća vrednost sistema i ona je već prenosiva.

---

## Kičma koja se NE prepisuje

Izmereno da radi i da ne zavisi od vendora:

| Šta | Gde | Dokaz da radi |
|---|---|---|
| Red poslova, CAS claim, heartbeat | `scripts/jobq.ps1` | `:384-478`, `:752-832`; 4 istovremena claim → jedan pobednik |
| Merge lock + plan + dokaz | `scripts/merge-queue.ps1` | 9 exit kodova su ugovor; `--is-ancestor` |
| Proof gate | `hooks/proof.ps1` | typecheck + testovi |
| Tajne po referenci | `scripts/secrets.ps1` | vrednost nikad u argv ni u kontekst |
| Worktree po sesiji | `scripts/new-session.ps1` | worktree + grana + scope |

Demon ih **zove**, ne zamenjuje. Jedina vendor-vezana točka je
`jobq-worker.ps1:86` → `claude.cmd`, i `:227` to kaže doslovno:
*„Ne mogu da nadjem claude.cmd -- radnik ne moze da radi."*

---

## FAZA 1 — Kičma: jedan pravi task od početka do kraja

**Dokaz koji vlasnik traži prvi.** Demon primi zadatak, izabere model, model kroz
**demonove** alate napravi izmenu, demon pusti proof, commituje.

**Gradi se:**
- `src/daemon.ts` — HTTP + WebSocket server (localhost), jedna sesija
- `src/agent-loop.ts` — tool-calling loop, provider-agnostičan
- `src/tools/` — `read`, `write`, `edit`, `grep`, `glob`, `bash`, `done`
- `src/providers/` — `anthropic.ts`, `openai-compat.ts` (Codex/Kimi/DeepSeek dele oblik)
- `src/policy.ts` — guard pre svakog tool call-a; scope, zabrane, brisanje staje
- `src/state.ts` — `state/sessions/<id>.jsonl`, append-only, torn-line tolerantno
- `src/bridge.ts` — pozivi ka `proof.ps1`, `merge-queue.ps1`, `jobq.ps1`, `secrets.ps1`

**DOKAZ (svaki mora pasti ako je pokvaren):**
1. Zadatak „dodaj funkciju X u fajl Y" → fajl izmenjen, `proof.ps1` zelen, commit postoji
2. Isti zadatak na **drugom provideru** → isti ishod, isti `RESULT` oblik
3. Model traži `write_file` van scope-a → **odbijeno od demona**, model dobija grešku
4. Model traži brisanje → **staje i pita**, ništa se ne briše bez odgovora
5. `Select-String` po logovima i JSONL-u za vrednost ključa → **0 pogodaka**
6. Demon pušta proof; **exit kod odlučuje**, nikad `RESULT` prosa modela

---

## FAZA 2 — Web UI i razgovor

**Gradi se:**
- `web/` — Vite + localhost UI; sesije u tabovima, tool calls, diff-ovi, odobrenja
- WebSocket streaming odgovora
- odobrenja **po šarži**, ne po pozivu (Kimijev nalaz: umor od odobravanja ubija guard)
- `inbox` — ishodi poslova čitljivi i iz bilo koje druge sesije

**DOKAZ:**
1. Razgovor preživi zatvaranje browsera — stanje je u JSONL-u, ne u tabu
2. Dva taba, dve sesije, dva worktree-a → nema mešanja
3. Odobrenje vezano za **konkretnu** operaciju + digest stanja; promena cilja poništava

---

## FAZA 3 — Failover i rutiranje

**Gradi se:**
- `runners/manifest.json` — po radniku: sposobnosti, **ime** ključa (nikad vrednost), probe
- cooldown: 429/401 → radnik isključen N minuta, posao ide sledećem
- checkpoint: cilj, kriterijumi prihvatanja, bazni commit, diff, dokazi, otvorena pitanja
- `jobq-worker.ps1` prestaje da zove `claude.cmd`, zove runner po manifestu

**DOKAZ:**
1. Prekini providera A usred pravog posla → B dovrši **iz checkpointa**, bez ponovljenog efekta
2. Sakrij `claude.cmd` → posao završi Codex, `--is-ancestor` = 0
3. Nijedan provider dostupan → posao **BLOKIRAN i vidljiv**, nikad tiho izgubljen
4. Posao radniku bez shell-a → `waiting-for-runner:<caps>`, glasno

---

## FAZA 4 — Znanje i skills

**Gradi se:**
- `src/knowledge.ts` — 257 memorija + 817 linija pravila u neutralni store
- `src/skills.ts` — 27 skills, trigger matching, učitavanje po potrebi
- `src/rules-compile.ts` — jedan izvor → `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, system prompt
- kontekst pak: šta ulazi, šta ostaje, kad se kompaktuje

**DOKAZ:**
1. Isti zadatak kroz demon i kroz Claude Code → oba poštuju ista pravila
2. Trigger fraza (`ship it`, `preview`, `/sol`) → tačan skill učitan, izmereno
3. Kontekst pun → compact, razgovor se nastavlja bez izgubljene odluke

---

## FAZA 5 — MCP

31 MCP unos danas (supabase, playwright, chrome-devtools, stvorio, lazyweb…).
Bez ovoga demon ne može ono što Claude Code može.

- `src/mcp/client.ts` — stdio + HTTP transport, tool discovery
- isti guard sloj i nad MCP alatima

**DOKAZ:** `mcp__stvorio-dev__list_models` kroz demon vrati istu listu kao kroz CC.

---

## Rizici — imenovani, ne prećutani

1. **Kontekst (#3) je najteži deo i najlakše ga je potceniti.** Claude Code-ov compact
   je godine rada. Loš compact = demon zaboravi odluku usred posla i to se vidi kao
   glupost modela, ne kao bug demona.
2. **MCP (#7) je veliki obim.** Dok ne postoji, demon ne može pola onoga što danas radiš.
3. **Umor od odobravanja** (Kimi): odobrenja po šarži, nikad po pozivu.
4. **Capability rupa** (Fable): posao radniku koji ne može da ga završi → mora **glasno**.
5. **`ship it` prema ne-Claude radniku** je neisproban; `crta` skill je pisan za Claude-a.
   Pin na `runner=claude` dok se jednom ne odgleda od kraja do kraja.
6. **Curenje ključa kroz argv i debug izlaz** (DeepSeek), ne samo kroz log.
7. **Spoljni efekat pa pad pre upisa** (Astra): ne obećavaj exactly-once — blokiraj za čoveka.
8. **Broker bez OS granice je dekoracija** (Fable): svojstvo je „radnik nema shell alat",
   ne „wrapper postoji". Ako radnik dobije shell, guard sloj pada.
9. **Demon ne diže kvalitet modela.** Kontinuitet ≠ jednakost.

---

## Odakle plan dolazi

Četiri nezavisna predloga iz jednog neutralnog spec brifa (`/consensus`, 2026-09-17):
**Fable**, **Astra** (Codex), **Kimi** (k3-256k), **DeepSeek** (v4-pro). Fable i Astra
čitale repo — sve njihove proverljive tvrdnje provereno tačne. Kimi i DeepSeek videli
samo spec; njihove `REUSE:` putanje proverene ručno.

Slaganje 4/4: demon + red, spawn-po-poslu, kičma se ne prepisuje, adapter ugovor,
stanje razgovora pripada sistemu, capability manifest, cooldown.

Jedna rebuttal runda na tačku sprovođenja politike. **Oba branioca priznala poraz:**
Fable — *„NO, ne postoji git-side mehanizam koji preživi radnika koji kontroliše svoj
`git -c`"*; Astra — broker isključuje tačno one radnike koji rade implementaciju.
Oba nezavisno završila na: rutiranje/kičma prvo, politika kroz **demon kao tool
executor**, git hook-ovi demotirani na „hvatač omaški".

## Šta se NE dira

`jobq.ps1` CAS i heartbeat · `merge-queue.ps1` lock, plan i `--is-ancestor` ·
devet merge exit kodova · `proof.ps1` · `secrets.ps1` po referenci ·
`new-session.ps1` · **brisanje podataka uvek staje za čoveka**.
