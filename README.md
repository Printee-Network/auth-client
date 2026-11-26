# @printee-network/auth-client

Ciò che un servizio installa per parlare con `auth`: il **vocabolario dei ruoli** e la
**verifica dei token via JWKS**. Nessun segreto, nessuna chiamata a runtime verso l'IdP.

## Perché esiste

Due cose che devono essere identiche in tutti i servizi, e che copiate a mano divergono — è già
successo con due liste di label riservati che dovevano coincidere e non coincidevano:

1. **quali ruoli esistono e chi passa un controllo** (5 stringhe e una gerarchia);
2. **come si verifica un token** (issuer, audience, JWKS, rotazione delle chiavi).

Con molti servizi in arrivo, l'onboarding di un nuovo servizio deve essere "installa, configura
issuer e audience" — non "copia questi file e ricordati di aggiornarli".

## Uso

### Verificare un token in ingresso

```ts
import { AuthVerifier, isServiceIdentity } from "@printee-network/auth-client";

const verifier = new AuthVerifier({
  issuer: process.env.AUTH_ISSUER!,   // es. https://auth.<dominio>
  audience: "ordini",                  // il nome di QUESTO servizio
});

const claims = await verifier.verify(token); // lancia se firma, issuer o audience non tornano
```

**Verificare il token non basta a decidere chi entra.** Ogni utente ha un token valido: la rotta
deve dire chi ammette.

- **Un servizio si riconosce dal soggetto**: `claims.sub === "service:<clientId>"`, oppure
  `isServiceIdentity(claims)` per «un servizio qualsiasi». **Mai dal realm**: i token di servizio
  nascono `realm: "platform-admin"`, quindi il realm non distingue una persona da un servizio.
- **Il tenant sta nel claim `slug`.** Non esiste un claim `tenant`.

### Chiamare un altro servizio

```ts
import { ServiceTokenProvider } from "@printee-network/auth-client";

const tokens = new ServiceTokenProvider({
  issuer: process.env.AUTH_ISSUER!,
  clientId: process.env.AUTH_CLIENT_ID!,
  clientSecret: process.env.AUTH_CLIENT_SECRET!,
});

await tokens.forService("ordini", "acme");       // senza utente; tenant opzionale
await tokens.onBehalfOf("cataloghi", userToken); // per conto di un utente (token exchange)
```

I token di servizio restano in cache fino a poco prima della scadenza, e le richieste concorrenti
per la stessa audience condividono una sola chiamata ad `auth`.

### Strato express: chi è ammesso a ogni rotta

Un token valido dice **chi sei**, non **cosa puoi fare**. `ammessi` verifica il token e decide in un passo,
e ogni rotta dichiara chi passa; `verificaRotte`, all'avvio, rifiuta le rotte che non lo dichiarano.

```ts
import { aperta, creaAmmessi, dichiara, rifiutiNelLog, verificaRotte } from "@printee-network/auth-client";

const ammessi = creaAmmessi({
  verifier,                                            // null senza issuer: ogni richiesta riceve 401
  tenantDellaRichiesta: (req) => req.tenant?.slug,     // il tenant già risolto dal servizio
  quandoRifiuta: rifiutiNelLog(logger),                // «[auth] 403 GET /api/ordini/42: motivo · soggetto»
  //   percorso completo e senza query string (può contenere dati di una persona); prefisso: rifiutiNelLog(logger, "[renderer]")
  // realmDellePersone: "tenant-staff",               // default; un altro archivio di persone va scritto
  // quandoAmmette: (req, claims) => { … },          // dopo l'ammissione (anche async), prima del controller
});

router.get("/ordini", ammessi({ persone: "tutte" }), elenca);                 // ogni persona, nessun servizio
router.delete("/ordini/:id", ammessi({ persone: ["ADMIN"] }), elimina);       // solo quei ruoli
router.post("/ordini/:id/accetta", ammessi({ servizi: ["servizio-a"] }), accetta);
router.get("/cataloghi", ammessi({ persone: "tutte", tramite: ["servizio-b"] }), cataloghi);
router.delete("/tenant/:slug", ammessi({ servizi: ["registro"], tenant: "nessuno" }), dismetti);
router.get("/c/:link", aperta("link pubblico del catalogo"), mostra);
router.post("/webhook", dichiara("firma del fornitore", verificaFirma), ricevi);

verificaRotte(app, { modo: "avvisa" });   // poi "blocca": una rotta senza dichiarazione ferma l'avvio
app.listen(porta);
```

