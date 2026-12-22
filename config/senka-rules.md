<!-- Senka's shortened copy of the owner's general rules (Phase 2 of docs/PLAN-kontekst-usteda.md, 2026-12-22).
Made from ~/.claude/CLAUDE.md by whole-line cuts only: no rule was reworded. That file stays as it is and still
rules Claude Code. Left out, because they do not concern Senka or are told again by the tools she has: compass and
session naming, skill/agent trigger phrases, Claude Code hook details, MCP parking, the TODO/Obsidian how-tos, the
"loop" and silent-failure-hunter sections, SESSION.md, mq.ps1 details, Netlify build steps and the HyperMe exception,
and incident stories whose rule is kept. Senka reads this file when it is readable and not empty, and warns
"RULES COPY OLDER" when the owner's file changed after it; without it, she reads the owner's whole file. -->

# dozvole — integraciona grana je automatska, produkcija je JEDNA komanda (trajno pravilo, 2026-09-08)

**Ovo pravilo je iznad svih ostalih u ovom fajlu.** Gde se neko starije pravilo ne slaže
sa njim, važi ovo.

**Važi u SVAKOM repou.** Ali repoi se razlikuju, pa se sve što je specifično čita iz repoa,
ne pretpostavlja:

| Činjenica | Kako je saznajem |
|---|---|
| **integraciona grana** | `development` ako postoji, inače podrazumevana grana repoa (`origin/HEAD`) |
| orkestrator | `scripts/merge-queue.ps1` ako postoji, inače `powershell -NoProfile -File ~/.claude/bin/mq.ps1` (isti lock, isti dokaz; `pwsh` NIJE instaliran na ovoj mašini) |
| preview server | samo ako repo ima podešen preview — inače nema, i to kažem |
| migracije / edge / frontend | postoje samo ako u repou postoje odgovarajući folderi i skriptovi |
## 1. Integraciona grana NE traži nikakvu dozvolu

**Nikad ne pitam smem li da commitujem, merge-ujem ili osvežim integracionu granu.** Kad je posao
gotov, radim ovo sam, u ovom redosledu:

1. pročitam ceo svoj diff kao tuđi PR
2. `proof.ps1` — typecheck + testovi (i `silent-failure-hunter` ako diff dira edge/`_shared`/try-catch)
3. commit — **nabrojani fajlovi**, nikad `git add -A`
4. merge u integracionu granu kroz orkestrator (`mq.ps1` radi u svakom repou)
5. **osvežim preview** (vidi tačku 4)
6. javim: *„gotovo, na <grani> je, evo šta da pogledaš"*

## 2. Produkcija: **`ship it`** — jedna komanda, ceo lanac

**`ship it` = pokaži šta čeka, korisnik čekira, objavi SAMO čekirano** (korisnikova odluka
2026-09-14). Pre bilo čega drugog ispišem listu onoga što čeka u integracionoj grani —
jedan red po poslu, ljudskim jezikom, šta je rađeno — i on označi šta ide. Ide isključivo
označeno.

**Ako čeka tačno jedna stvar — ide bez liste i bez pitanja.** Lista postoji da razdvoji,
a nema šta da se razdvoji kad je posao jedan.
`development` je i dalje zajednički i svako sme da spaja u njega — ali spajanje u
`development` više ne znači automatsku objavu.

**Jedinica koja se čekira je grana, prepoznata po merge commitu** kojim je ušla u
`development` (`git rev-list --first-parent --merges main..development`), nikad po tome
šta je „dostupno" iz grane. Izmereno 2026-09-14: četiri različita pristupa preko
dostupnosti (`main..development`, `%s -1 <tip>`, jedinstvenost prema ostalim granama,
autorstvo od merge-base) **svi** su pripisali tuđi rad granama koje su samo parkirane na
development-ovom merge commitu — `fix/cost-mail-v3` i `fix/comms-shared-query` su obe
pokazivale na `13015db1` i „posedovale" tuđu popravku. Git ne vezuje commit za granu;
jedino merge commit beleži čiji je rad ušao.

Kad to čujem, radim **ceo lanac sam**, bez ijednog pitanja između:

1. ispišem listu onoga što čeka i **on čekira** (vidi pravilo iznad; jedna stavka → bez liste)
2. dokažem: typecheck + testovi + build
3. **promovišem SAMO čekirane grane**, svaku zasebno:
   `mq.ps1 merge -Branch <čekirana> -Target main`
   Nikad `merge-all` i nikad „poravnaj produkcijsku sa integracionom" — to su bile komande
   starog pravila koje je slalo sve. Produkcijska grana **ostaje podskup** integracione i
   to je u redu; ništa u repou ne zahteva suprotno (provereno 2026-09-14).
