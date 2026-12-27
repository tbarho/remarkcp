import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertLocalDatabase, isLocalDatabase } from "./local-db-guard";

const REFUSED = /refuse to run against a non-local database/;

describe("local database guard", () => {
  // An explicit undefined falls through to process.env.DATABASE_URL, so every test starts with it unset.
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it.each([
    "postgres://u:p@localhost:5432/app",
    "postgresql://u:p@localhost/app",
    "postgres://u:p@127.0.0.1:5432/app",
    "postgresql://u:p@127.0.0.1/app",
    "postgres://u:p@[::1]:5432/app",
    "postgres://u:p@LOCALHOST/app",
    "postgres://localhost/app?host=localhost",
    "postgres://localhost/app?host=127.0.0.1,[::1]&hostaddr=127.0.0.1",
  ])("allows %s", (url) => {
    expect(() => assertLocalDatabase(url)).not.toThrow();
    expect(isLocalDatabase(url)).toBe(true);
  });

  it.each([undefined, ""])("does nothing when the url is %j", (url) => {
    expect(() => assertLocalDatabase(url)).not.toThrow();
    expect(isLocalDatabase(url)).toBe(false);
  });

  it("reads DATABASE_URL by default", () => {
    process.env.DATABASE_URL = "postgres://u:p@db.example.com/app";
    expect(() => assertLocalDatabase()).toThrow(REFUSED);
    expect(() => assertLocalDatabase(undefined)).toThrow(REFUSED);
    process.env.DATABASE_URL = "postgres://u:p@localhost/app";
    expect(isLocalDatabase()).toBe(true);
    expect(isLocalDatabase(undefined)).toBe(true);
    delete process.env.DATABASE_URL;
    expect(isLocalDatabase()).toBe(false);
  });

  it.each([
    "postgres://u:p@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb?sslmode=require",
    "postgres://u:p@db.example.com:5432/app",
    "postgres://u:p@10.0.0.5/app",
    "postgres://u:p@localhost.evil.com/app",
    "postgres://u:p@127.0.0.1.evil.com/app",
    "postgres://u:p@evil.com/localhost",
    "postgres://localhost@evil.com/app",
    "postgres://u:p@localhost,evil.com/app",
    "postgres:///app",
    "postgres://localhost#@evil.com/app",
    "postgres://u:p@localhost#x@ep-xxx.neon.tech/neondb",
    "postgres://localhost\\@evil.com/app",
    "postgres://localhost/app?host=db.example.com",
    "postgres://localhost/app?host=localhost,db.example.com",
    "postgres://localhost/app?hostaddr=10.0.0.5",
    "postgres://localhost/app?host=localhost&host=db.example.com",
  ])("refuses %s", (url) => {
    expect(() => assertLocalDatabase(url)).toThrow(REFUSED);
    expect(() => isLocalDatabase(url)).toThrow(REFUSED);
  });

  it("refuses an unparseable url without echoing it", () => {
    const url = "not a url with-secret-pw";
    expect(() => assertLocalDatabase(url)).toThrow(/not a parseable URL/);
    expect(() => assertLocalDatabase(url)).not.toThrow(/secret/);
  });

  it("never puts the url, host or password in the error", () => {
    const url = "postgres://user:hunter2@ep-secret-host.neon.tech/neondb";
    const message = (() => {
      try {
        assertLocalDatabase(url);
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    })();
    expect(message).toMatch(REFUSED);
    for (const leak of ["hunter2", "ep-secret-host", "neon.tech", "user"]) expect(message).not.toContain(leak);
  });
});