Le regole, tutte coperte dai test su Express 4 e 5:

- **persona o servizio si decide dal soggetto** (`service:<clientId>`), mai dal `realm` né dal ruolo. Un servizio
  si ammette per `clientId`, mai come persona;
- **niente gerarchia**: `persone` è `"tutte"` o l'elenco esatto dei ruoli;
- **tenant fail-closed**: per default il token deve avere lo slug, uguale al tenant della richiesta; se il servizio
  risolve il tenant e la richiesta non ne ha uno, non passa. `tenant: "nessuno"` per le rotte senza tenant;
- **`tramite`**: la persona passa solo con un token ottenuto per suo conto da quel servizio (claim `azp`); il token
  avuto direttamente al login non ha `azp`;
- 401 per token assente o non valido, 403 per token valido ma non ammesso; il messaggio non dice chi sarebbe
  ammesso, il motivo va a `quandoRifiuta`;
- il token si verifica **una volta per richiesta**, anche con più guard (se un middleware cambia `Authorization` in
  mezzo, si verifica quello nuovo). Ogni errore del verificatore è un 401, anche `auth` irraggiungibile al primo
  scaricamento delle chiavi, come in `createAuthentication`; ogni altro errore va all'error handler, mai un rigetto
  non gestito;
- una regola sbagliata (vuota, `servizi: []`, `tramite` senza `persone`, un ruolo in minuscolo, un `tenant` scritto
  male) è un errore alla creazione, cioè all'avvio;
- **dichiarazioni solo sulle rotte, prima del primo handler**: per ogni metodo, `verificaRotte` vuole la
  dichiarazione prima del primo handler che lo serve (un `.all()` scoperto accanto a un `.get()` dichiarato è
  scoperto). Ciò che deve girare prima, come un rate limit, si monta con `use`. Su `router.use` una dichiarazione
  varrebbe anche per i router montati dopo, e `verificaRotte` la segnala. Una sotto-app montata con `use` è segnalata,
  perché Express non ne espone le rotte; un middleware `use` che risponde da sé (file statici) non è una rotta e non
  si vede;
- `aperta` e `dichiara` vogliono il motivo scritto. Una libreria che non dipende da questo pacchetto può dichiarare
  le sue rotte con lo stesso segno, `Symbol.for("@printee-network/dichiarazione")`.

Con Express 5 `verificaRotte` non conosce il percorso su cui è montato un router e scrive `/…`; con Express 4 lo
ricostruisce (tranne i montaggi su più percorsi).

`motivoDelRifiuto(regola, claims, contesto)` è la decisione di `ammessi` senza Express: serve ai test che fotografano
chi passa ogni rotta prima e dopo una migrazione.

`createAuthentication` resta per chi lo usa. `authorize`, `authorizeAny` e `hasPermission` sono **deprecati**: la
gerarchia ammette più di quanto si legge (`authorize("SELLER")` vuol dire ogni persona) e presuppongono un
`authentication` prima. La traduzione: `authorize("ADMIN")` → `persone: ["ADMIN"]`; `authorize` di livello 1 e
`authorizeAny` con tutti i ruoli di persona → `persone: "tutte"`; gli altri `authorizeAny` → lo stesso elenco. `SERVICE` in un
`authorizeAny` ammetteva **qualunque** servizio: si traduce in `servizi` con i clientId che chiamano davvero la rotta.
`authorize("SERVICE")`, per la gerarchia, ammetteva ogni persona e ogni servizio: `persone: "tutte"` più `servizi`.

