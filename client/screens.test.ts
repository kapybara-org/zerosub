import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountView, StateView } from "../shared/model";
import { DEFAULT_CONTINUE_PROMPT, preferences, type Preferences } from "../shared/preferences";
import { heldConversations, removeAccount, setCodexFastUntil } from "../shared/rpc";
import { accountMenu, type MenuEntry } from "./account-menu";
import { AccountsSurface } from "./accounts-surface";
import { PreferencesScreen } from "./settings-screen";
import type { StoreSnapshot, ZeroSubStore } from "./store";

// There's no React Native renderer here: a screen is called as the function it is, with React's
// hooks kept per mounted screen, and what it returns is searched for the views it hands Paseo.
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
  };
});

const paseo = vi.hoisted(() => ({
  settings: null as unknown,
  toast: { show: (() => undefined) as (...args: unknown[]) => void, error: (() => undefined) as (...args: unknown[]) => void },
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: hooks.useState,
  useRef: (initial: unknown) => hooks.useState({ current: initial })[0],
  useCallback: (callback: unknown) => callback,
  useMemo: (make: () => unknown) => make(),
  useEffect: () => undefined,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("react-native", () => ({ Modal: "Overlay", Platform: { OS: "ios" }, useWindowDimensions: () => ({ width: 375, height: 800 }), ScrollView: "ScrollView", Text: "Text", View: "View", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator" }));
vi.mock("@getpaseo/plugin/client", () => ({ useHosts: () => [{ serverId: "host", status: "online" }], useSettings: () => paseo.settings }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsSection: "SettingsSection",
  SettingsSwitch: "SettingsSwitch",
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  copyText: () => undefined,
  Icon: "Icon",
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
  useToast: () => paseo.toast,
}));
vi.mock("./ui", () => ({
  Badge: "Badge",
  Button: "Button",
  Card: "Card",
  IconButton: "IconButton",
  UsageBar: "UsageBar",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("./add-account", () => ({ AddAccountModal: "AddAccountModal" }));
vi.mock("./api-account", () => ({ ApiAccountModal: "ApiAccountModal" }));
vi.mock("./reset-confirm", () => ({ ResetConfirm: "ResetConfirm", redeemToast: () => undefined, resetBadge: () => "" }));

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

/** A screen that keeps its state between renders, as a mounted one does. */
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

function cardButton(render: () => ReactNode, label: string): Element | undefined {
  const tree = [...elements(render())];
  if (!tree.some((element) => element.type === "ModalContent" && element.props.contentContainerStyle)) {
    const trigger = tree.find((element) => element.type === "IconButton" && element.props.icon === "Ellipsis");
    (trigger!.props.onPress as () => void)();
  }
  return [...elements(render())].find((element) => element.type === "Pressable" && element.props.accessibilityLabel === label);
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return node && typeof node === "object" && "props" in node ? textOf((node as Element).props.children) : "";
}

const named = (type: string, label?: string) => (element: Element) =>
  element.type === type && (label === undefined || element.props.label === label);

const theme = { colors: new Proxy({}, { get: () => "#000" }) };

beforeEach(() => {
  paseo.toast = { show: vi.fn(), error: vi.fn() };
});
afterEach(() => vi.useRealTimers());

describe("the preferences screen", () => {
  function setUp(continuePrompt: string) {
    const settings = {
      status: "ready",
      error: null as string | null,
      values: preferences.schema.parse({ autoContinue: true, continuePrompt }),
      revision: "1",
      saving: false,
      saveError: null as string | null,
      save: vi.fn(async (values: Preferences) => {
        settings.values = values;
        return true;
      }),
      reset: vi.fn(async () => false),
    };
    paseo.settings = settings;
    const store = { subscribe: () => () => undefined, getSnapshot: () => ({ state: null }) };
    const draw = mount(PreferencesScreen, { theme, host: { label: "This Mac" }, store, onOpenAccounts: () => undefined } as never);
    // The box is uncontrolled, as Paseo's is: it shows the text it was mounted with, then what's typed.
    // A new key from one render to the next makes a new box, even a key it had before, and so does a
    // render without the box.
    let mounted: { key: unknown; text: string } | null = null;
    const render = () => {
      const tree = draw();
      const input = [...elements(tree)].find(named("SettingsInput"));
      if (!input) mounted = null;
      else if (!mounted || mounted.key !== input.key) mounted = { key: input.key, text: String(input.props.initialValue ?? "") };
      return tree;
    };
    /** The box in `tree`, which has to be the latest render. */
    const box = (tree: Element) => {
      const input = find(tree, named("SettingsInput"));
      const shown = mounted!;
      return { input, text: shown.text, type: (text: string) => ((shown.text = text), (input.props.onChangeText as (text: string) => void)(text)) };
    };
    const press = (tree: Element, label: string) => (find(tree, named("SettingsAction", label)).props.onPress as () => void)();
    const saveDisabled = (tree: Element) => find(tree, named("SettingsAction", "Save the follow-up message")).props.disabled;
    return { settings, render, box, press, saveDisabled };
  }

  it("shows the default follow-up once it's restored, with nothing left to save", async () => {
    const { settings, render, box, press, saveDisabled } = setUp("Keep at it.");
    expect(box(render()).text).toBe("Keep at it.");
    box(render()).type("Something else");
    expect(saveDisabled(render())).toBe(false);

    press(render(), "Restore the default follow-up");
    await vi.waitFor(() => expect(settings.values.continuePrompt).toBe(DEFAULT_CONTINUE_PROMPT));
    expect(box(render()).text).toBe(DEFAULT_CONTINUE_PROMPT);
    expect(saveDisabled(render())).toBe(true);
  });

  it("keeps nothing typed before a save once the default is restored", async () => {
    const { settings, render, box, press, saveDisabled } = setUp(DEFAULT_CONTINUE_PROMPT);
    box(render()).type("Mine");
    press(render(), "Save the follow-up message");
    await vi.waitFor(() => expect(settings.values.continuePrompt).toBe("Mine"));
    expect(box(render()).text).toBe("Mine");
    expect(saveDisabled(render())).toBe(true);

    press(render(), "Restore the default follow-up");
    await vi.waitFor(() => expect(settings.values.continuePrompt).toBe(DEFAULT_CONTINUE_PROMPT));
    expect(box(render()).text).toBe(DEFAULT_CONTINUE_PROMPT);
    expect(saveDisabled(render())).toBe(true);
  });

  it("keeps nothing typed while the settings couldn't be shown", () => {
    const { settings, render, box, saveDisabled } = setUp("Keep at it.");
    box(render()).type("Mine");
    expect(saveDisabled(render())).toBe(false);

    // A refresh fails, and the next one works: the box is made again, with the saved message in it.
    Object.assign(settings, { status: "error", error: "Plugin is not available" });
    expect(textOf(render())).toContain("Plugin is not available");
    Object.assign(settings, { status: "ready", error: null });
    expect(box(render()).text).toBe("Keep at it.");
    expect(saveDisabled(render())).toBe(true);
  });

  it("says why restoring the defaults of damaged settings failed", () => {
    const { settings, render, press } = setUp("Keep at it.");
    Object.assign(settings, { status: "invalid", error: "The saved settings aren't valid." });
    press(render(), "Restore defaults");
    expect(settings.reset).toHaveBeenCalled();
    settings.saveError = "The settings changed elsewhere.";
    expect(textOf(render())).toContain("The settings changed elsewhere.");
  });

  it("offers continuing agents when a limit resets, off until turned on and only with both switches it needs", () => {
    const { settings, render } = setUp("Keep at it.");
    const toggle = () => find(render(), named("SettingsSwitch", "Continue agents when a limit resets"));
    expect(toggle().props).toMatchObject({ value: false, disabled: false });
    (toggle().props.onValueChange as (value: boolean) => void)(true);
    expect(settings.save).toHaveBeenCalledWith(expect.objectContaining({ continueAfterReset: true }), "1");
    expect(toggle().props.value).toBe(true);
    settings.values = { ...settings.values, autoSwitch: false };
    expect(toggle().props.disabled).toBe(true);
    settings.values = { ...settings.values, autoSwitch: true, autoContinue: false };
    expect(toggle().props.disabled).toBe(true);
  });

  it("shows why a save failed beside what was saved", () => {
    const { settings, render, box, press } = setUp("Keep at it.");
    const toggle = find(render(), named("SettingsSwitch", "Switch accounts when one hits its limit"));
    (toggle.props.onValueChange as (value: boolean) => void)(true);
    settings.saveError = "The settings changed elsewhere.";
    expect(box(render()).input.props.error ?? null).toBeNull();
    expect(textOf(render())).toContain("The settings changed elsewhere.");

    box(render()).type("Go on.");
    press(render(), "Save the follow-up message");
    expect(box(render()).input.props.error).toBe("The settings changed elsewhere.");
  });
});

describe("the accounts screen", () => {
  function account(id: string, overrides: Partial<AccountView> = {}): AccountView {
    return {
      id,
      family: "claude",
      label: id,
      kind: "managed",
      auth: "subscription",
      api: null,
      apiEditable: false,
      email: null,
      plan: null,
      organization: null,
      status: "ready",
      disabled: false,
      isDefault: false,
      limitedUntil: null,
      usage: null,
      agentCount: 0,
      home: null,
      externalHome: false,
      sessionsShared: null,
      proxy: null,
      proxyEditable: false,
      inheritedProxy: null,
      proxyBlocked: null,
      proxyFile: null,
      proxyFollowers: [],
      launcher: null,
      egress: null,
      moving: null,
      pace: null,
      azure: null,
      bedrock: null,
      apiError: null,
      ...overrides,
    };
  }

  function setUp(overrides: Partial<StateView> = {}) {
    const state: StateView = {
      version: 1,
      accounts: [account("work", { isDefault: true }), account("home")],
      agents: [],
      logins: [],
      providers: { claude: "claude" },
      canReopen: true,
      browserSignIn: true,
      launchers: null,
      claudeHomes: null,
      piLaunchers: null,
      piHomes: null,
      showComposerPill: true,
      keepComposerPill: true,
      openCodeAvailable: false,
      autoSwitch: true,
      autoContinue: true,
      warnings: [],
      ...overrides,
    };
    const snapshot: StoreSnapshot = { state, error: null, updatedAt: 0 };
    const store = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      watch: () => () => undefined,
      refresh: vi.fn(async () => undefined),
      rpc: vi.fn(),
    };
    paseo.settings = { status: "ready", values: preferences.schema.parse({}), revision: "1", saving: false, saveError: null, save: vi.fn() };
    const surface = mount(AccountsSurface, { theme, layout: { compact: false }, host: { id: "host", label: "This Mac" }, store } as never);
    /** The card of the account called `label`, mounted on its own. */
    const card = (label: string) => {
      const section = find(
        surface(),
        (element) =>
          typeof element.type === "function" &&
          element.type.name === "FamilySection" &&
          (element.props.accounts as AccountView[]).some((entry) => entry.label === label),
      );
      const tree = mount(section.type as (props: unknown) => ReactNode, section.props)();
      const entry = find(tree, (element) => typeof element.type === "function" && (element.props.account as AccountView | undefined)?.label === label);
      return mount(entry.type as (props: unknown) => ReactNode, entry.props);
    };
    return { surface, card, store: store as typeof store & ZeroSubStore };
  }

  it("says agents wait at a switch when they don't keep going by themselves", () => {
    const intro = (tree: Element) => textOf(find(tree, (element) => element.type === "Text" && textOf(element).startsWith("Keep several")));
    expect(intro(setUp().surface())).toContain("agents move to another and keep going.");
    expect(intro(setUp({ autoContinue: false }).surface())).toContain("agents move to another and wait for you there.");
    expect(intro(setUp({ autoSwitch: false }).surface())).toContain("turn on automatic switching below.");
  });

  it("offers continuing agents when a limit resets right after the two switches it needs, off until turned on", () => {
    const { surface } = setUp();
    const settings = find(surface(), (element) => typeof element.type === "function" && element.type.name === "AutomationSettings");
    const tree = mount(settings.type as (props: unknown) => ReactNode, settings.props)();
    const switches = [...elements(tree)].filter(named("SettingsSwitch"));
    expect(switches.slice(0, 3).map((element) => element.props.label)).toEqual([
      "Switch accounts when one hits its limit",
      "Keep going after a switch",
      "Continue agents when a limit resets",
    ]);
    expect(switches[2]!.props).toMatchObject({ value: false, disabled: false });
  });

  it("says above Pi's accounts what a proxy on them reaches, and only there", () => {
    const sections = (tree: Element) => {
      const found: Element[] = [];
      const walk = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) return node.forEach(walk);
        const element = node as Element;
        if (typeof element.type === "function" && element.type.name === "FamilySection") found.push(element);
        walk(element.props?.children);
      };
      walk(tree);
      return found.map((section) => ({ family: section.props.family, tree: mount(section.type as (props: unknown) => ReactNode, section.props)() }));
    };
    const noted = (tree: Element) => {
      try {
        find(tree, (element) => typeof element.type === "function" && element.type.name === "PiSectionNotes");
        return true;
      } catch {
        return false;
      }
    };
    const withPi = sections(setUp({ accounts: [account("work", { isDefault: true }), account("Pi (CLI login)", { family: "pi", kind: "main" })] }).surface());
    expect(withPi.map((section) => [section.family, noted(section.tree)])).toEqual([
      ["claude", false],
      ["codex", false],
      ["pi", true],
    ]);
    // The notes are upstream's own (client/pi-accounts.tsx), with its note about proxies among them.
    const notes = find(withPi[2]!.tree, (element) => typeof element.type === "function" && element.type.name === "PiSectionNotes");
    const note = find(mount(notes.type as (props: unknown) => ReactNode, notes.props)(), (element) => typeof element.type === "function" && element.type.name === "PiProxyNote");
    const text = textOf(mount(note.type as (props: unknown) => ReactNode, note.props)());
    expect(text).toContain("Agents already running keep the network they started with");
    expect(text).toContain("It's also written as httpProxy in Pi's settings");
    // Without a Pi account there's no Pi section at all.
    expect(sections(setUp().surface()).map((section) => section.family)).toEqual(["claude", "codex"]);
  });

  describe("proxy box", () => {
    /** The proxy box of the account called `home`, opened from its card. */
    function open(proxy: string | null, overrides: Partial<AccountView> = {}) {
      const { card } = setUp({ accounts: [account("work", { isDefault: true }), account("home", { proxy, proxyEditable: true, ...overrides })] });
      const render = card("home");
      (cardButton(render, "Proxy settings")!.props.onPress as () => void)();
      const modal = find(render(), (element) => typeof element.type === "function" && element.type.name === "ProxyModal");
      const draw = mount(modal.type as (props: unknown) => ReactNode, modal.props);
      const input = (tree: Element) => find(tree, named("TextInput"));
      const saveDisabled = (tree: Element) => find(tree, (element) => element.type === "Button" && element.props.label === "Save").props.disabled;
      const type = (text: string) => (input(draw()).props.onChangeText as (text: string) => void)(text);
      return { draw, input, saveDisabled, type };
    }

    it("opens with the account's proxy in it, saved once it's changed", () => {
      const { draw, input, saveDisabled, type } = open("http://127.0.0.1:2020");
      expect(input(draw()).props.value).toBe("http://127.0.0.1:2020");
      expect(saveDisabled(draw())).toBe(true);
      type("http://127.0.0.1:7890");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("shows a proxy's password hidden, and saves a change only with it typed again", () => {
      const { draw, input, saveDisabled, type } = open("http://me:•••@proxy.example:8080");
      expect(input(draw()).props.value).toBe("http://me:•••@proxy.example:8080");
      type("http://me:•••@proxy.example:8443");
      expect(saveDisabled(draw())).toBe(true);
      expect(textOf(draw())).toContain("type it in full");
      type("http://me:secret@proxy.example:8443");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("says which proxy an account without its own goes through, and where that's set", () => {
      const inheritedProxy = { proxy: "http://127.0.0.1:1133", from: "~/.claude/settings.json" };
      expect(textOf(open(null, { inheritedProxy }).draw())).toContain(
        "Now: no proxy of its own; it goes through http://127.0.0.1:1133, set in ~/.claude/settings.json.",
      );
      expect(textOf(open("http://127.0.0.1:7890", { inheritedProxy }).draw())).toContain("Now: http://127.0.0.1:7890.");
      // The empty box keeps that proxy, so that's what it shows; an example address would read as one in use.
      const box = open(null, { inheritedProxy });
      expect(box.input(box.draw()).props.placeholder).toBe("http://127.0.0.1:1133");
      const bare = open(null);
      expect(bare.input(bare.draw()).props.placeholder).toBe("http://host:port");
    });

    it("says why the proxy can't be set here, with nothing to type or save", () => {
      const tree = open(null, { kind: "main", proxyBlocked: "~/.claude/settings.json sets HTTPS_PROXY in its env" }).draw();
      expect(textOf(tree)).toContain("~/.claude/settings.json sets HTTPS_PROXY in its env");
      expect(textOf(tree)).not.toContain("Agents started after saving");
      const buttons = [...elements(tree)].filter((element) => element.type === "Button").map((element) => element.props.label);
      expect(buttons).toEqual(["Close"]);
      expect([...elements(tree)].some(named("TextInput"))).toBe(false);
    });

    it("changes the CLI login's in ~/.claude/settings.json when it's set there, saying what else goes by it", () => {
      const { draw, input, saveDisabled, type } = open("http://127.0.0.1:1133", {
        kind: "main",
        proxyFile: "~/.claude/settings.json",
        proxyFollowers: ["Work", "Personal"],
        inheritedProxy: { proxy: "http://127.0.0.1:2020", from: "the daemon's environment" },
      });
      const shown = textOf(draw());
      expect(shown).toContain("Now: http://127.0.0.1:1133, set in ~/.claude/settings.json.");
      expect(shown).toContain(
        "Saving changes it there, so plain claude in a terminal uses it too, and so do Work, Personal, which have no proxy of their own.",
      );
      expect(shown).toContain("Removing it takes it out of there, and they then go through http://127.0.0.1:2020, set in the daemon's environment.");
      expect(input(draw()).props.value).toBe("http://127.0.0.1:1133");
      const remove = find(draw(), (element) => element.type === "Button" && element.props.label === "Remove proxy");
      expect(remove.props.tooltip).toBe("Take the proxy out of ~/.claude/settings.json");
      type("http://127.0.0.1:7890");
      expect(saveDisabled(draw())).toBe(false);
    });
  });

  describe("fast mode box", () => {
    /** The card of the account called `label` in `family`'s section, mounted on its own. */
    const sectionCard = (surface: () => Element, family: string, label: string) => {
      const section = [...elements(surface())].find(
        (element) => typeof element.type === "function" && element.type.name === "FamilySection" && element.props.family === family,
      );
      if (!section) throw new Error(`no ${family} section`);
      const tree = mount(section.type as (props: unknown) => ReactNode, section.props)();
      const entry = find(tree, (element) => typeof element.type === "function" && (element.props.account as AccountView | undefined)?.label === label);
      return mount(entry.type as (props: unknown) => ReactNode, entry.props);
    };

    /** The Fast mode box of the ChatGPT subscription account called `home`, opened from its card. */
    function open(until?: string) {
      const { surface, store } = setUp({ accounts: [account("work", { isDefault: true }), account("home", { family: "codex", codexFastUntil: until })] });
      const render = sectionCard(surface, "codex", "home");
      (cardButton(render, "Fast mode")!.props.onPress as () => void)();
      const modal = find(render(), (element) => typeof element.type === "function" && element.type.name === "CodexFastModal");
      const draw = mount(modal.type as (props: unknown) => ReactNode, modal.props);
      const input = (tree: Element) => find(tree, named("TextInput"));
      const saveDisabled = (tree: Element) => find(tree, (element) => element.type === "Button" && element.props.label === "Save").props.disabled;
      const type = (text: string) => (input(draw()).props.onChangeText as (text: string) => void)(text);
      return { draw, input, saveDisabled, type, store };
    }

    it("opens with the account's date in it, saved once it's changed, through the setCodexFastUntil contract", async () => {
      const { draw, input, saveDisabled, type, store } = open("2026-12-31");
      expect(input(draw()).props.value).toBe("2026-12-31");
      expect(saveDisabled(draw())).toBe(true);
      type("2027-01-15");
      expect(saveDisabled(draw())).toBe(false);
      await (find(draw(), (element) => element.type === "Button" && element.props.label === "Save").props.onPress as () => Promise<void>)();
      expect(store.rpc).toHaveBeenCalledWith(setCodexFastUntil, { accountId: "home", until: "2027-01-15" });
      expect(paseo.toast.show).toHaveBeenCalledWith("Fast mode date saved for home", expect.anything());
    });

    it("saves only a real date, saying what one looks like", () => {
      const { draw, saveDisabled, type } = open();
      expect(textOf(draw())).toContain("through the end of that day in UTC when usage allows");
      expect(textOf(draw())).toContain("uses more of the account’s included usage");
      type("2026-02-30");
      expect(saveDisabled(draw())).toBe(true);
      expect(textOf(draw())).toContain("Use a real date as YYYY-MM-DD");
      type("2026-12-31");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("clears the date with Clear, and offers no Clear while off", async () => {
      const off = open();
      expect([...elements(off.draw())].some((element) => element.type === "Button" && element.props.label === "Clear")).toBe(false);
      const { draw, store } = open("2026-12-31");
      await (find(draw(), (element) => element.type === "Button" && element.props.label === "Clear").props.onPress as () => Promise<void>)();
      expect(store.rpc).toHaveBeenCalledWith(setCodexFastUntil, { accountId: "home", until: "" });
      expect(paseo.toast.show).toHaveBeenCalledWith("Fast mode date cleared for home", expect.anything());
    });

    it("offers Fast mode on a ChatGPT subscription card only, naming its date there while set", () => {
      const azure = { endpoint: "https://r.openai.azure.com/openai/v1" } as unknown as AccountView["azure"];
      const { surface } = setUp({
        accounts: [
          account("work", { isDefault: true }),
          account("chat", { family: "codex", codexFastUntil: "2099-12-31" }),
          account("key", { family: "codex", auth: "api", azure }),
        ],
      });
      const chat = sectionCard(surface, "codex", "chat");
      const work = sectionCard(surface, "claude", "work");
      const key = sectionCard(surface, "codex", "key");
      expect(cardButton(chat, "Fast mode")).toBeDefined();
      expect(cardButton(work, "Fast mode")).toBeUndefined();
      expect(cardButton(key, "Fast mode")).toBeUndefined();
      const badge = (render: () => Element) => [...elements(render())].find((element) => element.type === "Badge" && element.props.label === "Fast until 2099-12-31");
      expect(badge(chat)).toBeDefined();
      expect(badge(work)).toBeUndefined();
    });
  });

  describe("where accounts are kept", () => {
    /** The folder box, opened from under the Claude accounts. */
    function open(claudeHomes: StateView["claudeHomes"]) {
      const { surface, store } = setUp({ claudeHomes });
      const section = find(surface(), (element) => typeof element.type === "function" && element.type.name === "FamilySection");
      const tree = mount(section.type as (props: unknown) => ReactNode, section.props)();
      const hint = find(tree, (element) => typeof element.type === "function" && element.type.name === "HomesHint");
      const render = mount(hint.type as (props: unknown) => ReactNode, hint.props);
      (find(render(), (element) => element.type === "IconButton" && element.props.label === "Change where accounts are kept").props.onPress as () => void)();
      const modal = find(render(), (element) => typeof element.type === "function" && element.type.name === "HomesModal");
      const draw = mount(modal.type as (props: unknown) => ReactNode, modal.props);
      const input = (tree: Element) => find(tree, named("TextInput"));
      const saveDisabled = (tree: Element) => find(tree, (element) => element.type === "Button" && element.props.label === "Save").props.disabled;
      const type = (text: string) => (input(draw()).props.onChangeText as (text: string) => void)(text);
      return { hint: render, draw, input, saveDisabled, type, store };
    }

    it("names the folder under the Claude accounts, and only there", () => {
      const { hint } = open({ dir: "~/.claude-config", isDefault: true });
      expect(textOf(hint())).toContain("~/.claude-config");
      // Older servers don't say, and keep accounts in ZeroSub's own folder.
      const section = find(setUp().surface(), (element) => typeof element.type === "function" && element.type.name === "FamilySection");
      const tree = mount(section.type as (props: unknown) => ReactNode, section.props)();
      expect([...elements(tree)].some((element) => typeof element.type === "function" && element.type.name === "HomesHint")).toBe(false);
    });

    it("saves another folder once one is typed, saying the accounts move there", async () => {
      const { draw, input, saveDisabled, type, store } = open({ dir: "~/.claude-config", isDefault: true });
      expect(input(draw()).props.value).toBe("");
      expect(input(draw()).props.placeholder).toBe("~/.claude-config");
      expect(saveDisabled(draw())).toBe(true);
      type("~/accounts");
      expect(saveDisabled(draw())).toBe(false);
      store.rpc.mockResolvedValue({ ok: true, dir: "~/accounts", moving: 2 });
      await (find(draw(), (element) => element.type === "Button" && element.props.label === "Save").props.onPress as () => Promise<void>)();
      expect(store.rpc).toHaveBeenCalledWith(expect.anything(), { dir: "~/accounts" });
      expect(paseo.toast.show).toHaveBeenCalledWith("Claude accounts are kept in ~/accounts now · 2 accounts move there once nothing runs on them", expect.anything());
    });

    it("goes back to the default when emptied", () => {
      const { draw, input, saveDisabled, type } = open({ dir: "~/accounts", isDefault: false });
      expect(input(draw()).props.value).toBe("~/accounts");
      expect(saveDisabled(draw())).toBe(true);
      type("");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("says on a card where its folder is moving and what it waits for, or why it couldn't", () => {
      const waiting = { to: "~/.claude-config", waiting: "Claude Code runs on it (an agent or a terminal); it moves once that stops", error: null, stays: null };
      const failed = { to: "~/.claude-config/claude-home", waiting: null, error: "the Keychain entry is locked", stays: null };
      expect(textOf(setUp({ accounts: [account("home", { moving: waiting })] }).card("home")())).toContain(
        "Moving its folder to ~/.claude-config: Claude Code runs on it (an agent or a terminal); it moves once that stops",
      );
      expect(textOf(setUp({ accounts: [account("home", { moving: failed })] }).card("home")())).toContain(
        "Couldn't move its folder to ~/.claude-config/claude-home: the Keychain entry is locked",
      );
    });

    it("says on a card why its folder stays where it is, which isn't an error", () => {
      const stays = { to: "~/.claude-config", waiting: null, error: null, stays: "its Keychain sign-in is too long to copy without showing it in the process list" };
      const shown = textOf(setUp({ accounts: [account("home", { moving: stays })] }).card("home")());
      expect(shown).toContain(
        "Its folder stays where it is instead of moving to ~/.claude-config: its Keychain sign-in is too long to copy without showing it in the process list",
      );
      expect(shown).not.toContain("Couldn't move");
      expect(shown).not.toContain("Moving its folder");
    });
  });

  it("signs a signed-out account in again from its card, for no config folder of a provider's own", () => {
    const { surface, card } = setUp({ accounts: [account("work", { isDefault: true }), account("home", { status: "signed_out" })] });
    const signIn = find(card("home")(), (element) => element.type === "Button" && element.props.label === "Sign in");
    // React Native hands `onPress` the press event.
    (signIn.props.onPress as (event: unknown) => void)({ nativeEvent: { pageX: 0, pageY: 0 } });
    const modal = find(surface(), named("AddAccountModal"));
    expect(modal.props).toMatchObject({ family: "claude", accountId: "home" });
    expect(modal.props.scope).toBeUndefined();
  });

  it("signs an account in for a provider's config folder from its card", () => {
    const { surface, card } = setUp({
      accounts: [account("work", { isDefault: true, scopeHomes: [{ folder: "/srv/claude-a", signedIn: false }] }), account("home")],
    });
    const signIn = find(card("work")(), (element) => element.type === "Button" && element.props.label === "Sign in for this folder");
    (signIn.props.onPress as (event: unknown) => void)({ nativeEvent: { pageX: 0, pageY: 0 } });
    expect(find(surface(), named("AddAccountModal")).props).toMatchObject({ family: "claude", accountId: "work", scope: "/srv/claude-a" });
  });

  it("refreshes one Claude subscription account's usage from its card", () => {
    const { card, store } = setUp({ accounts: [account("work", { isDefault: true }), account("home"), account("metered", { auth: "api" })] });
    const button = (render: () => Element) => cardButton(render, "Refresh usage");
    (button(card("home"))!.props.onPress as () => void)();
    expect(store.refresh).toHaveBeenCalledWith({ refreshUsage: true, accountId: "home" });
    // An API account has no usage to read.
    expect(button(card("metered"))).toBeUndefined();
  });

  it("previews a cross-row drag, cancels cleanly and saves only on release", async () => {
    vi.useFakeTimers();
    const { surface, store } = setUp({ accounts: [account("a"), account("b"), account("c"), account("api", { auth: "api" })] });
    const section = find(surface(), (entry) => typeof entry.type === "function" && entry.type.name === "FamilySection");
    const render = mount(section.type as (props: unknown) => ReactNode, section.props);
    const cards = () => [...elements(render())].filter((entry) => entry.props.account);
    const layout = [...elements(render())].filter((entry) => entry.props.onLayout);
    layout.forEach((entry, i) => (entry.props.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { x: (i % 2) * 200, y: Math.floor(i / 2) * 150, width: 200, height: 150 } },
    }));
    expect(cards()[3]?.props.dragHandle).toBeUndefined();
    const handle = cards()[2]!.props.dragHandle as Record<string, (event?: unknown) => void>;
    const drag = () => {
      handle.onResponderGrant!({ nativeEvent: { pageX: 20, pageY: 165 } });
      // On a touch screen the finger rests on the header first.
      vi.advanceTimersByTime(300);
      handle.onResponderMove!({ nativeEvent: { pageX: 220, pageY: 15 } });
    };
    drag();
    expect(cards().map((entry) => entry.props.displayPriority)).toEqual([1, 3, 2, undefined]);
    handle.onResponderTerminate!();
    expect(store.rpc).not.toHaveBeenCalled();
    drag();
    handle.onResponderRelease!();
    expect(store.rpc).toHaveBeenCalledTimes(1);
    expect(store.rpc).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orderedIds: ["a", "c", "b"] }));
    await vi.waitFor(() => expect(store.refresh).toHaveBeenCalled());
  });

  it("leaves a swipe or a tap on a card's header to the scroll view on a touch screen", () => {
    vi.useFakeTimers();
    const { surface, store } = setUp({ accounts: [account("a"), account("b"), account("c")] });
    const section = find(surface(), (entry) => typeof entry.type === "function" && entry.type.name === "FamilySection");
    const render = mount(section.type as (props: unknown) => ReactNode, section.props);
    const cards = () => [...elements(render())].filter((entry) => entry.props.account);
    [...elements(render())].filter((entry) => entry.props.onLayout).forEach((entry, i) => (entry.props.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { x: 0, y: i * 150, width: 400, height: 150 } },
    }));
    const handle = cards()[2]!.props.dragHandle as Record<string, (event?: unknown) => unknown>;
    const scrolls = () => find(surface(), named("ScrollView")).props.scrollEnabled;
    const press = () => handle.onResponderGrant!({ nativeEvent: { pageX: 20, pageY: 320 } });
    // A swipe up from the header: the scroll view may take the touch, and the card stays put.
    press();
    expect(scrolls()).toBe(true);
    expect(handle.onResponderTerminationRequest!()).toBe(true);
    handle.onResponderMove!({ nativeEvent: { pageX: 20, pageY: 20 } });
    vi.advanceTimersByTime(1000);
    handle.onResponderRelease!();
    expect(scrolls()).toBe(true);
    expect(cards().map((entry) => entry.props.displayPriority)).toEqual([undefined, undefined, undefined]);
    // A tap doesn't pick it up either.
    press();
    vi.advanceTimersByTime(100);
    handle.onResponderRelease!();
    vi.advanceTimersByTime(1000);
    expect(scrolls()).toBe(true);
    // Once the finger has rested, it's a drag: the page holds still and keeps the touch.
    press();
    vi.advanceTimersByTime(300);
    expect(scrolls()).toBe(false);
    expect(handle.onResponderTerminationRequest!()).toBe(false);
    handle.onResponderTerminate!();
    expect(scrolls()).toBe(true);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("opens one labeled menu with leading icons and closes it before showing a dialog", () => {
    const { card } = setUp({ accounts: [account("home", { proxyEditable: true })] });
    const render = card("home");
    const triggers = [...elements(render())].filter((element) => element.type === "IconButton");
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.props).toMatchObject({ icon: "Ellipsis", label: "Account actions for home" });
    expect(textOf(render())).not.toContain("Proxy settings");
    const proxy = cardButton(render, "Proxy settings")!;
    expect(textOf(proxy)).toBe("Proxy settings");
    expect([...elements(proxy.props.children)][0]?.props.name).toBe("Globe");
    (proxy.props.onPress as () => void)();
    expect(textOf(render())).not.toContain("Rename account");
  });

  it("shows the current order, goes back without a write, and sets or clears a number directly", async () => {
    const { card, store } = setUp({ accounts: [account("home", { priority: 2 }), account("work"), account("team")] });
    const render = card("home");
    const press = (label: string) => (cardButton(render, label)!.props.onPress as () => void)();
    press("Set order");
    expect(cardButton(render, "Order 2")!.props.accessibilityState).toEqual({ checked: true });
    press("Account actions");
    expect(store.rpc).not.toHaveBeenCalled();
    press("Set order");
    press("Order 1");
    expect(store.rpc).toHaveBeenCalledWith(expect.anything(), { accountId: "home", priority: 1 });
    await vi.waitFor(() => expect(store.refresh).toHaveBeenCalled());
    press("Set order");
    press("No priority");
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "home", priority: null });
  });

  it("shares an added Claude account's sessions from its card, or gives it its own again, once confirmed", async () => {
    const { card, store } = setUp({
      accounts: [account("work", { isDefault: true }), account("home", { sessionsShared: false }), account("shared", { sessionsShared: true })],
    });
    store.rpc.mockResolvedValue({ ok: true, shared: true });
    const button = cardButton;
    const confirm = (render: () => Element, label: string) => find(render(), (element) => element.type === "Button" && element.props.label === label);
    const home = card("home");
    // The card's button only asks.
    (button(home, "Share sessions with CLI")!.props.onPress as () => void)();
    expect(store.rpc).not.toHaveBeenCalled();
    await (confirm(home, "Use the default folder").props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "home", shared: true });
    const shared = card("shared");
    (button(shared, "Use its own sessions folder")!.props.onPress as () => void)();
    await (confirm(shared, "Use its own folder").props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "shared", shared: false });
    // Where the server doesn't offer it (the CLI login, another provider, an older server), there's none.
    expect(button(card("work"), "Share sessions with CLI")).toBeUndefined();
  });

  it("asks whether to sign out an account whose folder stays, off each time the dialog opens", async () => {
    const { card, store } = setUp({ accounts: [account("work", { isDefault: true }), account("home", { externalHome: true }), account("own")] });
    store.rpc.mockResolvedValue({ ok: true, movedAgents: 0 });
    const signOutSwitch = (render: () => Element) => [...elements(render())].find((element) => element.type === "SettingsSwitch" && element.props.label === "Also sign it out");
    const removeButton = (render: () => Element) => find(render(), (element) => element.type === "Button" && element.props.label === "Remove");
    const render = card("home");
    (cardButton(render, "Remove account…")!.props.onPress as () => void)();
    expect(signOutSwitch(render)!.props.value).toBe(false);
    (signOutSwitch(render)!.props.onValueChange as (value: boolean) => void)(true);
    expect(removeButton(render).props.tooltip).toContain("sign it out");
    await (removeButton(render).props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "home", signOut: true });
    // Opened again, it starts off.
    (cardButton(render, "Remove account…")!.props.onPress as () => void)();
    expect(signOutSwitch(render)!.props.value).toBe(false);
    // A folder ZeroSub deletes is always signed out: nothing to ask.
    const own = card("own");
    expect(signOutSwitch(own)).toBeUndefined();
    await (removeButton(own).props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "own" });
  });

  it("shows why a removal was refused in the Remove dialog, which stays open", async () => {
    const { card, store } = setUp({ accounts: [account("work", { isDefault: true }), account("chatgpt", { family: "codex" })] });
    const refusal = [
      "2 ChatGPT conversations still run on chatgpt and can't move to another account:",
      "• “Fix the build” (3f9c2a4e-1b7d-4c55-9a0e-2d8f6b1c7e90)",
      "• Untitled agent (b81e7d0c-55a2-4f3e-8c19-6a7d2e4f0b13)",
      "Archive them (the work stays in your files), then remove chatgpt.",
    ].join("\n");
    store.rpc.mockRejectedValue(new Error(`Request failed: ${refusal} requestType=plugin.rpc.invoke.request code=handler_error`));
    const render = card("chatgpt");
    const dialog = () => find(render(), (element) => element.props.title === "Remove chatgpt?");
    // Selectable, so an agent's ID can be copied.
    const said = () => [...elements(dialog())].find((element) => element.type === "Text" && element.props.selectable === true);
    (cardButton(render, "Remove account…")!.props.onPress as () => void)();
    expect(said()).toBeUndefined();
    (find(dialog(), named("Button", "Remove")).props.onPress as () => void)();
    expect(store.rpc).toHaveBeenCalledWith(expect.anything(), { accountId: "chatgpt" });
    await vi.waitFor(() => expect(textOf(said())).toBe(refusal));
    expect(dialog().props.open).toBe(true);
    expect(paseo.toast.error).not.toHaveBeenCalled();
    expect(paseo.toast.show).not.toHaveBeenCalled();
    // Closed and opened again, it starts without it.
    (find(dialog(), named("Button", "Cancel")).props.onPress as () => void)();
    expect(dialog().props.open).toBe(false);
    (cardButton(render, "Remove account…")!.props.onPress as () => void)();
    expect(dialog().props.open).toBe(true);
    expect(said()).toBeUndefined();
    // Once nothing holds the account, removing it closes the dialog as before.
    store.rpc.mockResolvedValue({ ok: true, movedAgents: 0 });
    (find(dialog(), named("Button", "Remove")).props.onPress as () => void)();
    await vi.waitFor(() => expect(dialog().props.open).toBe(false));
    expect(paseo.toast.show).toHaveBeenCalledWith("Removed chatgpt", expect.objectContaining({ variant: "success" }));
  });

  describe("archiving the conversations that keep a ChatGPT account", () => {
    const NAMED = "3f9c2a4e-1b7d-4c55-9a0e-2d8f6b1c7e90";
    const UNTITLED = "b81e7d0c-55a2-4f3e-8c19-6a7d2e4f0b13";
    const refused = (message: string) => new Error(`Request failed: ${message} requestType=plugin.rpc.invoke.request code=handler_error`);

    /** The Remove dialog of a `family` account called chatgpt, opened from its card. */
    function open(family: AccountView["family"] = "codex") {
      const { card, store } = setUp({ accounts: [account("work", { isDefault: true }), account("chatgpt", { family })] });
      const render = card("chatgpt");
      const dialog = () => find(render(), (element) => element.props.title === "Remove chatgpt?");
      const button = (label: string) => [...elements(dialog())].find(named("Button", label));
      const offered = () => [...elements(dialog())].some((element) => element.type === "Button" && String(element.props.label).startsWith("Archive"));
      const said = () => textOf([...elements(dialog())].find((element) => element.type === "Text" && element.props.selectable === true));
      const reopen = () => (cardButton(render, "Remove account…")!.props.onPress as () => void)();
      reopen();
      return { store, dialog, button, offered, said, reopen };
    }

    it("offers to archive the ones the refusal named and then remove it, which nothing else does", async () => {
      const { store, dialog, button, said } = open();
      const refusal = [
        "2 ChatGPT conversations still run on chatgpt and can't move to another account:",
        `• “Fix the build” (${NAMED})`,
        `• Untitled agent (${UNTITLED})`,
        "Archive them (the work stays in your files), then remove chatgpt.",
      ].join("\n");
      store.rpc.mockImplementation(async (rpc: unknown, input: { archive?: string[] }) => {
        if (rpc === heldConversations) return { conversations: [{ agentId: NAMED, title: "Fix the build" }, { agentId: UNTITLED, title: null }] };
        if (rpc === removeAccount && input.archive) return { ok: true, movedAgents: 0, archived: 2 };
        throw refused(refusal);
      });
      // Pressing Remove alone archives nothing: it's refused, and the dialog then offers archiving them.
      (button("Remove")!.props.onPress as () => void)();
      await vi.waitFor(() => expect(button("Archive all 2 and remove")).toBeDefined());
      expect(store.rpc).toHaveBeenNthCalledWith(1, removeAccount, { accountId: "chatgpt" });
      expect(store.rpc).toHaveBeenNthCalledWith(2, heldConversations, { accountId: "chatgpt" });
      expect(said()).toBe(refusal);
      expect(button("Remove")).toBeUndefined();
      expect(button("Archive all 2 and remove")!.props.tone).toBe("danger");
      (button("Archive all 2 and remove")!.props.onPress as () => void)();
      await vi.waitFor(() => expect(dialog().props.open).toBe(false));
      expect(store.rpc).toHaveBeenLastCalledWith(removeAccount, { accountId: "chatgpt", archive: [NAMED, UNTITLED] });
      expect(paseo.toast.show).toHaveBeenCalledWith("Removed chatgpt (2 conversations archived)", expect.objectContaining({ variant: "success" }));
      expect(paseo.toast.error).not.toHaveBeenCalled();
    });

    it("offers again what's left when one was working, and starts without the offer when it opens again", async () => {
      const { store, dialog, button, offered, said, reopen } = open();
      const left = [
        "Archived 1 conversation. 1 ChatGPT conversation still runs on chatgpt and can't move to another account:",
        `• Untitled agent (${UNTITLED}): it's working right now`,
        "Archive it (the work stays in your files), then remove chatgpt.",
      ].join("\n");
      let held = [{ agentId: NAMED, title: "Fix the build" }, { agentId: UNTITLED, title: null }];
      store.rpc.mockImplementation(async (rpc: unknown, input: { archive?: string[] }) => {
        if (rpc === heldConversations) return { conversations: held };
        if (input.archive) held = held.filter((entry) => entry.agentId === UNTITLED);
        throw refused(input.archive ? left : "2 ChatGPT conversations still run on chatgpt");
      });
      (button("Remove")!.props.onPress as () => void)();
      await vi.waitFor(() => expect(button("Archive all 2 and remove")).toBeDefined());
      (button("Archive all 2 and remove")!.props.onPress as () => void)();
      await vi.waitFor(() => expect(button("Archive it and remove")).toBeDefined());
      expect(said()).toBe(left);
      expect(dialog().props.open).toBe(true);
      (button("Cancel")!.props.onPress as () => void)();
      expect(dialog().props.open).toBe(false);
      reopen();
      expect(dialog().props.open).toBe(true);
      expect(offered()).toBe(false);
      expect(button("Remove")).toBeDefined();
    });

    it.each([
      ["a Claude account, whose conversations move with it", "claude" as const, false],
      ["a server that can't say which conversations keep it", "codex" as const, true],
    ])("offers nothing to archive for %s", async (_, family, asks) => {
      const { store, button, offered, said } = open(family);
      store.rpc.mockImplementation(async (rpc: unknown) => {
        if (rpc === heldConversations) throw new Error("Unknown plugin RPC: zerosub.accounts.held_conversations");
        throw refused("That account no longer exists.");
      });
      (button("Remove")!.props.onPress as () => void)();
      await vi.waitFor(() => expect(said()).toBe("That account no longer exists."));
      expect(store.rpc.mock.calls.some(([rpc]) => rpc === heldConversations)).toBe(asks);
      expect(offered()).toBe(false);
      expect(button("Remove")).toBeDefined();
      expect(paseo.toast.error).not.toHaveBeenCalled();
    });
  });

  it("says a removal Paseo stopped waiting for goes on, rather than that it failed", async () => {
    const { card, store } = setUp();
    store.rpc.mockRejectedValue(new Error("Plugin RPC timed out after 30000ms"));
    const render = card("home");
    const remove = find(render(), (element) => element.type === "Button" && element.props.label === "Remove");
    await (remove.props.onPress as () => Promise<void>)();
    await vi.waitFor(() => expect(paseo.toast.show).toHaveBeenCalled());
    expect(paseo.toast.error).not.toHaveBeenCalled();
    expect(paseo.toast.show).toHaveBeenCalledWith(expect.stringMatching(/^Still removing home/), expect.objectContaining({ variant: "info" }));
  });

  it("opens an OpenAI API key's settings, and its Fix key, in the API account form, and a Pi key's in Pi's", () => {
    const api = { keyKind: "api_key", keyHint: "2222", baseUrl: null, disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false } as const;
    /** The form the card of an API account called `key` opens with `open`. */
    const opened = (overrides: Partial<AccountView>, open: (render: () => Element) => void) => {
      const { card } = setUp({ accounts: [account("work", { isDefault: true }), account("key", { auth: "api", api, ...overrides })] });
      const render = card("key");
      open(render);
      const modal = [...elements(render())].find(
        (element) => element.type === "ApiAccountModal" || (typeof element.type === "function" && element.type.name === "ApiKeyModal"),
      );
      return modal && (typeof modal.type === "function" ? modal.type.name : modal.type);
    };
    const settings = (render: () => Element) => (cardButton(render, "API settings")!.props.onPress as () => void)();
    const fixKey = (render: () => Element) => (find(render(), named("Button", "Fix key")).props.onPress as () => void)();
    expect(opened({ family: "codex" }, settings)).toBe("ApiAccountModal");
    expect(opened({ family: "codex", status: "signed_out" }, fixKey)).toBe("ApiAccountModal");
    expect(opened({ family: "pi" }, settings)).toBe("ApiKeyModal");
  });
});

describe("an agent's account menu", () => {
  const store = {
    getSnapshot: () => ({ state: {} as StateView, error: null, updatedAt: 0 }),
    subscribe: () => () => undefined,
    watch: () => () => undefined,
  } as unknown as ZeroSubStore;

  function setUp(entries: MenuEntry[]) {
    const close = vi.fn();
    const render = mount(accountMenu(store, () => entries) as (props: never) => ReactNode, { theme, close } as never);
    const entry = (label: string) => find(render(), (element) => element.type === "Pressable" && element.props.accessibilityLabel === label);
    return { close, render, entry };
  }

  it("puts an entry's second line under its title", () => {
    const { entry } = setUp([
      { kind: "item", id: "a", title: "david@example.com (limit reached ↻4h10m)", detail: "5h – · 7d –", icon: "Circle", behavior: { kind: "action", onPress: () => undefined } },
      { kind: "item", id: "b", title: "Manage accounts…", icon: "Users", behavior: { kind: "action", onPress: () => undefined } },
    ]);
    const lines = [...elements(entry("david@example.com (limit reached ↻4h10m), 5h – · 7d –").props.children)].filter((element) => element.type === "Text");
    expect(lines.map(textOf)).toEqual(["david@example.com (limit reached ↻4h10m)", "5h – · 7d –"]);
    expect([...elements(entry("Manage accounts…").props.children)].filter((element) => element.type === "Text")).toHaveLength(1);
  });

  it("closes as an action runs, and shows what the action throws", async () => {
    const onPress = vi.fn(async () => {
      throw new Error("Couldn't reload this agent onto home.");
    });
    const { close, entry } = setUp([{ kind: "item", id: "a", title: "home", icon: "Circle", behavior: { kind: "action", onPress } }]);
    (entry("home").props.onPress as () => void)();
    expect(close).toHaveBeenCalled();
    await vi.waitFor(() => expect(paseo.toast.error).toHaveBeenCalledWith("Couldn't reload this agent onto home."));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("leaves an entry that can't be picked alone", () => {
    const { entry } = setUp([{ kind: "item", id: "a", title: "work", icon: "CircleCheck", disabled: true, behavior: { kind: "action", onPress: () => undefined } }]);
    expect(entry("work").props.disabled).toBe(true);
  });

  it("opens a confirmation in its place, the same one as it re-renders", () => {
    const Confirm = () => null;
    const entries: MenuEntry[] = [{ kind: "item", id: "use-reset", title: "Use a banked reset…", icon: "TimerReset", behavior: { kind: "popover", Content: Confirm } }];
    const { close, render, entry } = setUp(entries);
    (entry("Use a banked reset…").props.onPress as () => void)();
    expect(close).not.toHaveBeenCalled();
    // The menu builds its entries afresh each time; what's open stays what was opened.
    entries[0] = { ...entries[0]!, behavior: { kind: "popover", Content: () => null } } as MenuEntry;
    const shown = render();
    expect(shown.type).toBe(Confirm);
    expect(shown.props).toMatchObject({ close });
  });
});
