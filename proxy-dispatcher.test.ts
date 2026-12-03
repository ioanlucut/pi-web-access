import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRemoteUrl, validateRemoteUrl } from './ssrf-protection.ts';

/** The pi-coding-agent package behind the `pi` on PATH, so the test runs against the Pi you use. */
function resolveInstalledPiDirectory(): string {
  if (process.env.PI_PACKAGE_DIR) return process.env.PI_PACKAGE_DIR;
  let directory = dirname(realpathSync(execFileSync('which', ['pi'], { encoding: 'utf8' }).trim()));
  while (directory !== dirname(directory)) {
    const manifest = join(directory, 'package.json');
    try {
      if (JSON.parse(readFileSync(manifest, 'utf8')).name === '@earendil-works/pi-coding-agent') return directory;
    } catch {}
    directory = dirname(directory);
  }
  throw new Error('Could not find @earendil-works/pi-coding-agent above the pi on PATH; set PI_PACKAGE_DIR.');
}

/** The bundle chunk that the installed `pi` binary (dist/bundle/cli.js) takes configureHttpDispatcher from. */
async function loadInstalledConfigureHttpDispatcher(): Promise<(timeoutMs?: number) => void> {
  const chunks = join(resolveInstalledPiDirectory(), 'dist', 'bundle', 'chunks');
  const chunk = readdirSync(chunks).find(
    (name) => name.endsWith('.js') && /export\{[^}]*\bconfigureHttpDispatcher\b/.test(readFileSync(join(chunks, name), 'utf8')),
  );
  if (!chunk) throw new Error(`No chunk in ${chunks} exports configureHttpDispatcher.`);
  return (await import(pathToFileURL(join(chunks, chunk)).href)).configureHttpDispatcher;
}

describe("installed Pi's HTTP dispatcher", () => {
  let previousDispatcher: ReturnType<typeof getGlobalDispatcher>;
  let previousFetch: typeof fetch;

  beforeEach(() => {
    previousDispatcher = getGlobalDispatcher();
    previousFetch = globalThis.fetch;
    // Unset, not empty: undici reads the lowercase variables first.
    for (const name of ['https_proxy', 'http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY']) vi.stubEnv(name, undefined);
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid:8080');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setGlobalDispatcher(previousDispatcher);
    globalThis.fetch = previousFetch;
  });

  it('is recognized by the web SSRF guard as an environment proxy', async () => {
    (await loadInstalledConfigureHttpDispatcher())();

    // Pi's bundle renames the class (EnvHttpProxyAgent2 in 1.4.0), so only behavior is checked here.
    // The request stays on Pi's proxy dispatcher: fetchRemoteUrl attaches no direct-connection guard.
    const mockFetch = vi.fn<typeof fetch>(async () => new Response('proxied'));
    await fetchRemoteUrl('https://proxied.test/', {}, { fetch: mockFetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
    expect(mockFetch.mock.calls[0][1]).not.toHaveProperty('dispatcher');
    // With ssrf.trustEnvProxy, the proxy resolves the name: no local DNS lookup.
    const lookup = vi.fn(async () => {
      throw new Error('local DNS lookup used');
    });
    await expect(validateRemoteUrl('https://proxied.test/', { trustEnvProxy: true, lookup })).resolves.toBeInstanceOf(URL);
    expect(lookup).not.toHaveBeenCalled();
  });
});
