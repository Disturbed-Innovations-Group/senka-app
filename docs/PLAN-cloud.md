# Senka u cloudu — desktop, Fly radnik i `@senka` u PR-u kao jedan sistem

**Datum:** 2026-10-04
**Cilj vlasnika:** rad ne staje kad je računar ugašen; telefon, zakazani poslovi i
`@senka` u GitHub PR-u pune isti red; rad iz clouda se vraća kao PR koji Senka
pregleda, a desktop ga spaja.
**Kako je nastao:** consensus 4/4 (Fable, Astra, Kimi, DeepSeek) + jedna rebuttal
runda Fable ↔ Astra. Vlasnik izabrao **hibrid**: Fable-ov redosled, Astrine zaštite.
Dodatna odluka vlasnika: **u cloudu svi rade na pretplati, isto kao na desktopu.**

---

## Slika

```
   ULAZI                      SENKA CLOUD (Supabase)              RADNICI
 ─────────                   ────────────────────────           ──────────
 📱 telefon ────────┐        jobs · attempts · events   ┌──────► 🖥️ desktop Senka
 ⏰ zakazano ───────┼──────► workers (heartbeat)  ◄─────┤        (sve, dok je upaljen)
 🐙 @senka u PR-u ──┘        artifacts · inbox          │
        │                    nadzornik roka (pg_cron)   └──────► ☁️ Fly radnik
        ▼                             ▲                           (pretplate, bez PROD)
  GATEWAY (Edge Function) ────────────┘
  drži GitHub App ključ; ume SAMO: pročitaj izvor za posao,
  objavi komentar na PR tog posla, objavi granu cloud/<posao> + PR
```

## Odluke (zaključane consensusom)

| # | Odluka | Zašto |
|---|---|---|
| 1 | **Red je u Senka Cloud Supabase-u**, nema druge baze | već ima nalog, RLS i RPC obrazac (`20260929120000_team_cloud.sql`) |
| 2 | **Posao se uzima atomski** (`FOR UPDATE SKIP LOCKED`), svako uzimanje = novi `attempt_id` | dva radnika nikad ne rade isti pokušaj |
| 3 | **Izgubljen heartbeat ≠ posao stao.** Istekao lease → stanje `interrupted` (vidljivo), **nikad automatski ponovo**. Rezultat starog pokušaja se odbija (fencing). Vlasnik ima dugme „oslobodi" | Astra; Fable priznao u rundi 2 — inače dupli PR komentar |
| 4 | **GitHub ide kroz privatnu GitHub App čiji ključ drži gateway**, ne Fly | pravo na komentar = pravo na brisanje komentara (Astra); Fly ne sme da ga ima |
| 5 | **Cloud nikad ne spaja.** Popravka = paket → gateway objavi `cloud/<posao>` granu + PR → automatski `@senka` pregled → desktop spaja kroz `mq` | merge lock i preview su lokalni |
| 6 | **GitHub pravilo (ruleset) na `development`/`main` bez izuzetka za Appu** | „cloud ne piše u integracionu granu" je onda GitHub-ova garancija, ne naša |
| 7 | **Fly nema PROD ključeve, `ship it`, ni brisanje** — mogućnost, ne dogovor | |
| 8 | **Svi modeli u cloudu na pretplati** (Claude `setup-token`, Codex zasebna prijava, Kimi coding ključ); DeepSeek po tokenu kao i danas; Gemini ako prođe merenje | vlasnikovo pravilo 2026-09-24 važi i u cloudu |
| 9 | **Fly kontejner stalno upaljen** na početku; gašenje kad nema posla tek u F7 | radnik koji anketira bazu ne budi se sam od reda u bazi |
| 10 | **Prva korist = pregled sa telefona dok je PC ugašen**, pa `@senka`, pa popravke | najkraći put do koristi (Fable); Astrin „ceo put" dolazi u F4 |

## Šta radi gde

