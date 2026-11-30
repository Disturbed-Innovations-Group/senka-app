# Senka — pristup serverskim modelima po članu tima (hub kroz Senka Cloud)

**Datum:** 2026-10-20
**Repo koji se menja:** Senka (`C:\Users\Korisnik\senka`, živa kopija `senka-wt\live`) — **nijedan fajl u Stvorio repou se ne menja.** Plan je zapisan ovde jer je ovde sesija (presedan: `docs/SENKA-MASTER-COPILOT-PLAN.md`); implementaciona sesija ga prvo kopira u `senka/docs/PLAN-team-access.md`.
**Cilj vlasnika (jedna rečenica):** iz svoje Senke (Settings → Team) vlasnik odlučuje ko od članova tima sme da koristi koje pretplate i koje modele na serveru, promena važi odmah na svakom računaru, a svaki član može da se odjavi sa servera i radi na svojim nalozima čiji ključevi ostaju samo na njegovom računaru.

---

## Rečnik

| Reč | Šta je | Gde živi danas |
|---|---|---|
| **Senka Cloud** | Supabase projekat `senka`: nalozi, timovi, uloge, potrošnja. Ne izvršava ništa i ne drži nijedan ključ. | `cloud/supabase/migrations/`, `src/cloud.ts` |
| **Hub (server sa modelima)** | Program `src/hub.ts` u Docker kontejneru `senka-hub` na OVH serveru. Pokreće Claude/Codex CLI na pretplati; alati, fajlovi i repoi ostaju na računaru člana. | `src/hub.ts`, `Dockerfile.hub`, `scripts/hub-deploy.sh` |
| **Pristupna tačka (seat)** | Jedna pretplata prijavljena na hubu: jedan Claude nalog (mejl) ili jedan ChatGPT nalog. Danas hub ima tačno **jednu** Claude i **jednu** Codex prijavu u `/home/node`. | `/srv/senka-hub/home` na OVH-u |
| **Politika** | Šta jedan član sme na hubu: koje pristupne tačke i koje modele. „Bez serverskih modela" je eksplicitna vrednost, ne odsustvo reda. | ne postoji (novo) |

Tumačenje vlasnikovih reči (potvrditi — pitanje 1): „17 ljudi u timu, 10 pristupnih tačaka koje koristim ja, 7 za kolege" = 17 prijava pretplata na hubu, od kojih 10 vlasnik dodeljuje sopstvenim nalozima, a 7 kolegama.

## Stanje danas (izmereno 2026-10-19/20 u `senka-wt\live`, HEAD `2990d13`)

- Hub pušta samo ljude iz `/srv/senka-hub/data/hub.json` (ime + sha256 tokena); dodaju se ručno na serveru (`node src/hub.ts invite <ime>`); **ne proverava ni Cloud nalog ni tim** (`src/hub.ts:388-396`, `src/auth.ts:190-233`).
- Računar koristi hub samo ako u key store-u ili env-u ima `SENKA_HUB_URL` **i** `SENKA_HUB_TOKEN` (`src/hub-protocol.ts:92-99`); u Settings za to nema polja (`web/settings-ui.js` — 0 pogodaka za `SENKA_HUB`). Claude ide na hub uvek kad hub postoji, Codex samo kad nema lokalnog (`src/cli-provider.ts:1196`, `:1370-1375`, `:1519`; `src/providers.ts:623-625`; `src/daemon.ts:1754`).
- Hub sluša samo `127.0.0.1:7790` na OVH-u (`scripts/hub-deploy.sh`, `-p 127.0.0.1:7790:7790`), bez TLS-a — ni jedan drugi računar ga ne dohvata.
- Cloud tim: `teams`, `team_members(role: owner|admin|member)`, `team_invites(code, role, 7 dana, jednom)`; RPC `create_invite`, `accept_invite`, `set_member_role`, `remove_member` (`20260929120000_team_cloud.sql:27-57`, `:184-316`). **Nema ničeg o hubu ni o modelima.**
- Prijava u Cloud: lozinka, mejl kod, Stvorio nalog, passkey — sve završava u jednoj sesiji (`src/cloud.ts adoptSession`), sačuvanoj u `state/keys-cloud.enc.json` (DPAPI na Windowsu, Keychain na Macu). `signOut()` odjavljuje samo taj računar (`scope=local`, `src/cloud.ts:931-940`) i **ne dira** `keys.enc.json`, `claude`/`codex` prijave ni sesije.
- Jedna prijava pretplate na hubu = svi koji bi ga koristili dele jedan Claude i jedan Codex nalog i njegove limite.
- Izvoz/uvoz ključeva je uklonjen iz prozora 2026-10-19 (`ff635d9`) sa obrazloženjem „zamenjeno Cloud prijavom i hubom" — ali ih u kodu ništa ne povezuje. Ovaj plan je ta veza.

