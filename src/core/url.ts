/**
 * Валидация внешних медиа-URL до передачи адаптеру (SSRF-защита).
 *
 * Разрешён только `https://`; отклоняются `http://`, `file://`, localhost,
 * loopback/private/link-local IPv4/IPv6 и домены, резолвящиеся в эти
 * диапазоны. Для тестов lookup можно подменить (без сети).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type HostLookup = (hostname: string) => Promise<string[]>;

export class UrlValidationError extends Error {
  override readonly name = "UrlValidationError";
  readonly code = "invalid_url" as const;

  constructor(message: string) {
    super(message);
  }
}

function normalizeHostname(url: URL): string {
  return url.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "");
}

export function isYouTubeUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = normalizeHostname(url);
  return (
    host === "youtu.be" ||
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtube-nocookie.com" ||
    host.endsWith(".youtube-nocookie.com")
  );
}

function isBlockedIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (
    octets.some(
      (value) => !Number.isInteger(value) || value < 0 || value > 255,
    )
  ) {
    return false;
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function parseIpv6Groups(address: string): number[] | null {
  let value = address.toLowerCase().split("%")[0] ?? "";
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const ipv4 = value.slice(lastColon + 1);
    if (isIP(ipv4) !== 4) return null;
    const octets = ipv4.split(".").map((part) => Number(part));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    value = `${value.slice(0, lastColon)}:${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const middle = halves.length === 2 ? Array(missing).fill("0") : [];
  const groups = [...left, ...middle, ...right];
  if (groups.length !== 8) return null;
  const numbers = groups.map((group) => Number.parseInt(group || "0", 16));
  if (
    numbers.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)
  ) {
    return null;
  }
  return numbers;
}

function isBlockedIpv6(address: string): boolean {
  const clean = address.toLowerCase().split("%")[0] ?? "";
  const groups = parseIpv6Groups(clean);
  if (groups === null) return false;
  // IPv4-mapped ::ffff:a.b.c.d / ::ffff:xxxx:xxxx
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const ipv4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedIpv4(ipv4);
  }
  const allZeroExceptLast = groups.slice(0, 7).every((n) => n === 0);
  if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return true;
  const first = groups[0] ?? 0;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** `true` для loopback/private/link-local/reserved IPv4/IPv6. */
export function isBlockedIpAddress(address: string): boolean {
  const value = address.trim().replace(/^\[/, "").replace(/\]$/, "");
  const family = isIP(value);
  if (family === 4) return isBlockedIpv4(value);
  if (family === 6) return isBlockedIpv6(value);
  return false;
}

async function defaultLookupHost(hostname: string): Promise<string[]> {
  const rows = await lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => row.address);
}

/**
 * Проверяет публичный HTTPS URL и возвращает разобранный URL.
 * YouTube-домены пропускают DNS-проверку (фиксированный публичный сервис),
 * остальные домены обязаны резолвиться только в публичные адреса.
 */
export async function validateRemoteUrl(
  rawUrl: string,
  lookupHost: HostLookup = defaultLookupHost,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UrlValidationError(`Некорректный URL медиа: ${rawUrl.slice(0, 200)}`);
  }
  if (url.protocol !== "https:") {
    throw new UrlValidationError(
      `Разрешены только https:// URL медиа, получено ${url.protocol}`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new UrlValidationError("URL медиа не должен содержать логин/пароль");
  }
  const host = normalizeHostname(url);
  if (host.length === 0) {
    throw new UrlValidationError("URL медиа без hostname");
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  ) {
    throw new UrlValidationError(`URL медиа указывает на локальный домен: ${host}`);
  }
  if (isBlockedIpAddress(host)) {
    throw new UrlValidationError(
      `URL медиа указывает на приватный/локальный IP: ${host}`,
    );
  }
  if (isYouTubeUrl(url.toString())) {
    return url;
  }
  if (isIP(host) === 0) {
    let addresses: string[];
    try {
      addresses = await lookupHost(host);
    } catch {
      throw new UrlValidationError(
        `Не удалось проверить домен URL медиа: ${host}`,
      );
    }
    if (addresses.length === 0) {
      throw new UrlValidationError(`Домен URL медиа не резолвится: ${host}`);
    }
    if (addresses.some((address) => isBlockedIpAddress(address))) {
      throw new UrlValidationError(
        `Домен URL медиа резолвится в приватный/локальный IP: ${host}`,
      );
    }
  }
  return url;
}

/** Телефонные/raw MIME-типы, подтверждённые для Google (`audio/l16`). */
export function isTelephonyAudioMime(mimeType: string): boolean {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return normalized === "audio/l16";
}