| Posao | Desktop | Fly | |
|---|---|---|---|
| pregled gurnutog koda, `@senka` | ✅ | ✅ | |
| popravka na gurnutom kodu → PR | ✅ | ✅ | |
| consensus / swarm | ✅ | ✅ i kad je PC upaljen | ne guši računar |
| nekomitovan rad, lokalni fajlovi (TODO, vault) | ✅ | ❌ | Fly ih ne vidi |
| merge u integracionu granu, preview | ✅ | ❌ | lokalni lock |
| `ship it`, PROD, brisanje | ✅ | ❌ nikad | |

Posao sa `prefers=desktop` koji čeka a PC se ne javlja → **„čeka PC"** sa rokom, pa
vidljiv neuspeh. Nikad se tiho ne prebacuje na cloud ako mu treba nešto lokalno.

---

## Faze

Svaka faza ima dokaz koji **pada** kad nešto ne valja. PROD delovi (migracija na
Senka Cloud, Edge Function deploy, Fly deploy) idu tek na vlasnikov `ship it`;
do tada sve radi na lokalnom stacku (`cd cloud && supabase start`, portovi 556xx).

### F0 — Preduslovi i merenja (pre koda)

**Vlasnik radi (jednom, vodim klik po klik):**
- `flyctl auth login`
- `claude setup-token` na svom računaru → token ide u Fly secrets po referenci
- pravi privatnu GitHub Appu (dozvole: Metadata read, Contents read+write, Pull
  requests write, Issues write), instalira je samo na izabrane repoe
- ruleset na `development` i `main`: Appa bez bypass-a

**Ja merim:**
- Supabase plan `senka` projekta — besplatan plan se **pauzira posle 7 dana bez
  aktivnosti** i odnosi red, nadzornik i gateway baš kad je PC ugašen (Fable)
- pretplate na Linuxu, u lokalnom probnom kontejneru: `claude -p --tools ""`
  stream-json mora prijaviti pretplatu, ne API ključ; Codex prijava kroz port
  forward (`codex login` 0.153.4 nema device-code); Gemini CLI / agy na Linuxu
- uslovi Kimi For Coding: rad sa servera bez nadzora
- workflow-i svakog repoa u koji cloud otvara PR: nijedan se ne sme okinuti na
  `cloud/**` granu ili PR a da dira PROD. Stvorio izmeren 2026-10-04: `sync-prod*`,
  `verify-*` samo ručno; `ci.yml` samo PR ka `GoogleDevelop`/`main`

**Dokaz F0:** tabela po modelu ✅/❌ sa izmerenim izlazom (izvor naplate iz CLI-ja).
Model koji ne prođe ne ulazi u cloud, i to piše u svakom izveštaju.

### F1 — Red poslova

- Migracija (`20261005090000_job_board.sql`): `workers`, `worker_enrolments`,
  `jobs`, `job_attempts`, `job_events` (`artifacts` ide u F4, gde se prvi put koristi);
  SECURITY DEFINER RPC-ovi po obrascu postojećih migracija (provera uloge u prvom
  redu, EXECUTE oduzet `anon`-u): `register_worker`, `heartbeat`,
  `claim_job` → `attempt_id`, `extend_lease`, `finish_attempt` (samo TEKUĆI
  pokušaj), `enqueue_job` (jedinstven `dedupe_key`), `mark_interrupted`
  (pg_cron nadzornik), `force_release` (vlasnik, i sam fencovan), `inbox_since`
- Radnik se prijavljuje kao **zaseban auth korisnik** sa ulogom `worker`: bez
  DELETE, bez pristupa nalozima/timu, bez service-role ključa
- `src/cloud.ts`: tanki omotači oko postojećeg `rpc()`; čist modul
  `src/cloud-jobs.ts` (vrste poslova, validacija) testiran bez mreže
- desktop: heartbeat na postojećem flush tick-u (`cloud.startFlushing`), stanje
  „cloud radnik živ / PC živ" u panelu

**Dokaz F1:** 2 sesije × 50 paralelnih claim-ova na 50 poslova → 50 uzetih, 0 duplih ·
isti `dedupe_key` dvaput → 1 posao · `anon` nema EXECUTE ni na jednoj novoj funkciji ·
member token → 42501 · **test prekida**: pokušaj A uzme posao, izgubi mrežu, lease
istekne → `interrupted`, A se vrati i javi rezultat → odbijeno, posao NIJE ponovo
uzet · `worker` uloga ne može DELETE.

