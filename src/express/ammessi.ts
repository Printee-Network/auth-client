import type { NextFunction, Request, RequestHandler, Response } from "express";
import { isServiceIdentity, type AuthClaims, type Realm } from "../claims";
import { isRole, toRole, type Role } from "../roles";
import { bearerDi } from "./bearer";
import { comeErrore, segna } from "./dichiarazione";

/** I ruoli di una persona: `SERVICE` non è una persona, e un servizio si ammette per nome (`servizi`). */
export type RuoloPersona = Exclude<Role, "SERVICE">;

/**
 * Chi è ammesso a una rotta. Almeno uno fra `persone` e `servizi`.
 *
 * - `persone`: `"tutte"` (ogni ruolo di persona) o l'elenco dei ruoli. Niente gerarchia: si scrive chi passa.
 * - `servizi`: i `clientId` dei servizi ammessi, riconosciuti dal soggetto `service:<clientId>`.
 * - `tramite`: solo per le persone, e solo con un token ottenuto per loro conto da uno di questi servizi
 *   (claim `azp`). Un token avuto direttamente al login non ha `azp` e non passa.
 * - `tenant`: `"dal-token"` (default) vuole lo slug nel token, uguale al tenant della richiesta;
 *   `"nessuno"` per le rotte che non riguardano un tenant.
 */
export type Regola = {
  readonly persone?: "tutte" | readonly RuoloPersona[];
  readonly servizi?: readonly string[];
  readonly tramite?: readonly string[];
  readonly tenant?: "dal-token" | "nessuno";
};

export type Rifiuto = {
  readonly stato: 401 | 403;
  readonly motivo: string;
  /** Il soggetto del token, se il token era valido. */
  readonly sub?: string;
};

export type OpzioniAmmessi = {
  /**
   * Il verificatore dei token. `null` quando il servizio non ha l'issuer configurato: nessun token è
   * verificabile, e ogni richiesta riceve 401. Lo dice il servizio all'avvio; qui non c'è un percorso alternativo.
   */
  readonly verifier: { verify(token: string): Promise<AuthClaims> } | null;
  /**
   * Il tenant che il servizio ha già risolto per questa richiesta (dal sottodominio, per esempio). Se c'è,
   * lo slug del token deve coincidere, e una richiesta senza tenant risolto è rifiutata. Senza questa
   * funzione il tenant è quello del token.
   */
  readonly tenantDellaRichiesta?: (req: Request) => string | undefined;
  /** L'archivio delle persone di questo servizio. Default `tenant-staff`. */
  readonly realmDellePersone?: Realm;
  /**
   * Dopo l'ammissione, con il token verificato: per esempio i campi che i controller del servizio leggono.
   * Può essere async: si aspetta prima di `next()`, e un suo errore va all'error handler.
   */
  readonly quandoAmmette?: (req: Request, claims: AuthClaims) => unknown;
  /** A ogni rifiuto, per il log del servizio. Può essere async; un suo errore va all'error handler. */
  readonly quandoRifiuta?: (req: Request, rifiuto: Rifiuto) => unknown;
};

const PREFISSO_SERVIZIO = "service:";

const ruoloAmmesso = (persone: Regola["persone"], ruolo: string | undefined): boolean => {
  const role = toRole(ruolo);
  if (!role || role === "SERVICE" || !persone) return false;
  return persone === "tutte" || persone.includes(role);
};

/** Un elenco di stringhe: da JS, o da un oggetto costruito a parte, può arrivare altro. */
const elencoDi = (valore: unknown): valore is readonly string[] =>
  Array.isArray(valore) && valore.every((voce) => typeof voce === "string");

/** Una regola sbagliata è un errore di configurazione: si scopre all'avvio, non alla prima richiesta. */
const CHIAVI_DELLA_REGOLA: readonly string[] = ["persone", "servizi", "tramite", "tenant"];

/** Un clientId si scrive com'è registrato: senza `service:` e senza spazi, o non combacia mai col soggetto. */
const clientIdScorretto = (id: string): boolean => !id || /\s/.test(id) || id.startsWith(PREFISSO_SERVIZIO);

