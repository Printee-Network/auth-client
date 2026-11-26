import type { Request } from "express";
import type { Rifiuto } from "./ammessi";

/**
 * Un `quandoRifiuta` che scrive ogni rifiuto nel log del servizio, nello stesso formato in tutti i servizi:
 *
 * `[auth] 403 GET /api/ordini/42: ruolo non ammesso · service:servizio-a`
 *
 * Il percorso è quello completo (`baseUrl` + `path`: dentro un router `path` da solo è relativo) e **senza la
 * query string**, che può contenere dati di una persona.
 */
export const rifiutiNelLog =
  (logger: { warn(messaggio: string): unknown }, prefisso = "[auth]") =>
  (req: Request, rifiuto: Rifiuto): void => {
    logger.warn(
      `${prefisso} ${rifiuto.stato} ${req.method} ${req.baseUrl ?? ""}${req.path}: ${rifiuto.motivo}` +
        (rifiuto.sub ? ` · ${rifiuto.sub}` : ""),
    );
  };