## Principi (zaključani pre faza)

1. **Identitet ≠ ovlašćenje.** Ko si = Supabase Auth JWT iz Cloud prijave. Šta smeš = red u Cloud bazi koji čita **hub**, nikad klijent. Klijent prikazuje politiku samo radi UI-ja; da je klijent prepravljen, hub i dalje odbija.
2. **Lični ključevi i prijave nikad ne napuštaju računar.** Hub prima samo Cloud JWT, prompt, sistem i spisak alata — nijedan API ključ (postojeći `childEnv` strip i prazan `passEnv` ostaju). Lokalne prijave (`claude`, `codex login`, ključevi u Settings → Accounts) žive u `state/keys.enc.json` i CLI-jevima tog računara.
3. **„Odjavi me sa servera" gasi samo hub.** Ne briše ni ključeve, ni profile, ni sesije, ni Cloud prijavu.
4. **Opoziv važi odmah.** Hub proverava politiku na početku svakog run-a i na svakom pollu događaja (≤ 25 s), a admin promena šalje hubu signal koji ubija aktivne run-ove tog člana u sekundi.
5. **Ništa nije podrazumevano dozvoljeno na hubu.** Član bez reda politike = bez serverskih modela. Hub bez Clouda (Cloud ne odgovara) = odbija, ne pušta (fail closed, uz keš od 20 s).

## Slika

```
 VLASNIKOVA SENKA                SENKA CLOUD (Supabase `senka`)            HUB (OVH, senka-hub)
 Settings → Team                 teams · team_members · team_invites       seats: /data/seats/<id>/{claude,codex}
  ├ seats (dodaj, prijavi) ───►  hub_seats                                  ▲ 1) JWT? → /auth/v1/user
  ├ politika po članu ───────►  hub_policies (none | seats+models)         │ 2) politika? → rpc my_hub_policy (kao član)
  └ pozivnica + politika ────►  team_invites(+politika)                    │ 3) seat ✓, model ✓ → spawn CLI
                                        ▲                                   │
 ČLANOVA SENKA (bilo koji računar)      │ prijava (mejl kod / lozinka /      │ Bearer <Cloud JWT>, prompt, alati
  Cloud prijava ──────────────────────┘ Stvorio / passkey)                  │ ◄── pozivi alata se vraćaju na računar
  „Use server models" (default ON) ─────────────────────────────────────────┘
  „Sign out of server" → lokalni CLI/ključevi (ostaju na računaru, nikad na hubu)
```

---

## 1. Model podataka — Senka Cloud

Nova migracija `cloud/supabase/migrations/20261021120000_hub_access.sql` (isti obrazac kao `team_cloud.sql`: RLS samo za čitanje, svaki upis kroz `security definer` funkciju koja prvo proverava `auth.uid()` i ulogu).

