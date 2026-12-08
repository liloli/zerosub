import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { formatAge } from "../shared/format";
import type { NotebookLMView } from "../shared/model";
import { PlatformIcon } from "./platform-icon";
import { orderUsageWindows } from "./quota-display";
import { Card, QuotaBar, quotaRemainingPercent, useText } from "./ui";

export function NotebookLMCard({
  theme,
  usage,
  compact,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  usage: NotebookLMView;
  compact?: boolean;
}) {
  const text = useText(theme);
  const isPanel = compact !== undefined;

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
      <View style={{ gap: isPanel ? (compact ? 8 : 10) : 12 }}>
        {usage.accounts.map((account) => (
          <View key={account.profile} style={{ gap: 6 }}>
            <Text style={[text.small, { color: theme.colors.foreground }]}>{account.profile}</Text>
            <View style={{ gap: compact ? 6 : 8, opacity: account.status === "stale" ? 0.55 : 1 }}>
              {account.windows.length > 0 ? (
                orderUsageWindows(account.windows).map((limit) => (
                  <QuotaBar
                    key={`${account.profile}:${limit.id}`}
                    theme={theme}
                    label={limit.label}
                    remainingPercent={quotaRemainingPercent(limit.usedPercent, true)}
                    resetsAt={limit.resetsAt}
                  />
                ))
              ) : (
                <Text style={text.small}>
                  {account.status === "loading" ? "Checking usage…" : account.error ?? "Unknown / login required"}
                </Text>
              )}
            </View>
            {account.status === "stale" && account.windows.length > 0 ? (
              <Text style={text.warning}>{account.error ?? "Stale / unknown"}</Text>
            ) : null}
          </View>
        ))}
      </View>
    </>
  );

  if (isPanel) {
    return (
      <View
        style={{
          padding: compact ? 10 : 12,
          gap: compact ? 6 : 8,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        {content}
      </View>
    );
  }

  return (
    <Card theme={theme}>
      {content}
    </Card>
  );
}
