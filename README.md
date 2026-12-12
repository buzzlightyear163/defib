# DEFIB ($DEFIB)

**Only fires when the chart flatlines.**

$DEFIB launchas på **pump.fun** (SOL-par). Coinets creator fees laddar motor-plånboken. Motorn läser varje trade och avfyrar en chock, alltså ett köp av $DEFIB, bara när:

1. **Flatline:** ingen riktig köpare på 30 sekunder, eller
2. **Steg:** priset ligger 5 % under toppen sedan senaste chocken.

Varje chock köper exakt N tokens och bränner exakt N tokens **i samma transaktion**. Motorn säljer aldrig.

- Sajt: `site/` (statisk, deployas av Vercel). Källa: `src/index.src.html`, bygg med `python3 build.py`.
- Motor: `engine/` (körs av GitHub Actions dygnet runt, `.github/workflows/engine.yml`).
- Data: grenen `data` innehåller `state.json` (laddning, status, chock-logg). Sajten läser den därifrån.
- Selftest: `.github/workflows/selftest.yml` simulerar claim och chocker mot mainnet utan att signera något. Resultatet hamnar i grenen `selftest`.

## Reglerna (`engine/config.json`)
| Regel | Värde |
|---|---|
| Flatline | 30 s utan riktigt köp |
| Riktigt köp | minst 0,1 SOL, inte MEV, inte bundle, inte en bot med 30+ trades i timmen, inte motorn själv |
| Steg | −5 % från toppen sedan senaste chocken |
| Armeras vid | 0,3 % av poolens SOL (minst 0,1 SOL) |
| Största chock | 1,5 % av poolens SOL |
| Paus mellan chocker | 60 s |
| Reserv i plånboken | 0,05 SOL för transaktionsavgifter |

Fees claimas varannan minut, och direkt om det är claimen som fattas för att armera.

## Dry run (12 dec 2026)
Reglerna kördes på en riktig timme av en pump.fun-runner på $0,87M (12:17–13:17), med fees på 0,70 % och coinets egen volymmotor bortplockad: **6 chocker** (1 flatline, 5 steg), 16,2 SOL köpt, 0,124 % av supply bränt, längsta väntan 12 minuter. Datan ligger i `data/dryrun.json`.

## Launch, steg för steg
1. Skapa en ny plånbok för motorn (t.ex. i Phantom). Den blir coinets creator, så creator fees går dit.
2. Skicka mig CA:n och motor-plånbokens adress. Jag lägger in dem i `engine/config.json`, och då startar motorn.
3. Lägg motor-plånbokens privata nyckel som GitHub-secret **DEFIB_KEY**: repo → Settings → Secrets and variables → Actions → New repository secret. Klistra aldrig in nyckeln i en chatt.
4. Launcha på pump.fun **från motor-plånboken** med den förgenererade CA:n. SOL-par.
5. Lämna minst 0,05 SOL i plånboken för avgifter.
6. Valfritt men rekommenderat: en Helius-RPC som secret **RPC_URL** (stabilare än gratis-RPC:n när motorn läser var 2:a sekund).

Utan DEFIB_KEY bara tittar motorn: sajten visar laddning, tystnad och steg live, men inget köps.
