// Secrets are not in wrangler.jsonc, so `wrangler types` does not know them.
interface Env {
    /** The OpenCode Go key for Jev. Optional: without it the decision gate and the sweep fail open. */
    OPENCODE_GO_API_KEY?: string;
}
declare namespace Cloudflare {
    interface Env {
        OPENCODE_GO_API_KEY?: string;
    }
}
