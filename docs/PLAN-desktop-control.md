# Plan: kočnica, ruke, dugme — desktop kontrola za Senku

Za izvršioca koji nastavlja na grani `feat/god-mode`. Faza „oči" je već gotova i
commitovana (`0ebea45`): alat koji vrati sliku sada je isporuči modelu. Ovaj
dokument pokriva preostale tri faze.

**Vlasnikova granica (2026-09-24), važi kroz sve tri faze:** nepovratno brisanje
i čitanje tajni ostaju zaključani. Nijedna faza ne sme da olabavi te dve klase u
`src/policy.ts` (`IRREVERSIBLE`, `SECRET_PATTERNS`).

**Redosled je obavezan:** kočnica → ruke → dugme. Kočnica prva jer novi alati za
klik pokreću procese, a bez gašenja procesa jedan zaglavljen klik visi zauvek.

**Svaka faza je gotova tek kad:** `npm run typecheck` čist, `scripts/proof.ps1`
zelen (piše `.proof-green` token koji commit-gate traži), i za izmene koje diraju
`try/catch` ili tok grešaka — `silent-failure-hunter` pokrenut na diffu. Commit
nabraja fajlove, nikad `git add -A`. Poruka commita ide kroz `git commit -F <fajl>`
jer PowerShell here-string kvari uglaste zagrade.

---

## Faza 1 — KOČNICA (timeout + gašenje stabla procesa za bash)

### Problem (izmereno)
`src/tools.ts:596-604`: `spawn(shellPath, ['-lc', command], { cwd, windowsHide })`
nema timeout. `child.on('close')` je jedini izlaz. Komanda koja visi (server u
foreground-u, program koji čeka stdin) visi zauvek. `shouldStop` (`agent-loop.ts:160`)
se proverava samo IZMEĐU koraka, ne prekida pokrenutu komandu.

### Šta uraditi
1. **Timeout na bash spawn.** U `case 'bash'` u `src/tools.ts`:
   - Dodaj tajmer (default npr. 120000 ms; pročitaj iz `ctx` da bude podesivo, ne
     hardkoduj u telu — vidi tačku 3).
   - Kad tajmer plane: ugasi CELO STABLO procesa, ne samo dete. Na Windows-u dete
     je `bash.exe` koji je pokrenuo unuke (`node`, `git`, itd.); `child.kill()`
     ubija samo `bash.exe` i ostavlja unuke da vise. Koristi
     `spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'])` (`/T` = stablo).
     Na ne-Windows: `process.kill(-child.pid, 'SIGKILL')` uz `detached: true` u
     spawn opcijama da dete bude vođa grupe procesa.
   - Vrati `{ ok: false, error: 'timed out after <ms> ms; process tree killed' }`.
     Nikad tiho ništa — model mora da sazna da je ubijeno.
2. **Isto za nove desktop alate iz Faze 2** — oni takođe pokreću PowerShell, pa
   dele isti mehanizam. Zato izdvoj gašenje stabla u malu funkciju
   (`killTree(pid)`), da je Faza 2 samo pozove.
3. **Podesiv timeout, u vlasništvu daemona.** Dodaj `readonly bashTimeoutMs?: number`
   u `PolicyContext` ILI u `LoopOptions` (bliže `ctx` koji već putuje do
   `execute`). Model NE SME da ga postavlja — isto pravilo kao `planOnly`
   (`policy.ts:100`): polje drži daemon. Odsutan = default.
4. **`shouldStop` da prekine i tekuću komandu**, ne samo između koraka. Kad se
   ručna kočnica povuče (Faza 3 dugme), pokrenuta komanda mora da stane. Prosledi
   `shouldStop`/`AbortSignal` u `execute`, pa u `bash` slušaj i ubij stablo.

### Dokaz (mora da POZOVE, ne da čita izvor)
- Test: komanda `sleep 5` sa timeout-om 200 ms → vrati grešku o timeout-u za < 1 s,
  i proces ne postoji posle (proveri po PID-u).
- Test: komanda koja pravi dete-proces (`bash -c 'sleep 30 &'`) → posle timeout-a
  i unuk je mrtav (dokaz da `/T` radi, ne samo `child.kill()`).
- Test: normalna brza komanda i dalje vraća izlaz i exit kod nepromenjen
  (ne-regresija).

### Fajlovi
`src/tools.ts` (bash case + `killTree`), `src/policy.ts` ili `src/agent-loop.ts`
(polje za timeout), novi `src/bash-timeout.test.ts`.

---

## Faza 2 — RUKE (screenshot, klik, kucanje, tasteri, skrol, fokus)

### Princip
Novi UGRAĐENI alati (kao `read`/`bash` u `src/tools.ts`), NE preko `bash`-a.
Razlog: svaki alat mora da prođe kroz `policy.decide` kao poseban ugovor, sa
imenom koje gard vidi. Skriveni iza `bash`-a bili bi nevidljivi gardu (upravo
rupa koju `policy.ts:17-19` opisuje).

