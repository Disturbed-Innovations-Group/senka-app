# Senka za tim

Svako ima **svoju Senku na svom računaru**, sa svojim ključevima i pretplatama,
i vidi samo repoe koje ima kod sebe. Zajednički je samo **Senka Cloud**: nalozi,
tim, uloge i broj potrošenih tokena po članu.

Iz Senke u Cloud ide samo: ko, koji provajder i model, koliko tokena ulaz/izlaz,
cena ako je poznata, i kada. **Nikad** prompt, kod, fajl ni naslov sesije — osim
ako **sam izričito podeliš sesiju**: tada se redigovan transkript ograničene
veličine čuva za imenovanog kolegu dok ne istekne (7 dana) ili ga ne opozoveš.

## Timske veštine i podeljene sesije

- **Timske veštine** (Settings → Team → *Team skills*): owner ili admin objavi
  jednu svoju veštinu — **samo `SKILL.md`**, ostali fajlovi iz foldera ne idu
  (Senka to i kaže). Svaki član je dobija kao veštinu najnižeg prioriteta: ako
  ima svoju (korisničku, plugin ili repo) istog imena, njegova važi. Sinhronizuje
  se pri startu, na svakih 15 minuta, na **Sync now** i kad otvoriš Team tab;
  kopije su u `state/team-skills/<tim>/` i tu se ne piše ručno.
- **Podeljena sesija** (dugme **share…** u traci grane): izabereš kolegu, napišeš
  belešku, **Preview** pokaže tačno šta ide (broj zapisa, veličina, koliko tajni
  je zamenjeno) — tek tada se uključi **Upload**. Pre slanja Senka briše naslov,
  foldere i putanje (ostaje samo ime fajla), ključeve, i seče izlaz alata na
  2 KB. Preko 8 MB se odbija („rewind or share a shorter session“) — ništa se ne
  skraćuje potajno. Vide je samo pošiljalac i primalac, i samo dok su oboje u
  timu; owner i admini ne. Primalac je otvara read-only (**View**) ili sa
  **Continue** — nova lokalna sesija u praznom folderu, bez prenetih odobrenja i
  bez pomeranja u bilo koji repo.

## Senka na telefonu

Svaki član otvara **svoju** Senku na telefonu preko adrese tima (Settings →
**Phone**), bez Tailscale-a. Ceo put i šta je čime zaštićeno: `docs/TELEFON.md`.

## Uloge

| Uloga | Šta sme |
|---|---|
| **Owner** | sve; ne može biti uklonjen ni da ode; jedini pravi admine, menja uloge, predaje tim (**Make owner**) i briše tim (**Delete team**, ukucaj ime) |
| **Admin** | poziva i uklanja članove (ne admine), vidi potrošnju celog tima; vidi i opoziva samo *member* pozivnice — admin pozivnice su ownerove |
| **Član** | puna Senka, vidi samo svoju potrošnju i samo svoj mejl; može da ode (**Leave team**) |

U listi članova piše *unverified email* za nalog čiji mejl nije potvrđen — dok je
„Confirm email“ isključen, adresa je ono što je osoba ukucala.

Pravila su u bazi (`cloud/supabase/migrations/`), ne u Senki: RLS na svakoj
tabeli, nijedan direktan upis, sve izmene kroz funkcije koje proveravaju ulogu.

## Brojke su samoprijavljene

Svaka Senka prijavljuje tokene poteza koje je sama izmerila. To je dobro za
pregled ko koliko troši; to nije račun. Alati na pretplati (Claude Code, Codex,
Gemini CLI) broje tokene po $0 — pretplata se ne plaća po tokenu.

Ako Senka nije prijavljena ili nije u timu, ne šalje ništa i radi kao pre.
Ako nema interneta, potezi čekaju u `state/cloud-outbox.json` i šalju se kasnije;
svaki potez ima svoj id, pa se ponovljeno slanje ne broji dvaput.

---

## Za ownera: jednom

