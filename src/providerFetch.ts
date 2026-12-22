import {
  recordDeployFailure,
  recordDeployProblem,
  recordDeploySuccess,
  type DeployFailureKind,
} from "./healthLog";

/* Longer than any healthy provider API answer; a hung call must end. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000;

type Fetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/* Clouds refuse a server, IP or volume past the account's limit with a 4xx
 * whose text says so (DigitalOcean: "will exceed your droplet limit",
 * Hetzner: resource_limit_exceeded, Vultr and Linode alike). */
const QUOTA_WORDS = /limit|quota/iu;
const QUOTA_REACHED = /exceed|reached|maximum/iu;
const ERROR_TEXT_LIMIT = 4_096;

const quotaRefusal = async (response: Response) => {
  if (response.status < 400 || response.status >= 500) return false;
  if ([401, 404, 429].includes(response.status)) return false;
  try {
    const text = (await response.clone().text()).slice(0, ERROR_TEXT_LIMIT);
    return QUOTA_WORDS.test(text) && QUOTA_REACHED.test(text);
  } catch {
    return false;
  }
};

/* What a provider's answer says about the provider (or our credentials for
 * it). A 404 or 422 is an answer about the request, not the provider. */
const kindOf = (response: Response): DeployFailureKind | null => {
  const { status } = response;
  // DeployHub answers an exhausted rate limit with 403.
  if (status === 429 || response.headers.get("x-ratelimit-remaining") === "0")
    return status >= 400 ? "busy" : null;
  if (status === 401) return "credentials";
  if (status === 403) return "permission";
  if (status >= 500) return "down";
  return null;
};

/**
 * A provider API call with a deadline, unless the caller passes its own
 * signal, and its answer recorded under the provider's name for
 * `deploy_providers`.
 */
export const providerFetch =
  (
    provider: string,
    call: Fetch = fetch,
    timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  ): Fetch =>
  async (input, init) => {
    let response: Response;
    try {
      response = await call(input, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      recordDeployFailure("provider", provider, error);
      throw error;
    }
    const kind = (await quotaRefusal(response)) ? "quota" : kindOf(response);
    if (kind) recordDeployProblem("provider", provider, kind);
    else recordDeploySuccess("provider", provider);
    return response;
  };
