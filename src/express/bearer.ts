/**
 * Il token di un header `Authorization: Bearer <token>`, o `null`. Una funzione sola per `createAuthentication`
 * e `ammessi`: due letture diverse darebbero risposte diverse sullo stesso header.
 */
export const bearerDi = (header: string | undefined): string | null => {
  const [tipo, token] = (header ?? "").split(" ");
  return tipo === "Bearer" && token ? token : null;
};