1. **Supabase projekat** `senka` (zaseban, ne Stvorio-v) — napravljen 2026-09-29.
2. **Migracije** — prve dve puštene 2026-09-29/30. **`20261004120000_team_knowledge_share.sql`
   (timske veštine i podeljene sesije) owner mora da pusti jednom**; dok nije
   puštena, Team tab piše „Team skills and session sharing need a Senka Cloud
   update“, a sve ostalo radi kao pre. Ista komanda (lozinka po referenci;
   direktna adresa baze je samo IPv6, pa ide preko poolera):
   `supabase db push --db-url "postgresql://postgres.vxzhwyhxwmxewdtzugkp:<lozinka>@aws-1-eu-west-3.pooler.supabase.com:5432/postgres"`
   **`20261129120000_team_only.sql` (server samo za tim)**: posle nje nalog koji
   nije ni u jednom timu ne može da osnuje tim niti da koristi red poslova i
   rasporede; ulaz je samo pozivnica. Pre puštanja proveri da si u Team tabu
   **owner** svog tima (nalog bez tima bi izgubio i sopstveni red poslova).
   Prekidač je `public.server_gate.team_only` (migracija ga postavlja na `true`).
   Lokalni test stack ga otvara u `cloud/supabase/seed.sql`; stack koji se
   osvežava sa `supabase migration up` umesto `db reset` traži jednom:
   `update public.server_gate set team_only = false;`. Dokaz na pravoj bazi:
   `cloud/supabase/tests/team_only.test.sql`.
   **`20261201120000_hub_gemini.sql` (Gemini na serveru tima)**: dodaje dva
   Gemini modela na spisak servera, da owner može da čekira Gemini po članu.
   Član čija polisa ima „svi modeli“ dobija Gemini i bez nje; član sa
   izabranim modelima tek posle nje i čekiranog Gemini-ja.
   **`20261207120000_chat_share_links.sql` (javni link do razgovora, online
   kopija za članove tima)**: spisak linkova vidi samo onaj ko ga je napravio i
   owner/admin; istekao link sklanja baza sama na 5 min (`pg_cron` + `pg_net`).
   Puštanje, tim redom:
   1. *Tajne* (vrednosti nikad u repo ni u sesiju). U svom terminalu napravi
      jedan nasumičan ključ (npr. `openssl rand -hex 32`); isti ključ ide na
      dva mesta:
      - funkcija: `supabase secrets set PAGES_CRON_KEY=<ključ> --project-ref vxzhwyhxwmxewdtzugkp`
      - baza (Dashboard → SQL editor):
        `select vault.create_secret('<ključ>', 'pages_cron_key');`
        `select vault.create_secret('https://vxzhwyhxwmxewdtzugkp.supabase.co/functions/v1/pages-gateway', 'pages_gateway_url');`
      Postojeće tajne funkcije (`NETLIFY_PAGES_TOKEN`, `NETLIFY_PAGES_SITE_ID`,
      `PAGES_PUBLIC_URL`) ostaju; `supabase secrets list` pokazuje samo imena.
      Bez ovih tajni sve radi, ali istekao link silazi tek kad sledeća Senka iz
      tima pozove gateway.
   2. *Migracija*: ista `supabase db push` komanda kao gore. Stara funkcija
      radi i posle nje (nove funkcije baze ne poziva), pa redosled 2 → 3 nema
      prekid.
   3. *Funkcija*: iz `cloud/`:
      `supabase functions deploy pages-gateway --no-verify-jwt --project-ref vxzhwyhxwmxewdtzugkp`
   4. *Dokaz*: `psql "<adresa baze>" -v ON_ERROR_STOP=1 -f cloud/supabase/tests/chat_share_links.test.sql`
      (sve u transakciji koja se vraća; mora da ispiše „all assertions
      passed“), `select jobname, schedule from cron.job where jobname = 'senka-pages-expiry';`
      vraća jedan red, a `POST .../pages-gateway/expire` bez ključa vraća 401.

   *Povratak*: prvo funkciju vrati na prethodnu verziju (deploy iz checkout-a
   `main`-a pre ovog rada), pa
   `psql "<adresa baze>" -v ON_ERROR_STOP=1 -f cloud/supabase/rollback/20261207120000_chat_share_links.down.sql`.
   On **briše linkove razgovora koji su još online** (samo njih; bez kolone
   `kind` postali bi obične stranice vidljive celom timu) — pusti ga samo
   izričito. Zatim `supabase secrets unset PAGES_CRON_KEY` i
   `delete from vault.secrets where name in ('pages_cron_key', 'pages_gateway_url');`.
   **`20261222120000_team_rules_knowledge.sql` (pravila i znanje za tim,
   zapis po zapis)**: strana Tim / Kreator tek posle nje daje timu jedno
   pravilo, nalaz, odluku ili incident; daje i vraća samo owner tima, admini
   zadržavaju objavu veština. Dok nije puštena, strana to kaže, a veštine rade
   kao pre. Ista `supabase db push` komanda kao gore; dokaz:
   `psql "<adresa baze>" -v ON_ERROR_STOP=1 -f cloud/supabase/tests/team_rules_knowledge.test.sql`.
   Kolege zapise dobijaju tek kad njihova Senka ima verziju sa ovim delom (ship it).
   **Gemini prijava na serveru, jednom** (posle deploya nove slike servera):
   `ssh -t ovh-heavy sudo docker exec -it -e HOME=/home/node/agy-home senka-hub agy`
   pa prijava Google AI Pro nalogom. Član tada koristi Gemini bez ikakve
   prijave na svom računaru; ključ i prijava ostaju samo na serveru.
