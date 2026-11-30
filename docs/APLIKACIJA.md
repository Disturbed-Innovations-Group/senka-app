# Senka kao aplikacija

Prozor sa svojom ikonom, umesto taba u browseru.

## Šta jeste, a šta nije

**Nije drugi sistem.** Demon i dalje radi sav posao — priča sa modelima, piše
fajlove, pokreće komande. Aplikacija je samo **prozor** u njega.

Isti fajl — `web/app.js` — pokreće sva četiri prozora:

| Prozor | Adresa |
|---|---|
| Browser | `http://127.0.0.1:7777` |
| VS Code panel | isti, unutar editora |
| Telefon | preko Tailscale-a |
| **Aplikacija** | **isti, u svom prozoru** |

Zato izmena u `app.js` menja sva četiri odjednom. Da je aplikacija imala svoju
kopiju UI-ja, bila bi treća stvar koju treba držati u koraku — i prva koja bi
se raziš́la.

## Zašto postoji

**Mikrofon.** Browser daje pristup mikrofonu samo na `https://` ili
`localhost`. Electron odlučuje sam, po dozvoli — zato diktiranje radi ovde, a
na telefonu preko Tailscale-a ne.

**Ne zatvori se slučajno.** Tab među trideset drugih nestane; prozor sa svojom
ikonom u taskbaru ne.

**Ne zavisi od VS Code-a.** Njihov update ne može da je slomi.

## Pokretanje

```powershell
./scripts/app.ps1
```

Ako demon ne radi, aplikacija ga pokrene i drži prozor zatvorenim dok ne
odgovori — najviše 25 sekundi, pa odustane sa porukom koja kaže gde je log.

Ako demon već radi, koristi postojeći i **ne gasi ga pri izlasku**: taj isti
demon služi VS Code panel i telefon, pa bi gašenje bilo zatvaranje tuđe sesije.

## Prvi put

```powershell
cd app
npm install
```

Preuzima ~270 MB Electron-a, jednom.

## Instaler

```powershell
./scripts/app.ps1 -Build
```

Pravi `.exe` u `app/dist/`. Instalira se po korisniku (ne traži admina) i pravi
prečicu na desktopu.

Izmereno 2026-09-19: instaler je **78 MB**, build traje par minuta. Nije
potpisan — Windows SmartScreen će pri prvom pokretanju tražiti „More info →
Run anyway". To je očekivano za neportpisan instaler i nije znak da nešto ne
valja; potpisivanje traži kupljen sertifikat.

## ELECTRON_RUN_AS_NODE

Ako je pokreneš iz terminala **unutar VS Code-a**, možeš dobiti:

```
TypeError: Cannot read properties of undefined (reading 'whenReady')
```

VS Code postavlja `ELECTRON_RUN_AS_NODE=1` za svoj extension host, a terminal
to nasledi. Sa tom promenljivom Electron se ponaša kao običan Node — nema
prozora, nema `app` objekta.

`scripts/app.ps1` je briše sam, pa ovo ne bi trebalo da vidiš. Ako ipak
pokrećeš `npm start` ručno:

```powershell
Remove-Item Env:\ELECTRON_RUN_AS_NODE
npm start
```

Izmereno 2026-09-19. Aplikacija sad prepozna to stanje i kaže tačno šta se
desilo, umesto greške koja pokazuje na pogrešan fajl.

## Ikona

Pravi se iz logoa — `app/make-icon.mjs` čita `web/senka.png` (isti logo koji
koristi stranica), smanji ga na 256 px i stavi na tamni zaobljeni kvadrat
(#252526), jer je logo beo na providnom i na svetlom taskbaru bi nestao. Piše
`app/icon.png` (prozor) i `app/icon.ico` (prečice). Oba su u `.gitignore`.
Nema image biblioteke.

Do 2026-10-10 skript je **crtao sopstveni znak** (plavi prsten iz Fable OS
vremena), pa je prozor nosio staru ikonicu i kad je stranica već imala novi
logo. Sad postoji jedan izvor: promeni `web/senka.png`, i sledeća instalacija
ili update nosi ga i prozoru.

Regeneriše se automatski pri `npm start`, `npm run build`, kroz
`scripts/app.ps1` i pri svakom `scripts/install.ps1` (instalacija i update).

## Šta aplikacija NE može

**Ne otvara fajlove u editoru.** Kad model kaže „greška je u `daemon.ts:342`",
u VS Code panelu klikneš i skočiš tamo. Ovde pročitaš pa sam odeš.

To je jedina stvar koju panel ima a aplikacija nema. Ako ti treba — koristi
oba; isti su demon i ista sesija.
