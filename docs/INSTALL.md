# Instalacija Senke — za kolege

Jedan fajl, dupli klik, sve se instalira odjednom. Isti fajl kasnije i
ažurira.

**Kolega na Mac-u:** [INSTALL-MAC.md](INSTALL-MAC.md) (`Senka-Setup.command`).

---

## Kako sve radi, u pet rečenica

1. Senka se instalira iz javnog repozitorijuma `Disturbed-Innovations-Group/senka-app`
   (GitHub nalog nije potreban); kod svakog
   kolege je **kopija** u `%USERPROFILE%\senka`.
2. `Senka-Setup.cmd` tu kopiju napravi (prvi put) ili osveži, i instalira sve
   oko nje.
3. Svaka Senka **jednom na sat pita GitHub** ima li novije; kad ima, u
   Settings → This daemon se pojavi dugme **Update**.
4. Klik na Update osveži kopiju, doinstalira šta se promenilo i restartuje
   Senku čim ništa ne radi. Prozor u naslovu uvek piše koja verzija radi
   (`Senka · 8866554 · 7.10.2026`).
5. Kolege dobijaju **samo ono što je gurnuto na GitHub** — rad koji je samo
   na ownerovom računaru ne stiže do njih (owner: `ship it`).

## Pre početka (radi owner, jednom po kolegi)

GitHub nalog kolegi ne treba: instalacija i ažuriranje idu iz javnog
repozitorijuma. Server (modeli, razmena u timu, Cloud) dobija samo član tvog
tima; ko nije u timu, Senku koristi lokalno.

1. Pošalji mu link za **`Senka-Setup.exe`**:
   <https://github.com/Disturbed-Innovations-Group/senka-app/releases/download/setup/Senka-Setup.exe>
   (pravi ga GitHub kad `ship it` promeni nešto što ulazi u instaler, workflow `.github/workflows/senka-setup.yml`;
   ručno: `cd installer && npm install && npm run build:win`). Rezerva je
   **`Senka-Setup.cmd`** iz korena repoa — preko Slack-a ili zipovan; mejl
   često odbija `.cmd` priloge.
2. Pošalji mu **pozivni kod** za tim (Settings → Team → New member code; radi
   jednom, važi 7 dana).

## Instalacija

**Dupli klik na `Senka-Setup.exe`** (ili `Senka-Setup.cmd`). Otvori se prozor
„Senka Setup" sa koracima. `Senka-Setup.exe` nije potpisan, pa Windows prvi put
kaže „Windows protected your PC" → *More info* → *Run anyway*; i može da traži
dozvolu dok instalira Git i Node. Sam `Senka-Setup.exe` se ne instalira i ne
ostavlja ništa za sobom — sve radi isti `Senka-Setup.cmd` koji nosi u sebi.

Traje nekoliko minuta (Electron je ~270 MB, jednom). Na kraju piše tabela —
svaki korak sa `ok`, `skipped` (i zašto) ili `FAILED` (i šta da uradiš).

| Šta | Gde završi |
|---|---|
| Git i Node.js 24+ | instaliraju se preko `winget`-a ako ih nema |
| Senka | `%USERPROFILE%\senka` (git klon) |
| Claude CLI i Codex CLI | instaliraju se ako ih nema |
| Tvoj Obsidian vault | `%USERPROFILE%\Documents\Obsidian\Vault` — prazan, sa šablonima (dnevnik, odluka, incident, projekat) i pravilima rasporeda |
| Tvoja TODO lista | `%USERPROFILE%\.claude\TODO.md` — prazna, u obliku koji Senka vodi |
| Tvoja pravila | `%USERPROFILE%\.claude\CLAUDE.md` — početna verzija, tvoja da je menjaš |
| Obsidian | preko `winget`-a, samo uz nov vault (Senka radi i bez njega — Obsidian je samo za čitanje beleški) |
| Senka prozor | prečica **Senka** na desktopu i u Start meniju |
| VS Code panel | ikonica Senka u VS Code-u (posle *Reload Window*); preskače se ako VS Code nije instaliran |
| Pokretanje | Senka se diže sama pri svakoj prijavi u Windows |

## Posle instalacije — samo ti, jednom

1. Otvori **novi** terminal i prijavi se na svoje pretplate:
   `claude` (Claude nalog), pa `codex login` (ChatGPT nalog).
   Bez toga Senka ne nudi ni Claude ni GPT.
