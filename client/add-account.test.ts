import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { AccountView } from "../shared/model";
import { AddAccountModal, SignInSteps } from "./add-account";

// As in screens.test.ts: no React Native renderer, so a step is called as the function it is, with
// its hooks kept per mounted step, and what it returns is searched for the views it hands Paseo.
const hooks = vi.hoisted(() => {
  let cells: unknown[] = [];
  let index = 0;
  return {
    run<T>(own: unknown[], render: () => T): T {
      const outer = { cells, index };
      cells = own;
      index = 0;
      try {
        return render();
      } finally {
        ({ cells, index } = outer);
      }
    },
    useState(initial: unknown) {
      const at = index++;
      const own = cells;
      if (!(at in own)) own[at] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const set = (next: unknown) => {
        own[at] = typeof next === "function" ? (next as (value: unknown) => unknown)(own[at]) : next;
      };
      return [own[at], set];
    },
    useRef(initial: unknown) {
      const at = index++;
      if (!(at in cells)) cells[at] = { current: initial };
      return cells[at];
    },
  };
});

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useCallback: (callback: unknown) => callback,
  useMemo: (make: () => unknown) => make(),
  useEffect: () => undefined,
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator" }));
vi.mock("@getpaseo/plugin/client", () => ({ openExternalUrl: async () => undefined }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  copyText: () => undefined,
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
  useToast: () => ({ show: () => undefined, error: () => undefined }),
}));
vi.mock("./ui", () => ({ Button: "Button", useText: () => new Proxy({}, { get: () => ({}) }) }));
vi.mock("./api-account", () => ({ ApiAccountForm: "ApiAccountForm" }));
vi.mock("./azure-account", () => ({ AzureAccountForm: "AzureAccountForm" }));
vi.mock("./bedrock-account", () => ({ BedrockAccountForm: "BedrockAccountForm" }));
vi.mock("./pi-accounts", () => ({ useInputStyle: () => ({}) }));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  useStore: (store: { state: unknown }) => ({ state: store.state }),
}));

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function mount<Props>(component: (props: Props) => ReactNode, props: Props): () => Element {
  const cells: unknown[] = [];
  return () => hooks.run(cells, () => component(props)) as Element;
}

function* elements(node: ReactNode): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node && typeof node === "object" && "props" in node) {
    yield node as Element;
    yield* elements((node as Element).props.children);
  }
}

function find(tree: ReactNode, match: (element: Element) => boolean): Element {
  const found = [...elements(tree)].find(match);
  if (!found) throw new Error("no such element");
  return found;
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return node && typeof node === "object" && "props" in node ? textOf((node as Element).props.children) : "";
}

const theme = { colors: new Proxy({}, { get: () => "#000" }) };