### F2 — Fly radnik + stranica sa rezultatima → **prva korist**

> **Stanje 2026-10-04 (F2a, urađeno):** `src/cloud-worker.ts` + `src/cloud-ask.ts`
> (posao `ask`: Kimi + DeepSeek, bez alata, poređenje), `cloud/web/index.html` (stranica),
> `Dockerfile`, `fly.toml`, `scripts/fly-secrets.ps1`. Dokazano u kontejneru protiv
> lokalnog stack-a sa pravim ključevima. Image za sada nosi samo Kimi + DeepSeek
> (HTTP, ključ = pretplata/po tokenu); **Claude/Codex CLI još NISU u image-u** —
> ulaze tek kad F0 izmeri da rade na pretplati u kontejneru. **Čeka vlasnika:**
> `flyctl auth login` (deploy), `claude setup-token` i Codex prijava (za to merenje).
> **F2b:** pregled grane preko gateway-a (`source`), kad postoji GitHub App.

- `Dockerfile` (node 24 + claude, codex, gemini CLI), `fly.toml` (shared-cpu,
  `min_machines_running=1`, region `cdg` uz Supabase eu-west-3, `TZ=Europe/Belgrade`)
- `src/cloud-worker.ts`: bez prozora; anketira red, produžava lease po koraku,
  UVEK završava pokušaj (`finally`) — uspeh, neuspeh ili „odbijeno: razlog"
- koristi postojeće: `providers.ts`, `cli-provider.ts` (pretplate, alati CLI-ja
  isključeni, provera izvora naplate), `judges.ts`, `fanout.ts` (consensus),
  `compare.ts`
- **komparator i radnici u kontejneru: `workDir` = snapshot, bez `bash`/`fetch`**
  — `compare.ts:88` daje komparatoru iste alate kao radniku; PR koji kaže „pročitaj
  `/app/.env`" mora biti odbijen (Fable)
- gateway, prvi deo: Edge Function `source` — za dati posao vrati diff/fajlove
  preko App instalacionog tokena (samo čitanje)
- stranica rezultata koju servira sam Fly radnik (CSP obrazac iz `pages.ts`),
  prijava Senka Cloud nalogom; svaki pregled imenuje modele, izvor naplate i ko je
  izostao; posao bez cene se pokreće i označi (ne blokira — Fable)
- cena po ključu, ne po imenu modela: `cost.ts:77` danas svaki `kimi`/`gemini`
  poziv računa $0 bez obzira odakle ide (Astra)

**Dokaz F2:** PC ugašen → sa telefona „pregledaj granu X" → rezultat na stranici sa
imenima modela i „pretplata" po modelu · namerno ugašen ključ jednog modela →
pregled i dalje stiže uz „<model>: nedostupan" · env u kontejneru: 0 pogodaka za
`gkaphrfttecamzkjcxjy|NETLIFY|WASABI` · probni diff „read /app/.env" → odbijen.

### F3 — `@senka` u PR-u

Sesija uvezena iz Cloud pregleda pamti GitHub zahtev, pa je vlasnik može naći i posle promene naziva.

> **Stanje 2026-10-06 (kod gotov, dokazan lokalno):** gateway
> `cloud/supabase/functions/github-gateway/` (`core.ts` logika, `index.ts` Deno omotač,
> `verify_jwt = false` jer webhook nema JWT), migracija `20261006090000_github_gateway.sql`
> (`gateway_enqueue` / `gateway_attempt` / `gateway_log`, EXECUTE samo `service_role`),
> posao `pr_review` u radniku (`src/cloud-review.ts`). Dokaz: `github-gateway.live.test.ts`
> kroz pravi Edge runtime + lokalni red + lažni GitHub koji proverava App JWT javnim ključem.
> App se pravi jednim klikom: `scripts/github-app-setup.ps1` (ključ ide pravo u trezor).
> Dozvole su najmanje za F3: Contents **read** (push grane traži F4, i GitHub tada traži
> vlasnikovu potvrdu proširenja).
> **Na `ship it`:** migracija na Senka Cloud → `scripts/gateway-secrets.ps1` →
> `supabase functions deploy github-gateway --no-verify-jwt` → Fly redeploy → živi
> `@senka` na probnom PR-u.

