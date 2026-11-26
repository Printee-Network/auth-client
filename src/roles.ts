/**
 * Vocabolario dei ruoli — **unica definizione** per tutto l'ecosistema.
 *
 * Esiste perché la stessa lista copiata in N servizi diverge: è già successo con due liste di
 * label riservati che dovevano coincidere e non coincidevano. Con cinque stringhe l'incidente è
 * piccolo; con quindici servizi non lo è più.
 */
export const ROLES = [
  "ADMIN",
  "SELLER",
  "OPERATOR",
  "COMMERCIAL_RESP",
  "PRODUCTION_RESP",
  "SERVICE",
] as const;

export type Role = (typeof ROLES)[number];

// Niente gerarchia: chi è ammesso si scrive per elenco (`ammessi({ persone: [...] })`). La gerarchia di
// `authorize`, tolto in v0.7.0, ammetteva più di quanto si leggeva (`authorize("SELLER")` voleva dire ogni
// persona). `SERVICE` non è un ruolo di persona: un servizio si ammette per nome, `ammessi({ servizi: [...] })`.

/** True se la stringa è uno dei ruoli di `ROLES`, scritta esattamente così. */
export const isRole = (value: string): value is Role =>
  (ROLES as readonly string[]).includes(value);

/** Normalizza e valida. `null` invece di eccezione: un ruolo ignoto è un 403, non un 500. */
export const toRole = (value: string | undefined): Role | null => {
  const normalized = (value ?? "").toUpperCase().trim();
  return isRole(normalized) ? normalized : null;
};
