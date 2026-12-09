const KNOWN_PRODUCTION_HOSTS = new Set([
  "ai-automation-veerex-org.vercel.app",
  "ai-automation-git-main-veerex-org.vercel.app",
]);

/**
 * Return only the origin after enforcing the E2E staging boundary.
 * The explicit branch-preview hostname requirement prevents accidental tests
 * against the production Vercel alias or an arbitrary URL.
 */
export function getStagingTarget(): URL {
  const raw = process.env.AIVANTA_E2E_BASE_URL;
  if (!raw) {
    throw new Error("Set AIVANTA_E2E_BASE_URL to the canonical HTTPS staging/preview URL.");
  }

  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    throw new Error("AIVANTA_E2E_BASE_URL must be an absolute URL.");
  }

  const hostname = target.hostname.toLowerCase();
  const isVercelBranchPreview = hostname.endsWith(".vercel.app")
    && hostname.includes("-git-")
    && !hostname.includes("-git-main-");
  const isNamedStagingHost = /(^|[.-])(staging|preview)([.-]|$)/.test(hostname);

  if (
    target.protocol !== "https:"
    || target.username
    || target.password
    || KNOWN_PRODUCTION_HOSTS.has(hostname)
    || (!isVercelBranchPreview && !isNamedStagingHost)
  ) {
    throw new Error(
      "Refusing E2E execution: target must be an HTTPS staging or non-production branch-preview hostname.",
    );
  }

  return new URL(target.origin);
}