const PROBLEMI_DELLA_REGOLA: ReadonlyArray<readonly [(r: Regola) => boolean, string]> = [
  [(r) => typeof r !== "object" || r === null || Array.isArray(r), "la regola è un oggetto, per esempio `{ persone: \"tutte\" }`"],
  // Una chiave scritta male (`tramit`) sarebbe ignorata e la regola più larga di quanto si legge.
  [(r) => Object.keys(r as object).some((chiave) => !CHIAVI_DELLA_REGOLA.includes(chiave)), `chiave sconosciuta: le chiavi sono ${CHIAVI_DELLA_REGOLA.join(", ")}`],
  [(r) => !r.persone && !r.servizi, "serve almeno uno fra `persone` e `servizi`"],
  [(r) => r.persone !== undefined && r.persone !== "tutte" && !elencoDi(r.persone), "`persone` è `\"tutte\"` o un elenco di ruoli"],
  [(r) => elencoDi(r.persone) && r.persone.length === 0, "`persone` vuoto non ammette nessuno: togliere la chiave"],
  // Il confronto a runtime è esatto: un ruolo scritto in minuscolo non ammetterebbe nessuno.
  [(r) => elencoDi(r.persone) && r.persone.some((ruolo: string) => !isRole(ruolo) || ruolo === "SERVICE"), "`persone` contiene un ruolo che non è di persona (o non è scritto come in `ROLES`)"],
  [(r) => r.servizi !== undefined && !elencoDi(r.servizi), "`servizi` è un elenco di clientId"],
  [(r) => elencoDi(r.servizi) && r.servizi.length === 0, "`servizi` vuoto non ammette nessuno: togliere la chiave"],
  [(r) => elencoDi(r.servizi) && r.servizi.some(clientIdScorretto), "`servizi` contiene un clientId vuoto, con spazi o col prefisso `service:`"],
  [(r) => r.tramite !== undefined && !elencoDi(r.tramite), "`tramite` è un elenco di clientId"],
  [(r) => r.tramite !== undefined && !r.persone, "`tramite` riguarda le persone: senza `persone` non ha senso"],
  [(r) => elencoDi(r.tramite) && r.tramite.length === 0, "`tramite` vuoto non ammette nessuno: togliere la chiave"],
  [(r) => elencoDi(r.tramite) && r.tramite.some(clientIdScorretto), "`tramite` contiene un clientId vuoto, con spazi o col prefisso `service:`"],
  [(r) => r.tenant !== undefined && r.tenant !== "dal-token" && r.tenant !== "nessuno", "`tenant` è `\"dal-token\"` o `\"nessuno\"`"],
];

/** Chi passa, in parole: la descrizione della dichiarazione. */
const descrizioneDi = (regola: Regola): string =>
  [
    regola.persone && `persone: ${regola.persone === "tutte" ? "tutte" : regola.persone.join(", ")}`,
    regola.servizi && `servizi: ${regola.servizi.join(", ")}`,
    regola.tramite && `tramite: ${regola.tramite.join(", ")}`,
    regola.tenant === "nessuno" && "senza tenant",
  ]
    .filter(Boolean)
    .join(" · ");

/**
 * La regola controllata e **copiata**: un elenco condiviso e modificato dopo la creazione non cambia chi passa.
 * Una regola sbagliata è un errore di configurazione, che si scopre all'avvio.
 */
const regolaValida = (regola: Regola, chi: string): Regola => {
  const problema = PROBLEMI_DELLA_REGOLA.find(([haIlProblema]) => haIlProblema(regola));
  if (problema) throw new Error(`${chi}(${JSON.stringify(regola)}): ${problema[1]}`);
  const copia = <T>(elenco: readonly T[] | undefined) => elenco && Object.freeze([...elenco]);
  return Object.freeze({
    ...regola,
    persone: regola.persone === "tutte" ? "tutte" : copia(regola.persone),
    servizi: copia(regola.servizi),
    tramite: copia(regola.tramite),
  });
};

export type ContestoDellaRichiesta = {
  readonly realmDellePersone: Realm;
  /**
   * Il tenant della richiesta, obbligatorio perché i tre casi sono diversi: `null` se il servizio non risolve
   * il tenant (vale quello del token), `""` se lo risolve ma questa richiesta non ne ha, altrimenti lo slug.
   */
  readonly tenantDellaRichiesta: string | null;
};

/**
 * La decisione su una regola già controllata. Persona o servizio si decide dal soggetto, mai dal `realm`: i
 * token di servizio nascono `platform-admin`, quindi il realm non distingue. Il realm resta una dimensione
 * delle persone.
 */
const motivoPer = (
  regola: Regola,
  claims: AuthClaims,
  contesto: ContestoDellaRichiesta,
): string | null => {
  const servizio = isServiceIdentity(claims);
  const clientId = claims.sub.slice(PREFISSO_SERVIZIO.length);
  const controlli: ReadonlyArray<readonly [boolean, string]> = [
    [servizio && !(regola.servizi ?? []).includes(clientId), `il servizio ${clientId} non è ammesso`],
    [!servizio && !regola.persone, "rotta riservata ai servizi"],
    [!servizio && claims.realm !== contesto.realmDellePersone, "persona di un altro archivio"],
    [!servizio && !ruoloAmmesso(regola.persone, claims.role), "ruolo non ammesso"],
    [
      !servizio && regola.tramite !== undefined && !(claims.azp && regola.tramite.includes(claims.azp)),
      "token non ottenuto tramite un servizio ammesso",
    ],
    [regola.tenant !== "nessuno" && !claims.slug, "il token non indica un tenant"],
    [regola.tenant !== "nessuno" && contesto.tenantDellaRichiesta === "", "la richiesta non ha un tenant risolto"],
    [
      regola.tenant !== "nessuno" &&
        contesto.tenantDellaRichiesta !== null &&
        contesto.tenantDellaRichiesta !== claims.slug,
      "il token è di un altro tenant",
    ],
  ];
  return controlli.find(([nonPassa]) => nonPassa)?.[1] ?? null;
};