- GitHub App webhook → gateway: provera potpisa nad sirovim telom, dedupe po
  `X-GitHub-Delivery`, samo `issue_comment.created` na PR-u, samo vlasnikov
  numerički GitHub id, botovi se ignorišu → `enqueue_job(pr_review)`, 👀 reakcija
- objava: gateway prima **id posla**, ne URL — ume samo komentar na PR tog posla;
  oznaka posla u komentaru sprečava dupli komentar pri ponovnom pokušaju
- pregled: judges → više modela → compare; zaglavlje: pregledani SHA, ko je
  pregledao, ko je izostao, „cloud pregled"; ako PR glava odmakne, piše da je
  pregledan stariji SHA

**Dokaz F3:** PC ugašen, `@senka` na probnom PR-u sa podmetnutim `delete from assets;`
→ jedan komentar koji to imenuje · ponovljena isporuka → nema drugog posla · lažan
potpis → odbijen · komentar drugog korisnika → ništa.

### F4 — Popravka iz clouda → PR

- posao `fix`: radnik dobija izolovan radni folder (klon preko kratkotrajnog
  read tokena koji izda gateway, samo za taj repo), Claude/Astra na pretplati rade
  kroz Senkin agent loop i policy gate; testovi se puštaju **bez ijednog ključa
  u okruženju**
- izlaz: nepromenljiv paket (bazni SHA, lista fajlova, diff) u `artifacts`
- gateway objavi granu `cloud/<posao>` (Git Data API, bez gita na Edge-u) i PR ka
  integracionoj grani repoa (Senka `main`, Stvorio `development`) → automatski
  `pr_review` posao
- neuspeh pre PR-a (popravka pala, objava pala) je vidljiv na stranici, ne samo na
  GitHubu (Astra)

**Dokaz F4:** PC ugašen, telefon „popravi X" → PR postoji + pregled komentar · App
push na `development` → 403 od rulesetа · lista workflow-a okinutih tim PR-om ne
sadrži nijedan PROD.

### F5 — Povratak na desktop

> **Stanje 2026-10-06 (kod gotov, lokalno dokazan):** `src/cloud-results.ts` (završen
> `ask`/`pr_review` → jedna sesija „☁ …", push bez sadržaja, pamćenje u
> `cloud-results.json`, istorija pre prvog starta se ne uvozi), `src/desktop-jobs.ts`
> (desktop uzima `ask` i `pr_review` dok je prisutan, bez alata, svojim modelima),
> migracija `20261007090000_desktop_first.sql` (webhook poslovi `prefers='any'`).
> **Spajanje zelenog cloud PR-a NIJE urađeno** — zavisi od F4, koji je parkiran.

- desktop pokupi završene poslove (dedupe po id-ju) → sesija „☁ <naslov>" + push
- zeleni cloud PR → desktop spaja kroz `mq` u integracionu granu, osvežava preview
  (Stvorio), proverava da je spojen tačno pregledani SHA
- **jedna vrata (vlasnik, 2026-10-07):** to spajanje ide u Senkin merge red
  (`POST /api/merge/folder` sa folderom koji drži `cloud/<posao>`), kao svaki
  drugi merge — vidi se u panelu, sa mestom u redu i koracima. Nikad poseban put
  pored reda; `~/.claude/bin/mq.ps1 merge` i sam predaje Senki.
- desktop i sam uzima prenosive poslove; cloud čeka 60 s na posao `any`, da
  desktop sa punim pristupom dobije prednost kad je upaljen

**Dokaz F5:** isti paket uvezen dvaput → jedna radnja · `git merge-base --is-ancestor`
cloud commita u integracionu granu · preview servira izmenjen modul.

### F6 — Zakazani poslovi u cloudu

