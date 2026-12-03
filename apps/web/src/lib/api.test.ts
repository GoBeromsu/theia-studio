import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.ts";

afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("sends the studio client header the server's local guard requires, on reads and writes", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    });
    await api.get("/videos");
    await api.post("/blockers/b1/decision", { decision: "yes" });
    await api.post("/videos/v1/draft-gate");
    await api.put("/settings", {});
    expect(calls.map((c) => c.url)).toEqual(["/api/videos", "/api/blockers/b1/decision", "/api/videos/v1/draft-gate", "/api/settings"]);
    for (const c of calls) expect((c.init.headers as Record<string, string>)["x-studio-client"]).toBe("web");
    expect((calls[1]!.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });
});
