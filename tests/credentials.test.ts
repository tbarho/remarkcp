import { describe, it, expect } from "vitest";
import { hasCredentials } from "@/lib/page-index/credentials";

describe("hasCredentials", () => {
  it("detects Bearer tokens with space", () => {
    expect(hasCredentials("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9")).toBe(true);
    expect(hasCredentials("Bearer abc123")).toBe(true);
  });

  it("detects password variants", () => {
    expect(hasCredentials("password: secret123")).toBe(true);
    expect(hasCredentials("passwd=test")).toBe(true);
    expect(hasCredentials("pwd is mypass")).toBe(true);
    expect(hasCredentials("pw: 1234")).toBe(true);
  });

  it("detects PIN and passcode", () => {
    expect(hasCredentials("PIN: 1234")).toBe(true);
    expect(hasCredentials("passcode is 5678")).toBe(true);
  });

  it("detects AWS access keys", () => {
    expect(hasCredentials("AKIAIOSFODNN7EXAMPLE")).toBe(true);
  });

  it("detects GitHub tokens", () => {
    expect(hasCredentials("ghp_1234567890abcdefghij1234567890abcd")).toBe(true);
    expect(hasCredentials("github_pat_11ABCDEFG1234567890_abcdefghijklmnopqrstuvwxyz1234567890ABCDEFGHIJKLMNOPQR")).toBe(true);
  });

  it("detects Slack tokens", () => {
    expect(hasCredentials("xoxp-1234567890-1234567890-1234567890-abcd")).toBe(true);
    expect(hasCredentials("xoxb-1234567890-1234567890-abcdefghijklmnopqrstuv")).toBe(true);
  });

  it("detects JWT tokens", () => {
    expect(hasCredentials("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c")).toBe(true);
  });

  it("detects PEM private keys", () => {
    expect(hasCredentials("-----BEGIN RSA PRIVATE KEY-----\nMIIEpAI...")).toBe(true);
    expect(hasCredentials("-----BEGIN PRIVATE KEY-----\nMIGHAgEA...")).toBe(true);
  });

  it("detects generic secrets", () => {
    expect(hasCredentials("api-key: sk-1234567890")).toBe(true);
    expect(hasCredentials("secret=mysecret123")).toBe(true);
    expect(hasCredentials("token: abc123")).toBe(true);
  });

  it("does not detect benign text", () => {
    expect(hasCredentials("This is a normal sentence.")).toBe(false);
    expect(hasCredentials("opinion: 5/5")).toBe(false);
    expect(hasCredentials("spin: clockwise")).toBe(false);
    expect(hasCredentials("shopping list: milk, eggs, bread")).toBe(false);
  });
});
