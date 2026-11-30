# Plan: Copilot sesije — jedan spisak za Stvorio i Senku

Datum: 2026-11-08 · Status: PLAN (kod nije menjan) · Repo: Senka (ovaj) + Stvorio (`~/Documents/GitHub/stvorio-development`)

**Cilj:** Stvorio Copilot sesije i Senkin levi rail pokazuju JEDAN isti spisak — sa tabovima
Active / History / Shared, dugmetom „+" u rail-u (izbor generatora, eventa i foldera),
preimenovanjem u oba smera i vraćanjem sesije iz istorije — tako da se u svakom trenutku vidi
na čemu se radi, koja je vrsta Copilota (generatora) i u kom je eventu i folderu.

---

## 1. Izmereno stanje (2026-11-08, iz koda, ne po sećanju)

### 1.1 Senka — grana `development` (cdf3684). NIJE u `main` → live Senka ovo još ne pokazuje

| Šta | Gde | Kako radi danas |
|---|---|---|
| Sekcija „Stvorio Copilot" u rail-u | `web/app.js` 1494–1521 (šablon), 4935–5010 (crtanje), `groupCopilotSessions` 4869 | Lokalne Senka sesije označene `copilot: true`, grupisane Event › Folder, bedž generatora (Image/Video/3D/Storyboard/Audio) ili „Shared". Nema tabova, nema „+" u zaglavlju sekcije (jedini „+" je za obične sesije, 1385). |
| Odakle `copilot: true` i mesto | `src/daemon.ts` 12257–12261; `copilot-bridge-places.json` 9151–9190 | Sesija je Copilot ako joj je radni folder `state/copilot-work/...`; mesto (event, folder, generator, threadId) upisuje se JEDNOM, pri prvom turnu, i više se ne menja. |
| Jedna Senka sesija = jedna Stvorio sesija | `src/copilot-bridge.ts` `planCopilotSession` 380–396, `copilotSessionKey` 423; mapa `copilot-bridge-sessions.json` (daemon 9146) | Ključ je `threadId` (Stvorio `generator_chat_threads.id`). Stare folder-sesije (pre 2026-11-08) nose `shared: true`. |
| Ime sesije | `copilotSessionTitle` 440–448 | `threadTitle` iz claim-a koristi se SAMO kad se sesija pravi. U `daemon.ts` reč `threadTitle` ne postoji → kasnija promena imena na sajtu ne stiže u Senku. |
| Rename Senka → Stvorio | `src/daemon.ts` 13422–13453 (ruta `POST /api/session/:id/rename`) → bridge `{action:'rename', threadId, title}` | Samo olovčica u rail-u i samo vlasnik. Rename koji uradi radnik alatom `rename_session` (daemon 5018–5046) NE ide na sajt (jedini `post({ action: 'rename'` je na 13451). |
| Mirror Senka → Stvorio | `mirrorToApp` 9079 → Stvorio MCP `sync_copilot_session` | Samo za NE-Copilot sesije (one koje su renderovale kroz MCP). Okida se na rezultat sa `jobId/assetId` (3520) i na kraju turna (5320). |
| Daemon zove Stvorio MCP alate sam | `this.mcp` / `reg.call(tool.name, args)` (9084–9099) | Obrazac postoji — nova lista sesija može istim putem ili kroz bridge `post`. |
| Testovi | `src/rail-copilot.test.ts` (259 linija, 10 testova), `src/copilot-bridge.test.ts`, `src/copilot-session.test.ts` | Pokrivaju grupisanje, bedževe, planiranje sesije. |
| Live state (`~/senka/state`) | `copilot-bridge-sessions.json`: 88 unosa (34 `folder:`, 52 `thread:`); `copilot-bridge-places.json` NE POSTOJI | Dokaz da live Senka radi po staroj šemi (broj 61 u zaglavlju je stari spisak). |

### 1.2 Stvorio — grana `development`. `d9cae002` (sesija po folderu+generatoru) JESTE u `main`; `da03c3ef` (imenovane sesije, deljenje, rename sa sajta) NIJE

