import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchPublic, ipv6Groups, isPrivateAddress, isPrivateAddressRefusal, isSafePublicUrl, publicOnlyDispatcher } from "./safe-url.js";

describe("isPrivateAddress", () => {
  it("refuses every non-public IPv4 range", () => {
    for (const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.0.9",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.8",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("lets public IPv4 through", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "223.255.255.255"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("refuses IPv6 loopback, unspecified, unique-local, link-local, site-local, multicast and documentation", () => {
    for (const ip of ["::1", "::", "0:0:0:0:0:0:0:1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "febf::1", "fec0::1", "ff02::1", "2001:db8::1", "3fff::1", "100::1", "2001::1", "2001:2::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("judges IPv4 carried in IPv6 by the IPv4 address, in every spelling", () => {
    // the URL parser turns [::ffff:127.0.0.1] into [::ffff:7f00:1], which used to pass as public
    for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:7F00:0001", "0:0:0:0:0:ffff:a00:1", "::ffff:192.168.0.10", "::ffff:a9fe:a9fe", "64:ff9b::127.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::", "2002:c0a8:101::1", "::127.0.0.1", "::7f00:1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("lets public IPv6 through", () => {
    for (const ip of ["2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "2001:4860:4860::8888"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("refuses anything that isn't an address", () => {
    expect(isPrivateAddress("not-an-ip")).toBe(true);
    expect(isPrivateAddress("")).toBe(true);
  });
});

describe("ipv6Groups", () => {
  it("expands every way of writing an address", () => {
    expect(ipv6Groups("::")).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(ipv6Groups("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups("1::")).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(ipv6Groups("::ffff:127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(ipv6Groups("2001:db8:0:0:1:0:0:1")).toEqual([0x2001, 0xdb8, 0, 0, 1, 0, 0, 1]);
    expect(ipv6Groups("fe80::1%eth0")).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups("127.0.0.1")).toBeNull();
  });
});

describe("isSafePublicUrl", () => {
  it("refuses private hosts however the URL spells them", async () => {
    for (const url of [
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://0x7f.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:192.168.1.1]:8080/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost/",
      "http://localhost./",
      "http://LOCALHOST/",
      "http://printer.local/",
      "http://metadata.google.internal/",
      "ftp://8.8.8.8/",
      "http://user:pw@8.8.8.8/",
      "not a url",
    ]) {
      expect(await isSafePublicUrl(url), url).toBe(false);
    }
  });

  it("allows public IP literals", async () => {
    expect(await isSafePublicUrl("https://8.8.8.8/feed.xml")).toBe(true);
    expect(await isSafePublicUrl("https://[2606:4700:4700::1111]/")).toBe(true);
  });
});

describe("the public-only dispatcher", () => {
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => res.end("secret"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("refuses to connect to a private address even when nothing checked the URL first", async () => {
    // what a DNS answer that changes after isSafePublicUrl (rebinding) would lead to: the dial itself is refused
    for (const url of [`http://localhost:${port}/`, `http://127.0.0.1:${port}/`]) {
      const err = await fetch(url, { dispatcher: publicOnlyDispatcher() } as RequestInit).then(
        () => null,
        (e: unknown) => e,
      );
      expect(isPrivateAddressRefusal(err), url).toBe(true);
    }
  });

  it("fetchPublic refuses a private address", async () => {
    const err = await fetchPublic(`http://127.0.0.1:${port}/`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(isPrivateAddressRefusal(err)).toBe(true);
  });
});
