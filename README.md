# Groepsreis Planner

Deelbare webapp om een groepsvakantie samen te plannen. Eén link, geen accounts.

- **Opties**: verblijven, vluchten, auto's en activiteiten met link, totaalprijs (→ prijs p.p.), max. personen, minimumleeftijd en notities. Waarschuwt als een plek te klein is, de leeftijdsgrens niet klopt of boven budget zit.
- **Stemmen**: 👍/👎 per persoon, sorteren op stemmen, prijs of status.
- **Status**: Idee → Favoriet → Gekozen → Geboekt (of Afgevallen).
- **Budget**: kosten p.p. van gekozen/geboekte opties t.o.v. budget (optioneel zonder vluchten).
- **Uitgaven**: wie heeft wat betaald, verdeeld over wie; de app rekent uit wie wie terugbetaalt.
- **Checklist**: standaardtaken (vluchten, huurauto, verzekering, ID…), toewijzen en deadline.
- **Activiteit**: laatste wijzigingen; de pagina ververst zichzelf elke 8 seconden.

Boeken gebeurt via de externe links (Booking, Airbnb, …): de app verwerkt geen betalingen.

## Techniek

Node 22 zonder dependencies (ingebouwde `node:sqlite`), vanilla JS-frontend. Alle data staat in `/data/planner.db` (Docker-volume).

| Env-variabele | Standaard | Uitleg |
|---|---|---|
| `PORT` | `3000` | Poort in de container |
| `DATA_DIR` | `/data` | Map voor de SQLite-database |
| `CREATE_CODE` | leeg | Als gezet: alleen wie deze code kent kan een nieuwe trip aanmaken. Aanrader op een publiek domein. |

## Lokaal draaien

```bash
npm start            # http://localhost:3000
npm test             # API-tests
# of met Docker
docker build -t groepsreis-planner . && docker run -p 3000:3000 -v planner:/data groepsreis-planner
```

## Deployen op Dokploy

1. Dokploy → **Create Service → Compose** (of Application met build type *Dockerfile*).
2. Provider **GitHub**, kies deze repo, branch `main`, compose path `./docker-compose.yml`.
3. **Environment**: zet eventueel `CREATE_CODE=<geheime code>`.
4. **Domains** → Add domain: service `app`, container port `3000`, HTTPS aan (Let's Encrypt).
5. **Deploy**. De data blijft bewaard in het volume `planner-data`, ook na een redeploy.

Deel daarna de link van een trip (`https://jouw-domein/t/<id>`) in de groepsapp. Iedereen met die link kan meekijken en meebewerken.
