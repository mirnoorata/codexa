import { beforeEach } from "vitest";

beforeEach(() => {
  delete process.env.CODEXA_WORKSPACE_SESSION;
  delete process.env.CODEXA_WORKSPACE_FOCUS_FILE;
  // Ordinary tests must never inherit a developer's hosted-scoring opt-in/key.
  for (const name of ["TYPESAFE_API_KEY", "CODEXA_TYPESAFE", "CODEXA_TYPESAFE_MODEL", "CODEXA_TYPESAFE_TIMEOUT_MS", "CODEXA_TYPESAFE_MAX_CANDIDATES"]) {
    delete process.env[name];
  }
  // Hosts and CI runners can inject Git config through the environment (for
  // example `url.*.insteadOf` rewrites that turn SSH remotes into HTTPS).
  // Fixture repositories must see only their own configuration.
  for (const name of Object.keys(process.env)) {
    if (name === "GIT_CONFIG_PARAMETERS" || name === "GIT_CONFIG_COUNT" || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(name)) {
      delete process.env[name];
    }
  }
});
