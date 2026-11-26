import type { NextFunction, Request, Response } from "express";
import { hasPermission, toRole, type Role } from "../roles";

/**
 * Stessa semantica e stessa firma dell'`authorization.ts` del backend principale: adottare il
 * pacchetto non deve richiedere di toccare le chiamate esistenti.
 *
 * Resta **locale e senza I/O**: legge un claim già firmato e lo confronta. `auth` non viene
 * contattato — l'autorizzazione non è centralizzata, e non deve diventarlo.
 */
/**
 * Il ruolo con cui si decide. Un servizio vale sempre `SERVICE`, qualunque ruolo porti il token: il
 * claim `role` di un token di servizio è quello con cui il client è stato registrato, e un client
 * registrato come `SELLER` passava `authorize("SELLER")`. Il soggetto invece è `service:<clientId>`
 * per costruzione (`isServiceIdentity`).
 */
const roleOf = (req: Request): Role | null =>
  req.user?.id?.startsWith("service:") ? "SERVICE" : toRole(req.user?.role);

/**
 * @deprecated Da v0.5.0: `creaAmmessi`. La gerarchia ammette più di quanto si legge (`authorize("SELLER")`
 * vuol dire ogni persona) e presuppone un `authentication` prima. `authorize("ADMIN")` → `persone: ["ADMIN"]`;
 * di livello 1 → `persone: "tutte"`.
 */
export const authorize = (requiredRole: Role) =>
  async function authorization(req: Request, res: Response, next: NextFunction) {
    const role = roleOf(req);

    if (!role) {
      return res.status(401).json({
        message: "Unauthorized - User not authenticated or missing role",
      });
    }

    if (!hasPermission(role, requiredRole)) {
      return res.status(403).json({
        message: "Insufficient permissions",
        requiredRole,
        yourRole: role,
      });
    }

    return next();
  };

/**
 * Autorizzazione per elenco esplicito di ruoli, senza gerarchia. Con `SERVICE` nell'elenco ammette
 * **qualunque** servizio.
 *
 * @deprecated Da v0.5.0: `creaAmmessi`, con `persone` (elenco esatto) e `servizi` (i clientId che
 * chiamano davvero, al posto di `SERVICE`).
 */
export const authorizeAny = (allowedRoles: readonly Role[]) =>
  async function authorizationAny(req: Request, res: Response, next: NextFunction) {
    const role = roleOf(req);

    if (!role) {
      return res.status(401).json({
        message: "Unauthorized - User not authenticated or missing role",
      });
    }

    if (!allowedRoles.includes(role)) {
      return res.status(403).json({
        message: "Insufficient permissions",
        requiredRoles: allowedRoles,
        yourRole: role,
      });
    }

    return next();
  };
