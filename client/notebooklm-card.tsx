import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Text, View } from "react-native";
import { formatAge } from "../shared/format";
import type { NotebookLMView } from "../shared/model";
import { manageNotebookLM } from "../shared/rpc";
import type { ZeroSubStore } from "./store";
import { useInputStyle } from "./pi-accounts";
import { PlatformIcon } from "./platform-icon";
import { orderUsageWindows } from "./quota-display";
import { Button, Card, QuotaBar, QuotaBarGrid, quotaRemainingPercent, useText } from "./ui";

export function NotebookLMCard({
  theme,
  usage,
  compact,
  twoColumns = true,
  store,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  usage: NotebookLMView;
  compact?: boolean;
  twoColumns?: boolean;
  store?: ZeroSubStore;
}) {
  const text = useText(theme);
  const isPanel = compact !== undefined;
  const [adding, setAdding] = useState(false);
  const [remove, setRemove] = useState<string | null>(null);
  const [rename, setRename] = useState<{ profile: string; label: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const inputStyle = useInputStyle(theme);

  async function change(profile: string, action: "enable" | "disable" | "remove" | "rename", label?: string) {
    setBusy(true);
    setFailed(false);
    try {
      await store!.rpc(manageNotebookLM, { profile, action, label });
      setRemove(null);
      setRename(null);
      await store!.refresh();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  function saveName() {
    const label = rename?.label.trim();
    if (rename && label && !busy) void change(rename.profile, "rename", label);
  }

  const header = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
      <PlatformIcon platform="notebooklm" />
      <Text style={text.small}>
        {usage.lastSuccessAt ? formatAge(usage.lastSuccessAt) : "Not loaded yet"}
        {usage.refreshing ? " · Refreshing…" : ""}
      </Text>
    </View>
  );

  const content = (
    <>
      {header}
      {store ? <Button theme={theme} label="Add NotebookLM account" icon="Plus" size="small" onPress={() => setAdding(true)} /> : null}
      {adding ? (
        <Modal title="Add NotebookLM account" open onOpenChange={setAdding}>
          <Modal.Content>
            <Text style={text.muted}>On the ZeroSub host, open the checkout and run this command with a new profile name. Finish Google sign-in in the browser it opens.</Text>
            <Text selectable style={text.small}>scripts/notebooklm login work</Text>
            <Text style={text.muted}>For a profile already signed in, use scripts/notebooklm register work.</Text>
          </Modal.Content>
        </Modal>
      ) : null}
      {remove ? (
        <Modal title={`Remove ${remove}?`} open onOpenChange={(open) => { if (!open && !busy) setRemove(null); }}>
          <Modal.Content>
            <Text style={text.muted}>Remove this profile from ZeroSub. Its NotebookLM login and notebooks stay available.</Text>
            {failed ? <Text style={text.warning}>Could not remove this profile.</Text> : null}
            <Button theme={theme} label="Remove profile" tone="danger" busy={busy} onPress={() => void change(remove, "remove")} />
          </Modal.Content>
        </Modal>
      ) : null}
      {rename ? (
        <Modal title="Rename account" open onOpenChange={(open) => { if (!open && !busy) setRename(null); }}>
          <Modal.Content>
            <TextInput
              value={rename.label}
              onChangeText={(label) => setRename({ profile: rename.profile, label })}
              autoFocus
              maxLength={40}
              placeholder="Account name"
              placeholderTextColor={theme.colors.foregroundMuted}
              onSubmitEditing={saveName}
              style={inputStyle}
              accessibilityLabel="Account name"
            />
            {failed ? <Text style={text.warning}>Could not rename this profile.</Text> : null}
            <Button theme={theme} label="Save" busy={busy} disabled={!rename.label.trim()} onPress={saveName} />
          </Modal.Content>
        </Modal>
      ) : null}
      {failed && !remove && !rename ? <Text style={text.warning}>Could not update this profile.</Text> : null}
      <View style={{ gap: isPanel ? 8 : 12 }}>
        {usage.accounts.map((account) => {
          const windows = orderUsageWindows(account.windows);
          return (
            <View key={account.profile} style={{ gap: isPanel ? 4 : 6 }}>
              <Text style={text.strong} numberOfLines={1}>{account.label}{account.disabled ? " · Disabled" : ""}</Text>
              <View style={{ opacity: account.status === "stale" ? 0.55 : 1 }}>
                {windows.length > 0 ? (
                  <QuotaBarGrid
                    twoColumns={isPanel && twoColumns}
                    rowGap={isPanel ? 6 : 8}
                    items={windows.map((limit) => (
                      <QuotaBar
                        key={`${account.profile}:${limit.id}`}
                        theme={theme}
                        label={limit.label}
                        remainingPercent={quotaRemainingPercent(limit.usedPercent, true)}
                        resetsAt={limit.resetsAt}
                        compact={isPanel}
                      />
                    ))}
                  />
                ) : (
                  <Text style={text.small}>
                    {account.status === "loading" ? "Checking usage…" : account.error ?? "Unknown / login required"}
                  </Text>
                )}
              </View>
              {account.status === "stale" && account.windows.length > 0 ? (
                <Text style={text.warning}>{account.error ?? "Stale / unknown"}</Text>
              ) : null}
              {store ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Button theme={theme} size="small" label="Rename" disabled={busy}
                    onPress={() => { setFailed(false); setRename({ profile: account.profile, label: account.label }); }} />
                  <Button theme={theme} size="small" label={account.disabled ? "Enable" : "Disable"} disabled={busy}
                    onPress={() => void change(account.profile, account.disabled ? "enable" : "disable")} />
                  <Button theme={theme} size="small" label="Remove" disabled={busy} onPress={() => { setFailed(false); setRemove(account.profile); }} />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    </>
  );

  if (isPanel) {
    return <View style={{ gap: compact ? 6 : 8 }}>{content}</View>;
  }

  return (
    <Card theme={theme}>
      {content}
    </Card>
  );
}