| Objekat | Kolone / značenje |
|---|---|
| `teams.hub_url text` | adresa huba tog tima (jedna po timu); član je dobija iz Clouda, ne kuca je |
| `hub_seats` | `id`, `team_id`, `provider in ('claude','codex')`, `label` („Claude — aca@…"), `email` (samo prikaz), `status in ('needs-sign-in','ready','disabled')`, `created_by`, `created_at`. **Prijava (token) nije u bazi** — živi na hubu (deo 2). |
| `hub_policies` | PK `(team_id, user_id)` → `team_members` (cascade: uklonjen član = obrisana politika); `server_access in ('none','seats')`; `seats uuid[]` (koje pristupne tačke); `models text[] null` (null = svi modeli tih seat-ova, inače spisak id-eva npr. `claude-sonnet-5-5`); `updated_by`, `updated_at`, `version bigint` (raste pri svakoj izmeni — klijent i hub po njoj znaju da li su zastareli). |
| `team_invites` + `server_access`, `seats`, `models` | početna politika koju `accept_invite` prepiše u `hub_policies` u istoj transakciji — kolega posle prihvatanja koda odmah ima tačno ono što je vlasnik odredio |
| `usage_events.source text` | `hub:<seat_id>` / `local-cli` / `key` — da potrošnja u Team tabu pokaže šta je išlo preko servera i preko kog seat-a |

RPC (sve `to authenticated`, anon odbijen u prvoj liniji):

| Funkcija | Ko | Šta |
|---|---|---|
| `set_team_hub(p_team, p_url)` | owner | upiše `hub_url` |
| `create_hub_seat(p_team, p_provider, p_label, p_email)` / `set_hub_seat_status` / `delete_hub_seat` | owner (admin samo čita) | pristupne tačke |
| `team_hub_seats(p_team)` | owner/admin | lista seat-ova sa statusom |
| `set_hub_policy(p_team, p_user, p_access, p_seats, p_models)` | **samo owner** (odluka D2, vlasnik 2026-10-20: „samo owner") = `role = 'owner'`; `admin` i `member` uvek dobijaju 42501, i kad zovu RPC direktno | upis politike, `version+1` |
| `team_hub_policies(p_team)` | owner/admin (admin **samo čita**) | sve politike tima za ekran članova |
| `my_hub_policy()` | svaki prijavljen član | **sopstvena** politika + `hub_url` + labele seat-ova; ovo je ono što hub poziva sa članovim JWT-om, pa RLS garantuje da niko ne može da pročita tuđu |
| `create_invite` (izmena) | owner/admin | početnu politiku sme da pošalje **samo owner**; admin-ova pozivnica sa politikom koja nije `none` → 42501 (inače bi admin pozivnicom zaobišao D2) |

RLS: `hub_policies` čita vlasnik reda ili owner/admin tima; `hub_seats` čitaju owner/admin, član vidi samo labele svojih seat-ova kroz `my_hub_policy`; nema write politika.

Test: `src/cloud.test.ts` + `src/team-share.live.test.ts` obrazac na lokalnom stacku (`cd cloud && supabase start`, portovi 556xx). Dokaz po objektima: anon → 401/42501; član A ne vidi politiku člana B; **admin poziva `set_hub_policy` direktno → 42501 i red nepromenjen**; admin pravi pozivnicu sa politikom → 42501; `accept_invite` sa politikom pravi red u `hub_policies` u istoj transakciji.

## 2. Hub (server) — ko sme, koji seat, koji model, opoziv

Fajlovi: `src/hub.ts` (autorizacija i izbor seat-a), **novo** `src/hub-auth.ts` (JWT → osoba, politika, keš), **novo** `src/hub-seats.ts` (direktorijumi prijava po seat-u), `src/hub-protocol.ts` (nova polja `seat`, `why` u događajima), `Dockerfile.hub` (volumen `/data/seats`), `scripts/hub-deploy.sh` (Caddy ispred porta 7790), testovi `src/hub.test.ts`, `src/hub-codex.test.ts`, **novo** `src/hub-auth.test.ts`.

1. **Ko si (identitet):** pored postojećeg tokena iz `hub.json` (ostaje samo za vlasnika i skripte) hub prihvata `Authorization: Bearer <Cloud access token>`. Proverava ga pozivom `GET <cloud>/auth/v1/user` sa javnim `anon` ključem (isti `DEFAULT_CLOUD` iz `src/cloud.ts`) — hub tako **ne drži nijednu tajnu** (ni JWT secret ni service-role ključ). Pozitivan odgovor keširan 60 s po hash-u tokena. `who` = Supabase user id.
2. **Šta smeš (ovlašćenje):** hub poziva `rpc/my_hub_policy` **sa članovim JWT-om**; dobija `server_access`, `seats`, `models`, `version`. Keš 20 s po korisniku. Odluka po run-u: `none` → 403 `server models are off for your account — ask the team owner, or sign in to your own accounts in Settings → Accounts`; `spec.cli` bez dozvoljenog seat-a → 403 sa imenom provajdera; `spec.model` van `models` → 403 sa imenom modela. (`readSpec` već proverava oblik; ovo je sloj iznad.)
3. **Koji seat:** svaki seat ima svoj direktorijum prijave na hubu: Claude `CLAUDE_CONFIG_DIR=/data/seats/<id>/claude`, Codex `CODEX_HOME=/data/seats/<id>/codex`; `startRun` dodaje taj env u `childEnvNow`. Ako član ima više seat-ova istog provajdera, hub bira najmanje opterećen (broj živih run-ova) — tako se limiti pretplate raspoređuju. **Mora da se izmeri prvo (F0):** da li Claude Code 2.1.288 i Codex 0.153.4 zaista čitaju prijavu iz tih promenljivih.
4. **Prijava seat-a:** owner-only ruta `POST /hub/seats/<id>/sign-in` (traži JWT ownera i proverava ulogu preko `my_teams`) pokreće `claude setup-token` odnosno `codex login --device-auth` u direktorijumu tog seat-a i vraća URL/kod koji se prikazuje u vlasnikovoj Senki; kad prijava uspe, hub javi i klijent upiše `status='ready'` kroz `set_hub_seat_status`. Vlasnik to radi jednom po mejlu, iz svoje Senke, bez `ssh`.
5. **Opoziv odmah:** `POST /hub/policy-changed {userId}` koji vlasnikova Senka pozove odmah posle `set_hub_policy` (hub proverava da je pozivalac owner tog tima; admin → 403) → hub izbaci keš, ponovo pročita politiku i, ako više ne dozvoljava, `end(run, 'revoked')` za svaki živi run tog korisnika. Bez tog signala (owner offline) isto se desi pri isteku keša od 20 s ili na sledećem pollu događaja. Supabase Realtime kao poboljšanje kasnije — nije uslov.
6. **Izlaganje:** kontejner ostaje na `127.0.0.1:7790`; ispred njega Caddy sa automatskim Let's Encrypt sertifikatom na `hub.<domen>` (odluka D3; Tailscale Funnel odbačen). Caddyfile i preduslovi: deo 2a. Postojeći `maxRunsPerPerson` (8) ostaje po korisniku. Hub i dalje nema shell, repoe ni sesije — proboj daje vreme pretplate, ne kod.

Dokaz F2: run sa JWT-om člana drugog tima → 403; član sa `none` → 403 sa tačnom porukom; model van spiska → 403 sa imenom; opoziv ubija živi run ≤ 2 s posle `policy-changed`; dva seat-a → dva run-a istog člana idu na različite seat-ove; nijedan env ključ ne stiže u CLI (postojeći `childEnv` test proširen).

## 2a. Izlaganje huba — `hub.<domen>` iza Caddy-ja (odluka D3)

Mali, zaseban korak: ne blokira F1–F4 (oni se dokazuju na lokalnom stacku i na `127.0.0.1:7790` preko ssh tunela). Fajlovi: **novo** `deploy/hub/Caddyfile`, `scripts/hub-deploy.sh` (kopira Caddyfile i radi `caddy reload`, samo kad je `HUB_DOMAIN` postavljen).

```caddyfile
# deploy/hub/Caddyfile -- {$HUB_DOMAIN} npr. hub.stvorio.com
{
	email {$HUB_ACME_EMAIL}
}

{$HUB_DOMAIN} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:7790 {
		flush_interval -1   # događaji run-a idu odmah, bez baferovanja
	}
	request_body {
		max_size 20MB
	}
	log {
		output file /var/log/caddy/senka-hub.log
	}
}
```

Caddy sam izdaje i obnavlja Let's Encrypt sertifikat za `{$HUB_DOMAIN}`; hub ostaje vezan samo na `127.0.0.1`, pa jedini put spolja vodi kroz TLS.

**Preduslovi (izmeriti pre prvog `caddy reload`, inače sertifikat ne može da se izda):**
1. DNS **A** zapis `hub.<domen>` → javna IPv4 adresa OVH servera (i AAAA ako server ima IPv6, inače AAAA ne sme da postoji). Provera: `dig +short hub.<domen>` vraća tu adresu.
2. Portovi **80 i 443** otvoreni ka serveru (OVH firewall + `ufw`): 80 za ACME HTTP-01 izazov, 443 za saobraćaj. Provera spolja: `curl -I http://hub.<domen>` stiže do Caddy-ja.
3. Na serveru već radi Gledao produkcija — **izmeriti ko drži 80/443** (`sudo ss -ltnp '( sport = :80 or sport = :443 )'`). Ako je to već Caddy, blok iznad se dodaje u postojeći Caddyfile (import), ne podiže se drugi Caddy; ako je nginx, ide `server` blok sa `proxy_pass` + certbot umesto Caddy-ja — ne dva servera na istom portu.
4. `HUB_DOMAIN` i `HUB_ACME_EMAIL` u env-u Caddy servisa na serveru (nisu tajne).

Ako DNS ili portovi nisu spremni: `hub-deploy.sh` preskače Caddy korak i kaže to glasno; hub i dalje radi na `127.0.0.1:7790`. Dokaz: `curl -sS https://hub.<domen>/health` → 200 sa važećim sertifikatom (`curl` bez `-k`), i `curl -sS http://<javna IP>:7790/health` → ne odgovara.

## 3. Tok za vlasnika/admina — iz sopstvene Senke

Fajlovi: `web/settings-ui.js` (Team tab: nova sekcija **Server (hub)** uz postojeće `Members`, `Invites`, `Usage`), `src/daemon.ts` (rute `/api/cloud/hub/*`, obrazac `/api/cloud/members/*` na `:9784-9818`), `src/cloud.ts` (metode `hubSeats()`, `createHubSeat()`, `setHubPolicy()`, `hubPolicies()`, `setTeamHub()`), `src/team-routes.ts` ili novo `src/hub-routes.ts` + `src/hub-routes.test.ts`.

| Korak | Šta vlasnik klikne | Šta se desi |
|---|---|---|
| Server | Team → Server → upiše `hub.<domen>` | `set_team_hub`; svaki član od sada zna gde je hub |
| Pristupna tačka | **Add seat** → Claude/Codex + naziv + mejl → **Sign in** | red u `hub_seats`; hub pokrene prijavu, Senka pokaže kod/link; vlasnik se u browseru prijavi tim mejlom; status → `ready` |
| Pozivanje | **New member code** dobija izbor: *bez serverskih modela* / *kao član X* / *izabrani seat-ovi + modeli* | `create_invite` sa politikom; kolega prihvati kod → `accept_invite` upiše politiku |
| Dodela / izmena | **po redu člana, isto kao Stvorio Tim tab** (`src/components/profile/TeamTab.tsx:1281-1322`: red člana → kvačice View/Edit/Create/MCP koje vidi samo owner). U Senki: svaki pozvan i prijavljen član ima u svom redu dugme **Edit access**; otvara kvačice **Server models** (glavni prekidač = `none` kad je isključen), po jedna kvačica za svaku pristupnu tačku (seat) i po jedna za svaki model tog provajdera (iz `KNOWN_PROVIDERS` tiers: `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-1`, `gpt-5.6-sol`, `gpt-6-astra`) → **Save**. Dugme i kvačice se crtaju samo **owner-u**; admin i član vide samo pročitano stanje („Server: Claude — aca@…, Sonnet, Opus"). | `set_hub_policy` + `POST /hub/policy-changed` → važi odmah |
| Opoziv | `None` i Save, ili postojeći **Remove** | politika `none` (član ostaje u timu, vidi tim, ne vidi serverske modele) ili brisanje člana (politika nestaje kaskadno) |
| Sopstvene tačke | vlasnik je član kao i svi — svom nalogu (ili više svojih naloga) dodeli 10 seat-ova kako hoće | isti ekran, isti RPC |

Uloge (odluka D2, vlasnikov konačan odgovor 2026-10-20: „samo owner" — zamenjuje raniju formulaciju „owner, tačnije admin"): pristup menja **samo owner**; admin ga samo čita, `member` vidi samo svoj. Pravilo važi na tri mesta, ne u ekranu: `set_hub_policy` i `create_invite` u bazi (`role = 'owner'`), ruta daemona `/api/cloud/hub/policies` (prosleđuje grešku iz baze, ne odlučuje sama) i hubova `POST /hub/policy-changed` (owner tog tima). Skriveno dugme je samo prikaz.

Skup pristupa je **jedan spisak na jednom mestu**: seat-ovi dolaze iz `hub_seats`, modeli iz `KNOWN_PROVIDERS` tiers (`src/providers.ts`); isti id-evi idu u `hub_policies.models`, u `set_hub_policy` proveru (nepoznat id → greška) i u hubovu proveru po run-u. Nove kategorije se ne izmišljaju.

Dokaz F4 (pored toka u browseru): **admin** i član pozovu `set_hub_policy` / `POST /api/cloud/hub/policies` mimo ekrana → 42501 / 403 i red u bazi nepromenjen (`version` isti); posle owner-ovog skidanja kvačice za `claude-opus-5-5` sledeći run tog člana sa Opusom dobija 403 od huba, a Sonnet i dalje radi.

## 4. Tok za člana — svaki računar, uključujući Mac

Fajlovi: `src/hub-protocol.ts` (`readHubTarget` dobija drugi izvor: `hub_url` iz Clouda + token = Cloud access token, osvežen kroz `Cloud.accessToken()`; `SENKA_HUB_URL/TOKEN` ostaju kao ručni izuzetak), `src/hub-client.ts` (Bearer = JWT; 401 → jedan refresh i ponovni pokušaj; 403 sa hubovom porukom → `ProviderFailure{kind:'auth'}` sa **tim** tekstom, bez prepravljanja), `src/cli-provider.ts` (`hubTarget()` postaje svestan politike: Claude/Codex idu na hub samo kad politika dozvoljava taj provajder, inače lokalni CLI ako postoji), `src/providers.ts` (`availability()` uzima politiku; model van spiska se ne nudi), `src/daemon.ts` (`buildProviders`, `/api/providers` dodaje `source: 'server' | 'this computer'`), `src/cloud.ts` (`hubAccess()`: keširana sopstvena politika, osvežena na 60 s, na `status()` i posle svakog 403 sa huba), `web/settings-ui.js` (`accountsSection`: oznaka izvora po redu, prekidač **Use server models**, dugme **Sign out of server**), novo `state/hub-local.json` (`{ useServer: boolean }`).

| Stanje člana | Šta vidi u Settings → Accounts | Gde ide potez |
|---|---|---|
| Prijavljen u Cloud, politika dozvoljava, **Use server models** uključen (podrazumevano) | red Claude/GPT nosi oznaku **server — via <tim>** i spisak dozvoljenih modela; lokalna prijava nije potrebna | hub (JWT, seat bira hub) |
| **Sign out of server** | oznaka nestaje; redovi traže lokalnu prijavu (`claude`, `codex login`) ili ključ; sve što je već bilo upisano na računaru i dalje je tu | lokalni CLI / ključ; hub se ne poziva |
| Politika `none` (owner ugasio) | red kaže **Server models: off for your account (set by <tim>)**; ako na računaru nema prijave ni ključa: **No model available — sign in to Claude or Codex here, or ask your team owner** | samo lokalno, ako postoji |
| Odjavljen iz Clouda (postojeći **Sign out** u Team tabu) | kao pre ovog plana: samo lokalno; `keys.enc.json`, prijave CLI-ja, profili i sesije netaknuti | lokalno |

Pravila: lokalna prijava je uvek moguća, nezavisno od servera — oba izvora mogu biti podešena; dok je **Use server models** uključen, provajder koji politika dozvoljava ide na server, a ostali (npr. Codex kad je dozvoljen samo Claude) idu lokalno ako su prijavljeni. Prekidač i lokalne prijave su po računaru (član sa dva računara bira na svakom). Nijedan lični ključ se ne šalje ni Cloudu ni hubu (postojeći `policy.ts` i `childEnv` testovi to i dalje čuvaju; dodaje se test da hub-run spec nikad ne nosi `keyEnv` vrednost).

## 5. Kako server razlikuje zahteve i šta se dešava kad admin ugasi pristup usred rada

- **Odluka „server ili lokalno" pada na računaru**, u `providers.ts availability()` + `cli-provider.ts`, po četvorci (provajder, model, politika, `useServer`). Lokalni zahtev nikad ne ide na hub; hub vidi samo zahteve sa JWT-om i za svaki proverava identitet, politiku, seat i model. Server zato ne mora da „razlikuje" — on ne prima lokalne zahteve, a svaki koji primi mora da prođe sve četiri provere.
- **Transkript i potrošnja:** svaki potez nosi `source` (`hub:<seat>` / `local-cli` / `key`) kroz `src/cost.ts` (`Priced`) do `usage_events.source`; Team → Usage pokazuje kolonu Server/Local i seat.
- **Opoziv usred poteza (odluka D1, vlasnik 2026-10-20: „prekine sa porukom"):** hub ubije run → računar dobije `exit` događaj sa `why: 'revoked'` → potez se **prekida** porukom *„Server access was revoked by the team owner. This turn was stopped."* **Nema nikakvog nastavka na lokalnim nalozima člana** — ni tihog, ni ponuđenog dugmeta: greška je `ProviderFailure{kind:'revoked'}` koju lanac rezervnih provajdera (fallback) **ne sme da pokuša sledećim provajderom**, pa je nastavak nemoguć u kodu, ne samo isključen. Član sledeći potez pokreće sam, i on ide lokalno samo ako je sam izabrao lokalni nalog. Katalog modela se osveži odmah (`hubAccess()` ponovo), a Settings pokaže novo stanje.
- **Bez polu-upisanog stanja:** delimičan tekst već primljen sa huba ostaje u transkriptu označen kao prekinut (kao kod postojećeg Stop-a), alati koji su već izvršeni ostaju zabeleženi, a hub posle `end(run)` oslobađa seat i brojač `maxRunsPerPerson` u istom koraku. Dokaz: test u kome hub usred streama pošalje `exit{why:'revoked'}` → potez završen porukom, **nijedan lokalni provajder nije pozvan** (spy na lokalnom CLI/ključ provajderu = 0 poziva), seat i brojač run-ova na hubu vraćeni na nulu.
- **Opoziv dok član ne radi:** sledeći potez dobija 403 sa porukom iz dela 2, nikad tihu „model nije dostupan" prazninu.

## 6. Redosled isporuke

| Faza | Šta se radi | Šta vlasnik dobija | Dokaz |
|---|---|---|---|
| **F0** (pola dana) | izmeriti `CLAUDE_CONFIG_DIR` / `CODEX_HOME` razdvajanje prijava na hubu (dve prijave, dva run-a); izabrati domen huba; kopirati ovaj plan u `senka/docs/PLAN-team-access.md` | odgovor da li „seat = direktorijum" radi ili treba kontejner po seat-u | dva run-a sa dve prijave vraćaju različite naloge (`claude auth status`) |
| **F1** | Cloud migracija + RPC + testovi (deo 1) | tabele i funkcije; ništa vidljivo još | lokalni stack, matrica anon / član A→B / admin / owner; migracija na prod `senka` tek na `ship it` |
| **F2** | hub: JWT, politika, seat direktorijumi, `policy-changed`, Caddy (deo 2) | hub dostupan sa interneta samo uz Cloud prijavu i politiku | 403 matrica, opoziv ≤ 2 s, raspodela po seat-ovima; `scripts/hub-deploy.sh` |
| **F3** | klijent — član (deo 4) | drugi računar sa članskim nalogom vidi serverske modele bez ručnog tokena; **Sign out of server** | živ test na drugom računaru: pre/posle `none`; sha256 `keys.enc.json` pre i posle odjave isti |
| **F4** | klijent — vlasnik (deo 3): seats, prijava seat-a iz Senke, politike, pozivnica sa politikom | ceo tok iz Settings → Team, bez `ssh` | ceo tok u browseru: poziv → prihvatanje → dodela → opoziv |
| **F5** | potrošnja po seat-u, `docs/TIM.md` + `docs/INSTALL.md` + `docs/INSTALL-MAC.md` dopuna, ukidanje ručnih `hub.json` tokena za ljude (ostaje owner/skripte) | pregled ko troši koji seat | Team → Usage kolone; stari tokeni odbijeni |

Svaka faza ide kroz Senka merge red → `ship it` (Senka `main` + GitHub + `hub-deploy` + Cloud migracija na prod `senka`, dokaz po objektima). F1–F2 mogu paralelno (dva worktree-a), F3 zavisi od F1, F4 od F1+F2.

## Rizici i šta ih drži

| Rizik | Zaštita |
|---|---|
| Uloge „zakucane" u klijentu → član zaobiđe | hub odlučuje po Cloud bazi (deo 2, tačke 1–2); klijentska politika je samo prikaz |
| Lični ključ procuri kroz server | hub prima samo JWT/prompt/alate; `childEnv` strip + prazan `passEnv`; test da spec ne nosi `keyEnv` |
| „Odjava sa servera" obriše lokalno | odjava je zastavica u `state/hub-local.json`; test: hash `keys.enc.json` pre/posle |
| Opoziv važi tek pri sledećoj prijavi | `policy-changed` push + keš 20 s + provera na svakom pollu |
| Hub javno dostupan = napadna površina | JWT obavezan, nema shell-a/repoa na hubu (već dizajn), Caddy TLS, `maxRunsPerPerson` |
| Jedna pretplata za 17 ljudi: limiti i uslovi korišćenja (Claude/ChatGPT pretplate su lične) | seat po osobi je i tehnički i ugovorno najčistije; hub raspoređuje po seat-ovima; odluka je vlasnikova (pitanje 1) |
| Cloud ne odgovara | hub odbija nove run-ove posle isteka keša (fail closed) i kaže zašto; živi run-ovi se ne ubijaju zbog toga |

## Pitanja za vlasnika

1. **Pristupna tačka = jedna pretplata (mejl) prijavljena na serveru** — 10 tvojih + 7 za kolege, svaka se prijavljuje jednom iz tvoje Senke? Ili pod „pristupna tačka" misliš na nešto drugo (npr. nalog u timu)?
2. ~~Opoziv usred poteza?~~ **D1, odgovoreno 2026-10-20:** potez se prekida sa porukom; bez ikakvog nastavka na članovim lokalnim nalozima (deo 5).
3. ~~Ko sme da menja politike?~~ **D2, odgovoreno 2026-10-20:** **samo owner**; admin samo čita; član vidi samo svoje. Zamenjuje raniji odgovor „owner, tačnije admin" (deo 1 i 3).
4. ~~Adresa huba?~~ **D3, odgovoreno 2026-10-20:** `hub.<domen>` iza Caddy-ja sa automatskim TLS sertifikatom (deo 2a). Otvoreno samo: koji tačno domen.
