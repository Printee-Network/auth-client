/**
 * Il token di un header `Authorization: Bearer <token>`, o `null`. In un modulo suo perché la regola stia in un
 * posto solo: due letture diverse darebbero risposte diverse sullo stesso header.
 */
export const bearerDi = (header: string | undefined): string | null => {
  const [tipo, token] = (header ?? "").split(" ");
  return tipo === "Bearer" && token ? token : null;
};