### Strato BFF (frontend Next.js)

Un BFF tiene la sessione dell'utente in due cookie `httpOnly` (`session`, `refresh`) e parla con
`auth` lato server. Le funzioni non dipendono da Next: lavorano su qualunque store di cookie con
`set` e `delete` (quello di una server action o quello di una risposta) e restituiscono decisioni,
non risposte HTTP.

```ts
import {
  AuthVerifier, ClientSessione, soloPersoneDelRealm, verificaSessione,
  sessioneDellaRichiesta, applicaRinnovo, rispostaSenzaSessione,
  scriviCookieSessione, SESSION_COOKIE, REFRESH_COOKIE,
} from "@printee-network/auth-client";

const verifier = new AuthVerifier({ issuer, audience: "ordini" });
const client = new ClientSessione({ issuer, audience: "ordini" });
const verifica = (token?: string) =>
  verificaSessione(verifier, token, soloPersoneDelRealm("tenant-staff"));

// login (server action)
const esito = await client.accedi({ realm: "tenant-staff", email, password, slug });
if (esito.ok) scriviCookieSessione(await cookies(), esito.coppia);

// proxy: verifica, rinnova se serve, applica l'esito alla risposta
const { sessione, rinnovo } = await sessioneDellaRichiesta({
  accessToken: req.cookies.get(SESSION_COOKIE)?.value,
  refreshToken: req.cookies.get(REFRESH_COOKIE)?.value,
  verifica,
  client,
});
applicaRinnovo(response.cookies, rinnovo);
```

- `soloPersoneDelRealm` scarta i token di servizio: nascono `platform-admin` e in una console di
  piattaforma aprirebbero una sessione a un servizio.
- Un refresh token **rifiutato** da `auth` fa cancellare i cookie; con `auth` irraggiungibile si
  tengono, perché torneranno buoni.
- `rispostaSenzaSessione` decide cosa fare su una rotta protetta senza sessione: le server action
  passano (le controlla l'azione), le API ricevono 401, le pagine vanno al login.
- Lo slug del tenant passato ad `accedi` non arriva mai dal client: il BFF lo ricava dal sottodominio.

## Verifica locale

Il JWKS è in cache e `auth` **non viene contattato a ogni richiesta**. Viene ri-scaricato solo
quando compare un `kid` sconosciuto, cioè a una rotazione di chiave — che quindi non richiede
alcun deploy dei consumer.

Il servizio ha solo chiavi **pubbliche**: non può forgiare token. È la differenza con
un segreto condiviso (HMAC), dove chi verifica può anche firmare.

## Ruoli

| Ruolo | Livello |
|---|---|
| `ADMIN` | 2 |
| `SELLER`, `OPERATOR`, `COMMERCIAL_RESP`, `PRODUCTION_RESP` | 1 |
| `SERVICE` | **0** |

I livelli servono solo ad `authorize`, deprecato: `ammessi` non usa la gerarchia.

I primi cinque livelli replicano esattamente quelli del backend principale: adottare il pacchetto non
cambia chi passa un controllo.

`SERVICE` sta a 0 di proposito. La gerarchia è piatta, quindi a livello 1 sarebbe intercambiabile
con SELLER e OPERATOR e un token di servizio passerebbe da solo ogni controllo non ADMIN. Le
identità di servizio si ammettono **una rotta alla volta**, e si riconoscono dal soggetto (`service:*`),
non dal claim `role`.

## Autorizzazione: dove NON sta

`ammessi()` legge un claim già firmato e lo confronta in memoria. Nessun I/O, nessuna chiamata
all'IdP. L'autorizzazione resta **distribuita**: centralizzare la decisione trasformerebbe ogni
controllo in una dipendenza di rete su un solo servizio. È una scelta deliberata, non una semplificazione.

## Installazione

```bash
npm install github:Printee-Network/auth-client#v0.6.0
```

La versione si fissa col tag. Aggiornare è cambiare il tag: per una dipendenza di autenticazione
un aggiornamento esplicito è preferibile a uno automatico.
