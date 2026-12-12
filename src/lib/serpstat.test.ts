import { describe, it, expect, vi } from "vitest";
import { createSerpstat } from "./serpstat.js";

const reply = (body: unknown) => ({ json: async () => body }) as Response;
const client = (...bodies: unknown[]) => {
  const fetchImpl = vi.fn();
  for (const b of bodies) fetchImpl.mockResolvedValueOnce(reply(b));
  const sleep = vi.fn(async () => undefined);
  return { api: createSerpstat("secret-token", { fetchImpl, sleep }), fetchImpl, sleep };
};
const ok = (data: unknown) => ({ result: { data } });

describe("createSerpstat", () => {
  it("returns the rows and posts the method and params", async () => {
    const { api, fetchImpl } = client(ok([{ keyword: "a" }]));
    expect(await api.rows("M", { se: "g_us" })).toEqual([{ keyword: "a" }]);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({ method: "M", params: { se: "g_us" } });
  });

  it("spaces calls out: the plan allows one request per second", async () => {
    const { api, sleep } = client(ok([]), ok([]), ok([]));
    await Promise.all([api.rows("A", {}), api.rows("B", {}), api.rows("C", {})]);
    expect(sleep).toHaveBeenCalledTimes(2);
    for (const [ms] of sleep.mock.calls as unknown as [number][]) expect(ms).toBeGreaterThan(1000);
  });

  it("retries when told there were too many requests", async () => {
    const { api, fetchImpl } = client({ error: { code: -32429, message: "Too many requests" } }, ok([{ keyword: "a" }]));
    expect(await api.rows("M", {})).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reads 'Data not found' as no rows, but an unknown method as an error", async () => {
    const { api } = client(
      { error: { code: -32001, message: "Data not found" } },
      { error: { code: -32601, message: "Method not found" } }
    );
    expect(await api.rows("M", {})).toEqual([]);
    await expect(api.rows("Nope", {})).rejects.toThrow(/Method not found/);
  });

  it("never puts the token in an error, and keeps working after one", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("failed: https://api.serpstat.com/v4/?token=secret-token"))
      .mockResolvedValueOnce(reply(ok([{ keyword: "a" }])));
    const api = createSerpstat("secret-token", { fetchImpl, sleep: async () => undefined });
    const error = await api.rows("M", {}).catch((e: Error) => e);
    expect((error as Error).message).not.toContain("secret-token");
    expect(await api.rows("M", {})).toHaveLength(1);
  });
});