describe("adding a Claude account", () => {
  function setUp() {
    const store = {
      state: { accounts: [] as Partial<AccountView>[], logins: [], autoSwitch: true, browserSignIn: true },
      rpc: vi.fn(),
      refresh: vi.fn(async () => undefined),
      watchClosely: () => () => undefined,
    };
    const draw = mount(AddAccountModal, {
      theme,
      layout: { platform: "web", compact: false },
      host: { label: "This Mac" },
      multiHost: false,
      store,
      family: "claude",
      onClose: () => undefined,
    } as never);
    const step = (name: string) => find(draw(), (element) => typeof element.type === "function" && element.type.name === name);
    return { store, draw, step };
  }

  it("asks first, in one chooser, whether it's a subscription, an API key, a folder signed in already or AWS Bedrock", () => {
    const { store, step } = setUp();
    const modes = step("ModeStep");
    const shown = [...elements(mount(modes.type as (props: unknown) => ReactNode, modes.props)())];
    const choices = shown.flatMap((element) => (typeof element.props.title === "string" ? [element.props.title] : []));
    expect(choices).toEqual(["Claude subscription", "API key or token", "A folder that's signed in already", "AWS Bedrock"]);
    // Off by default, Bedrock is only used when chosen, and the chooser says so.
    const bedrock = shown.find((element) => element.props.title === "AWS Bedrock")!;
    expect(bedrock.props.detail).toMatch(/used only when you choose it/);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("says Bedrock may take over by itself once every subscription is out, with paid API accounts turned on", () => {
    const { store, step } = setUp();
    (store.state as Record<string, unknown>).paidApiFallback = true;
    const modes = step("ModeStep");
    const bedrock = [...elements(mount(modes.type as (props: unknown) => ReactNode, modes.props)())].find((element) => element.props.title === "AWS Bedrock")!;
    expect(bedrock.props.detail).toMatch(/only when every Claude subscription account is out/);
  });

  it("takes AWS Bedrock in its own form, without starting a sign-in or asking for a proxy", () => {
    const { store, draw, step } = setUp();
    (step("ModeStep").props.onBedrock as () => void)();
    const tree = draw();
    expect(find(tree, (element) => element.type === "BedrockAccountForm")).toBeTruthy();
    expect([...elements(tree)].some((element) => element.type === "ApiAccountForm")).toBe(false);
    expect([...elements(tree)].some((element) => typeof element.type === "function" && element.type.name === "ProxyStep")).toBe(false);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("takes an API key in its own form, without starting a sign-in", () => {
    const { store, draw, step } = setUp();
    (step("ModeStep").props.onApi as () => void)();
    expect(find(draw(), (element) => element.type === "ApiAccountForm")).toBeTruthy();
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("goes on to the proxy, then the sign-in, for a subscription", () => {
    const { store, step } = setUp();
    (step("ModeStep").props.onSubscription as () => void)();
    expect(step("ProxyStep")).toBeTruthy();
    expect(store.rpc).not.toHaveBeenCalled();
  });
});

describe("adding a folder that's signed in already", () => {
  function setUp() {
    const store = {
      state: { accounts: [] as Partial<AccountView>[], logins: [], autoSwitch: true, browserSignIn: true },
      rpc: vi.fn(),
      refresh: vi.fn(async () => undefined),
      watchClosely: () => () => undefined,
    };
    const draw = mount(AddAccountModal, {
      theme,
      layout: { platform: "web", compact: false },
      host: { label: "This Mac" },
      multiHost: false,
      store,
      family: "claude",
      onClose: () => undefined,
    } as never);
    const modes = find(draw(), (element) => typeof element.type === "function" && element.type.name === "ModeStep");
    (modes.props.onImport as () => void)();
    const step = find(draw(), (element) => typeof element.type === "function" && element.type.name === "ImportStep");
    const fill = mount(step.type as (props: unknown) => ReactNode, step.props);
    const type = (text: string) => (find(fill(), (element) => element.type === "TextInput").props.onChangeText as (text: string) => void)(text);
    const add = () => find(fill(), (element) => element.type === "Button" && element.props.label === "Add account");
    return { store, draw, fill, type, add };
  }

  it("asks for the folder Claude Code was started with", () => {
    const { fill, add } = setUp();
    expect(find(fill(), (element) => element.type === "TextInput").props.placeholder).toBe("~/.claude-config/claude-work");
    expect(textOf(fill())).toContain("CLAUDE_CONFIG_DIR");
    expect(add().props.disabled).toBe(true);
  });

  it("adds the folder typed, then says who it's signed in as", async () => {
    const { store, draw, type, add } = setUp();
    type(" ~/.claude-config/claude-work ");
    expect(add().props.disabled).toBe(false);
    store.rpc.mockResolvedValue({ accountId: "claude-aaaaaaaaaaaa" });
    store.state.accounts = [{ id: "claude-aaaaaaaaaaaa", label: "work", email: "work@acme.com", plan: "max" }];
    (add().props.onPress as () => void)();
    await vi.waitFor(() => expect(textOf(draw())).toContain("work (work@acme.com) · Max is ready, signed in as it was."));
    expect(store.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "zerosub.accounts.import" }), { path: "~/.claude-config/claude-work" });
    expect(store.refresh).toHaveBeenCalled();
  });

  it("says why a folder can't be added, and keeps what was typed", async () => {
    const { store, fill, type, add } = setUp();
    type("~/somewhere");
    store.rpc.mockRejectedValue(
      new Error("Request failed: Claude Code isn't signed in with ~/somewhere. requestType=plugin.rpc.invoke.request code=handler_error"),
    );
    (add().props.onPress as () => void)();
    await vi.waitFor(() => expect(textOf(fill())).toContain("Claude Code isn't signed in with ~/somewhere."));
    expect(textOf(fill())).not.toContain("requestType");
    expect(find(fill(), (element) => element.type === "TextInput").props.value).toBe("~/somewhere");
  });
});

describe("adding an Antigravity folder", () => {
  function setUp() {
    const store = {
      state: { accounts: [] as Partial<AccountView>[], logins: [], autoSwitch: true, browserSignIn: true },
      rpc: vi.fn(),
      refresh: vi.fn(async () => undefined),
      watchClosely: () => () => undefined,
    };
    const draw = mount(AddAccountModal, {
      theme,
      layout: { platform: "web", compact: false },
      host: { label: "This PC" },
      multiHost: false,
      store,
      family: "antigravity",
      onClose: () => undefined,
    } as never);
    const modes = find(draw(), (element) => typeof element.type === "function" && element.type.name === "ModeStep");
    const shown = [...elements(mount(modes.type as (props: unknown) => ReactNode, modes.props)())];
    const choices = shown.flatMap((element) => (typeof element.props.title === "string" ? [element.props.title] : []));
    (modes.props.onImport as () => void)();
    const step = find(draw(), (element) => typeof element.type === "function" && element.type.name === "ImportStep");
    const fill = mount(step.type as (props: unknown) => ReactNode, step.props);
    const type = (text: string) => (find(fill(), (element) => element.type === "TextInput").props.onChangeText as (text: string) => void)(text);
    const add = () => find(fill(), (element) => element.type === "Button" && element.props.label === "Add account");
    return { store, draw, fill, type, add, choices };
  }

  it("offers a signed-in agy folder beside Google sign-in and a gateway", () => {
    const { choices, fill } = setUp();
    expect(choices).toEqual(["Google sign-in", "Gateway API key", "A folder that's signed in already"]);
    expect(find(fill(), (element) => element.type === "TextInput").props.placeholder).toBe("~/.gemini.work");
    expect(textOf(fill())).toContain("--gemini_dir");
  });

  it("adds the folder as an Antigravity account, ready as it was signed in", async () => {
    const { store, draw, type, add } = setUp();
    type("~/.gemini.work");
    store.rpc.mockResolvedValue({ accountId: "antigravity-aaaaaaaaaaaa" });
    store.state.accounts = [{ id: "antigravity-aaaaaaaaaaaa", label: "person", email: "person@example.test", status: "ready" }];
    (add().props.onPress as () => void)();
    await vi.waitFor(() => expect(textOf(draw())).toContain("is ready, signed in as it was. New Antigravity agents"));
    expect(store.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "zerosub.accounts.antigravity.import" }), { path: "~/.gemini.work" });
  });
});

describe("adding a ChatGPT account", () => {
  function setUp() {
    const store = {
      state: { accounts: [] as Partial<AccountView>[], logins: [], autoSwitch: true, browserSignIn: true },
      rpc: vi.fn(async () => ({ id: "login-1" })),
      refresh: vi.fn(async () => undefined),
      watchClosely: () => () => undefined,
    };
    const draw = mount(AddAccountModal, {
      theme,
      layout: { platform: "web", compact: false },
      host: { label: "This Mac" },
      multiHost: false,
      store,
      family: "codex",
      onClose: () => undefined,
    } as never);
    const step = (name: string) => find(draw(), (element) => typeof element.type === "function" && element.type.name === name);
    return { store, draw, step };
  }

  it("asks first whether it's a subscription or an Azure OpenAI key", () => {
    const { store, step } = setUp();
    const modes = step("ModeStep");
    const choices = [...elements(mount(modes.type as (props: unknown) => ReactNode, modes.props)())].flatMap((element) =>
      typeof element.props.title === "string" ? [element.props.title] : [],
    );
    expect(choices).toEqual(["ChatGPT subscription", "Azure OpenAI (API key)"]);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("takes an Azure OpenAI key in its own form, without starting a sign-in", () => {
    const { store, draw, step } = setUp();
    (step("ModeStep").props.onApi as () => void)();
    const tree = draw();
    expect(find(tree, (element) => element.type === "AzureAccountForm")).toBeTruthy();
    expect([...elements(tree)].some((element) => element.type === "ApiAccountForm")).toBe(false);
    expect([...elements(tree)].some((element) => element.type === "BedrockAccountForm")).toBe(false);
    expect(store.rpc).not.toHaveBeenCalled();
  });
});

describe("the sign-in link", () => {
  const login = (family: string, fields: Record<string, unknown>) => ({
    id: "login-1",
    family,
    method: "code",
    accountId: null,
    step: "waiting",
    url: null,
    codeUrl: null,
    userCode: null,
    message: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    ...fields,
  });
  function draw(family: string, fields: Record<string, unknown>, method = "code") {
    const tree = mount(SignInSteps, {
      theme,
      store: { rpc: vi.fn() },
      login: login(family, fields),
      family,
      method,
      browserUsable: true,
      onSwitch: () => undefined,
    } as never)();
    const buttons = [...elements(tree)].filter((element) => element.type === "Button");
    return { tree, buttons, button: (label: string) => buttons.find((element) => element.props.label === label) };
  }

  it("shows a Claude link to copy into a private window first, and still offers to open it", () => {
    const { tree, buttons, button } = draw("claude", { codeUrl: "https://claude.example/oauth?code=true", url: "http://localhost:5555/cb" });
    expect(textOf(tree)).toContain("https://claude.example/oauth?code=true");
    expect(textOf(tree)).toContain("Open it in a private window so your browser stays signed in as you.");
    expect(buttons.map((element) => element.props.label)).toEqual(["Copy link", "Open in browser", "Continue"]);
    expect(button("Copy link")!.props.tone).toBe("primary");
    expect(button("Open in browser")!.props.tone).toBeUndefined();
  });

  it("does the same for a Claude sign-in that finishes in the host's browser", () => {
    const { tree, button } = draw("claude", { codeUrl: "https://claude.example/oauth?code=true", url: "https://claude.example/oauth" }, "browser");
    expect(textOf(tree)).toContain("https://claude.example/oauth");
    expect(textOf(tree)).toContain("private window");
    expect(button("Copy link")!.props.tone).toBe("primary");
  });

  it("does the same for a ChatGPT sign-in", () => {
    const { tree, button } = draw("codex", { url: "https://chatgpt.example/device", userCode: "ABCD-1234" });
    expect(textOf(tree)).toContain("https://chatgpt.example/device");
    expect(textOf(tree)).toContain("private window");
    expect(button("Copy link")!.props.tone).toBe("primary");
    expect(button("Open in browser")).toBeTruthy();
  });

  it("leaves the other providers' sign-in step as it was", () => {
    const { tree, buttons, button } = draw("cursor", { url: "https://cursor.example/login" });
    expect(textOf(tree)).not.toContain("private window");
    expect(buttons.map((element) => element.props.label)).toEqual(["Open sign-in page", "Copy link"]);
    expect(button("Open sign-in page")!.props.tone).toBe("primary");
  });
});
