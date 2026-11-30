# Preimenovanje: Fable OS → Senka

Urađeno 2026-09-20. Ovde piše **šta je ostalo da nosi staro ime i zašto**, jer
je to jedino što se kasnije ne vidi iz koda.

## Šta je preimenovano

| Bilo | Sad |
|---|---|
| folder `C:\Users\Korisnik\fable-os` | `C:\Users\Korisnik\senka` |
| `github.com/DisturbedMediaGroup/fable-os` | `.../senka` |
| `package.json` → `"fable-os"` | `"senka"` |
| ekstenzija: ime paketa i `id` view kontejnera | `senka` |
| URI šema `fable-proposal:` | `senka-proposal:` |
| `$env:FABLE_PORT`, `$env:FABLE_BIND` | `SENKA_PORT`, `SENKA_BIND` |
| temp folderi u testovima `fable-*` | `senka-*` |

GitHub pravi **trajnu redirekciju** sa starog URL-a, pa svaki postojeći klon i
dalje radi bez izmene.

## Šta NAMERNO nosi staro ime

### `FABLE_TOKEN` u vault-u

Token živi u OS vault-u, **izvan ovog repoa**. Demon čita `SENKA_TOKEN` pa
`FABLE_TOKEN`, pa radi u oba slučaja. `run-daemon.ps1` traži oba imena od
vault-a.

Da promeniš do kraja:

```powershell
./scripts/secrets.ps1 set SENKA_TOKEN     # ukucaš istu vrednost
./scripts/secrets.ps1 rm FABLE_TOKEN
```

Dok to ne uradiš, ništa nije pokvareno — samo se ime razlikuje.

**Zašto nije promenjeno automatski:** skript ne sme da čita vrednost tajne da
bi je prepisao pod drugim imenom. To je granica koju ceo sistem drži.

### `fable-fanout` folder

Paralelni radnici pišu u `C:\Users\Korisnik\fable-fanout\`. Tamo su **živi
worktree-ovi**; preimenovanje foldera bi ih odvezalo od repoa. Menja se tek
kad nijedan run ne visi, i tada uz `git worktree repair`.

## Šta je moralo ručno, i zašto

Folder se premešta **poslednji**, jer:

- **demon** ga drži otvorenim (mora da se zaustavi)
- **scheduled task** ima apsolutnu putanju u argumentima
- **7 worktree-ova** ima `.git` fajl koji pokazuje na staru putanju

Redosled koji radi:

```powershell
Stop-ScheduledTask -TaskName Senka
# ugasi i sve zaostale node procese sa daemon.ts
Rename-Item C:\Users\Korisnik\fable-os senka
cd C:\Users\Korisnik\senka
git worktree repair                      # popravi .git pokazivače
# prepiši putanju u task-u, pa:
Start-ScheduledTask -TaskName Senka
```

`git worktree repair` ispiše `.git file broken: <putanja>` za svaki worktree —
to je opis stanja **pre** popravke, ne greška. Provera je `git -C <worktree>
branch --show-current`: ako odgovori, popravljen je.

## Dokaz

Posle preimenovanja, izmereno uživo:

- demon se digao iz `C:\Users\Korisnik\senka`, **5/5 provajdera spremno**
- `git fetch` prema novom remote-u prolazi, `origin/main` na `edf85dc`
- sva tri zaostala worktree-a odgovaraju na `git branch --show-current`, rad
  netaknut
- `/senka.png`, `/senka-64.png`, `/mic.svg` se serviraju sa 200
- `/api/status` javlja Tailscale adresu prvu, loopback poslednji, i **nijedan
  token**

378 testova, typecheck čist.