3. **Auth podešavanja** (Dashboard → Authentication):
   - *Sign In / Providers → Email → Confirm email*: **isključiti**. Ugrađeni
     Supabase mejl šalje samo članovima Supabase organizacije, pa kolega ne bi
     dobio mejl za potvrdu i ne bi mogao da se prijavi. Pristup timu ionako čuva
     pozivni kod, ne potvrda mejla.
   - Lozinku ovde imaju samo nalozi cloud radnika (pravi ih `cloud-setup.ts`).
     Ljudi ulaze isključivo Stvorio nalogom (od 2026-12-28), pa reset lozinke
     u Senki više ne postoji.
4. **URL i publishable key** su u `DEFAULT_CLOUD` u `src/cloud.ts` (projekat `senka`, `vxzhwyhxwmxewdtzugkp`, eu-west-3). Oba su
   javna po dizajnu (ključ sme u browser); tako kolegina Senka ne traži nikakvo
   podešavanje.
5. U svojoj Senki: Settings → **Team** → **Connect Stvorio** (tvoj Stvorio mejl, pa kod iz tog mejla) → Create team.
6. **New member code** → pošalji kod kolegi. Kod radi jednom i važi 7 dana.

## Za kolegu

Dupli klik na **`Senka-Setup.cmd`** koji ti owner pošalje — instalira sve
odjednom. Ceo tok, šta se instalira i šta ostaje tebi: [INSTALL.md](INSTALL.md).

GitHub nalog ti ne treba: Senka se preuzima iz javnog repozitorijuma `Disturbed-Innovations-Group/senka-app`.

Pa, jednom:

1. U novom terminalu: `claude` (prijava na Claude nalog) i `codex login` (ChatGPT nalog).
2. U Senki, Settings → **Accounts**: tvoji ključevi, ako ih imaš.
3. Settings → **Team** → **Connect Stvorio**: tvoj Stvorio mejl, pa kod iz tog
   mejla. Ako je taj mejl u timu, odmah si u njemu; inače **Join** sa pozivnim kodom.

U Senku se ulazi samo Stvorio nalogom (od 2026-12-28): lozinke, Senkinog koda na
mejl i passkey-a više nema. Isto dugme stoji i gore u desnom panelu.

## Lokalni test

```
cd cloud && supabase start        # portovi 556xx, da se ne sudare sa drugim projektima
SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621 SENKA_CLOUD_TEST_KEY=<anon key> \
SENKA_CLOUD_TEST_MAIL=http://127.0.0.1:55624 \
  node --test --experimental-strip-types src/cloud.test.ts src/cloud-daemon.test.ts src/team-share.live.test.ts
```

Bez tih promenljivih živi testovi se **preskaču i to kažu** — nikad ne prolaze naslepo.
