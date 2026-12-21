// Secrets are not in wrangler.jsonc, so `wrangler types` does not know them.
interface Env {
    /** Without the key the gate fails open and the sweep fails closed. */
    OPENCODE_GO_API_KEY?: string;
}
declare namespace Cloudflare {
    interface Env {
        OPENCODE_GO_API_KEY?: string;
    }
}
