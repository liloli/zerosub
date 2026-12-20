import type {
  PluginClientContext,
  PluginWorkspacePanelContribution,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountViewSchema, StateViewSchema } from "../shared/model";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useMemo: <T,>(factory: () => T) => factory(),
    useState: <T,>(initial: T) => [initial, vi.fn()],
    useEffect: () => undefined,
    useCallback: <T,>(callback: T) => callback,
    useRef: <T,>(current: T) => ({ current }),
    useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
  };
});

function hostPrimitive(name: string) {
  const Component = (props: Record<string, unknown>) => ({ hostType: name, props });
  Component.displayName = name;
  return Component;
}

vi.mock("react-native", () => ({
  ActivityIndicator: hostPrimitive("ActivityIndicator"),
  Image: hostPrimitive("Image"),
  Pressable: hostPrimitive("Pressable"),
  ScrollView: hostPrimitive("ScrollView"),
  Text: hostPrimitive("Text"),
  View: hostPrimitive("View"),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useHosts: () => [],
  useComposer: undefined,
  useSettings: () => ({ status: "loading" }),
}));

vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: hostPrimitive("Icon"),
  Modal: Object.assign(hostPrimitive("Modal"), { Content: hostPrimitive("ModalContent") }),
  TextInput: hostPrimitive("TextInput"),
  useClipboard: () => ({ copy: vi.fn() }),
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Select: undefined,
  Combobox: undefined,
  SettingsCard: hostPrimitive("SettingsCard"),
  SettingsSwitch: hostPrimitive("SettingsSwitch"),
}));

import contribute from "../index.client";

const NOTEBOOKLM_LABELS: Record<string, string> = {
  default: "alice",
  "study-a": "bob",
  "study-b": "carol",
};

const THEME: PluginWorkspacePanelProps["theme"] = {
  colors: {
    surface0: "#111111",
    surface1: "#1a1a1a",
    surface2: "#242424",
    border: "#333333",
    foreground: "#f5f5f5",
    foregroundMuted: "#a0a0a0",
    accent: "#4f8cff",
    accentForeground: "#ffffff",
    statusSuccess: "#3ccb7f",
    statusWarning: "#f5a623",
    statusDanger: "#ff5c5c",
  },
};

function renderText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderText).join("");
  if (typeof node === "object" && "type" in node && "props" in node) {
    const element = node as { type: unknown; props: Record<string, unknown> };
    if (typeof element.type === "function") {
      return renderText((element.type as (props: Record<string, unknown>) => unknown)(element.props));
    }
    return renderText(element.props.children);
  }
  if (typeof node === "object" && "hostType" in node && "props" in node) {
    const hostNode = node as { props: Record<string, unknown> };
    const label = typeof hostNode.props.accessibilityLabel === "string" ? hostNode.props.accessibilityLabel : "";
    const childrenText = renderText(hostNode.props.children);
    return childrenText || label;
  }
  return "";
}