| Šta | Gde | Kako radi danas |
|---|---|---|
| Tabela sesija | `generator_chat_threads` (`user_id`, `project_id` = folder, `generator`, `title`, `archived_at`, `last_message_at`, `senka_session_id`, `handoff`) | Jedna AKTIVNA po (korisnik, folder, generator); `archived_at` = istorija. Migracije `20261026160000`, `20261108120000`, `20261108160000`. |
| Deljenje | `copilot_session_shares` (`thread_id`, `user_id`, `shared_by`), RPC `copilot_share_session` | Primalac čita i piše poruke, ne preimenuje i ne deli dalje. |
| Nova / vraćena sesija | RPC `copilot_open_session(p_user_id, p_project_id, p_generator, p_new, p_session_id, p_expected_session_id)` (`20261108160000` 97–170) | `p_new` arhivira aktivnu (ako ima poruka) i otvara novu nazvanu po folderu; `p_session_id` vraća staru u aktivne. `service_role` sme da je zove za bilo kog korisnika → bridge može. |
| Meni na sajtu | `src/components/generator-chat/CopilotSessionMenu.tsx`; redosled `src/lib/copilot-sessions.ts` `orderCopilotSessions` | New session · Rename · Share · aktivna / ranije (= History) / „Shared with you" / drugi generatori foldera. Oznaka „Senka ·" kad postoji `senka_session_id`. |
| Podaci i praćenje | `src/hooks/data/copilotSessions.ts` (list, open, listShared, rename, share), `src/hooks/useGeneratorChat.ts` 418–500 | Bootstrap aktivne; `setInterval` svakih par sekundi PRATI aktivnu sesiju (ako se promeni, panel pređe na nju) i učitava Senkine mirrored poruke. Nema realtime kanala. |
| Bridge za Senku | `supabase/functions/copilot-agent-bridge/index.ts` | Akcije: `heartbeat`, `claim` (vraća `threadId`, `threadTitle`, `generator`, `place{eventId,eventTitle,folderId,folderTitle}`, `actorUserId`), `report`, `rename` (samo svoje, 314–327), `event`, `complete`, `fail`. NEMA: lista sesija, otvaranje nove, vraćanje iz istorije, lista eventa/foldera. |
| MCP alati | `supabase/functions/_shared/mcp-protocol.ts` 889–978, `_shared/mcp-copilot-sessions.ts` | `list_copilot_sessions` (vraća `session_id`, `generator`, `title`, `owner{mine}`, `access: mine/shared/team`, `shared_by`, `folder`, `event`, `archived`, `senka_session_id`, `open_path`; **generator samo image/video**), `get_copilot_session`, `create_stvorio_prompt`, `sync_copilot_session`, `list_projects` (folderi). NEMA: open/new, restore, rename, lista eventa. |
| Admin vidi tuđe | `mcp-copilot-sessions.ts` `sessionScope` 101–135, `access: "team"` | Samo kroz MCP listu (read-only); meni na sajtu to ne pokazuje (RLS: svoje + podeljeno). |

### 1.3 Šta nedostaje — lista rupa

1. **Rail vidi samo sesije koje su već imale Senkin turn.** Sesija napravljena na sajtu (ili koju je odgovorio ugrađeni Copilot) ne postoji u Senki; Senka ne zna `archived_at` → ne može Active/History.
2. **Nema „+" u Copilot zaglavlju rail-a** ni izbora generatora / eventa / foldera.
3. **Rename sa sajta → Senka** stiže samo kad se sesija pravi; kasnije promene se gube. Rename radnika (`rename_session`) ne ide na sajt.
4. **Vraćanje iz istorije** nije moguće iz Senke (RPC postoji, bridge/MCP akcije nema).
5. **Dva značenja „Shared".** U rail-u = stara zajednička folder-sesija; na sajtu = podeljeno sa mnom. Admin-pogled (`access: team`, samo čitanje) se u rail-u uopšte ne razlikuje od deljenog.
6. **Stvorio MCP/bridge nemaju** open/new, restore, listu eventa sa folderima; generatori audio/3D/storyboard nisu u MCP listi sesija (baza ih dozvoljava).
7. **Live je iza development-a** u oba repoa (tačka 1.1 i 1.2) — deo onoga što „fali" uživo je samo nešipovano.

---

## 2. Zajednički model sesije — izvor istine