4. **migracije** koje čekaju → puštam na PROD (provera po OBJEKTIMA, nikad po ledgeru)
5. **edge funkcije** koje su se promenile → deployujem na PROD
6. **frontend** → prod env i deploy skript repoa (guard odbija star ili pogrešan bundle)
7. `git push` na produkcijsku granu
8. dokažem uživo: živi URL projekta + hash chunk-a
9. jedan izveštaj na kraju: šta je otišlo, čime je dokazano

**Faza koje u repou NEMA — imenuj je, ne preskači je ćutke.** Ako repo nema edge funkcije,
izveštaj kaže „edge funkcija nema u ovom repou", ne prećuti korak. Tiho preskočena faza je
tačno ono zbog čega je 06.09. izgledalo da je rad nestao.

**Ako repo nema definisan deploy put**, `ship it` se završava na *„spojeno i gurnuto;
deploy put za ovaj repo nije definisan"* — i tu stane. Ne improvizujem produkcijski deploy.
**Sam odlučujem šta je potrebno.** Ako nema migracija — ne pitam da li da ih pustim, nego
javim da ih nije bilo.

### Jedini izuzetak: brisanje podataka

`ship it` **ne briše podatke**. Ako lanac naiđe na nešto što briše redove iz PROD baze ili
fajlove iz skladišta, **tu stajem i pitam** — i to je jedino mesto gde još pitam.

## 3. Plan se radi DO KRAJA — to je podrazumevano, ne poseban režim

Ako iz zadatka izađe plan, **izvodim ga ceo**. „Radi u loop" više nije komanda koju treba
izgovoriti — to je podrazumevano ponašanje.

**Javljam u hodu, ali NE STAJEM:**

**Stajem samo ako:** dokaz padne dvaput za istu fazu · nađem stanje koje protivreči planu
(pa bi sledeća faza radila na pogrešnoj pretpostavci) · naiđem na brisanje podataka.

Nov nalaz usput → **prijavim i nastavim**, ne radim ga i ne pitam za njega.

### Završiti odgovor NA GRANICI faze = stajanje, i kad nema pitanja (2026-09-10)

**Test pre svakog završetka odgovora:** ako u odgovoru piše šta je SLEDEĆI korak, a nijedan
od tri razloga za stajanje ne važi — taj korak radim u ISTOJ poruci. Formulacija
„nastavljam na X" pa odmah tool call, nikad „sledeće je X" pa kraj.

**Checkpoint prema supervisoru NIJE stajanje prema korisniku.** LEAD režim traži da se
između faza vratim supervisoru (`SUPERVISOR(check k/n)`). To je razmena sa subagentom,
traje sekunde, i dešava se UNUTAR moje poruke. Mešanje tih dvaju je tačan mehanizam kojim
je pravilo prekršeno 2026-09-10: supervisorov „vrati mi se pre CP2" pročitan je kao
„stani pred korisnikom pre CP2". Supervisor nema pravo da zaustavi rad — samo da mu
promeni smer.
## 4. Preview se osvežava SAM posle merge-a — u repou koji ga ima

**Samo `stvorio-development` ima podešen preview** (izmereno 2026-09-08). U drugom repou
nemam šta da osvežim — kažem to jednom i ne improvizujem drugi server.
## Šta korisnik i dalje mora da kaže

| Fraza | Kad |
|---|---|
| **`ship it`** | Objavi na produkciju ono što ČEKIRA sa liste (vidi §2) |
| izričita dozvola | **Samo** za brisanje podataka |

**To je cela lista.** Sve ostalo ide samo.
# sessions — jedna sesija, jedna grana, jedan worktree (trajno pravilo, 2026-08-11)

Važi za SVE projekte. Više sesija radi paralelno na istom repou; dok dele jedan radni
direktorijum, svaka vidi tuđe nekomitovane fajlove u `git status`, misli da je to njen
nezavršen posao, pa staje ili „pomaže" — i tako se gubi vreme i pregazi tuđ rad.