describe("explorer quota panel", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders both quota surfaces with OpenCode Go after Antigravity, using three used windows", async () => {
    const state = StateViewSchema.parse({
      accounts: [
        {
          id: "claude-work",
          family: "claude",
          label: "work-claude",
          kind: "managed",
          email: "work@example.com",
          plan: "max",
          organization: null,
          status: "ready",
          isDefault: true,
          limitedUntil: null,
          usage: {
            fetchedAt: "2026-11-01T11:58:00Z",
            windows: [
              { id: "five_hour", label: "5-hour", usedPercent: 34, resetsAt: "2026-11-01T14:00:00Z" },
              { id: "seven_day", label: "Weekly", usedPercent: 72, resetsAt: "2026-11-03T12:00:00Z" },
            ],
            error: null,
            cached: false,
            resets: null,
            credits: null,
          },
          agentCount: 1,
          home: null,
        },
      ],
      antigravity: {
        status: "ok",
        refreshing: false,
        lastSuccessAt: "2026-11-01T11:55:00Z",
        lastAttemptAt: "2026-11-01T11:55:00Z",
        error: null,
        groups: [
          {
            name: "Gemini Pro",
            buckets: [
              {
                id: "pro-5h",
                label: "5-hour",
                window: "5h",
                remainingPercent: 80,
                resetsAt: "2026-11-01T16:00:00Z",
              },
            ],
          },
        ],
      },
      agents: [],
      logins: [],
      providers: { claude: "claude" },
      canReopen: true,
      browserSignIn: true,
      showComposerPill: false,
      warnings: [],
    });
    state.opencodeGo = {
      status: "ok", refreshing: false, error: null,
      lastSuccessAt: "2026-11-01T11:55:00Z", lastAttemptAt: "2026-11-01T11:55:00Z",
      windows: [
        { id: "rolling", label: "5-hour", usedPercent: 0, resetsAt: "2026-11-01T14:00:00Z" },
        { id: "weekly", label: "Weekly", usedPercent: 40, resetsAt: "2026-11-03T12:00:00Z" },
        { id: "monthly", label: "Monthly", usedPercent: 49, resetsAt: "2026-11-08T12:00:00Z" },
      ],
    };
    state.notebooklm = {
      status: "ok", refreshing: false, error: null,
      lastSuccessAt: "2026-11-01T11:55:00Z", lastAttemptAt: "2026-11-01T11:55:00Z",
      accounts: ["default", "study-a", "study-b"].map((profile) => ({
        profile, label: NOTEBOOKLM_LABELS[profile]!, status: "ok" as const, error: null, lastSuccessAt: "2026-11-01T11:55:00Z",
        windows: [
          { id: "five_hour", label: "5-hour", usedPercent: 29, resetsAt: "2026-11-01T14:00:00Z" },
          { id: "weekly", label: "Weekly", usedPercent: 2, resetsAt: "2026-11-03T12:00:00Z" },
        ],
      })),
    };
    const agyMain = AccountViewSchema.parse({
      ...state.accounts[0],
      id: "antigravity-main", family: "antigravity", kind: "main", label: "Antigravity CLI login",
      usage: { ...state.accounts[0]!.usage, windows: [
        { id: "agy-cli-weekly", label: "Weekly · CLI quotas", usedPercent: 20, resetsAt: null },
      ] },
    });
    const agyManaged = AccountViewSchema.parse({
      ...agyMain, id: "antigravity-isolated", kind: "managed", label: "Isolated AGY", isDefault: false,
      usage: { ...agyMain.usage, windows: [
        { id: "agy-isolated-weekly", label: "Weekly · Isolated quotas", usedPercent: 31, resetsAt: null },
      ] },
    });
    state.accounts.push(agyMain, agyManaged);

    const panels: PluginWorkspacePanelContribution[] = [];
    const rpc = vi.fn().mockResolvedValue(state);
    const client = {
      rpc,
      openSurface: vi.fn(),
      addSurface: () => () => undefined,
      addSidebarItem: () => () => undefined,
      addWorkspacePanel: (panel: PluginWorkspacePanelContribution) => {
        panels.push(panel);
        return () => undefined;
      },
      addSettingsScreen: () => () => undefined,
      addTimelineRenderer: () => () => undefined,
      addCommandCenterItem: () => () => undefined,
      addSlashCommand: () => () => undefined,
      addComposerPill: () => ({ update: () => undefined, remove: () => undefined }),
      paseo: {
        agents: {
          list: async () => ({
            subscription: { subscribe: () => undefined },
          }),
        },
      },
    };

    const cleanup = contribute(client as unknown as PluginClientContext);
    await Promise.resolve();

    expect(panels).toHaveLength(1);
    const panel = panels[0]!;
    expect(panel).toMatchObject({
      id: "quota",
      title: "Quota",
      context: "workspace",
      locations: ["explorer"],
    });
    expect(rpc).toHaveBeenCalledTimes(1);

    if (panel.context !== "workspace") throw new Error("expected workspace panel");
    const props: PluginWorkspacePanelProps = {
      context: "workspace",
      workspaceId: "ws-1",
      theme: THEME,
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "web" },
    };

    const output = renderText(createElement(panel.Component, props));
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(output).toContain("work-claude");
    expect(output).not.toContain("🟢");
    expect(output).toContain("5h");
    expect(output).toContain("66%  2h");
    expect(output).not.toContain("22:00");
    expect(output).toContain("weekly");
    expect(output).toContain("28%  2d");
    expect(output).not.toContain("11-03 20:00");
    expect(output).toContain("Antigravity");
    expect(output).toContain("Gemini Pro");
    expect(output).not.toContain("Antigravity CLI login");
    expect(output).toContain("Isolated AGY");
    expect(output).toContain("80%  4h");
    expect(output).not.toContain("11-02 00:00");
    expect(output.indexOf("OpenCode Go")).toBeGreaterThan(output.indexOf("Antigravity"));
    expect(output).toContain("100%  2h");
    expect(output).toContain("60%  2d");
    expect(output).toContain("Monthly");
    expect(output).toContain("51%  7d");
    expect(output).not.toContain("11-08 20:00");
    expect(output.indexOf("NotebookLM")).toBeGreaterThan(output.indexOf("OpenCode Go"));
    expect(output).toContain("alice");
    expect(output).toContain("bob");
    expect(output).toContain("carol");
    expect(output).not.toContain("study-a");
    expect(output).not.toContain("study-b");
    expect(output.split("71%  2h")).toHaveLength(4);
    expect(output.split("98%  2d")).toHaveLength(4);

    const { AccountsSurface } = await import("./accounts-surface");
    const { createZeroSubStore } = await import("./store");
    const store = createZeroSubStore(client as unknown as PluginClientContext);
    await store.refresh();
    const accountsProps = { ...props, store } as unknown as Parameters<typeof AccountsSurface>[0];
    const accountsOutput = renderText(createElement(AccountsSurface, accountsProps));
    expect(accountsOutput.indexOf("OpenCode Go")).toBeGreaterThan(accountsOutput.indexOf("Antigravity"));
    expect(accountsOutput).toContain("AntigravityAdd");
    expect(accountsOutput).toContain("Gemini Pro");
    expect(accountsOutput).not.toContain("Weekly · CLI quotas");
    expect(accountsOutput).toContain("Weekly · Isolated quotas");
    expect(accountsOutput).toContain("51%    11-08 20:00    7d");
    state.opencodeGo = { ...state.opencodeGo, status: "error", error: "OpenCode Go usage failed (HTTP 401)." };
    await store.refresh();
    expect(renderText(createElement(AccountsSurface, accountsProps))).toContain("OpenCode Go usage failed (HTTP 401).");
    state.opencodeGo = { ...state.opencodeGo, status: "unavailable" };
    await store.refresh();
    expect(renderText(createElement(AccountsSurface, accountsProps))).not.toContain("OpenCode Go");
    delete state.opencodeGo;
    await store.refresh();
    expect(renderText(createElement(AccountsSurface, accountsProps))).not.toContain("OpenCode Go");
    state.notebooklm = {
      status: "error", refreshing: false, error: "Unknown / login required",
      lastSuccessAt: null, lastAttemptAt: "2026-11-01T11:55:00Z",
      accounts: ["default", "study-a", "study-b"].map((profile) => ({
        profile, label: profile, status: "error" as const, error: "Unknown / login required", lastSuccessAt: null, windows: [],
      })),
    };
    await store.refresh();
    const nlmErrorText = renderText(createElement(AccountsSurface, accountsProps));
    expect(nlmErrorText).toContain("NotebookLM");
    expect(nlmErrorText).toContain("default");
    expect(nlmErrorText).toContain("study-a");
    expect(nlmErrorText).toContain("study-b");
    expect(nlmErrorText).toContain("Unknown / login required");

    state.notebooklm = {
      status: "stale", refreshing: false, error: null,
      lastSuccessAt: "2026-11-01T11:55:00Z", lastAttemptAt: "2026-11-01T12:00:00Z",
      accounts: [
        {
          profile: "default", label: "alice", status: "stale", error: "Stale / unknown", lastSuccessAt: "2026-11-01T11:55:00Z",
          windows: [
            { id: "five_hour", label: "5-hour", usedPercent: null, resetsAt: null },
            { id: "weekly", label: "Weekly", usedPercent: 2, resetsAt: null },
          ],
        },
        ...["study-a", "study-b"].map((profile) => ({
          profile, label: NOTEBOOKLM_LABELS[profile]!, status: "ok" as const, error: null, lastSuccessAt: "2026-11-01T11:55:00Z",
          windows: [{ id: "five_hour", label: "5-hour", usedPercent: 29, resetsAt: "2026-11-01T14:00:00Z" }],
        })),
      ],
    };
    await store.refresh();
    const nlmStaleText = renderText(createElement(AccountsSurface, accountsProps));
    expect(nlmStaleText).toContain("5hunknown");
    expect(nlmStaleText).toContain("weekly98%");
    expect(nlmStaleText).toContain("Stale / unknown");
    expect(nlmStaleText).toContain("bob5h71%    22:00    2h");
    expect(nlmStaleText).toContain("carol5h71%    22:00    2h");
    state.antigravity = { ...state.antigravity!, status: "unavailable" };
    await store.refresh();
    expect(renderText(createElement(AccountsSurface, accountsProps))).toContain("Weekly · CLI quotas");
    store.stop();

    cleanup();
  });

  it("groups accounts by family with ChatGPT accounts first and preserves within-family order", async () => {
    const makeAccount = (id: string, family: "claude" | "codex", label: string, isDefault = false) => AccountViewSchema.parse({
      id,
      family,
      label,
      kind: "managed",
      email: `${id}@example.com`,
      plan: "pro",
      organization: null,
      status: "ready",
      isDefault,
      limitedUntil: null,
      usage: null,
      agentCount: 0,
      home: null,
    });

    const state = StateViewSchema.parse({
      accounts: [
        makeAccount("chatgpt-alpha", "codex", "alpha-chatgpt"),
        makeAccount("claude-one", "claude", "one-claude", true),
        makeAccount("chatgpt-beta", "codex", "beta-chatgpt"),
        makeAccount("claude-two", "claude", "two-claude"),
      ],
      antigravity: {
        status: "ok",
        refreshing: false,
        lastSuccessAt: "2026-11-01T11:55:00Z",
        lastAttemptAt: "2026-11-01T11:55:00Z",
        error: null,
        groups: [
          {
            name: "Gemini Flash",
            buckets: [
              {
                id: "flash-5h",
                label: "5-hour",
                window: "5h",
                remainingPercent: 90,
                resetsAt: null,
              },
            ],
          },
        ],
      },
      agents: [],
      logins: [],
      providers: { claude: "claude", codex: "codex" },
      canReopen: true,
      browserSignIn: true,
      showComposerPill: false,
      warnings: [],
    });

    const panels: PluginWorkspacePanelContribution[] = [];
    const rpc = vi.fn().mockResolvedValue(state);
    const client = {
      rpc,
      openSurface: vi.fn(),
      addSurface: () => () => undefined,
      addSidebarItem: () => () => undefined,
      addWorkspacePanel: (panel: PluginWorkspacePanelContribution) => {
        panels.push(panel);
        return () => undefined;
      },
      addSettingsScreen: () => () => undefined,
      addTimelineRenderer: () => () => undefined,
      addCommandCenterItem: () => () => undefined,
      addSlashCommand: () => () => undefined,
      addComposerPill: () => ({ update: () => undefined, remove: () => undefined }),
      paseo: {
        agents: {
          list: async () => ({
            subscription: { subscribe: () => undefined },
          }),
        },
      },
    };

    const cleanup = contribute(client as unknown as PluginClientContext);
    await Promise.resolve();

    const panel = panels[0]!;
    if (panel.context !== "workspace") throw new Error("expected workspace panel");
    const props: PluginWorkspacePanelProps = {
      context: "workspace",
      workspaceId: "ws-1",
      theme: THEME,
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "web" },
    };

    const output = renderText(createElement(panel.Component, props));
    const posAlpha = output.indexOf("alpha-chatgpt");
    const posBeta = output.indexOf("beta-chatgpt");
    const posClaudeOne = output.indexOf("one-claude");
    const posClaudeTwo = output.indexOf("two-claude");
    const posAntigravity = output.indexOf("Antigravity");

    expect(posAlpha).toBeGreaterThan(-1);
    expect(posBeta).toBeGreaterThan(-1);
    expect(posClaudeOne).toBeGreaterThan(-1);
    expect(posClaudeTwo).toBeGreaterThan(-1);
    expect(posAntigravity).toBeGreaterThan(-1);

    expect(posAlpha).toBeLessThan(posBeta);
    expect(posBeta).toBeLessThan(posClaudeOne);
    expect(posClaudeOne).toBeLessThan(posClaudeTwo);
    expect(posClaudeTwo).toBeLessThan(posAntigravity);
    expect(output.slice(posClaudeOne, posClaudeTwo)).toContain("🟢");
    expect(output.match(/🟢/gu)).toHaveLength(1);

    cleanup();
  });

  it("uses platform icons for ChatGPT, Claude, Antigravity, OpenCode Go, and NotebookLM", async () => {
    const { PLATFORM_INFO } = await import("./platform-icon");

    expect(PLATFORM_INFO.codex.label).toBe("ChatGPT");
    expect(PLATFORM_INFO.claude.label).toBe("Claude");
    expect(PLATFORM_INFO.antigravity.label).toBe("Antigravity");
    expect(PLATFORM_INFO.opencode.label).toBe("OpenCode Go");
    expect(PLATFORM_INFO.notebooklm.label).toBe("NotebookLM");
    expect(PLATFORM_INFO.notebooklm.uri).toMatch(/^data:image\/png;base64,/);
  });

  describe("quota remaining unification and display hierarchy", () => {
    it("converts used percent to remaining percent symmetrically and preserves remaining percent", async () => {
      const { quotaRemainingPercent } = await import("./ui");

      // Used -> Remaining (100 - used)
      expect(quotaRemainingPercent(0, true)).toBe(100);
      expect(quotaRemainingPercent(34, true)).toBe(66);
      expect(quotaRemainingPercent(72, true)).toBe(28);
      expect(quotaRemainingPercent(100, true)).toBe(0);
      expect(quotaRemainingPercent(-10, true)).toBe(100); // clamped
      expect(quotaRemainingPercent(120, true)).toBe(0); // clamped

      // Already remaining (raw preserved and clamped)
      expect(quotaRemainingPercent(80, false)).toBe(80);
      expect(quotaRemainingPercent(0, false)).toBe(0);
      expect(quotaRemainingPercent(100, false)).toBe(100);
      expect(quotaRemainingPercent(-5, false)).toBe(0);
      expect(quotaRemainingPercent(110, false)).toBe(100);

      // Unknown / missing data: must return null (NEVER 100%)
      expect(quotaRemainingPercent(null, true)).toBeNull();
      expect(quotaRemainingPercent(undefined, true)).toBeNull();
      expect(quotaRemainingPercent(Number.NaN, true)).toBeNull();
      expect(quotaRemainingPercent(null, false)).toBeNull();
      expect(quotaRemainingPercent(undefined, false)).toBeNull();
      expect(quotaRemainingPercent(Number.NaN, false)).toBeNull();
    });

    it("applies symmetric remaining color thresholds (<=10 danger, <=30 warning, >30 success)", async () => {
      const { quotaRemainingColor } = await import("./ui");

      // Danger (<=10% remaining, symmetric with used >= 90%)
      expect(quotaRemainingColor(0, THEME.colors)).toBe(THEME.colors.statusDanger);
      expect(quotaRemainingColor(5, THEME.colors)).toBe(THEME.colors.statusDanger);
      expect(quotaRemainingColor(10, THEME.colors)).toBe(THEME.colors.statusDanger);

      // Warning (<=30% remaining, symmetric with used >= 70%)
      expect(quotaRemainingColor(11, THEME.colors)).toBe(THEME.colors.statusWarning);
      expect(quotaRemainingColor(25, THEME.colors)).toBe(THEME.colors.statusWarning);
      expect(quotaRemainingColor(30, THEME.colors)).toBe(THEME.colors.statusWarning);

      // Success (>30% remaining, symmetric with used < 70%)
      expect(quotaRemainingColor(31, THEME.colors)).toBe(THEME.colors.statusSuccess);
      expect(quotaRemainingColor(66, THEME.colors)).toBe(THEME.colors.statusSuccess);
      expect(quotaRemainingColor(100, THEME.colors)).toBe(THEME.colors.statusSuccess);
    });

    it("parses reset strings into dateTime and countdown parts", async () => {
      const { parseResetText } = await import("./ui");

      expect(parseResetText("21:40  4h 26m")).toEqual({
        dateTime: "21:40",
        countdown: "4h 26m",
      });
      expect(parseResetText("11-04 17:24  3d")).toEqual({
        dateTime: "11-04 17:24",
        countdown: "3d",
      });
      expect(parseResetText("now")).toEqual({
        dateTime: "now",
      });
    });

    it("renders UsageBar and RemainingBar without used/left and handles unknown data gracefully", async () => {
      const { UsageBar, RemainingBar } = await import("./ui");

      // Normal UsageBar
      const normalBar = createElement(UsageBar, {
        theme: THEME,
        limit: { id: "5h", label: "5-hour", usedPercent: 34, resetsAt: "2026-11-01T14:00:00Z" },
      });
      const normalText = renderText(normalBar);
      expect(normalText).toContain("66%    22:00    2h");
      expect(normalText).not.toContain("resets");
      expect(normalText).not.toContain("used");
      expect(normalText).not.toContain("left");

      // Unknown UsageBar: must NOT render 100%
      const unknownBar = createElement(UsageBar, {
        theme: THEME,
        limit: { id: "5h", label: "5-hour", usedPercent: null as unknown as number, resetsAt: null },
      });
      const unknownText = renderText(unknownBar);
      expect(unknownText).toContain("unknown");
      expect(unknownText).not.toContain("100%");
      expect(unknownText).not.toContain("used");
      expect(unknownText).not.toContain("left");

      // Normal RemainingBar
      const normalRemBar = createElement(RemainingBar, {
        theme: THEME,
        bucket: { id: "gemini", label: "Gemini", window: "daily", remainingPercent: 80, resetsAt: "2026-11-01T16:00:00Z" },
      });
      const normalRemText = renderText(normalRemBar);
      expect(normalRemText).toContain("80%    11-02 00:00    4h");
      expect(normalRemText).not.toContain("resets");
      expect(normalRemText).not.toContain("left");
      expect(normalRemText).not.toContain("used");

      // Unknown RemainingBar: must NOT render 100%
      const unknownRemBar = createElement(RemainingBar, {
        theme: THEME,
        bucket: { id: "gemini", label: "Gemini", window: "daily", remainingPercent: null, resetsAt: null },
      });
      const unknownRemText = renderText(unknownRemBar);
      expect(unknownRemText).toContain("unknown");
      expect(unknownRemText).not.toContain("100%");
      expect(unknownRemText).not.toContain("left");
    });

    it("compact QuotaBar omits clock date/time, keeps remaining duration, and preserves now", async () => {
      const { UsageBar, QuotaBar } = await import("./ui");
      const compactBar = createElement(UsageBar, {
        theme: THEME,
        limit: { id: "monthly", label: "Monthly", usedPercent: 39, resetsAt: "2026-11-08T12:00:00Z" },
        compact: true,
      });
      const compactText = renderText(compactBar);
      expect(compactText).toContain("Monthly");
      expect(compactText).toContain("61%  7d");
      expect(compactText).not.toContain("11-08");
      expect(compactText).not.toContain("20:00");

      const nowBar = createElement(QuotaBar, {
        theme: THEME,
        label: "5h",
        remainingPercent: 50,
        resetsAt: "2026-11-01T11:55:00Z",
        compact: true,
      });
      expect(renderText(nowBar)).toContain("50%  now");
    });

    it("pairs quota bars in two half-width columns when wide enough and stacks when narrow", async () => {
      const { QUOTA_TWO_COLUMN_MIN_WIDTH, QuotaBarGrid, shouldUseTwoColumns } = await import("./ui");
      expect(shouldUseTwoColumns(null)).toBe(true);
      expect(shouldUseTwoColumns(290)).toBe(true);
      expect(shouldUseTwoColumns(QUOTA_TWO_COLUMN_MIN_WIDTH)).toBe(true);
      expect(shouldUseTwoColumns(QUOTA_TWO_COLUMN_MIN_WIDTH - 1)).toBe(false);
      expect(shouldUseTwoColumns(200)).toBe(false);

      const expandTree = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(expandTree);
        if (node && typeof node === "object" && "type" in node && "props" in node) {
          const el = node as { type: unknown; props: Record<string, unknown> };
          if (typeof el.type === "function") {
            return expandTree((el.type as (p: Record<string, unknown>) => unknown)(el.props));
          }
          return { ...el, props: { ...el.props, children: expandTree(el.props.children) } };
        }
        return node;
      };

      const items = [
        createElement("Text", { key: "1" }, "5h"),
        createElement("Text", { key: "2" }, "weekly"),
        createElement("Text", { key: "3" }, "Monthly"),
      ];

      const twoColTree = expandTree(createElement(QuotaBarGrid, { items, twoColumns: true })) as {
        props: { children: Array<{ props: { style: Record<string, unknown>; children: unknown[] } }> };
      };
      expect(twoColTree.props.children).toHaveLength(2);
      expect(twoColTree.props.children[0]!.props.style.flexDirection).toBe("row");
      expect(twoColTree.props.children[1]!.props.style.flexDirection).toBe("row");
      expect(twoColTree.props.children[1]!.props.children).toHaveLength(2);

      const stackedTree = expandTree(createElement(QuotaBarGrid, { items, twoColumns: false })) as {
        props: { style: Record<string, unknown>; children: unknown[] };
      };
      expect(stackedTree.props.style.flexDirection).toBeUndefined();
      expect(stackedTree.props.children).toHaveLength(3);
    });

    it("draws dividers only between different platforms and omits card borders/backgrounds in QuotaPanel", async () => {
      const makeAccount = (id: string, family: "claude" | "codex", label: string) => AccountViewSchema.parse({
        id,
        family,
        label,
        kind: "managed",
        email: `${id}@example.com`,
        plan: "pro",
        organization: null,
        status: "ready",
        isDefault: false,
        limitedUntil: null,
        usage: {
          fetchedAt: "2026-11-01T11:58:00Z",
          windows: [
            { id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: "2026-11-01T14:00:00Z" },
            { id: "seven_day", label: "Weekly", usedPercent: 20, resetsAt: "2026-11-03T12:00:00Z" },
          ],
          error: null,
          cached: false,
          resets: null,
          credits: null,
        },
        agentCount: 0,
        home: null,
      });

      const state = StateViewSchema.parse({
        accounts: [
          makeAccount("gpt-1", "codex", "gpt-one"),
          makeAccount("gpt-2", "codex", "gpt-two"),
          makeAccount("claude-1", "claude", "claude-one"),
          makeAccount("claude-2", "claude", "claude-two"),
        ],
        antigravity: {
          status: "ok", refreshing: false, lastSuccessAt: "2026-11-01T11:55:00Z", lastAttemptAt: "2026-11-01T11:55:00Z", error: null,
          groups: [{ name: "Gemini Models", buckets: [{ id: "g-5h", label: "5-hour", window: "5h", remainingPercent: 90, resetsAt: null }] }],
        },
        agents: [],
        logins: [],
        providers: { claude: "claude", codex: "codex" },
        canReopen: true,
        browserSignIn: true,
        showComposerPill: false,
        warnings: [],
      });
      state.opencodeGo = {
        status: "ok", refreshing: false, error: null, lastSuccessAt: "2026-11-01T11:55:00Z", lastAttemptAt: "2026-11-01T11:55:00Z",
        windows: [{ id: "rolling", label: "5-hour", usedPercent: 5, resetsAt: null }],
      };
      state.notebooklm = {
        status: "ok", refreshing: false, error: null, lastSuccessAt: "2026-11-01T11:55:00Z", lastAttemptAt: "2026-11-01T11:55:00Z",
        accounts: [{ profile: "default", label: "alice", status: "ok", error: null, lastSuccessAt: "2026-11-01T11:55:00Z", windows: [] }],
      };

      const { QuotaPanel } = await import("./quota-panel");
      const { createZeroSubStore } = await import("./store");
      const rpc = vi.fn().mockResolvedValue(state);
      const store = createZeroSubStore({
        rpc,
        paseo: { agents: { list: async () => ({ subscription: { subscribe: () => undefined } }) } },
      } as unknown as PluginClientContext);
      await store.refresh();

      const collectViews = (node: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
        if (Array.isArray(node)) {
          for (const item of node) collectViews(item, out);
          return out;
        }
        if (node && typeof node === "object") {
          if ("type" in node && "props" in node) {
            const el = node as { type: unknown; props: Record<string, unknown> };
            if (typeof el.type === "function") {
              return collectViews((el.type as (p: Record<string, unknown>) => unknown)(el.props), out);
            }
          }
          if ("hostType" in node && "props" in node) {
            const host = node as { hostType: string; props: Record<string, unknown> };
            if (host.hostType === "View" && host.props.style && typeof host.props.style === "object") {
              out.push(host.props.style as Record<string, unknown>);
            }
            collectViews(host.props.children, out);
          }
        }
        return out;
      };

      const views = collectViews(createElement(QuotaPanel, {
        context: "workspace",
        workspaceId: "ws-1",
        theme: THEME,
        host: { id: "local", label: "Local" },
        layout: { compact: true, platform: "web" },
        store,
      }));
      store.stop();

      // 5 platforms (codex, claude, antigravity, opencode, notebooklm) -> 4 dividers between them, none between same-platform accounts.
      const dividers = views.filter((style) => style.height === 1 && style.backgroundColor === THEME.colors.border);
      expect(dividers).toHaveLength(4);
      // No card borders or card background boxes in QuotaPanel.
      expect(views.filter((style) => style.borderWidth === 1)).toHaveLength(0);
      expect(views.filter((style) => style.backgroundColor === THEME.colors.surface1)).toHaveLength(0);
    });
  });

  describe("Claude reset tickets", () => {
    const labels = (node: unknown): string[] => {
      if (Array.isArray(node)) return node.flatMap(labels);
      if (!node || typeof node !== "object" || !("props" in node)) return [];
      const element = node as { type?: unknown; props: Record<string, unknown> };
      if (typeof element.type === "function") {
        return labels((element.type as (props: Record<string, unknown>) => unknown)(element.props));
      }
      const own = element.props.accessibilityLabel;
      return [...(typeof own === "string" ? [own] : []), ...labels(element.props.children)];
    };

    const renderClaude = async (status: "ready" | "signed_out", usage: Record<string, unknown> | null) => {
      const state = StateViewSchema.parse({
        accounts: [{
          id: "claude-work", family: "claude", label: "work-claude", kind: "managed", email: null, plan: "max",
          organization: null, status, isDefault: false, limitedUntil: null, agentCount: 0, home: null,
          usage: usage && { fetchedAt: "2026-11-01T11:58:00Z", windows: [], error: null, cached: false, ...usage },
        }],
        agents: [], logins: [], providers: { claude: "claude" }, canReopen: true, browserSignIn: true,
        showComposerPill: false, warnings: [],
      });
      const { QuotaPanel } = await import("./quota-panel");
      const { createZeroSubStore } = await import("./store");
      const store = createZeroSubStore({
        rpc: vi.fn().mockResolvedValue(state),
        paseo: { agents: { list: async () => ({ subscription: { subscribe: () => undefined } }) } },
      } as unknown as PluginClientContext);
      await store.refresh();
      const element = createElement(QuotaPanel, {
        context: "workspace", workspaceId: "ws-1", theme: THEME, host: { id: "local", label: "Local" },
        layout: { compact: true, platform: "web" }, store,
      });
      const result = { text: renderText(element), labels: labels(element) };
      store.stop();
      return result;
    };

    const expectNoTicket = (result: { text: string; labels: string[] }) => {
      expect(result.text).toContain("work-claude");
      expect(result.text).not.toContain("\u{1F39F}");
      expect(result.labels).not.toContain("Reset credits unknown");
    };

    it("shows no ticket or notice for a confirmed zero", async () => {
      const result = await renderClaude("ready", { resets: null, fableResets: 0, checkResetsInClaude: false });
      expectNoTicket(result);
      expect(result.text).not.toContain("Check resets in Claude");
    });

    it("shows no ticket when signed out or usage is not loaded", async () => {
      const signedOut = await renderClaude("signed_out", { resets: null, checkResetsInClaude: true });
      expectNoTicket(signedOut);
      expect(signedOut.text).not.toContain("Check resets in Claude");
      expectNoTicket(await renderClaude("ready", null));
    });

    it("keeps a ticket with its hint for each real grant", async () => {
      const result = await renderClaude("ready", {
        resets: {
          available: 1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null,
          grants: [{ label: "Full reset", available: 1, expiresAt: null }],
        },
      });
      expect(result.text).toContain("\u{1F39F}");
      expect(result.labels).toContain("Full reset \u00d71 \u00b7 Expiration unknown");
    });

    it("shows a plain notice instead of a ticket when Claude must be checked", async () => {
      const result = await renderClaude("ready", { resets: null, checkResetsInClaude: true });
      expectNoTicket(result);
      expect(result.text).toContain("Check resets in Claude");
    });
  });
});