**Izvor istine za SPISAK i metapodatke je Stvorio baza** (`generator_chat_threads` + `copilot_session_shares`).
Senkina lokalna sesija je transkript Senkinog rada vezan za jednu Stvorio sesiju (`threadId` ↔ `sessionId`,
mapa `copilot-bridge-sessions.json` + kolona `senka_session_id`). Senka ne drži svoj paralelan spisak imena.

```
CopilotSession {
  id              -- Stvorio thread id (generator_chat_threads.id)
  title           -- generator_chat_threads.title (jedino mesto gde ime živi)
  generator       -- image | video | audio | model (3D) | storyboard
  status          -- active | history   (archived_at IS NULL / NOT NULL)
  owner           -- { user_id, name, mine }
  access          -- mine | shared (podeljeno sa mnom, smem da pišem) | team (admin pogled, samo čitanje)
  shared_by       -- ko je podelio (uz access = shared)
  folder          -- { id, title }   (project_id → unified_projects)
  event           -- { id, title }   (unified_projects.event_id → events)
  senka_session_id-- Senkina sesija vezana za nju, ili null
  updated_at, open_path, pending_prompt
}
```

Pravila: ime se menja na jednom mestu i raznosi u oba smera (Senka šalje `rename` kroz bridge; prima ga kroz
`claim.threadTitle` na SVAKOM turnu i kroz listu). `shared` i `team` se nikad ne mešaju u istu grupu bez oznake.
Stari rail-bedž „Shared" (folder-sesija pre 2026-11-08) se preimenuje u „Folder (staro)" da ne liči na deljenje.

---

## 3. Faze

### Faza 0 — ship-ovati ono što već postoji (preduslov, oba repoa)
- **Šta:** Senka `main` ← development (2bf3bf8 jedna sesija po thread-u, c1e6098 grupisanje u rail-u, fef4421 ime sa sajta + rename ka sajtu). Stvorio `main` ← `da03c3ef` (migracija `20261108160000_copilot_session_shares.sql`, edge `copilot-agent-bridge` rename akcija, `mcp-server`).
- **Zašto prvo:** bez toga vlasnik uživo gleda staru šemu (61 sesija, bez mesta) i ne može da proceni nijednu sledeću fazu.
- **Šta vlasnik dobija:** rail grupisan Event › Folder sa bedžem generatora; ime sa sajta u Senki (pri pravljenju); rename iz rail-a stiže na sajt; na sajtu Rename/Share u meniju.
- **Granica:** traži vlasnikovo `ship it` u oba repoa; Stvorio deo pušta migraciju + 2 edge funkcije na PROD.

### Faza 1 — Stvorio: bridge akcije za sesije (strana sajta)
- **Fajlovi:** `supabase/functions/copilot-agent-bridge/index.ts`, `supabase/functions/_shared/mcp-copilot-sessions.ts` (+ `.test.ts`), `supabase/functions/_shared/mcp-protocol.ts`.
- **Nove bridge akcije** (autentikacija isti ključ kao `claim`, korisnik = vlasnik ključa):
  - `sessions` → lista po modelu iz tačke 2 (ponovo koristi `listCopilotSessions`, svi generatori, `scope: team`), uz `senka_session_id`.
  - `open { generator, projectId, title? }` → `copilot_open_session(p_new=true)`, zatim upis `senka_session_id` i `title`; vraća `{ threadId, title, folder, event }`.
  - `restore { threadId }` → `copilot_open_session(p_session_id)`; vraća aktivnu.
  - `places` → eventi sa folderima korisnika (`events` + `unified_projects`), za izbor u „+".
- **MCP:** `list_copilot_sessions.generator` enum proširiti na svih pet (`SESSION_GENERATORS`, `sessionOpenPath` za audio/model kao u `src/lib/copilot-sessions.ts`).
- **Nema nove migracije:** RPC i kolone već postoje.
- **Dokaz:** deno testovi u `_shared`; živi DEV poziv svake akcije (`scripts/probe-*.dev.mjs` obrazac) i čitanje reda nazad iz `generator_chat_threads`.

