# Postavljanje na Windows-u

Od praznog računara do Senke koja radi sama, preživljava restart i otvara se
sa telefona.

Pisano 2026-09-20 sa ove mašine. Svaki broj i svaka putanja su izmereni, ne
prepisani iz sećanja.

---

## Šta ti treba pre početka

| Stvar | Zašto | Provera |
|---|---|---|
| **Node 24 ili noviji** | Senka vrti TypeScript direktno, bez build koraka | `node --version` |
| **Git** | Klon, i `bash` koji Senka koristi za shell alat | `git --version` |
| **stvorio-development repo** | Tu živi `secrets.ps1`, koji dodaje ključeve | `ls ~/Documents/GitHub/stvorio-development/scripts/secrets.ps1` |
| **Tailscale** *(samo za telefon)* | Adresa i sertifikat | `tailscale status` |

Node mora biti **24+**. Starije verzije ne znaju
`--experimental-strip-types`, pa demon ne krene, a greška govori o sintaksi
umesto o verziji.

---

## 1. Klon i zavisnosti

```powershell
cd $env:USERPROFILE
git clone https://github.com/Disturbed-Innovations-Group/senka-app.git senka
cd senka
npm install
```

`npm install` povlači samo TypeScript i tipove za Node. Nema framework-a, nema
bundlera.

## 2. Provera da uopšte radi

```powershell
npm run typecheck
npm test
```

Oba moraju biti zelena pre nego što ideš dalje. Na ovoj mašini: **536 testova,
sve prolazi**, oko 70 sekundi.

Ako testovi padnu ovde, ne nastavljaj — nešto u okruženju nije kako treba, i
lakše je to rešiti sad nego kroz tri sloja.

## 3. Ključevi

Senka **nikad ne čita vrednost ključa**. Prosleđuju se po referenci kroz
`secrets.ps1`, koji ih ubaci u proces-dete.

**Od 2026-09-24 Claude i GPT rade na PRETPLATI, ne na ključu.** Senka ih zove
kroz njihove CLI alate (`claude`, `codex`), pa je dovoljno da si na ovoj mašini
prijavljen: `claude` (Claude nalog) i `codex login` (ChatGPT nalog). Ključ se
koristi samo tamo gde nema pretplate:

| Provajder | Kako | Napomena |
|---|---|---|
| Claude | Claude CLI, tvoja pretplata | nikakav ključ — `ANTROPHIC` se ignoriše i kad postoji |
| GPT | Codex CLI, ChatGPT pretplata | nikakav ključ — `OPEN_AI` se ignoriše |
| Gemini | **isključen** | Google je ugasio Gemini CLI za individualne naloge, a ključ nije dozvoljen |
| Kimi | `KIMI_CODING_API_KEY` | ključ JE pretplata (Kimi For Coding, prepaid) |
| DeepSeek | `DEEPSEEK_API_KEY` | jedini po tokenu. Ključ sa platform.deepseek.com (DeepSeek-ov sopstveni server) |
| Senka token | `FABLE_TOKEN` | Za pristup sa drugih mašina |

Nov ključ dodaješ sam, Senka ga ne vidi:

```powershell
cd $env:USERPROFILE\Documents\GitHub\stvorio-development
./scripts/secrets.ps1 set DEEPSEEK_API_KEY
```

**Provajder bez ključa se ne nudi uopšte** — ne pukne na prvoj upotrebi.
Pokretanje ispiše koji su živi.

## 4. Prvo pokretanje, u prvom planu

```powershell
cd $env:USERPROFILE\senka
./scripts/start.ps1
```

Treba da vidiš otprilike ovo:

```
Senka on http://127.0.0.1:7777
auth: loopback only, no token set
providers: claude, gpt, gemini, kimi, deepseek
tls: http only: no Tailscale domain is known for this machine.
hooks: none configured
agents: classifier-judge, fable-architect, fable-supervisor
knowledge: 52583 bytes of rules, 297 memories, 16 skills
mcp: 47 tools from 2 server(s): lazyweb, perplexity
```

Svaki red je merenje, ne obećanje. `hooks: none configured` je normalno stanje
— provere se dodaju kasnije (vidi [PROVERE.md](PROVERE.md)).

Otvori **<http://127.0.0.1:7777>** i pošalji jednu poruku. Ako odgovori, ostalo
je podešavanje udobnosti.

`Ctrl+C` da ga zaustaviš.

## 5. Da radi sam, i preživi restart

```powershell
./scripts/install-service.ps1
```

Pravi zakazani zadatak `Senka` koji se diže na prijavu i sam se restartuje ako
padne.

**Zamka koju sam izmerio 2026-09-20:** `Stop-ScheduledTask` ne obara uvek
proces koji je pokrenuo raniji wrapper. Posle izmene koda, proveri da vrti
NOVI kod:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*senka*' } |
  Select-Object ProcessId, CreationDate
