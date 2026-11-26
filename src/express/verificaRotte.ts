import { dichiarazioneDi } from "./dichiarazione";


export type ProblemaDiRotta = {
  readonly metodo: string;
  readonly percorso: string;
  readonly problema: string;
};

export type OpzioniVerifica = {
  /** `"avvisa"`: solo log, per migrare un servizio un modulo alla volta. `"blocca"`: l'avvio fallisce. */
  readonly modo: "avvisa" | "blocca";
  /** Dove scrivere gli avvisi. Default `console.warn`. */
  readonly avvisa?: (messaggio: string) => void;
};

type Strato = {
  readonly route?: {
    readonly path: unknown;
    readonly methods: Record<string, boolean>;
    readonly stack: readonly Strato[];
  };
  readonly handle: unknown;
  /** Negli strati di una rotta: il metodo che servono (minuscolo), assente per `route.all`. */
  readonly method?: string;
  readonly regexp?: RegExp & { fast_slash?: boolean };
  readonly keys?: readonly { name: string | number }[];
  readonly slash?: boolean;
};

type Annidato = {
  stack?: readonly Strato[];
  lazyrouter?: unknown;
  _router?: { stack?: readonly Strato[] };
  router?: { stack?: readonly Strato[] };
};

/**
 * Lo stack di un router o di un'app. Express 4 tiene quello dell'app in `_router`, creato alla prima rotta
 * (e lì `app.router` lancia un errore di deprecazione); Express 5 in `router`.
 */
const stackDi = (contenitore: unknown): readonly Strato[] | undefined => {
  const c = contenitore as Annidato | null | undefined;
  if (Array.isArray(c?.stack)) return c.stack;
  return typeof c?.lazyrouter === "function" ? c._router?.stack ?? [] : c?.router?.stack;
};

/**
 * Il percorso su cui è montato un router. Express 4 lo conserva solo nell'espressione regolare, da cui si
 * ricostruisce; Express 5 non lo conserva, e si scrive `/…` (il percorso della rotta dentro il router resta).
 */
const montaggioDi = (strato: Strato): string => {
  const regexp = strato.regexp;
  if (strato.slash || regexp?.fast_slash) return "";
  if (!regexp || !regexp.source.startsWith("^")) return "/…";
  const nomi = (strato.keys ?? []).map((chiave) => `:${chiave.name}`);
  const percorso = regexp.source
    .replace(/^\^/, "")
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
    .replace(/\(\?:\\\/\(\[\^\\?\/\]\+\?\)\)/g, () => `/${nomi.shift() ?? ":?"}`)
    .replace(/\(\?:\(\[\^\\?\/\]\+\?\)\)/g, () => nomi.shift() ?? ":?")
    .replace(/\\(.)/g, "$1");
  // Un montaggio su più percorsi (`use(["/p", "/q"], r)`) non si ricostruisce in modo leggibile.
  return /[|?()]/.test(percorso) ? "/…" : percorso;
};

const testoDel = (percorso: unknown): string =>
  Array.isArray(percorso) ? percorso.map(String).join(" | ") : String(percorso);

const metodiDi = (methods: Record<string, boolean>): string[] =>
  Object.keys(methods)
    .filter((metodo) => methods[metodo])
    .map((metodo) => (metodo === "_all" ? "ALL" : metodo.toUpperCase()));

/** Gli handler che servono un metodo, in ordine: quelli di `.all()` (senza metodo) servono tutti. */
const handlerDel = (stack: readonly Strato[], metodo: string): readonly Strato[] =>
  stack.filter((strato) => strato.method === undefined || (metodo !== "ALL" && strato.method.toUpperCase() === metodo));

/**
 * Un metodo di una rotta è dichiarato se una dichiarazione viene **prima del primo handler** che lo serve:
 * dopo, quell'handler è già girato senza controllo. Ogni metodo conta da sé (in
 * `router.route("/x").get(ammessi(…), h).post(h)` il POST è scoperto, e così un `.all(h)` accanto a un `.get`
 * dichiarato). Ciò che deve girare prima del controllo, come un rate limit, si monta con `use`.
 */
const dichiarato = (stack: readonly Strato[], metodo: string): boolean => {
  const primoNonDichiarazione = handlerDel(stack, metodo).findIndex(
    (strato) => dichiarazioneDi(strato.handle) === undefined,
  );
  // -1: nessun handler da proteggere; 0: il primo handler gira prima di ogni dichiarazione.
  return primoNonDichiarazione !== 0;
};