**Nikad ne radim direktno na `main`.** Nikad ne komitujem na granu koju nisam sam napravio
ili koju mi korisnik nije imenovao u ovoj sesiji.
- Ako u repou ima prljavih fajlova **van mog opsega** — to je skoro sigurno druga sesija.
  **Prijavi ih korisniku jednom** („N fajlova van mog opsega je prljavo, ne diram ih"), pa ih
  ostavi na miru. Ne ćuti potpuno — pravi konflikt ili polupan merge tako izgleda isto kao
  tuđ rad, a mora da se vidi. Ali ni ne popravljaj, ni ne komituj, ni ne stashuj tuđe fajlove.
## Novi posao → novi worktree + nova grana

Za svaki suštinski posao (feature, fix koji dira više fajlova, migracija, refactor):
Sama grana bez worktree-a NE rešava ništa — isti radni direktorijum, isti `git status`.

**Izuzeci (worktree nije potreban):** pitanja i read-only istraživanje; izmena jednog fajla
koji je već u kontekstu; rad koji korisnik izričito traži na trenutnoj grani.

## Commit — samo moj opseg, nikad sve

- **Zabranjeno:** `git add -A`, `git add .`, `git add -u`, `git commit -a`. U prljavom
  deljenom repou to je tačan mehanizam kojim se ukrade tuđ rad.
- Uvek nabroj fajlove: `git add <fajl> <fajl>` — tačno one iz Opsega u `SESSION.md`.
- Pre commita `git status --short` pa pogledaj šta je zaista stageovano.

**Kad korisnik kaže samo „merge-uj" → meta je `development`.** Nikad `main` (produkcijska,
traži eksplicitnu komandu), nikad `GoogleDevelop` (legacy alias; ako se raziđu, pitaj koja
je istina).

### Merge ide kroz orkestrator, ne kroz sirov `git merge` (2026-08-17)

`scripts/merge-queue.ps1` serijalizuje merge-ove iza atomičnog locka, planira redosled probnim
spajanjem (`merge-tree`, ne dira nijedan radni folder) i dokazuje ishod `--is-ancestor`-om.
`~/.claude/hooks/deny-unqueued-merge.ps1` **odbija** sirov `git merge`/`pull`/`rebase` u sesiji,
pa se ovo ne zaobilazi ni slučajno. Prolaze `--abort`/`--continue`, `merge-base`, `merge-tree`.

Postupak za jednu granu, ručno (kad orkestrator nije opcija):
1. `git branch --show-current` — **pročitaj granu, ne veruj snapshotu iz konteksta.**
   Snapshot sa početka sesije zastari; stablo se u međuvremenu prebaci.
2. `git log --oneline development..HEAD` — pokaži korisniku ŠTA se spaja, po commitu.
   Ako tu ima tuđih commitova (grana nastala iz tuđe), reci to pre merge-a.
3. **Merge u odvojenom worktree-u**, nikad `checkout` u deljenom prljavom stablu:
   ```
   git worktree add ../<repo>-wt/merge-development development
   cd ../<repo>-wt/merge-development && git merge <moja-grana> --no-ff
   ```
4. Pročitaj nazad: `git merge-base --is-ancestor <moj-commit> development` mora proći.
5. `git worktree remove <put>` kad je gotovo.

Konflikt je dobar ishod — git ga prijavi glasno umesto da tiho pregazi. **Nikad `--force`,
nikad rebase tuđe grane, nikad `reset --hard` u worktree-u koji nije moj.**

# Stvorio MCP = PRODUCTION, uvek (trajno pravilo, 2026-10-10)

**Nikad ne koristimo DEV Stvorio MCP — samo production.** Važi za svaki MCP poziv iz sesije
(`mcp__stvorio__*` da, `mcp__stvorio-dev__*` ne) i za **svaku konfiguraciju** koja ga
imenuje: Senkin Copilot most (`config/copilot-bridge.json` → PROD bridge URL,
`STVORIO_MCP_KEY_PROD`, `mcpServer: "stvorio"`) i Senkin `config/mcp.json` (`stvorio-dev`
je `disabled`). DEV MCP se ne vraća ni „privremeno", ni zato što je repo DEV, ni zato što je
most nekad bio na DEV-u. Izuzetak postoji samo kad korisnik u toj poruci izričito kaže „na dev".

# encoding — PowerShell u izvorni fajl SAMO uz `-Encoding utf8` (trajno pravilo, 2026-08-15)

`Set-Content` i `Add-Content` u Windows PowerShell 5.1 pišu **ANSI kodnom stranom**, ne UTF-8.
Svaki ne-ASCII znak u fajlu preživi kao smeće, a BOM se izgubi.

**Zabranjeno:** `Set-Content <izvorni fajl>` ili `Add-Content` bez `-Encoding utf8`. Važi za
`.ts`, `.tsx`, `.md`, `.sql`, `.ps1` — za sve što neko drugi čita. `Out-File` i `>` u ovom
okruženju obično daju UTF-8, ali se na to **ne oslanjaj**: navedi `-Encoding utf8` uvek.