### Implementacija (Windows, bez novih npm zavisnosti)
Svaki alat je tanak omotač oko PowerShell-a koji zove .NET/`user32`:
- **`screenshot`** → `System.Drawing.Graphics.CopyFromScreen`, snimi PNG u temp,
  pročitaj bajtove, vrati kao `Attachment` na `ToolResult.images` (polje već
  postoji od Faze „oči"). OVO je zašto su oči morale prve.
- **`click(x, y, button?)`** → `user32 SetCursorPos` + `mouse_event`/`SendInput`.
- **`type(text)`** → `SendKeys` ili `SendInput` za Unicode.
- **`key(combo)`** → npr. `ctrl+c`, `alt+tab` preko `SendInput` sa modifikatorima.
- **`scroll(dx, dy)`** → `mouse_event` sa `WHEEL`.
- **`list_windows` / `focus_window(title)`** → `EnumWindows` + `SetForegroundWindow`.

### DPI (obavezno, inače klik promašuje)
Na 125%/150% skaliranju logičke koordinate sa screenshota ≠ fizički pikseli.
Proces mora da bude DPI-aware (`SetProcessDpiAwareness`) ILI da se koordinate
preračunaju. Screenshot i klik MORAJU deliti isti koordinatni sistem — test to
mora da dokaže (screenshot poznate rezolucije, klik u centar, provera pozicije
kursora).

### Bezbednost / policy
- Novi alati prolaze `policy.decide` kao svaki drugi. Podrazumevano: klik/kucanje
  TRAŽE odobrenje (kao popravljivo brisanje sad), dok Faza 3 dugme ne uključi
  auto-odobravanje za sesiju.
- `screenshot` je read-only po efektu, ali sme da uhvati ekran sa tajnama. Dva
  pravila: (a) ne snimaj u fajl van worktree-a; (b) dodaj u plan-mode allow-listu
  (`policy.ts:139`) SAMO ako se smatra read-only — preporuka: NE, jer slika ekrana
  može da nosi tajne, pa neka i on traži odobrenje. Vlasnik odlučuje.
- Timeout iz Faze 1 važi i ovde (svaki PowerShell poziv kroz `killTree`).
- Definicije alata NE idu u plan-mode allow-listu ako menjaju stanje (klik menja).

### Dokaz
- `screenshot` vrati validan PNG (magic bytes `89 50 4E 47`), nenulte dimenzije.
- klik u centar ekrana pozal. rezolucije → `GetCursorPos` vrati tu tačku (± tolerancija).
- DPI test kao gore.
- svaki novi alat odbijen u plan modu (ako nije u allow-listi) i tražen za
  odobrenje van njega — dokaz da ide kroz `policy.decide`.

### Fajlovi
`src/desktop.ts` (nova, implementacija alata), `scripts/desktop.ps1` (PowerShell
helper, `-Encoding utf8`), dodavanje definicija u `TOOLS` u `src/tools.ts` i grane
u `execute`, `src/desktop.test.ts`. Ako testovi klika ne mogu na CI bez ekrana —
označi ih da se preskaču bez display-a, ali napiši ih da rade lokalno.

---

## Faza 3 — DUGME (auto-odobravanje klikova za sesiju)

### Šta dugme JESTE, a šta NIJE
- **JESTE:** prekidač koji za tekuću sesiju automatski odobrava klik/kucanje/skrol
  (akcije Faze 2), da vlasnik ne klikće potvrdu na svaki potez. Tačno isti oblik
  kao postojeći `autoApprove` (`policy.ts:79`) koji već pušta popravljivo brisanje.
- **NIJE:** rušenje ograda. Ograničenje na worktree za `read/write/edit` ostaje.
  Nepovratno brisanje i tajne ostaju zaključani BEZ IZUZETKA (vlasnikova granica).

### Implementacija (obrazac: postojeći `mode`/`planOnly` put)
1. **Ruta u daemonu**, kopija `action === 'mode'` bloka (`daemon.ts:3114-3136`):
   nova akcija `desktop-auto` ili slično, `POST {on: boolean}`, strogo boolean
   (`daemon.ts:3119`), `append` u log da preživi restart, `broadcast`. Polje drži
   daemon, model ga ne dira.
2. **Polje u `PolicyContext`** (npr. `readonly autoApproveDesktop?: boolean`) i
   grana u `decide` koja pušta samo Faza-2 alate kad je uključeno. NIKAD ne dira
   `IRREVERSIBLE`/`SECRET`.
3. **Dugme u UI** (`web/app.js`, obrazac plan-toggle `app.js:3534-3574` i
   auto-dugme `app.js:3462-3481`): crvena traka dok je uključeno, jasno stanje.
4. **Auto-gašenje posle vremena** (vlasnikov zahtev): tajmer u daemonu ugasi
   prekidač posle npr. 30 min; broadcast promene. Prečica za trenutno gašenje.
5. **Log svake akcije** dok je uključeno: svaki klik/kucanje sa screenshotom pre/posle,
   da postoji trag šta je agent uradio. (Model koji klika može da klikne „Pošalji"
   ili „Plati" — log je jedini uvid.)

### Dokaz
- ruta odbija ne-boolean (kao `daemon.ts:3119`).
- uključen prekidač → Faza-2 alat prolazi bez `ask`; isključen → traži odobrenje.
- uključen prekidač → `rm -rf` i čitanje `.env` I DALJE traže/odbijaju (dokaz da
  granica drži) — ovo je NAJVAŽNIJI test.
- auto-gašenje: posle isteka, alat opet traži odobrenje.
- restart daemona ne vraća prekidač u pogrešno stanje (append put, `daemon.ts:3110`).

### Fajlovi
`src/daemon.ts` (ruta + auto-gašenje tajmer), `src/policy.ts` (polje + grana),
`web/app.js` + `web/app.css` (dugme, traka), `src/desktop-auto.test.ts`.

---

## Redosled predaje
1. Kočnica — samostalna, ništa ne zavisi od nje osim što je Faza 2 koristi.
2. Ruke — zavisi od očiju (gotovo) i kočnice.
3. Dugme — zavisi od ruku (odobrava njihove akcije).

Merge svake faze u `main` traži da vlasnik kaže `ship it`. Rad do kraja NIJE
produkcijska dozvola.
