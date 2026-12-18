import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { manageNotebookLM } from "../shared/rpc";
import { NotebookLMCard } from "./notebooklm-card";

// As in add-account.test.ts: the card is called as the function it is, with its state kept between calls.
const hooks = vi.hoisted(() => {
  const cells: unknown[] = [];
  let index = 0;
  return {
    cells,
    rewind: () => { index = 0; },
    useState(initial: unknown) {
      const at = index++;
      if (!(at in cells)) cells[at] = initial;
      return [cells[at], (next: unknown) => { cells[at] = next; }];
    },
  };
});

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: hooks.useState,
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
}));
vi.mock("./ui", () => ({ Button: "Button", Card: "Card", useText: () => ({ strong: "strong" }) }));
vi.mock("./pi-accounts", () => ({ useInputStyle: () => ({}) }));
vi.mock("./platform-icon", () => ({ PlatformIcon: "PlatformIcon" }));

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function* elements(node: ReactNode): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node && typeof node === "object" && "props" in node) {
    yield node as Element;
    yield* elements((node as Element).props.children);
  }
}

const usage = {
  status: "error" as const, refreshing: false, error: null, lastSuccessAt: null, lastAttemptAt: null,
  accounts: [{ profile: "work", label: "work", status: "error" as const, error: null, lastSuccessAt: null, windows: [] }],
};

describe("NotebookLMCard rename", () => {
  it("shows the name in the strong style and saves a trimmed new one", async () => {
    const store = { rpc: vi.fn(async () => ({ ok: true })), refresh: vi.fn(async () => undefined) };
    const render = () => {
      hooks.rewind();
      return [...elements(NotebookLMCard({ theme: { colors: {} } as never, usage, store: store as never }) as ReactNode)];
    };
    const find = (match: (element: Element) => boolean) => render().find(match)!;

    expect(find((element) => element.props.style === "strong").props.numberOfLines).toBe(1);
    (find((element) => element.props.label === "Rename").props.onPress as () => void)();
    (find((element) => element.type === "TextInput").props.onChangeText as (label: string) => void)("  Study  ");
    (find((element) => element.props.label === "Save").props.onPress as () => void)();

    await vi.waitFor(() => expect(store.refresh).toHaveBeenCalled());
    expect(store.rpc).toHaveBeenCalledWith(manageNotebookLM, { profile: "work", action: "rename", label: "Study" });
    expect(render().some((element) => element.type === "TextInput")).toBe(false);
  });

  it("offers no rename without a store, as in the Quota panel", () => {
    hooks.cells.length = 0;
    hooks.rewind();
    const tree = [...elements(NotebookLMCard({ theme: { colors: {} } as never, usage, compact: false }) as ReactNode)];
    expect(tree.some((element) => element.props.label === "Rename")).toBe(false);
  });
});