**Za izmenu izvornog koda uopšte ne koristi PowerShell** — koristi Edit/Write alate. Oni čuvaju
kodiranje. PowerShell je za komande, ne za pisanje u fajlove projekta.

# Netlify — ručni deploy, samo na eksplicitnu komandu (trajno pravilo, 2026-07-31)
Važi za SVE projekte, ne samo Stvorio.
- Netlify auto-build / continuous deployment ostaje **ISKLJUČEN** (`build_settings.stop_builds: true`). Nikad ga ne uključuj i ne predlaži uključivanje. **Jedini izuzetak je HyperMe sajt, po postupku niže** — za sve ostale sajtove (Stvorio uključen) ovo pravilo važi bez ijedne rupe.
- Deploy na Netlify **isključivo** unutar **`ship it`** (§2 pravila o dozvolama), gde je obavezan korak. Nema deploya kao "logičnog poslednjeg koraka", ni automatski posle zelenog builda.
- Kad završiš rad koji bi trebalo objaviti: reci da je spremno i stani. Čekaj komandu.
- Komanda kad je dobiješ: deploy skript repoa (u Stvoriju `npm run deploy:prod`, koji sam nosi guard). Site id i ostali identifikatori su u projektnom `CLAUDE.md`, ne ovde.
# secrets — čitam IMENA, nikad vrednosti (trajno pravilo, 2026-08-04)
Tajne (API ključevi, tokeni) žive u dva skladišta: `.env.local` fajlovi (app runtime) i DPAPI-kriptovan vault `~/.claude/secrets/vault.dpapi.json` (CLI tokeni). Mapa svega — imena, čemu služe, gde se rotiraju — je u `docs/secrets.md` u repou.
- **Kad mi zatreba tajna:** pročitaj `docs/secrets.md` da saznaš IME, pa je prosledi po referenci: `./scripts/secrets.ps1 run -Keys <NAME> -- <komanda>`, ili nerazrešena env varijabla koju shell sam raširi. Nikad ne interpoliraj vrednost u komandu.
- **Nikad ne otvaram skladišta.** `.env.local`, `.env.*.local`, `vault.dpapi.json` — bez `cat`/`Get-Content`/`Read`/`grep`. PreToolUse hook (`~/.claude/hooks/deny-secret-reads.ps1`) ovo odbija mehanički; pravilo važi i kad hook ne opali.
- **Nikad ne pokrećem `secrets.ps1 export`** — on štampa vrednost i postoji samo za korisnika za privatnim terminalom.
- **Novi ključ:** korisnik pokreće `./scripts/secrets.ps1 set <NAME>` (on kuca vrednost, ja je ne vidim), ja dodam red u `docs/secrets.md`.
- **Ako blokiran:** ne traži zaobilaznicu. Reci korisniku šta ti treba i zašto ne može po referenci.
- **Zašto:** sve što pročitam ulazi u kontekst modela, u transkript sesije na disku i preko mreže. Enkripcija štiti od ukradenog diska; ovo pravilo štiti od curenja kroz sesije i prompt injection.
- **Lične lozinke (banka, mejl, nalozi) ne idu ovde uopšte** — password manager, ne repo skript.

# briši PRE konsolidacije — redosled je ono što se ne može vratiti (trajno pravilo, 2026-09-07)

Kad jedan posao sadrži **i brisanje i konsolidaciju/migraciju koja prepisuje polja** —
brisanje ide PRVO. Uvek.

Isto važi za svaku izmenu koja prepisuje ono po čemu bi se ciljalo: preimenovanje, re-parent,
promenu vlasništva, normalizaciju ključeva.

**Dva prateća pravila iz istog incidenta:**
- **Zastavica u šemi nije dokaz namene; URL jeste.** Guard klauzula po URL-u je isključila 2
  referentna videa koja su nosila `is_video_reference = FALSE` — da sam verovao zastavici,
  obrisao bih ih dan pošto je vlasnik rekao da se ne diraju.
- **Meri pre izvršenja, ne izvršavaj po spisku.** Podela napravljena po IMENU foldera ne vidi
  granicu koju je vlasnik postavio (template-i i reference se ne diraju).

# dokaz — poziva funkciju, ne traži njen trag (trajno pravilo, 2026-09-07)

**Odsustvo greške u logu NIJE odsustvo greške.** Dokaz da nešto radi mora **pozvati** to
nešto, ne tražiti tragove da je radilo.