/**
 * Il motivo per cui un token **valido** non passa questa regola, o `null` se passa: la decisione di `ammessi`
 * senza Express, per i test che fotografano chi passa ogni rotta. Controlla la regola come `ammessi`.
 */
export const motivoDelRifiuto = (regola: Regola, claims: AuthClaims, contesto: ContestoDellaRichiesta): string | null =>
  motivoPer(regolaValida(regola, "motivoDelRifiuto"), claims, contesto);

const MESSAGGIO: Record<Rifiuto["stato"], string> = {
  401: "Accesso non autenticato: token mancante o non valido",
  403: "Non hai i permessi per questa operazione",
};

/**
 * Crea `ammessi`, il guard che **verifica il token e decide** in un passo solo. Si crea una volta per
 * servizio, con il verificatore e il modo in cui il servizio conosce il tenant della richiesta.
 *
 * ```ts
 * const ammessi = creaAmmessi({ verifier, tenantDellaRichiesta: (req) => req.tenant?.slug });
 * router.get("/ordini", ammessi({ persone: "tutte" }), elenca);
 * router.post("/ordini/:id/accetta", ammessi({ servizi: ["servizio-a"] }), accetta);
 * ```
 *
 * Il token si verifica una volta per richiesta anche se più guard lo chiedono. Risposte: 401 per token
 * assente o non valido, 403 per token valido ma non ammesso. Un errore inatteso va all'error handler.
 */
export const creaAmmessi = (opzioni: OpzioniAmmessi) => {
  const realmDellePersone = opzioni.realmDellePersone ?? "tenant-staff";
  const verificati = new WeakMap<Request, { readonly token: string | null; readonly claims: Promise<AuthClaims | null> }>();

  /**
   * Il token verificato una volta per richiesta. La memo vale solo per lo stesso token: se un middleware
   * cambiasse `Authorization` fra due guard, il secondo verificherebbe quello nuovo.
   *
   * Ogni errore del verificatore è un 401, anche `auth` irraggiungibile al primo scaricamento delle chiavi:
   * come `createAuthentication`, e il verificatore non distingue (avvolge tutto in `InvalidTokenError`).
   */
  const claimsDi = (req: Request): Promise<AuthClaims | null> => {
    const token = bearerDi(req.headers.authorization);
    const giàVerificato = verificati.get(req);
    if (giàVerificato && giàVerificato.token === token) return giàVerificato.claims;
    // Anche un verificatore che lancia in modo sincrono dà 401, non 500.
    const verifier = opzioni.verifier;
    const claims =
      token && verifier
        ? Promise.resolve(token).then((t) => verifier.verify(t)).catch(() => null)
        : Promise.resolve(null);
    verificati.set(req, { token, claims });
    return claims;
  };

  const rifiuta = async (req: Request, res: Response, rifiuto: Rifiuto) => {
    await opzioni.quandoRifiuta?.(req, rifiuto);
    return res.status(rifiuto.stato).json({ message: MESSAGGIO[rifiuto.stato] });
  };

  return (regolaScritta: Regola): RequestHandler => {
    const regola = regolaValida(regolaScritta, "ammessi");

    const guard = async (req: Request, res: Response, next: NextFunction) => {
      try {
        const claims = await claimsDi(req);
        // Il motivo nel log distingue un guasto di configurazione da un token sbagliato; al client va lo stesso 401.
        if (!claims) {
          const motivo = opzioni.verifier ? "token mancante o non valido" : "verificatore non configurato (issuer assente)";
          return await rifiuta(req, res, { stato: 401, motivo });
        }

        const motivo = motivoPer(regola, claims, {
          realmDellePersone,
          tenantDellaRichiesta: opzioni.tenantDellaRichiesta ? opzioni.tenantDellaRichiesta(req) ?? "" : null,
        });
        if (motivo) return await rifiuta(req, res, { stato: 403, motivo, sub: claims.sub });

        req.user = {
          id: claims.sub,
          email: claims.email ?? "",
          role: claims.role ?? "",
          slug: claims.slug,
          realm: claims.realm,
          azp: claims.azp,
        };
        await opzioni.quandoAmmette?.(req, claims);
        return next();
      } catch (errore) {
        return next(comeErrore(errore));
      }
    };

    return segna(guard, { tipo: "ammessi", descrizione: descrizioneDi(regola) });
  };
};
