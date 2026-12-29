import { describe, expect, it, vi } from "vitest";
import { useOwnConnection } from "../index.server";

describe("the plugin's own connection", () => {
  it("is what background work gets, where Paseo has one", () => {
    const service = { useOwnConnection: vi.fn() };
    const paseo = {};
    useOwnConnection({ paseo } as never, service);
    expect(service.useOwnConnection).toHaveBeenCalledExactlyOnceWith(paseo);
  });

  it("is left out on an older Paseo, which has none", () => {
    const service = { useOwnConnection: vi.fn() };
    useOwnConnection({} as never, service);
    expect(service.useOwnConnection).not.toHaveBeenCalled();
  });
});
