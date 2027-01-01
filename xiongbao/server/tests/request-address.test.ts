import { expect, test } from "bun:test";
import { clientAddress } from "../src/request-trust";

/*
 * Whose address a request is taken to have. Each case is a way this server is really put behind a
 * proxy, or a way somebody would pretend that it is.
 */
const seen = (
  connection: string | null,
  forwarded?: string,
  trusted: string[] = [],
  headers: Record<string, string> = {},
) =>
  clientAddress(
    new Headers({
      ...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }),
      ...headers,
    }),
    { address: connection },
    trusted,
  );

const PERSON = "203.0.113.9";
const PROXY = "172.18.0.1";

test("with no proxy named, it is the connection's, whatever the headers say", () => {
  expect(seen(PERSON)).toEqual({ address: PERSON, shared: false });
  expect(seen(PERSON, "198.51.100.1").address).toBe(PERSON);
  expect(seen(PROXY, PERSON).address).toBe(PROXY);
  // IPv4 as a server that listens on both hears it.
  expect(seen(`::ffff:${PERSON}`).address).toBe(PERSON);
});

test("an address that may be a proxy's is said to be shared", () => {
  for (const connection of [
    "127.0.0.1",
    "::1",
    "10.42.0.7",
    PROXY,
    "::ffff:172.18.0.1",
    "192.168.1.20",
    "100.64.3.2",
    "fd00::5",
  ])
    expect(seen(connection).shared).toBe(true);
  // A public address is one person's, unless something says it passed the request on.
  expect(seen("2001:db8::7").shared).toBe(false);
  for (const header of ["forwarded", "x-real-ip", "x-forwarded-host"])
    expect(seen(PERSON, undefined, [], { [header]: "x" }).shared).toBe(true);
});

test("behind a named proxy, it is the last address in the chain that none of them vouches for", () => {
  expect(seen(PROXY, PERSON, [PROXY])).toEqual({
    address: PERSON,
    shared: false,
  });
  // What the caller wrote comes first, and is not read.
  expect(seen(PROXY, `198.51.100.1, ${PERSON}`, [PROXY]).address).toBe(PERSON);
  expect(
    seen("10.42.0.1", `198.51.100.1, ${PERSON}, 10.42.9.9`, ["10.42.0.0/16"])
      .address,
  ).toBe(PERSON);
  // Somebody in the office, whose own address is a private one, is still one person.
  expect(seen(PROXY, "192.168.1.20", [PROXY])).toEqual({
    address: "192.168.1.20",
    shared: false,
  });
});

test("the header is the caller's own word when the connection is not from a named proxy", () => {
  expect(seen(PERSON, "198.51.100.1", [PROXY]).address).toBe(PERSON);
  expect(seen("172.18.0.9", "198.51.100.1", [PROXY]).address).toBe(
    "172.18.0.9",
  );
});

test("a chain that names nobody leaves the proxy's address, which is everybody's", () => {
  for (const chain of [undefined, "", PROXY, "unknown", `${PERSON}:5123`])
    expect(seen(PROXY, chain, [PROXY])).toEqual({
      address: PROXY,
      shared: true,
    });
});

// Better Auth counts a whole IPv6 network as one; the trail should still name the address.
test("an IPv6 address is kept whole", () => {
  expect(seen("2001:db8::7").address).not.toBe(seen("2001:db8::8").address);
});

test("a connection with no address is nobody in particular", () => {
  expect(seen(null, PERSON)).toEqual({ address: null, shared: true });
});