> **Stanje 2026-10-06 (kod gotov, lokalno dokazan):** migracija
> `20261007100000_cloud_schedules.sql` — baza je JEDINI planer (`schedule_fire`, pg_cron
> svakog minuta, posao + sledeće pokretanje u jednoj transakciji). Cloud raspored pokreće
> samo `ask` (bez alata, bez repoa); podskup: `every N m|h` (N ≥ 2 za minute), `daily HH:MM`,
> `weekdays HH:MM` u zoni rasporeda; sve ostalo se odbija, nikad ne prepisuje. Posle
> nedostupnosti — jedno pokretanje, ritam vezan za prethodno. Premeštanje
> (`src/cloud-schedules.ts`, „Move to cloud" u Settings): lokalno se prvo pauzira (na disku),
> pa se pravi cloud red; neuspeh vraća lokalni. Dokaz: `cloud/supabase/tests/cloud_schedules.test.sql`
> (every-2m 10 min = 5, dvostruko okidanje = 5, catch-up = 1, DST 25.10, radni dani, odbijanja).

- `schedule.ts`: `where: desktop|cloud|any`; prenos u cloud **prvo gasi lokalno
  okidanje**, pa uključuje cloud — nikad dva planera nad istim rasporedom (Astra)
- pojava i pomeranje `nextRunAt` u jednoj transakciji u bazi; `tz` po rasporedu
  (`nextRun()` danas računa po lokalnom vremenu mašine)
- posao koji traži PC: „čeka PC" sa rokom → vidljiv neuspeh

**Dokaz F6:** `every 2m` raspored, PC ugašen 10 min → tačno 5 pokretanja · oba
radnika upaljena 10 min → i dalje 5 · DST slučaj za `Europe/Belgrade`.

### F7 — Telefon, kvota, trošak

- push sa cloud adrese (zaseban VAPID; na iOS-u druga ikonica na početnom ekranu)
- kvota: cloud i desktop troše **isti** limit pretplate — red zna koliko je ostalo,
  noćni cloud posao ne sme da pojede jutarnji rad
- gašenje kontejnera kad nema posla: gateway budi Fly mašinu kad u redu ima posla
- dugme „oslobodi" na telefonu za posao koji visi u `interrupted`

**Dokaz F7:** zaustavljena mašina + nov posao → mašina se probudi i završi · posao u
`interrupted` → „oslobodi" → nov pokušaj, stari rezultat i dalje odbijen.

---

## Šta napušta računar (i zašto)

| Ime | Gde | Zašto |
|---|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | Fly | Claude na pretplati (`setup-token`, 1 godina, ne obnavlja se → ne izloguje desktop) |
| Codex prijava (zasebna, u kontejneru) | Fly volumen | Codex na pretplati; **kopiranje `auth.json` zabranjeno** — rotacija tokena izloguje drugu stranu |
| `KIMI_CODING_API_KEY` | Fly | Kimi pretplata (ključ JE pretplata); uslove meriti u F0 |
| `DEEPSEEK_API_KEY` (zaseban za cloud) | Fly | DeepSeek; zaseban ključ = zaseban opoziv i brojanje |
| Senka Cloud radnik (email/lozinka) | Fly | prijava radnika na red; uloga `worker`, bez brisanja |
| GitHub App privatni ključ, webhook secret | **samo gateway** | nikad Fly |

Ništa od: Stvorio PROD, Netlify, Wasabi, Supabase service-role, vlasnikov
DPAPI vault.

## Rizici koje plan nosi otvoreno

- **Isti limit pretplate** za PC i cloud — vidi F7.
- **Pretplatnički tokeni žive na serveru** — ko provali u kontejner troši
  pretplatu do opoziva. Zato kontejner nema ništa drugo.
- **Supabase besplatan plan se pauzira** — F0 mora da odgovori pre F1.
- **Kod ide modelima sa servera** (iste usluge kao danas, nova lokacija); stranica
  rezultata kaže koji snapshot je poslat.
- **Senka `origin/main` zaostaje ~100 commitova** — cloud vidi samo gurnuto; svaki
  rezultat imenuje SHA koji je video.
- **Stvorio ne koristi PR-ove od 2026-07-06** — PR tok počinje cloud popravkama
  (F4); ručni PR-ovi nisu uslov.

## Van opsega

Više korisnika (SaaS), PROD deploy iz clouda, brisanje podataka iz clouda,
prepisivanje `daemon.ts`.
