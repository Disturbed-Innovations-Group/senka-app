# TODO max — dnevnik

Vodi ga playbook **System > TODO max**. Jedan red po stavci sa TODO liste za ovaj repo: šta je urađeno, šta je preskočeno i zašto. Sesija ga čita na svakom početku i posle svakog prekida, pa nastavlja od sledeće stavke. Commit jedne stavke nosi poruku `todo -<broj>: ...`, pa se nalazi sa `git log --grep "todo -<broj>:"` i vraća sa `git revert`.

Ishodi: URAĐENO · DELIMIČNO (ostatak čeka vlasnika, stavka ostaje otvorena) · PRESKOČENO (ne može bez vlasnika, naloga, uređaja, produkcije ili drugog repoa) · NIJE USPELO (dokaz nije prošao iz tri pokušaja, izmena vraćena).

| Stavka | Ishod | Dokaz ili razlog | Datum |
|---|---|---|---|
| -777 sažetak odgovora iz tačaka 2 i 5 radi samo za srpski i engleski | URAĐENO | `src/turn-summary.test.ts`: odgovor u šest tačaka na nemačkom i arapskom (i sa arapskim ciframa) daje `source: 'points'`; običan numerisan spisak i dalje nije sažetak | 2026-12-25 |
| -772 odbijen model na serveru tima prikazan kao „pristup je oduzeo vlasnik tima" | URAĐENO | `src/hub-auth.test.ts`: pravi hub odbije nepoznat model, a računar to čita kao odbijen model (drugi model sme da preuzme potez), bez „revoked by the team owner"; odbijanje zbog politike i dalje zaustavlja potez. Hub i dalje šalje isti `why`, razlika se čita na računaru, pa radi i sa starijim hubom | 2026-12-25 |
