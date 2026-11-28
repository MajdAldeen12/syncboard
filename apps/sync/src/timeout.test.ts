import { describe, expect, it } from "vitest";
import { TimeoutError, redact, withTimeout } from "./timeout";

describe("withTimeout", () => {
  it("gives the result of work that finishes in time", async () => {
    await expect(withTimeout(Promise.resolve(7), 50, "reading")).resolves.toBe(
      7,
    );
  });

  it("passes on the failure of work that fails in time", async () => {
    const failure = new Error("refused");

    await expect(
      withTimeout(Promise.reject(failure), 50, "reading"),
    ).rejects.toBe(failure);
  });

  it("gives up on work that takes too long", async () => {
    const never = new Promise<never>(() => {});

    const outcome = withTimeout(never, 20, "reading the snapshot");

    await expect(outcome).rejects.toBeInstanceOf(TimeoutError);
    await expect(outcome).rejects.toThrow(
      "reading the snapshot took longer than 20 ms",
    );
  });
});

describe("redact", () => {
  const url =
    "postgresql://postgres.ref:s3cr%2Ft@pooler.example.com:6543/postgres";

  it("removes the connection string and its password from a message", () => {
    const text = `failed: ${url} with password s3cr%2Ft and s3cr/t`;

    const result = redact(text, url);

    expect(result).not.toContain("s3cr");
    expect(result).not.toContain(url);
  });

  it("leaves a message alone when there is no secret", () => {
    expect(redact("connect ECONNREFUSED", undefined)).toBe(
      "connect ECONNREFUSED",
    );
  });
});
