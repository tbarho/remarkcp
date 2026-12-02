import {
  RemarkableError,
  registerDevice,
} from "../lib/remarkable";

async function main(): Promise<void> {
  const code = process.argv[2]?.trim();
  if (!code) {
    console.error(
      [
        "Usage: npm run register -- <one-time-code>",
        "Get a code from https://my.remarkable.com/device/browser/connect",
      ].join("\n"),
    );
    process.exit(1);
  }

  const token = await registerDevice(code);
  console.log(
    "Store this device token as the REMARKABLE_TOKEN secret. It is not saved to disk.",
  );
  console.log(token);
}

main().catch((err: unknown) => {
  const code = err instanceof RemarkableError ? err.code : "unavailable";
  console.error(
    `Registration failed (${code}). Get a new code from https://my.remarkable.com/device/browser/connect`,
  );
  process.exit(1);
});
