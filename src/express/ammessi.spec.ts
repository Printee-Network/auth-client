import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { AuthClaims } from "../claims";
import { creaAmmessi, motivoDelRifiuto, type Regola } from "./ammessi";
import { rifiutiNelLog } from "./rifiutiNelLog";

/** Le stesse prove su Express 4 e su Express 5: la libreria li supporta entrambi. */
const EXPRESS = [
  ["Express 4", require("express")],
  ["Express 5", require("express5")],
] as const;

const persona = (extra: Partial<AuthClaims> = {}): AuthClaims => ({
  sub: "3418c639-0493-4000-8cbb-99ac174ba744",
  aud: "api",
  realm: "tenant-staff",
  role: "SELLER",
  slug: "acme",
  iss: "https://idp.example.com",
  exp: 9_999_999_999,
  ...extra,
});
const servizio = (clientId: string, extra: Partial<AuthClaims> = {}): AuthClaims => ({
  ...persona(),
  sub: `service:${clientId}`,
  realm: "platform-admin",
  role: "SERVICE",
  azp: clientId,
  ...extra,
});

describe.each(EXPRESS)("ammessi su %s", (_nome, express) => {
  let server: Server;
  let base: string;
  const tokens = new Map<string, AuthClaims>();
  const verifiche = jest.fn();
  const rifiuti: string[] = [];

  const ammessi = creaAmmessi({
    verifier: {
      verify: async (token) => {
        verifiche(token);
        if (token === "esplode") throw new Error("JWKS irraggiungibile");
        const claims = tokens.get(token);
        if (!claims) throw new Error("firma non valida");
        return claims;
      },
    },
    tenantDellaRichiesta: (req) => (req as unknown as { tenant?: { slug?: string } }).tenant?.slug,
    quandoRifiuta: (_req, rifiuto) => rifiuti.push(rifiuto.motivo),
  });

  const ROTTE: Record<string, Regola> = {
    "/tutte": { persone: "tutte" },
    "/admin": { persone: ["ADMIN"] },
    "/servizio": { servizi: ["servizio-a"] },
    "/misto": { persone: ["ADMIN"], servizi: ["servizio-a"] },
    "/tramite": { persone: "tutte", tramite: ["servizio-b"] },
    "/senza-tenant": { servizi: ["registro"], tenant: "nessuno" },
  };

  beforeAll(async () => {
    const app = express();
    // Come il middleware che risolve il tenant nel servizio: il tenant si risolve prima, `ammessi` controlla.
    app.use((req: any, _res: unknown, next: () => void) => {
      const slug = req.headers["x-tenant"];
      if (slug) req.tenant = { slug };
      next();
    });
    Object.entries(ROTTE).forEach(([percorso, regola]) =>
      app.get(percorso, ammessi(regola), (req: any, res: any) => res.json({ utente: req.user?.id })),
    );
    app.get("/doppio", ammessi({ persone: "tutte" }), ammessi({ persone: ["SELLER"] }), (_req: unknown, res: any) =>
      res.json({}),
    );
    app.use((_errore: unknown, _req: unknown, res: any, _next: unknown) => res.status(500).json({ message: "guasto" }));
    server = app.listen(0);
    await new Promise((pronto) => server.once("listening", pronto));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((chiuso) => server.close(chiuso)));
  beforeEach(() => {
    tokens.clear();
    verifiche.mockClear();
    rifiuti.length = 0;
  });

  const chiama = async (percorso: string, claims?: AuthClaims | string, tenant: string | null = "acme") => {
    const token = typeof claims === "string" ? claims : claims ? `t${tokens.size}` : undefined;
    if (claims && typeof claims !== "string") tokens.set(token!, claims);
    const headers: Record<string, string> = {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(tenant ? { "x-tenant": tenant } : {}),
    };
    const risposta = await fetch(`${base}${percorso}`, { headers });
    return { stato: risposta.status, corpo: (await risposta.json()) as { message?: string; utente?: string } };
  };

  describe("401", () => {
    it("senza token", async () => {
      expect((await chiama("/tutte")).stato).toBe(401);
    });
    it("con un token non valido", async () => {
      expect((await chiama("/tutte", "falso")).stato).toBe(401);
    });
    it("se il verificatore fallisce (JWKS irraggiungibile), senza rigetti non gestiti", async () => {
      expect((await chiama("/tutte", "esplode")).stato).toBe(401);
    });
  });

  describe("persone", () => {
    it.each(["ADMIN", "SELLER", "OPERATOR", "COMMERCIAL_RESP", "PRODUCTION_RESP"] as const)(
      "`tutte` ammette %s e imposta req.user",
      async (role) => {
        const { stato, corpo } = await chiama("/tutte", persona({ role }));
        expect(stato).toBe(200);
        expect(corpo.utente).toBe(persona().sub);
      },
    );
    it("un elenco di ruoli è esatto, senza gerarchia", async () => {
      expect((await chiama("/admin", persona({ role: "ADMIN" }))).stato).toBe(200);
      expect((await chiama("/admin", persona({ role: "SELLER" }))).stato).toBe(403);
    });
    it("una persona senza ruolo, o con un ruolo ignoto, non passa", async () => {
      expect((await chiama("/tutte", persona({ role: undefined }))).stato).toBe(403);
      expect((await chiama("/tutte", persona({ role: "BOSS" as never }))).stato).toBe(403);
    });
    it("una persona di un altro archivio non passa, anche ADMIN", async () => {
      expect((await chiama("/tutte", persona({ realm: "op-customers", role: "ADMIN" }))).stato).toBe(403);
    });
    it("una persona non passa una rotta di soli servizi, anche ADMIN", async () => {
      expect((await chiama("/servizio", persona({ role: "ADMIN" }))).stato).toBe(403);
      expect(rifiuti).toContain("rotta riservata ai servizi");
    });
  });

  describe("servizi", () => {
    it("ammette il servizio dell'elenco", async () => {
      expect((await chiama("/servizio", servizio("servizio-a"))).stato).toBe(200);
    });
    it("rifiuta un altro servizio", async () => {
      expect((await chiama("/servizio", servizio("servizio-b"))).stato).toBe(403);
    });
    it("un servizio non passa come persona, qualunque ruolo e realm porti il token", async () => {
      const travestito = servizio("servizio-b", { role: "ADMIN", realm: "tenant-staff" });
      expect((await chiama("/tutte", travestito)).stato).toBe(403);
      expect((await chiama("/admin", travestito)).stato).toBe(403);
    });
    it("persone e servizi insieme", async () => {
      expect((await chiama("/misto", servizio("servizio-a"))).stato).toBe(200);
      expect((await chiama("/misto", persona({ role: "ADMIN" }))).stato).toBe(200);
      expect((await chiama("/misto", persona())).stato).toBe(403);
    });
  });

  describe("tramite", () => {
    it("ammette una persona col token ottenuto dal servizio indicato", async () => {
      expect((await chiama("/tramite", persona({ azp: "servizio-b" }))).stato).toBe(200);
    });
    it("rifiuta il token del login (senza azp) e quello di un altro servizio", async () => {
      expect((await chiama("/tramite", persona())).stato).toBe(403);
      expect((await chiama("/tramite", persona({ azp: "altro" }))).stato).toBe(403);
    });
  });

  describe("tenant, fail-closed", () => {
    it("rifiuta il token di un altro tenant", async () => {
      expect((await chiama("/tutte", persona({ slug: "altro" }))).stato).toBe(403);
      expect(rifiuti).toContain("il token è di un altro tenant");
    });
    it("rifiuta un token senza slug", async () => {
      expect((await chiama("/tutte", persona({ slug: undefined }))).stato).toBe(403);
    });
    it("rifiuta se la richiesta non ha un tenant risolto, col motivo giusto", async () => {
      expect((await chiama("/tutte", persona(), null)).stato).toBe(403);
      expect(rifiuti).toEqual(["la richiesta non ha un tenant risolto"]);
    });
    it("`tenant: \"nessuno\"` non guarda il tenant", async () => {
      expect((await chiama("/senza-tenant", servizio("registro", { slug: undefined }), null)).stato).toBe(200);
    });
  });

  it("il token si verifica una volta sola anche con due guard", async () => {
    expect((await chiama("/doppio", persona())).stato).toBe(200);
    expect(verifiche).toHaveBeenCalledTimes(1);
  });

  it("se il token cambia fra due guard, il secondo verifica quello nuovo", async () => {
    const app = express();
    tokens.set("admin", persona({ role: "ADMIN" }));
    tokens.set("venditore", persona({ role: "SELLER" }));
    app.use((req: any, _res: unknown, next: () => void) => {
      req.tenant = { slug: "acme" };
      next();
    });
    app.get(
      "/x",
      ammessi({ persone: "tutte" }),
      (req: any, _res: unknown, next: () => void) => {
        req.headers.authorization = "Bearer venditore";
        next();
      },
      ammessi({ persone: ["ADMIN"] }),
      (_req: unknown, res: any) => res.json({}),
    );
    const altro = app.listen(0);
    await new Promise((pronto) => altro.once("listening", pronto));
    const porta = (altro.address() as AddressInfo).port;
    const risposta = await fetch(`http://127.0.0.1:${porta}/x`, { headers: { authorization: "Bearer admin" } });
    await new Promise((chiuso) => altro.close(chiuso));
    expect(risposta.status).toBe(403);
  });

  it("i messaggi non dicono chi sarebbe ammesso", async () => {
    const { corpo } = await chiama("/servizio", servizio("servizio-b"));
    expect(corpo.message).not.toContain("servizio-a");
  });
});

describe("regole valide non sono rifiutate", () => {
  const ammessi = creaAmmessi({ verifier: { verify: async () => persona() } });
  it.each<[string, Regola]>([
    ["tutto insieme", { persone: ["ADMIN", "SELLER"], servizi: ["a"], tramite: ["b"], tenant: "nessuno" }],
    ["elenco congelato", { persone: Object.freeze(["ADMIN"] as const) }],
    ["chiavi a undefined", { persone: "tutte", servizi: undefined, tramite: undefined, tenant: undefined }],
  ])("%s", (_nome, regola) => {
    expect(() => ammessi(regola)).not.toThrow();
  });
});

describe("regole sbagliate: errore alla creazione, non alla prima richiesta", () => {
  const ammessi = creaAmmessi({ verifier: { verify: async () => persona() } });
  it.each<[string, Regola]>([
    ["vuota", {}],
    ["persone vuoto", { persone: [] }],
    ["servizi vuoto", { servizi: [] }],
    ["clientId vuoto", { servizi: [" "] }],
    ["tramite senza persone", { servizi: ["a"], tramite: ["b"] }],
    ["tramite vuoto", { persone: "tutte", tramite: [] }],
    ["SERVICE fra le persone", { persone: ["SERVICE" as never] }],
    ["ruolo in minuscolo", { persone: ["admin" as never] }],
    ["persone scritto male", { persone: "tutti" as never }],
    ["servizi non elenco", { servizi: "servizio-a" as never }],
    ["tenant scritto male", { servizi: ["a"], tenant: "nesuno" as never }],
    ["chiave scritta male", { persone: "tutte", tramit: ["x"] } as never],
    ["clientId col prefisso", { servizi: ["service:a"] }],
    ["clientId con spazi", { servizi: [" a "] }],
    ["clientId con spazi in mezzo", { servizi: ["servizio a"] }],
    ["regola assente", undefined as never],
    ["regola null", null as never],
    ["regola array", [] as never],
    ["regola stringa", "tutte" as never],
    ["tramite col prefisso", { persone: "tutte", tramite: ["service:a"] }],
  ])("%s", (_nome, regola) => {
    expect(() => ammessi(regola)).toThrow();
  });
});

describe("motivoDelRifiuto, senza Express", () => {
  const contesto = (tenantDellaRichiesta: string | null) => ({ realmDellePersone: "tenant-staff" as const, tenantDellaRichiesta });

  it("tenant della richiesta null: vale quello del token", () => {
    expect(motivoDelRifiuto({ persone: "tutte" }, persona(), contesto(null))).toBeNull();
  });
  it("tenant della richiesta vuoto: la richiesta non ha un tenant", () => {
    expect(motivoDelRifiuto({ persone: "tutte" }, persona(), contesto(""))).toBe("la richiesta non ha un tenant risolto");
  });
  it("tenant della richiesta diverso: rifiutato", () => {
    expect(motivoDelRifiuto({ persone: "tutte" }, persona(), contesto("altro"))).toBe("il token è di un altro tenant");
  });
  it("un servizio fuori elenco, col suo motivo", () => {
    expect(motivoDelRifiuto({ servizi: ["a"] }, servizio("b"), contesto("acme"))).toBe("il servizio b non è ammesso");
  });
});

describe.each(EXPRESS)("un errore con valore falso non fa passare la richiesta, su %s", (_nome, express) => {
  it.each([undefined, null, "", 0])("tenantDellaRichiesta lancia %p: 500, non 200", async (valore) => {
    const ammessi = creaAmmessi({
      verifier: { verify: async () => persona({ role: "SELLER" }) },
      tenantDellaRichiesta: () => {
        throw valore;
      },
    });
    const app = express();
    const controller = jest.fn((_req: unknown, res: any) => res.json({}));
    app.get("/x", ammessi({ persone: ["ADMIN"] }), controller);
    app.use((_errore: unknown, _req: unknown, res: any, _next: unknown) => res.status(500).json({}));
    const server = app.listen(0);
    await new Promise((pronto) => server.once("listening", pronto));
    const porta = (server.address() as AddressInfo).port;
    const risposta = await fetch(`http://127.0.0.1:${porta}/x`, { headers: { authorization: "Bearer t" } });
    await new Promise((chiuso) => server.close(chiuso));
    expect(risposta.status).toBe(500);
    expect(controller).not.toHaveBeenCalled();
  });
});

describe.each(EXPRESS)("callback e verificatori che falliscono, su %s", (_nome, express) => {
  const prova = async (opzioni: Partial<Parameters<typeof creaAmmessi>[0]>, regola: Regola = { persone: "tutte" }) => {
    const ammessi = creaAmmessi({ verifier: { verify: async () => persona() }, ...opzioni });
    const app = express();
    const controller = jest.fn((_req: unknown, res: any) => res.json({}));
    app.get("/x", ammessi(regola), controller);
    app.use((_errore: unknown, _req: unknown, res: any, _next: unknown) => res.status(500).json({}));
    const server = app.listen(0);
    await new Promise((pronto) => server.once("listening", pronto));
    const porta = (server.address() as AddressInfo).port;
    const risposta = await fetch(`http://127.0.0.1:${porta}/x`, { headers: { authorization: "Bearer t" } });
    await new Promise((chiuso) => server.close(chiuso));
    return { stato: risposta.status, controller };
  };

  it("quandoAmmette async che rigetta: 500 e controller fermo, nessun rigetto non gestito", async () => {
    const { stato, controller } = await prova({ quandoAmmette: async () => Promise.reject(new Error("db giù")) });
    expect(stato).toBe(500);
    expect(controller).not.toHaveBeenCalled();
  });

  it("quandoAmmette async si aspetta prima del controller", async () => {
    const ordine: string[] = [];
    await prova({
      quandoAmmette: async () => {
        await new Promise((fatto) => setTimeout(fatto, 5));
        ordine.push("quandoAmmette");
      },
    });
    expect(ordine).toEqual(["quandoAmmette"]);
  });

  it("quandoRifiuta async che rigetta: 500, non un rigetto non gestito", async () => {
    const { stato } = await prova({ quandoRifiuta: async () => Promise.reject(new Error("log giù")) }, { persone: ["ADMIN"] });
    expect(stato).toBe(500);
  });

  it("un verificatore che lancia in modo sincrono dà 401", async () => {
    const { stato } = await prova({
      verifier: {
        verify: () => {
          throw new Error("sincrono");
        },
      },
    });
    expect(stato).toBe(401);
  });
});

describe("la regola è controllata e copiata", () => {
  it("motivoDelRifiuto rifiuta una regola sbagliata come ammessi", () => {
    expect(() =>
      motivoDelRifiuto({ persone: "tutte", tramite: "servizio-b" as never }, persona({ azp: "b" }), {
        realmDellePersone: "tenant-staff",
        tenantDellaRichiesta: null,
      }),
    ).toThrow();
  });

  it.each(EXPRESS)("un elenco modificato dopo la creazione non cambia chi passa, su %s", async (_nome, express) => {
    const servizi = ["servizio-a"];
    const ammessi = creaAmmessi({ verifier: { verify: async () => servizio("servizio-b") } });
    const app = express();
    app.get("/x", ammessi({ servizi }), (_req: unknown, res: any) => res.json({}));
    servizi.push("servizio-b");
    const server = app.listen(0);
    await new Promise((pronto) => server.once("listening", pronto));
    const porta = (server.address() as AddressInfo).port;
    const risposta = await fetch(`http://127.0.0.1:${porta}/x`, { headers: { authorization: "Bearer t" } });
    await new Promise((chiuso) => server.close(chiuso));
    expect(risposta.status).toBe(403);
  });

});

describe.each(EXPRESS)("senza verificatore e col log dei rifiuti, su %s", (_nome, express) => {
  const avvia = async (app: any) => {
    const server = app.listen(0);
    await new Promise((pronto) => server.once("listening", pronto));
    return { server, porta: (server.address() as AddressInfo).port };
  };

  it("verifier null: 401, controller fermo, e il log dice che manca il verificatore", async () => {
    const righe: string[] = [];
    const ammessi = creaAmmessi({ verifier: null, quandoRifiuta: rifiutiNelLog({ warn: (riga) => righe.push(riga) }) });
    const app = express();
    const controller = jest.fn((_req: unknown, res: any) => res.json({}));
    app.get("/x", ammessi({ persone: "tutte" }), controller);
    const { server, porta } = await avvia(app);
    const risposta = await fetch(`http://127.0.0.1:${porta}/x`, { headers: { authorization: "Bearer t" } });
    await new Promise((chiuso) => server.close(chiuso));
    expect(risposta.status).toBe(401);
    expect(controller).not.toHaveBeenCalled();
    expect(righe).toEqual(["[auth] 401 GET /x: verificatore non configurato (issuer assente)"]);
  });

  it.each([
    ["router su /api, 403 col soggetto", "/api", "/ordini/:id", "/api/ordini/42?piva=IT123", "servizio-b", "[auth]",
      "[auth] 403 GET /api/ordini/42: il servizio servizio-b non è ammesso · service:servizio-b"],
    ["rotta sull'app", "", "/ordini/:id", "/ordini/7?piva=IT123", "servizio-b", "[auth]",
      "[auth] 403 GET /ordini/7: il servizio servizio-b non è ammesso · service:servizio-b"],
    ["401 senza soggetto, prefisso personalizzato", "/api", "/ordini/:id", "/api/ordini/1", null, "[renderer]",
      "[renderer] 401 GET /api/ordini/1: token mancante o non valido"],
  ])("rifiutiNelLog: %s", async (_caso, montaggio, rotta, url, chi, prefisso, attesa) => {
    const righe: string[] = [];
    const ammessi = creaAmmessi({
      verifier: { verify: async () => (chi ? servizio(chi) : Promise.reject(new Error("firma"))) },
      quandoRifiuta: rifiutiNelLog({ warn: (riga) => righe.push(riga) }, prefisso),
    });
    const app = express();
    const router = express.Router();
    router.get(rotta, ammessi({ servizi: ["servizio-a"] }), (_req: unknown, res: any) => res.json({}));
    if (montaggio) app.use(montaggio, router);
    else app.use(router);
    const { server, porta } = await avvia(app);
    await fetch(`http://127.0.0.1:${porta}${url}`, { headers: { authorization: "Bearer t" } });
    await new Promise((chiuso) => server.close(chiuso));
    expect(righe).toEqual([attesa]);
  });
});
