# Merenje svih pet modela -- 2026-10-28

Skripta: `scripts/probe-all-models.mjs` (PROBE_TASK=fix, PROBE_LIMIT_S=180), jedno pokretanje,
log `/tmp/probe-all5-v2.log`. Zadatak isti za sve: pročitaj spec.txt, nađi pogrešnu funkciju
među 7 .js fajlova, popravi je Senkinim `edit`, pročitaj nazad, pozovi `done`.
Svaki model ima svoj sveži folder i sopstveni rok od 180 s.

| Model | Put | Status | Vreme | Koraci | Ulaz / izlaz tokena | Pogodio grešku |
|---|---|---|---|---|---|---|
| claude (claude-opus-5-5) | Claude Code, živ proces | OK | 14.7 s | 5 | 31 142 / 826 | da, math.js:2 |
| gpt (gpt-5.6-sol) | Codex | OK | 33.4 s | 5 | 80 251 / 708 | da, math.js:2 |
| gemini (gemini-3.8-flash-medium) | agy | OK | 131.6 s | 6 | 150 835 / 16 499 | da, math.js:2 (dva zalutala čitanja van foldera) |
| kimi (k3) | Kimi Code CLI, živ proces | OK | 38.2 s | 6 | 0 / 0 (usage se ne broji) | da, math.js:2 |
| deepseek (deepseek-v4-pro) | DeepSeek Harness, živ proces | OK | 137.0 s | 9 | 6 233 / 546 | da, math.js:2 |

## Zašto je prethodno merenje "visilo"

Stara skripta je svih pet modela puštala u ISTI folder i bez roka po modelu. Claude i Codex
su popravili math.js; Gemini je posle dobio folder u kom greške više nema i tražio je
nepostojeću grešku dok spoljni rok od 600 s nije ubio ceo proces -- Kimi i DeepSeek nikad nisu
ni došli na red. To je bila greška merenja, ne modela: isti Gemini u svom folderu završava za 132 s.

## Nalazi

- Svih pet završava zadatak tačno, samo kroz Senkine alate.
- Brzina: Claude > Codex > Kimi >> Gemini ≈ DeepSeek.
- Kimi: brojač tokena vraća 0 -- trošak se ne vidi (otvoreno).
- Gemini: troši ~5x više ulaznih tokena od Claude-a i 16k izlaznih (razmišljanje), i čita fajlove van radnog foldera.
- DeepSeek: najviše koraka (9), počinje `bash pwd && ls` umesto Senkinog `list`.
