/** Match only an explicitly selected hostname, never a URL substring. */
export function isLegacyMediaUrl(raw: string, hosts: ReadonlySet<string>): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username && !url.password && !url.port && hosts.has(url.hostname);
  } catch {
    return false;
  }
}