2. Otvori Senku (prečica, ili <http://127.0.0.1:7777>) → Settings →
   **Accounts**: API ključevi koje imaš (Kimi, DeepSeek...). Nijedan nije
   obavezan.
3. Settings → **Team** → **Connect Stvorio** (tvoj Stvorio mejl, pa kod iz tog
   mejla). Ako taj mejl nije u timu: **Join** sa pozivnim kodom.
4. U Obsidian-u: **Open folder as vault** → `%USERPROFILE%\Documents\Obsidian\Vault`.
   Pročitaj `%USERPROFILE%\.claude\CLAUDE.md` i prilagodi ga sebi.

## Šta dobijaš, a šta ne

**Dobijaš:** ceo Senka program, njegov prozor i VS Code panel, i članstvo u
timu (nalog, uloga, potrošnja tokena — to je jedino što se deli; prompt, kod i
fajlovi nikad ne idu u Cloud, vidi [TIM.md](TIM.md)).

**Dobijaš i svoj komplet beleški, prazan** — isti sistem kao kod vlasnika,
ali tvoj: Senka beleži tvoj rad u **tvoj** vault (dnevnik, odluke, incidenti),
odloženi posao u **tvoju** TODO listu, lekcije u **tvoju** memoriju, i čita
**tvoja** pravila. Prvi put kad zabeleži rad u nekom repou, sama napravi mapu
tog projekta u vault-u (`Projects/<repo>/`). Installer pravi samo ono čega
nema — postojeći vault, lista ili pravila se **nikad** ne prepisuju.

**Ne dobijaš** — sve ovo je lično i ostaje kod vlasnika:
ključeve i pretplate, njegova pravila i memoriju (`~/.claude`), njegov vault,
njegove sesije i razgovore, Stvorio MCP (`ownerOnly`), podešavanje za telefon.
Senka čita **tvoj** `~/.claude` i pravila repoa na kom radiš.

## Ažuriranje

**Samo od sebe:** Senka jednom na sat proveri GitHub. Kad postoji novija
verzija, u Settings → **This daemon** piše `Update to <verzija> (N new)` — klik,
i ona se osveži i restartuje čim ništa ne radi (ništa se ne prekida usred
posla). Naslov prozora dobije „update available" dok čeka.

**Ručno, bilo kad:** ponovo dupli klik na `Senka-Setup.cmd`. Povuče novu
verziju (`git pull`, nikad ne briše tvoje izmene), doinstalira šta se
promenilo i restartuje Senku na nov kod.

Ako Settings piše „No updates offered here: …", razlog je naveden — najčešće
da su fajlovi u `%USERPROFILE%\senka` menjani ručno.

## Opcije

Argumenti se prosleđuju skriptu `scripts\install.ps1`, npr. iz terminala:

```
Senka-Setup.cmd -SkipApp            # bez Senka prozora (koristiš browser)
Senka-Setup.cmd -SkipExtension      # bez VS Code panela
Senka-Setup.cmd -NoAutoStart        # bez pokretanja pri prijavi
Senka-Setup.cmd -SkipCli            # ne instaliraj claude/codex
Senka-Setup.cmd -SkipObsidian       # bez Obsidian aplikacije (vault se i dalje pravi)
```

Drugi folder: `set SENKA_DIR=D:\senka` pa `Senka-Setup.cmd`.

## Kad nešto ne radi

| Vidiš | Uzrok | Šta |
|---|---|---|
| `Senka could not be downloaded` | GitHub nalog nije dodat u repo, ili poziv nije prihvaćen | Javi owneru / prihvati poziv iz mejla, pa ponovo |
| `GitHub did not show Senka to the account this PC remembers: <ime>` | računar pamti DRUGI GitHub nalog i git ga tiho koristi (GitHub tada kaže „not found") | odgovori **Y** — instaler zaboravi taj nalog i otvori prijavu; prijavi se nalogom koji je owner dodao |
| `github.com does not answer from this PC` | nema interneta, VPN ili firewall | proveri vezu, pa ponovo |
| `git pull did not fast-forward` | menjao si fajlove u `%USERPROFILE%\senka` | `git -C %USERPROFILE%\senka status` |
| `Senka window FAILED` | Electron se nije skinuo | ponovo `Senka-Setup.cmd`; do tad radi u browseru |
| Senka ne nudi Claude/GPT | nisi prijavljen | `claude`, `codex login` u novom terminalu |
| Prozor kaže „Senka could not start" | Senka se nije podigla | log: `%USERPROFILE%\senka\state\run-local.log` |
| Update nije prošao | ažuriranje je palo na pola | log: `%USERPROFILE%\senka\state\update.log`, pa `Senka-Setup.cmd` |
| „Could not check for updates" | nema interneta ili GitHub pristup istekao | proveri da si još dodat u repo |
