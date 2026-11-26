import type { RequestHandler } from "express";
import { creaAmmessi } from "./ammessi";
import { aperta, dichiara } from "./dichiarazione";
import { verificaRotte } from "./verificaRotte";

const ammessi = creaAmmessi({ verifier: { verify: async () => Promise.reject(new Error("non serve")) } });
const controller: RequestHandler = (_req, res) => {
  res.json({});
};

/** Una libreria che non dipende da auth-client dichiara la sua rotta con lo stesso segno globale. */
const routerDiLibreria = (express: any) => {
  const router = express.Router();
  const salute = Object.assign((_req: unknown, _res: unknown, next: () => void) => next(), {
    [Symbol.for("@printee-network/dichiarazione")]: { tipo: "aperta", descrizione: "health" },
  });
  router.get("/health", salute, controller);
  return router;
};

/** Express 4 conserva il percorso di montaggio dei router, Express 5 no: lì compare `/…`. */
const EXPRESS = [
  ["Express 4", require("express"), (percorso: string) => percorso],
  ["Express 5", require("express5"), (percorso: string) => percorso.replace(/^\/(api|t\/:slug|sotto)/, "/…")],
] as const;

describe.each(EXPRESS)("verificaRotte su %s", (_nome, express, montato) => {
  const costruisci = () => {
    const app = express();
    app.use(express.json());
    app.use(routerDiLibreria(express));
    app.get("/dichiarata", ammessi({ persone: "tutte" }), controller);
    app.get("/aperta", aperta("link pubblico del catalogo"), controller);
    app.post("/chiave", dichiara("chiave API del tenant", (_req, _res, next) => next()), controller);
    app.get("/scoperta", controller);
    app.get("/dichiarata-dopo", controller, ammessi({ persone: "tutte" }));

    const api = express.Router();
    api.get("/ordini/:id", controller);
    api.route("/clienti").get(ammessi({ persone: ["ADMIN"] }), controller).post(controller);
    app.use("/api", api);

    const perTenant = express.Router();
    perTenant.get("/z", controller);
    app.use("/t/:slug", perTenant);

    const conUse = express.Router();
    conUse.use(ammessi({ servizi: ["servizio-a"] }));
    conUse.get("/w", controller);
    app.use(conUse);

    const tuttiIMetodi = express.Router();
    tuttiIMetodi.route("/r").get(ammessi({ persone: "tutte" }), controller).all(controller);
    tuttiIMetodi.route("/s").get(controller).get(ammessi({ persone: "tutte" }), controller);
    app.use(tuttiIMetodi);

    const piùPercorsi = express.Router();
    piùPercorsi.get("/y", controller);
    app.use(["/p", "/q"], piùPercorsi);

    const sotto = express();
    sotto.get("/k", controller);
    app.use("/sotto", sotto);
    return app;
  };

  it("trova ogni rotta senza dichiarazione, ovunque sia montata", () => {
    const avvisi: string[] = [];
    const problemi = verificaRotte(costruisci(), { modo: "avvisa", avvisa: (m) => avvisi.push(m) });
    expect(problemi.map((p) => `${p.metodo} ${p.percorso}`)).toEqual([
      "GET /scoperta",
      "GET /dichiarata-dopo",
      `GET ${montato("/api/ordini/:id")}`,
      `POST ${montato("/api/clienti")}`,
      `GET ${montato("/t/:slug/z")}`,
      "USE /",
      "GET /w",
      "ALL /r",
      "GET /s",
      "GET /…/y",
      `USE ${montato("/sotto")}`,
    ]);
    expect(avvisi).toHaveLength(problemi.length);
  });

  it("una dichiarazione su `use` è un problema anche se le rotte sotto la usano", () => {
    const problemi = verificaRotte(costruisci(), { modo: "avvisa", avvisa: () => undefined });
    expect(problemi.find((p) => p.metodo === "USE")?.problema).toContain("use");
  });

  it("in modalità blocca l'avvio fallisce", () => {
    expect(() => verificaRotte(costruisci(), { modo: "blocca" })).toThrow(/GET \/scoperta/);
  });

  it("un'app tutta dichiarata passa anche in modalità blocca", () => {
    const app = express();
    app.use(routerDiLibreria(express));
    app.get("/a", ammessi({ servizi: ["servizio-a"] }), controller);
    expect(verificaRotte(app, { modo: "blocca" })).toEqual([]);
  });

  it("un argomento che non è un'app né un router è un errore, non «tutto dichiarato»", () => {
    expect(() => verificaRotte({ listening: true }, { modo: "blocca" })).toThrow(/app Express o un Router/);
  });

  it("una dichiarazione su `.all()` copre i metodi specifici", () => {
    const app = express();
    app.route("/x").all(ammessi({ persone: "tutte" })).get(controller).post(controller);
    expect(verificaRotte(app, { modo: "blocca" })).toEqual([]);
  });

  it("i metodi scoperti della stessa rotta stanno su una riga", () => {
    const app = express();
    app.route("/x").get(controller).post(controller);
    expect(verificaRotte(app, { modo: "avvisa", avvisa: () => undefined }).map((p) => p.metodo)).toEqual(["GET, POST"]);
  });

  it("un modo scritto male è un errore, non «avvisa»", () => {
    expect(() => verificaRotte(express(), { modo: "block" as never })).toThrow(/avvisa.*blocca/);
  });

  it("un segno globale con un valore qualunque non conta come dichiarazione", () => {
    const app = express();
    const finto = Object.assign((_req: unknown, _res: unknown, next: () => void) => next(), {
      [Symbol.for("@printee-network/dichiarazione")]: false,
    });
    app.get("/x", finto, controller);
    expect(verificaRotte(app, { modo: "avvisa", avvisa: () => undefined }).map((p) => p.percorso)).toEqual(["/x"]);
  });

  it("un'app senza rotte non ha problemi", () => {
    expect(verificaRotte(express(), { modo: "blocca" })).toEqual([]);
  });
});

describe("aperta e dichiara vogliono il motivo", () => {
  it("rifiutano un motivo vuoto", () => {
    expect(() => aperta(" ")).toThrow();
    expect(() => dichiara("", (_req, _res, next) => next())).toThrow();
  });
});

describe("dichiara non lascia rigetti non gestiti", () => {
  it("un guard async che rigetta arriva all'error handler", async () => {
    const errore = new Error("guasto del guard");
    const next = jest.fn();
    dichiara("chiave", async () => {
      throw errore;
    })({} as any, {} as any, next);
    await new Promise((fatto) => setImmediate(fatto));
    expect(next).toHaveBeenCalledWith(errore);
  });

  it.each([undefined, null, "", 0])("un guard che rigetta %p passa un errore vero a next", async (valore) => {
    const next = jest.fn();
    dichiara("chiave", async () => {
      throw valore;
    })({} as any, {} as any, next);
    await new Promise((fatto) => setImmediate(fatto));
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });

  it("un guard assente è un errore alla creazione", () => {
    expect(() => dichiara("chiave", undefined as never)).toThrow(/funzione middleware/);
  });

  it("un guard che chiama next() e poi rigetta non fa ripartire next", async () => {
    const next = jest.fn();
    dichiara("chiave", async (_req, _res, avanti) => {
      avanti();
      throw new Error("dopo");
    })({} as any, {} as any, next);
    await new Promise((fatto) => setImmediate(fatto));
    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(undefined);
  });
});