/** Oltre questo numero di metodi scoperti (`app.all` li registra tutti), la riga dice «tutti». */
const METODI_IN_CHIARO = 8;

type Esamina = (strato: Strato, prefisso: string) => ProblemaDiRotta[];

const rotta: Esamina = (strato, prefisso) => {
  const route = strato.route!;
  const scoperti = metodiDi(route.methods).filter((metodo) => !dichiarato(route.stack, metodo));
  return scoperti.length === 0
    ? []
    : [
        {
          metodo: scoperti.length > METODI_IN_CHIARO ? "TUTTI" : scoperti.join(", "),
          percorso: `${prefisso}${testoDel(route.path)}`,
          problema: "nessuna dichiarazione prima del primo handler",
        },
      ];
};

const routerAnnidato: Esamina = (strato, prefisso) =>
  problemiDello(stackDi(strato.handle)!, `${prefisso}${montaggioDi(strato)}`);

/** Express avvolge una sotto-app in `mounted_app` senza esporla: le sue rotte non si vedono da qui. */
const sottoApp: Esamina = (strato, prefisso) => [
  {
    metodo: "USE",
    percorso: `${prefisso}${montaggioDi(strato)}` || "/",
    problema: "sotto-app montata con `use`: le sue rotte non si possono verificare, montarle con un Router",
  },
];

const middleware: Esamina = (strato, prefisso) =>
  dichiarazioneDi(strato.handle) !== undefined
    ? [
        {
          metodo: "USE",
          percorso: `${prefisso}${montaggioDi(strato)}` || "/",
          problema: "dichiarazione su `use`: vale per tutto ciò che è montato dopo, si mette sulle rotte",
        },
      ]
    : [];

/** Che cosa è uno strato dello stack, e come si esamina: il primo che lo riconosce. */
const TIPI_DI_STRATO: ReadonlyArray<readonly [(strato: Strato) => boolean, Esamina]> = [
  [(strato) => strato.route !== undefined, rotta],
  [(strato) => stackDi(strato.handle) !== undefined, routerAnnidato],
  [(strato) => (strato.handle as { name?: string } | null)?.name === "mounted_app", sottoApp],
  [() => true, middleware],
];

function problemiDello(stack: readonly Strato[], prefisso: string): ProblemaDiRotta[] {
  return stack.flatMap((strato) => TIPI_DI_STRATO.find(([riconosce]) => riconosce(strato))![1](strato, prefisso));
}

/**
 * Il controllo d'avvio: percorre le rotte **effettivamente montate** e segnala quelle che non dichiarano
 * chi è ammesso (`ammessi`, `aperta`, `dichiara`). Rovescia il default: una rotta nuova senza dichiarazione
 * non resta aperta in silenzio, fa fallire l'avvio (in modalità `"blocca"`).
 *
 * Si chiama dopo aver montato tutto e prima di `listen`. Legge lo stack interno di Express (4 e 5): vede le
 * rotte sull'app, i router annidati, `router.route()` metodo per metodo, i router creati dalle librerie. Una
 * sotto-app montata con `use` è segnalata, perché Express non ne espone le rotte.
 *
 * Cosa non vede: un middleware montato con `use` che risponde da sé (file statici, per esempio) non è una
 * rotta, e non si distingue da un middleware che passa oltre.
 */
export const verificaRotte = (app: unknown, opzioni: OpzioniVerifica): readonly ProblemaDiRotta[] => {
  // Un `modo` scritto male («block») diventerebbe «avvisa» in silenzio.
  if (opzioni.modo !== "avvisa" && opzioni.modo !== "blocca") {
    throw new Error(`[verificaRotte] modo "${String(opzioni.modo)}": è "avvisa" o "blocca"`);
  }
  const stack = stackDi(app);
  // Passare l'http.Server di `listen` al posto dell'app darebbe «tutto dichiarato» in silenzio.
  if (!stack) throw new Error("[verificaRotte] serve l'app Express o un Router: questo argomento non ha rotte da leggere");
  const problemi = problemiDello(stack, "");
  const righe = problemi.map((p) => `${p.metodo} ${p.percorso}: ${p.problema}`);

  if (problemi.length > 0 && opzioni.modo === "blocca") {
    throw new Error(`[verificaRotte] rotte senza dichiarazione valida: ${problemi.length}:\n${righe.join("\n")}`);
  }
  const avvisa = opzioni.avvisa ?? console.warn;
  righe.forEach((riga) => avvisa(`[verificaRotte] ${riga}`));
  return problemi;
};
