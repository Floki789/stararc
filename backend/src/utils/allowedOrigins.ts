const DEFAULT_PRODUCTION_ORIGINS = [
  'https://app.stararc.one',
  'https://spaceship.stararc.one',
  'https://spaceship-app-05fdc7b20f43.herokuapp.com',
];

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3003',
];

export function getAllowedOrigins(): string[] {
  const origins = new Set<string>(DEFAULT_PRODUCTION_ORIGINS);

  if (process.env.SPACESHIP_URL) {
    try {
      origins.add(new URL(process.env.SPACESHIP_URL).origin);
    } catch {
      // Ignore malformed env var
    }
  }

  if (process.env.STARARC_ALLOWED_ORIGINS) {
    for (const entry of process.env.STARARC_ALLOWED_ORIGINS.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      try {
        origins.add(new URL(trimmed).origin);
      } catch {
        // Ignore malformed entry
      }
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      origins.add(devOrigin);
    }
  }

  return Array.from(origins);
}

const DEFAULT_ALLOWED_HOSTS = [
  'api.stararc.one',
  'stararc.one',
  'www.stararc.one',
];

export function getAllowedHosts(): string[] {
  const hosts = new Set<string>(DEFAULT_ALLOWED_HOSTS);

  if (process.env.ALLOWED_HOSTS) {
    for (const entry of process.env.ALLOWED_HOSTS.split(',')) {
      const normalized = entry.trim().toLowerCase();
      if (normalized) {
        hosts.add(normalized);
      }
    }
  }

  return Array.from(hosts);
}

export function isAllowedReturnUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalDevHttp =
    process.env.NODE_ENV !== 'production' &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (!isHttps && !isLocalDevHttp) {
    return false;
  }

  return getAllowedOrigins().includes(parsed.origin);
}
