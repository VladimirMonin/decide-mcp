import assert from "node:assert/strict";
import test from "node:test";
import {
  UrlValidationError,
  isBlockedIpAddress,
  isTelephonyAudioMime,
  isYouTubeUrl,
  validateRemoteUrl,
} from "./url.js";

const publicLookup = async () => ["93.184.216.34"];

test("SSRF: только https, без localhost/file/http и логина в URL", async () => {
  const bad = [
    "http://example.com/a.png",
    "file:///C:/secret.png",
    "ftp://example.com/a.png",
    "https://localhost/a.png",
    "https://sub.localhost/a.png",
    "https://printer.local/a.png",
    "https://user:pass@example.com/a.png",
    "not a url",
  ];
  for (const url of bad) {
    await assert.rejects(
      validateRemoteUrl(url, publicLookup),
      (error: unknown) =>
        error instanceof UrlValidationError && error.code === "invalid_url",
      url,
    );
  }
});

test("SSRF: блокирует private/loopback/link-local/CGNAT IPv4 и IPv6", async () => {
  const blocked = [
    "0.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.0.1",
    "224.0.0.1",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe9b::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
  ];
  for (const address of blocked) {
    assert.equal(isBlockedIpAddress(address), true, address);
  }
  const allowed = ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2001:4860:4860::8888"];
  for (const address of allowed) {
    assert.equal(isBlockedIpAddress(address), false, address);
  }
  await assert.rejects(
    validateRemoteUrl("https://[fe80::1]/a.png", publicLookup),
    UrlValidationError,
  );
  await validateRemoteUrl("https://93.184.216.34/a.png", publicLookup);
});

test("SSRF: домен, резолвящийся в приватный IP, отклоняется; ошибка DNS — fail-closed", async () => {
  await assert.rejects(
    validateRemoteUrl("https://private.example/a.png", async () => ["10.0.0.5"]),
    (error: unknown) =>
      error instanceof UrlValidationError &&
      /приватный\/локальный IP/.test(error.message),
  );
  await assert.rejects(
    validateRemoteUrl("https://mixed.example/a.png", async () => [
      "93.184.216.34",
      "192.168.1.5",
    ]),
    UrlValidationError,
  );
  await assert.rejects(
    validateRemoteUrl("https://broken.example/a.png", async () => {
      throw new Error("ENOTFOUND");
    }),
    UrlValidationError,
  );
  const ok = await validateRemoteUrl("https://example.com/a.png", publicLookup);
  assert.equal(ok.hostname, "example.com");
});

test("YouTube и telephony MIME распознаются для capability-проверок", () => {
  assert.equal(isYouTubeUrl("https://www.youtube.com/watch?v=jNQXAC9IVRw"), true);
  assert.equal(isYouTubeUrl("https://youtu.be/jNQXAC9IVRw"), true);
  assert.equal(isYouTubeUrl("https://example.com/video.mp4"), false);
  assert.equal(isTelephonyAudioMime("audio/l16"), true);
  assert.equal(isTelephonyAudioMime("audio/alaw"), false);
  assert.equal(isTelephonyAudioMime("audio/mulaw"), false);
  assert.equal(isTelephonyAudioMime("audio/wav"), false);
});
