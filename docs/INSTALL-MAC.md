# Instalacija Senke na Mac-u — za kolege

Isti sistem kao na Windows-u ([INSTALL.md](INSTALL.md)): jedan fajl instalira
sve, isti fajl kasnije i ažurira. Razlike su samo u tome kako Mac pokreće
stvari — sve ostalo (tim, ključevi, beleške, ažuriranje) radi isto.

> **Stanje (2026-10-11):** Mac podrška je napisana i proverena na Windows-u i
> Linux-u testovima, ali **još nije probana na pravom Mac-u**. Prva instalacija
> je proba — ako nešto padne, tabela na kraju instalacije kaže šta.

## Pre početka (radi owner, jednom po kolegi)

GitHub nalog kolegi ne treba. Pošalji mu pozivni kod za tim i link za
**`Senka-Setup.dmg`**:
<https://github.com/Disturbed-Innovations-Group/senka-app/releases/download/setup/Senka-Setup.dmg>
(pravi ga GitHub-ov Mac računar kad `ship it` promeni nešto što ulazi u instaler, workflow
`.github/workflows/senka-setup.yml`). Rezerva je **`Senka-Setup.command`** iz
korena repoa.

## Instalacija sa `Senka-Setup.dmg`

1. Otvori `Senka-Setup.dmg` i dupli klik na **Senka Setup**.
2. Aplikacija nije potpisana Apple nalogom (samo „ad-hoc"), pa Mac prvi put kaže
   da ne može da proveri programera. Klikni **Done** (ne *Move to Trash*), otvori
   **System Settings → Privacy & Security**, skroluj do poruke o „Senka Setup" →
   **Open Anyway** → potvrdi lozinkom. Ovo je jednom po preuzetom fajlu.
   (Starije verzije macOS-a: desni klik na Senka Setup → **Open** → **Open**.)
3. Ako Mac ipak kaže da je aplikacija **„damaged"**, u Terminalu:
   `xattr -dr com.apple.quarantine "/Volumes/Senka Setup/Senka Setup.app"`, pa
   ponovo dupli klik.
4. Prozor „Senka Setup" prikazuje korake ispod (isti kao `Senka-Setup.command`).

## Instalacija sa `Senka-Setup.command`

Fajl stigao preko Slack-a ili mejla macOS često neće da otvori duplim klikom
(preuzet fajl gubi dozvolu da se pokrene). Zato je najsigurnije ovako:

1. Otvori **Terminal** (Spotlight: `⌘ Space`, ukucaj „Terminal").
2. Ukucaj `bash ` (sa razmakom), **prevuci `Senka-Setup.command` u prozor**,
   pritisni **Return**.

Šta se dešava, redom:

| Korak | Šta vidiš |
|---|---|
| Git | ako ga nema, Mac otvori prozor „command line developer tools" → **Install**, sačekaj, pa ponovo korak 2 |
| Node.js 24 | skida se sa nodejs.org u tvoj home folder (bez administratorske lozinke) |
| Senka | `~/senka` (git klon) |
| Claude CLI i Codex CLI | instaliraju se ako ih nema |
| Beleške | `~/Documents/Obsidian/Vault`, `~/.claude/TODO.md`, `~/.claude/CLAUDE.md` — samo ono čega nema |
| Senka prozor | aplikacija **Senka** u `~/Applications` (prevuci je u Dock) |
| VS Code panel | ako je VS Code instaliran |
| Pokretanje | Senka se diže sama pri svakoj prijavi na Mac |

Na kraju piše tabela — svaki korak sa `ok`, `skipped` (i zašto) ili `FAILED`
(i šta da uradiš).

## Posle instalacije — samo ti, jednom

1. U **novom** Terminal prozoru: `claude` (Claude nalog), pa `codex login`
   (ChatGPT nalog).
2. Otvori Senku (aplikacija, ili <http://127.0.0.1:7777>) → Settings →
   **Accounts**: API ključevi koje imaš. Čuvaju se šifrovano, a ključ za
   šifrovanje je u tvom **login Keychain-u** (stavka „Senka").
3. Settings → **Team** → **Connect Stvorio** (tvoj Stvorio mejl, pa kod iz tog
   mejla). Ako taj mejl nije u timu: **Join** sa pozivnim kodom.

## Ažuriranje

Isto kao na Windows-u: Senka jednom na sat pita GitHub, a u Settings → **This
daemon** se pojavi **Update**. Ručno: ponovo `bash ~/senka/Senka-Setup.command`.

## Šta na Mac-u ne postoji

Kontrola ekrana i miša (Senka je tada jednostavno ne nudi), i ownerovi alati
(merge red, ship it, Tailscale, Fly). Za kolegu ništa od toga nije potrebno.

**Bezbednost — razlika od Windows-a:** na Windows-u Senka proverava KOJI
program je zove sa istog računara. Na Mac-u ta provera još ne postoji: **svaki
program na ovom Mac-u (i Docker kontejner) može da priča sa Senkom kao ti.**
Senka i dalje sluša samo ovaj računar (127.0.0.1), ne mrežu.

**macOS dozvole:** prvi put kad Senka u pozadini zabeleži nešto u
`~/Documents/Obsidian/Vault`, macOS može da pita „node would like to access
files in your Documents folder" — klikni **Allow**. Ako se pitanje ne pojavi a
beleške ne nastaju: System Settings → Privacy & Security → Files and Folders.

## Kad nešto ne radi

| Vidiš | Uzrok | Šta |
|---|---|---|
| „GitHub did not show Senka to the account signed in here: <ime>" | prijavljen je DRUGI GitHub nalog, ili tvoj nije dodat / poziv nije prihvaćen | odgovori **y** i prijavi se nalogom koji je owner dodao; inače javi owneru i prihvati poziv |
| „github.com does not answer from this Mac" | nema interneta, VPN ili firewall | proveri vezu, pa ponovo |
| „permission denied" kad pokreneš fajl | ukucan je samo put do fajla, bez `bash` | `bash ~/Downloads/Senka-Setup.command` |
| „…is damaged and can't be opened" | dupli klik na fajl preuzet preko WhatsApp-a/Slack-a/mejla | **Cancel**, pa u Terminalu `bash ~/Downloads/Senka-Setup.command` |
| Settings → Accounts kaže „credential store unavailable" | Keychain je zaključan ili je stavka „Senka" obrisana | otključaj Mac i restartuj Senku; poruka kaže tačan razlog |
| Senka prozor kaže „Senka could not start" | Senka se nije podigla | `~/senka/state/run-local.log` i `run-local.err.log` |
| Claude/GPT nisu ponuđeni | nisi prijavljen, ili je CLI van uobičajenog mesta | `claude`, `codex login`; poseban npm prefix: postavi `SENKA_NPM_ROOT` |
| Senka stane kad zatvoriš laptop | Mac spava | normalno; nastavlja kad se probudi |

## Za ownera: šta je rađeno za Mac

| Deo | Fajl |
|---|---|
| Instaler, GitHub prijava preko `gh` | `Senka-Setup.command`, `scripts/install.sh` |
| Pokretač (restart na kod 75, PATH za launchd) | `scripts/run-local.sh` |
| LaunchAgent `com.senka.daemon` | `scripts/install.sh` korak 7, `app/main.js` `MAC_AGENT_LABEL` |
| Ključevi: Keychain umesto DPAPI | `src/keys.ts` `keychainWrapper`, test `src/keys-keychain.test.ts` |
| Putanje za claude/codex/gemini | `src/cli-paths.ts`, `src/cli-command.ts`, `src/accounts.ts` |
| Update dugme pokreće `install.sh` | `src/daemon.ts` `applyUpdateDefault` |
| Prazan komplet beleški | `scripts/seed-knowledge.mjs`, test `src/seed-knowledge-mjs.test.ts` |

Rizici koji se vide tek na pravom Mac-u: da li `security -i` čita komandu sa
stdin-a kad nije terminal (Keychain — **instalacija to meri sama**: red
„Credential store" u tabeli, `scripts/check-keystore.ts`), da li Electron-ov postinstall raspakuje
ceo `Electron.app` pod Node 24, i da li macOS traži dozvolu kad Senka iz
LaunchAgent-a dira `~/Documents`.
