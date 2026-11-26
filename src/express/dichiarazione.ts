import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Il segno che un middleware **dichiara chi è ammesso** a una rotta. `verificaRotte` lo cerca su ogni
 * rotta montata.
 *
 * È un `Symbol.for`, cioè globale per nome e non legato a questo pacchetto: una libreria che non dipende
 * da `auth-client` (per esempio quella che monta `/health`) può dichiarare le sue rotte con lo stesso segno.
 */
export const DICHIARAZIONE = Symbol.for("@printee-network/dichiarazione");

export type Dichiarazione = {
  /** `ammessi`: token verificato qui; `aperta`: nessun controllo, di proposito; `dichiara`: un guard del servizio. */
  readonly tipo: "ammessi" | "aperta" | "dichiara";
  /** Chi passa, in parole: per chi ispeziona la rotta (debug, strumenti). */
  readonly descrizione: string;
};

export const segna = <H extends RequestHandler>(handler: H, dichiarazione: Dichiarazione): H =>
  Object.assign(handler, { [DICHIARAZIONE]: dichiarazione });

const TIPI: readonly string[] = ["ammessi", "aperta", "dichiara"];

/**
 * La dichiarazione di un handler, solo se ha la forma giusta: il segno è globale, e un valore qualunque messo
 * da un'altra libreria (`false`, `null`) non conta come dichiarazione.
 */
export const dichiarazioneDi = (handler: unknown): Dichiarazione | undefined => {
  const valore =
    typeof handler === "function" ? (handler as unknown as { [DICHIARAZIONE]?: unknown })[DICHIARAZIONE] : undefined;
  const d = valore as Partial<Dichiarazione> | null | undefined;
  return typeof d === "object" && d !== null && TIPI.includes(d.tipo as string) && typeof d.descrizione === "string"
    ? (d as Dichiarazione)
    : undefined;
};

/**
 * L'errore da passare a `next`. Un valore falso (`throw undefined`, `Promise.reject(null)`) dato a `next` così
 * com'è significherebbe «nessun errore», e la richiesta arriverebbe al controller protetto.
 */
export const comeErrore = (errore: unknown): unknown => errore || new Error("guard interrotto senza un errore");

const conMotivo = (motivo: string, funzione: string): string => {
  if (!motivo.trim()) throw new Error(`${funzione}: serve il motivo, scritto per chi legge la rotta`);
  return motivo.trim();
};

/**
 * Una rotta **senza token, di proposito**: il motivo resta scritto accanto alla rotta, e `verificaRotte`
 * la conta come dichiarata. Non controlla niente: è una dichiarazione, non un guard.
 */
export const aperta = (motivo: string): RequestHandler =>
  segna((_req: Request, _res: Response, next: NextFunction) => next(), {
    tipo: "aperta",
    descrizione: conMotivo(motivo, "aperta"),
  });

/**
 * Un guard **del servizio** (una chiave API, una firma di webhook) che `ammessi` non sa esprimere, con la
 * descrizione di chi ammette. Il guard resta quello: qui si aggiunge solo la dichiarazione, e un suo
 * rigetto arriva all'error handler invece di restare non gestito (Express 4 non lo intercetta). `next` parte una
 * volta sola: un guard che chiama `next()` e poi rigetta non fa ripartire l'error handler a risposta già data.
 */
export const dichiara = (descrizione: string, guard: RequestHandler): RequestHandler => {
  // Un guard assente (import circolare, array di middleware) si scopre all'avvio, non alla prima richiesta.
  if (typeof guard !== "function") throw new Error(`dichiara(${JSON.stringify(descrizione)}): il guard è una funzione middleware`);
  return segna(
    (req: Request, res: Response, next: NextFunction) => {
      let chiamato = false;
      const unaVolta: NextFunction = (errore?: unknown) => {
        if (chiamato) return;
        chiamato = true;
        next(errore);
      };
      try {
        Promise.resolve(guard(req, res, unaVolta)).catch((errore) => unaVolta(comeErrore(errore)));
      } catch (errore) {
        unaVolta(comeErrore(errore));
      }
    },
    { tipo: "dichiara", descrizione: conMotivo(descrizione, "dichiara") },
  );
};
