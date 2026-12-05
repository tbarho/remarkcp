import { describe, expect, it } from "vitest";
import { hasCredentials } from "@/lib/page-index/credentials";

describe("hasCredentials", () => {
  it.each([
    ["password colon", "password: secret123"],
    ["password is", "my password is hunter22"],
    ["passwd equals", "passwd=test"],
    ["pwd is", "pwd is mypass"],
    ["pw", "pw: 1234"],
    ["PIN", "PIN: 1234"],
    ["passcode", "passcode is 5678"],
    ["token", "token: abc123"],
    ["secret", "secret=mysecret123"],
    ["api key", "api-key: 12345"],
    ["Bearer with a space", "Authorization: Bearer abc123def456"],
    ["OpenAI style key", "sk-abcdefghijklmnopqrstuvwx"],
    ["AWS access key", "AKIAIOSFODNN7EXAMPLE"],
    ["GitHub classic token", "ghp_1234567890abcdefghij1234567890abcd"],
    ["GitHub fine-grained token", "github_pat_11ABCDEFG1234567890_abcdefghijklmnop"],
    ["Slack token", "xoxb-1234567890-1234567890-abcdefghij"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"],
    ["PEM private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAI"],
    ["PEM PKCS8 key", "-----BEGIN PRIVATE KEY-----"],
    ["card number", "Card 4111111111111111"],
    ["grouped card number", "visa 4111 1111 1111 1111"],
    ["dashed card number", "4111-1111-1111-1111"],
    ["Amex grouped", "amex 3782 822463 10005"],
    ["api key with a space", "api key: x"],
    ["password with no colon", "Password hunter2"],
    ["password dash", "password - x"],
    ["Bearer mixed-case token without digits", "Authorization: Bearer abcDEFghiJKLmno"],
    ["Bearer token with symbols and no digits", "Bearer abc.def_ghi-jkl"],
    ["SSN", "SSN 123-45-6789"],
  ])("detects %s", (_name, text) => {
    expect(hasCredentials(text)).toBe(true);
  });

  it.each([
    "This is a normal sentence.",
    "opinion: 5/5",
    "spin: clockwise",
    "passwords are hard to remember",
    "change the password policy",
    "the bearer of bad news",
    "shopping list: milk, eggs, bread",
    "call me at 555 1234",
    "meet john@example.com",
    "password-protected file",
    "password reset tomorrow",
    "the bearer of bad news, again",
    "Bearer Responsibilities",
    "bearer instruments",
    "pin 2 in the doc",
    "scores 12 15 18 21",
    "call 555 123 4567",
    "date 2026 12 04",
  ])("ignores %j", (text) => {
    expect(hasCredentials(text)).toBe(false);
  });
});
