/**
 * Deployment instances: independent sets of OkuMoney / OkuDollar / LitePSM
 * proxies on the SAME chain, e.g. one set the staging backend talks to and
 * another for the dev backend.
 *
 * Selected with the `OKU_INSTANCE` env var (shared with the SVM scripts).
 * Unset means the default instance, `staging`, which is the deployment that
 * predates instances: its address-book keys (`sepolia`), CREATE2 salts and
 * registry entries are exactly what they were, so nothing about it moves.
 *
 * Any other instance:
 *   - address-book key  `<instance>:<chain>`   (fork runs: `fork:<instance>:<chain>`)
 *   - proxy salts       `okumoney.<version>.<instance>.<Name>.proxy`
 *                       (implementations and MockUSDC keep unscoped salts, so
 *                       instances share byte-identical, stateless impls and
 *                       one MockUSDC)
 *   - registry          `testnet-addresses.json` → `instances.<instance>`
 *
 * Every script that resolves addresses through `resolveNetworkContext().bookKey`
 * therefore targets the selected instance with no further changes.
 */

/** Env var naming the instance. Same name on the SVM side. */
export const INSTANCE_ENV = "OKU_INSTANCE";

/** The pre-existing deployment. Its keys and salts carry no instance component. */
export const DEFAULT_INSTANCE = "staging";

const INSTANCE_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** Validate an instance name; throws on anything that could break a book key or salt. */
export function assertInstanceName(name: string): string {
  if (!INSTANCE_RE.test(name)) {
    throw new Error(
      `${INSTANCE_ENV}="${name}" is not a valid instance name ` +
        `(lowercase letters, digits and '-', starting with a letter, at most 32 chars)`
    );
  }
  return name;
}

/** The selected instance: `OKU_INSTANCE`, else {@link DEFAULT_INSTANCE}. */
export function deployInstance(): string {
  const raw = (process.env[INSTANCE_ENV] || "").trim();
  return raw ? assertInstanceName(raw) : DEFAULT_INSTANCE;
}

export function isDefaultInstance(instance: string = deployInstance()): boolean {
  return instance === DEFAULT_INSTANCE;
}

/**
 * Live address-book key for `chain` in `instance`: the bare chain name for the
 * default instance, `<instance>:<chain>` otherwise.
 */
export function instanceBookKey(chain: string, instance: string = deployInstance()): string {
  return isDefaultInstance(instance) ? chain : `${assertInstanceName(instance)}:${chain}`;
}

/** Inverse of the book-key scheme: `[fork:][<instance>:]<chain>`. */
export function parseBookKey(key: string): { isFork: boolean; instance: string; chain: string } {
  let rest = key;
  const isFork = rest.startsWith("fork:");
  if (isFork) rest = rest.slice("fork:".length);
  const idx = rest.indexOf(":");
  if (idx === -1) return { isFork, instance: DEFAULT_INSTANCE, chain: rest };
  return { isFork, instance: rest.slice(0, idx), chain: rest.slice(idx + 1) };
}

/**
 * Scope a local state file or directory to the selected instance, so two
 * instances on the same chains never share epoch artifacts, value samples or
 * carry ledgers: the default instance keeps `p` unchanged; another instance
 * gets `name.<instance>.ext` for a file, `dir/<instance>` for a directory.
 */
export function instanceScopedPath(
  p: string,
  kind: "file" | "dir",
  instance: string = deployInstance()
): string {
  if (isDefaultInstance(instance)) return p;
  const inst = assertInstanceName(instance);
  if (kind === "dir") return `${p.replace(/\/+$/, "")}/${inst}`;
  const slash = p.lastIndexOf("/");
  const dot = p.lastIndexOf(".");
  return dot > slash ? `${p.slice(0, dot)}.${inst}${p.slice(dot)}` : `${p}.${inst}`;
}