### Faza 2 — Senka daemon: Stvorio lista kao izvor rail-a, ime u oba smera
- **Fajlovi:** `src/daemon.ts` (sessions payload 12240–12265, `copilotTurn` 9255–9300, rename ruta 13422–13453, radnikov `renameSession` 5018–5046), `src/copilot-bridge.ts` (tipovi za `sessions/open/restore/places`), nov mali modul `src/copilot-sessions.ts` (keš + spajanje), testovi `src/copilot-session.test.ts`, `src/copilot-bridge.test.ts`.
- **Šta:**
  1. Daemon povlači bridge `sessions` dok je neki klijent povezan (na ~30 s i odmah posle `open/restore/rename`), kešira i spaja sa lokalnom mapom `threadId → sessionId`. U `/api/status`/sessions payload ulazi `copilotSessions: CopilotSession[]`; lokalne `copilot: true` sesije ostaju kao rezerva kad sajt ne odgovara (i to se kaže u rail-u, ne ćuti).
  2. `claim.threadTitle` na SVAKOM turnu: ako se razlikuje od imena sesije → `rename` zapis (isti put kao ruta), ne samo pri pravljenju.
  3. Radnikov `rename_session` (5018) šalje `rename` na sajt isto kao olovčica.
  4. Nove rute: `POST /api/copilot/session` (`generator, projectId, title`) → bridge `open` → lokalna Senka sesija u `state/copilot-work/<event>/<folder>` + upis u mapu i mesta; `POST /api/copilot/session/:threadId/restore` → bridge `restore`. Obe samo za vlasnika (kao rename).
  5. `copilot-bridge-places.json` više nije jedini izvor mesta — mesto dolazi iz liste; fajl ostaje za rezervu.
- **Dokaz:** testovi spajanja (sesija sa sajta bez Senkine, Senkina bez sajta, ista u obe), test da rename sa sajta menja ime pri drugom turnu, test da `open` upisuje mapu i mesto.

### Faza 3 — Senka rail: tabovi, „+", vraćanje iz istorije
- **Fajlovi:** `web/app.js` (šablon 1494–1521, `renderSessions` 4935–5010, `groupCopilotSessions` 4869, `drawRow` bedž 5198), `web/app.css` (`fo-rail-copilot*`), `src/rail-copilot.test.ts`.
- **Šta vlasnik vidi:**
  - U zaglavlju sekcije: **Active · History · Shared** (brojači po tabu) i **„+"**.
  - **Active:** samo `status: active` i `access: mine`, grupisano Event › Folder, bedž generatora, tačka „Senka" kad postoji vezana sesija. Klik otvara vezanu Senka sesiju; sesija bez vezane (samo na sajtu) otvara se kao nova Senka sesija vezana za taj thread (mapa + mesto), pa prva poruka ide u nju i mirror-uje se na sajt.
  - **History:** `status: history`, isto grupisanje, dugme **„Vrati u aktivne"** → `restore` (sajt je prati kroz svoj poll, panel pređe na nju).
  - **Shared:** dve jasno označene grupe — **„Podeljeno sa mnom"** (`access: shared`, može da se piše) i **„Tim — admin pogled, samo čitanje"** (`access: team`). Nikad u istoj listi bez oznake.
  - **„+":** mali obrazac u sekciji — generator (po odluci iz pitanja 2) → event → folder (iz `places`) → ime (podrazumevano ime foldera, kao na sajtu) → „Napravi". Nova sesija je odmah aktivna na sajtu (sajt je preuzme kroz svoj poll ~ par sekundi) i otvara se u Senki.
  - Olovčica radi kao danas (rename ide na sajt); bedž starih folder-sesija postaje „Folder (staro)".
