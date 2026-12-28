import { afterEach, describe, expect, it, vi } from "vitest";
import { checkPrompts } from "../index.server";

type Request = { agentId: string; provider: string; model: string | null };
type Handler = (input: { request: Request }, context: unknown) => Promise<void>;

/** ZeroSub's service, as far as checking prompts goes. */
function fakeService() {
  return { checkPromptQuota: vi.fn(async (_request: Request, _context: unknown) => undefined), checksPrompts: vi.fn() };
}

/** Paseo's server side of the plugin, with `addHook` as given: Paseo before 0.15 has none. */
const host = (addHook?: (name: string, handler: Handler) => () => void) => (addHook ? { addHook } : {}) as never;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("checking prompts against quota maximums", () => {
  it("has Paseo run the check before each prompt where it takes the hook", async () => {
    const handlers = new Map<string, Handler>();
    const service = fakeService();
    checkPrompts(
      host((name, handler) => {
        handlers.set(name, handler);
        return () => undefined;
      }),
      service,
    );
    expect(service.checksPrompts).toHaveBeenCalledOnce();
    const request = { agentId: "agent-1", provider: "claude", model: null };
    await handlers.get("agent.prompt.before")!({ request }, { paseo: {} });
    expect(service.checkPromptQuota).toHaveBeenCalledWith(request, { paseo: {} });
  });

  it("leaves prompts unchecked on a Paseo without hooks, or one that doesn't know this one", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unknown = () => {
      throw new Error("Unknown lifecycle hook: agent.prompt.before");
    };
    for (const server of [host(), host(unknown)]) {
      const service = fakeService();
      expect(() => checkPrompts(server, service)).not.toThrow();
      expect(service.checksPrompts).not.toHaveBeenCalled();
    }
    expect(errors).not.toHaveBeenCalled();
  });

  it("still loads where Paseo turns the hook down any other way, and says so", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const service = fakeService();
    const refused = () => {
      throw new Error("Plugins can't add agent.prompt.before here");
    };
    expect(() => checkPrompts(host(refused), service)).not.toThrow();
    expect(service.checksPrompts).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith("[ZeroSub] this Paseo can't check prompts against quota maximums", "Plugins can't add agent.prompt.before here");
  });
});
