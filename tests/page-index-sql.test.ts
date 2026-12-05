import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("postgres", () => ({ default: vi.fn(() => ({ fake: true })) }));

const saved = process.env.DATABASE_URL;

afterEach(() => {
  process.env.DATABASE_URL = saved;
  vi.resetModules();
});

async function load() {
  const postgres = (await import("postgres")).default;
  const { getSql } = await import("@/lib/page-index");
  return { postgres: vi.mocked(postgres), getSql };
}

describe("getSql", () => {
  it("returns null without DATABASE_URL", async () => {
    delete process.env.DATABASE_URL;
    const { postgres, getSql } = await load();
    expect(getSql()).toBeNull();
    expect(postgres).not.toHaveBeenCalled();
  });

  it("requires verified TLS for a hosted database and reuses one pool", async () => {
    process.env.DATABASE_URL = "postgres://u:p@db.example.com:5432/app";
    const { postgres, getSql } = await load();
    expect(getSql()).toBe(getSql());
    expect(postgres).toHaveBeenCalledTimes(1);
    expect(postgres).toHaveBeenCalledWith(process.env.DATABASE_URL, { max: 3, prepare: false, ssl: "verify-full" });
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("disables TLS for %s", async (host) => {
    process.env.DATABASE_URL = `postgres://u:p@${host}:5432/app`;
    const { postgres, getSql } = await load();
    getSql();
    expect(postgres.mock.calls.at(-1)?.[1]).toMatchObject({ ssl: false });
  });
});