- **Dokaz:** rail testovi (tabovi, brojači, dve grupe u Shared, „+" šalje pravi zahtev, restore prebacuje red iz History u Active), ručna provera: napravi iz Senke → vidi se u Stvorio meniju; preimenuj na sajtu → ime u rail-u na sledećem osvežavanju.

### Faza 4 — Stvorio sajt: prati promene iz Senke
- **Fajlovi:** `src/hooks/useGeneratorChat.ts` (poll 465–500), `src/components/generator-chat/CopilotSessionMenu.tsx`.
- **Šta:** poll koji već prati aktivnu sesiju čita i `title` (rename iz Senke vidi se bez ponovnog otvaranja menija); meni na otvaranju već učitava listu — bez izmene. Oznaka „Senka ·" ostaje.
- **Dokaz:** `GeneratorChatPanel.newSession.test.tsx` obrazac + ručna provera u dva prozora.

### Faza 5 — ship i živi dokaz
- Senka: `ship it` → live Senka na novom `main`. Stvorio: `ship it` → edge `copilot-agent-bridge` + `mcp-server` na PROD (bez nove migracije u fazi 1–4).
- Živi dokaz: iz Senke napravljena sesija vidi se na stvorio.com u meniju; rename u oba smera; vraćanje iz istorije; Shared tab sa dve grupe.

---

## 4. Granica Senka / Stvorio — ko šta radi

| Strana | Radi | Ne radi |
|---|---|---|
| **Stvorio** | drži sesije, imena, arhivu, deljenje; bridge `sessions/open/restore/places/rename`; MCP generatori svih pet | ne zna za Senkine lokalne sesije osim `senka_session_id` |
| **Senka** | čita listu, crta tabove, pravi/vraća/preimenuje kroz bridge, drži transkript rada po thread-u | ne drži svoj spisak imena; ne arhivira sama (istorija nastaje samo kad se otvori nova u istom folderu+generatoru, kao na sajtu) |

## 5. Redosled i procena

0 (ship postojećeg, čeka `ship it`) → 1 (Stvorio bridge, ~1 dan) → 2 (Senka daemon, ~1 dan) → 3 (rail, ~1 dan) → 4 (sajt, pola dana) → 5 (ship).
Faze 1 i 2 mogu paralelno (ugovor akcija je u tački 3/Faza 1); faza 3 tek posle 2.

## 6. Odluke vlasnika (2026-11-08)

1. Izvor istine: Stvorio baza za spisak i imena; Senka drži samo transkript, bez sopstvenog keša imena koji bi se razišao.
2. „+" nudi svih pet generatora, uključujući Storyboard (Storyboard traži izbor storyboard-a u folderu, pa „+" za njega pita i storyboard).
3. Shared i Team su DVA odvojena taba: Shared = podeljeno sa mnom (pišem), Team = admin pogled na tuđe, samo čitanje.
4. History nastaje samo kad se napravi nova sesija u istom folderu+generatoru (semantika Clear all); nema arhiviranja po vremenu ni po otvaranju.
5. Faza 0 prvo: ship postojećeg u oba repoa, odvojeno od commitova nove faze.

## 7. Ugovor Stvorio ↔ Senka (pre UI rada)

| Akcija (bridge) | Ulaz | Izlaz | Ko piše |
|---|---|---|---|
| `sessions` | — | `CopilotSession[]` (tačka 2), svih pet generatora, `access` mine/shared/team | Stvorio čita, Senka samo prikazuje |
| `open` | `generator, projectId, storyboardId?, title?, senkaSessionId` | `{ threadId, title, generator, folder, event }`; prethodna aktivna u istom paru → History | Stvorio (RPC `copilot_open_session p_new`) |
| `restore` | `threadId` | aktivna sesija | Stvorio (RPC `p_session_id`) |
| `places` | — | eventi → folderi (→ storyboard-i) | Stvorio čita |
| `rename` | `threadId, title` | `{ ok, title }` | Stvorio (`title`), Senka samo prosleđuje |

Test ugovora: nova sesija u istom folder+generator paru šalje prethodnu u History, a sesija drugog para ostaje netaknuta.

## 8. Prvobitna pitanja (odgovorena, vidi 6)

1. **Izvor istine:** Stvorio baza za spisak i imena, Senka samo transkript (preporuka) — ili Senkina lokalna lista proširena podacima sa sajta?
2. **Generatori u „+":** samo Image i Video (koliko MCP danas zna) · Image, Video, Audio i 3D (preporuka; Storyboard traži storyboard id, ne folder) · svih pet?
3. **Shared tab:** jedan tab sa dve označene grupe „Podeljeno sa mnom" / „Tim — admin, samo čitanje" (preporuka) — ili dva odvojena taba?
4. **Istorija iz Senke:** sesija ide u History samo kad se napravi nova u istom folderu+generatoru (kao Clear all na sajtu; preporuka, bez nove akcije) — ili treba i dugme „Zatvori" koje arhivira bez nove (sajt onda pri sledećem otvaranju pravi praznu „New session")?
5. **Faza 0:** prvo ship-ovati postojeće u oba repoa pa graditi dalje (preporuka) — ili sve zajedno na kraju?
