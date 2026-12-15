# Senka u Slack-u — ceo put

Pomeneš Senku u Slack-u (`@Senka ...`), ona uradi posao, a u thread stigne
kratko **„Gotovo — pogledaj u Senki"**. Sam odgovor **nikad** ne ide u kanal
(odluka vlasnika 2026-12-03): čeka te u Senki kao sesija `☁💬 ...`, isto kao
rezultati sa telefona.

Kako je sastavljeno: potpisani Slack webhook postaje `chat_reply` posao u
redu, radnik (ovaj PC ili cloud kontejner) odgovori jednim modelom **bez
alata**, a Edge Function `slack-gateway` drži bot token i posta jedinu
najavu. Isti obrazac kao GitHub gateway (`@senka` na PR-u).

## Jednom: Slack app (10 min, u browseru)

1. <https://api.slack.com/apps> → **Create New App** → From scratch → ime
   `Senka`, izaberi svoj workspace.
2. **OAuth & Permissions** → Bot Token Scopes → dodaj:
   `app_mentions:read`, `chat:write`.
3. **Install to Workspace** → dozvoli. Na istoj strani kopiraj
   **Bot User OAuth Token** (`xoxb-...`).
4. **Basic Information** → **Signing Secret** → kopiraj.
5. **Event Subscriptions** → uključi → Request URL:
   `https://<project-ref>.supabase.co/functions/v1/slack-gateway/webhook`
   (Slack odmah šalje `url_verification`; funkcija mora biti deploy-ovana
   pre ovog koraka — vidi dole). Subscribe to bot events: `app_mention`.
6. **Install to Workspace** ponovo ako traži (scopes su se promenili).

Tvoj Slack user id (`U...`): klikni svoje ime → **Profile** → ⋮ →
**Copy member ID**.

## Jednom: tajne i deploy (na `ship it`)

```powershell
cd $env:USERPROFILE\senka
./scripts/slack-gateway-secrets.ps1 -OwnerId <senka-cloud-user-id> -OwnerSlackId <U...>
```

Skript traži `SLACK_SIGNING_SECRET` i `SLACK_BOT_TOKEN` iz okruženja — pusti
ga kroz vault po referenci, kao `gateway-secrets.ps1`:

```powershell
<stvorio-repo>\scripts\secrets.ps1 run `
  -Keys SLACK_SIGNING_SECRET,SLACK_BOT_TOKEN `
  -- powershell -NoProfile -File scripts\slack-gateway-secrets.ps1 -OwnerId <uuid> -OwnerSlackId <U...>
```

Deploy funkcije i migracija idu istim putem kao github-gateway
(`supabase functions deploy slack-gateway`, `supabase db push`) — produkcija,
dakle na `ship it`.

## Provera da radi

1. U Slack-u, u bilo kom kanalu gde je app: `@Senka zdravo`.
2. Posao stigne u red (Senka panel → cloud), a u thread legne
   „Gotovo — pogledaj u Senki (☁ zdravo)".
3. Odgovor pročitaj u Senki — nova sesija `☁💬 zdravo`.
4. Odgovori **u istom thread-u** — Senka pamti prethodne poruke (transkript
   thread-a je u bazi, preživi i restart).

Live smoke test protiv deploy-ovane funkcije (ne pravi posao, ne posta ništa):

```powershell
$env:SENKA_SLACK_LIVE='1'; $env:SLACK_GATEWAY_URL='https://<project-ref>.supabase.co/functions/v1/slack-gateway'
./scripts/secrets.ps1 run -Keys SLACK_SIGNING_SECRET -- npm run test:files -- src/slack-gateway.live.test.ts
```

## Granice (namerne)

- **Samo vlasnik.** Mention bilo kog drugog člana se ignoriše (sa razlogom u
  logu funkcije). Bot poruke se uvek ignorišu — bot ne pokreće bota.
- **Bez alata.** Model koji odgovara nema nijedan alat: sadržaj kanala je
  neproveren tekst i ne sme moći da pokrene ništa.
- **Bez odobrenja kroz Slack.** Posao koji bi tražio odobrenje ovde uopšte ne
  nastaje (nema alata); odobrenja se i dalje daju samo u Senki.
- **Najava je fiksna.** U kanal ne izlaze odgovor, diff, log ni fajl — samo
  „Gotovo / Nije uspelo" + prva linija tvoje poruke + oznaka posla.
- Troši tokene samo vlasnikov mention; Slack retry ne pravi dupli posao
  (dedupe po event id).

## Kako da isključiš

U Slack app podešavanjima: **Event Subscriptions** → off (ili obriši app).
Funkcija bez webhook-a ne radi ništa; tajne mogu ostati.