```

Ako je `CreationDate` stariji od izmene — ubij ga po PID-u pa pokreni zadatak
ponovo. Star proces i nov kod izgledaju identično spolja, i to je tri sata
mog traženja.

Ukloni zadatak sa `./scripts/install-service.ps1 -Remove`.

## 6. Sa telefona *(opciono)*

Dva koraka, i drugi je važniji nego što zvuči.

```powershell
./scripts/enable-remote.ps1    # vezuje se izvan loopback-a, samo preko Tailscale-a
./scripts/enable-https.ps1 -Restart
```

**Zašto HTTPS nije kozmetika:** browser daje mikrofon samo u bezbednom
kontekstu — `https`, ili `localhost`. Sa telefona adresa nije ni jedno ni
drugo, pa `getUserMedia` bude odbijen **pre ikakvog pitanja za dozvolu**.
Dugme ćuti, bez greške, bez ičega za popravku.

Ako `enable-https.ps1` kaže *„your Tailscale account does not support getting
TLS certs"* — to je prekidač u konzoli, ne na ovoj mašini:

> <https://login.tailscale.com/admin/dns> → **HTTPS Certificates** → Enable

Pa pusti skript ponovo.

Sertifikat važi 90 dana. Isti skript zato postavlja dnevni zadatak `SenkaHttps`, koji
ga obnavlja kad ostane manje od 30 dana; Senka novi učita sama, bez restarta. Ishod
svakog pokretanja je u `state/https-renew.log`.

**Posle HTTPS-a adresa se menja.** Demon više ne sluša `http://`. Ide
`https://localhost:7777` lokalno, i `https://<ime>.ts.net:7777` sa telefona.
Stari `http://` link ne odgovara ništa, što izgleda tačno kao da je server pao.

Ceo tok sa telefona: [TELEFON.md](TELEFON.md).

## 7. Pristup sa drugih mašina

Čim se veže izvan loopback-a, Senka traži token sa svake adrese koja nije
lokalna:

```powershell
cd $env:USERPROFILE\Documents\GitHub\stvorio-development
./scripts/secrets.ps1 set FABLE_TOKEN
```

Otvoriš stranicu, ona traži token, uneseš ga jednom. Čuva se u tom browseru i
**nikad ne ide u adresnu liniju** — link sa `?token=` završi u istoriji, u
logu proxy-ja, i u chat poruci kojom ga pošalješ nekome.

Ime `FABLE_TOKEN` je starije od imena projekta. Radi; menjanje bi značilo
rotaciju bez razloga.

### Vlasničke radnje na lokalnom API-ju

Promene akreditiva, podešavanja provajdera i deljenja MCP servera, odobravanje
rada i uključivanje desktop kontrole traže vlasnički token i na localhost-u.
Desktop aplikacija i editor koriste postojeći token iz Senkinog discovery
zapisa. Za browser, MCP i administrativne skripte koristi vlasnički token
u zaglavlju `Authorization`. Kad token još nije podešen, status i običan
rad u sesiji ostaju dostupni da bi vlasnik mogao da podesi pristup.

Za skriptu kojoj pripada jedna radnja, vlasnik sa svojim tokenom može da pozove
`POST /api/owner-grants` sa poljima `method`, `path` i `expiresInSeconds`
(1–900). Odgovor daje jednokratni prikaz tokena za taj metod i putanju,
uključujući query parametre. `DELETE /api/owner-grants?id=<id>` ga odmah
opoziva, a restart opoziva sve izdate dozvole. Prosledi token po referenci
kroz zaglavlje `Authorization`.

---

## Kad nešto ne radi

| Vidiš | Skoro sigurno | Provera |
|---|---|---|
| `providers: NONE` | Ključevi nisu ubačeni | Pokreni kroz `start.ps1`, ne golo `node` |
| Stranica se ne otvara na `http://` | HTTPS je uključen | Probaj `https://localhost:7777` |
| `ERR_CERT_COMMON_NAME_INVALID` | Sertifikat je za tailnet ime | Idi na `https://<ime>.ts.net:7777` |
| Mikrofon ćuti, bez greške | Nije bezbedan kontekst | `enable-https.ps1` |
| Nova izmena se ne vidi | Star proces | Proveri `CreationDate` (korak 5) |
| Bela strana | JS pukao pri učitavanju | F12 → Console; poslednji put backtick u komentaru unutar template literala |
| `401` na `/api/status` | Token se traži, browser ga nema | Unesi ga na stranici (korak 7) |

Log je u `state\daemon.log`. Dok demon radi, fajl je zaključan za
`Get-Content` — koristi `tail` ili kopiju.

---

## Šta gde stoji

| Putanja | Šta je | Pod git-om |
|---|---|---|
| `state\sessions\*.jsonl` | Razgovori, append-only | Ne |
| `state\images\` | Nalepljene slike | Ne |
| `state\tls\` | Tailscale sertifikat | Ne |
| `state\hooks.json` | Tvoje provere — [PROVERE.md](PROVERE.md) | Ne |
| `~\.claude\agents\` | Imenovani agenti | Drugi repo |
| `~\.claude\skills\` | Skilovi i komande | Drugi repo |

**Ništa se ne briše samo.** Sesije stoje dok ih ne obrišeš iz liste.

---

## Šta Senka NE radi

Ne deployuje na produkciju sama. Ne briše podatke bez pitanja. Ne spaja grane
mimo orkestratora. Granice su u [BOUNDARIES.md](BOUNDARIES.md) — vredi ih
pročitati pre nego što joj daš pristup nečemu što ti je bitno.
