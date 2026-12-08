import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { formatAge } from "../shared/format";
import type { OpenCodeGoView } from "../shared/model";
import { PlatformIcon } from "./platform-icon";
import { orderUsageWindows } from "./quota-display";
import { Card, QuotaBarGrid, UsageBar, useText } from "./ui";

export function OpenCodeGoCard({
  theme,
  usage,
  compact,
  twoColumns = true,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  usage: OpenCodeGoView;
  compact?: boolean;
  twoColumns?: boolean;
}) {
  const text = useText(theme);
  if (usage.status === "unavailable") return null;
  const stale = usage.status === "stale" || usage.status === "error";

  const isPanel = compact !== undefined;
  const windows = orderUsageWindows(usage.windows);

  const header = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
      <PlatformIcon platform="opencode" />
      <Text style={text.small}>
        {usage.lastSuccessAt ? formatAge(usage.lastSuccessAt) : "Not loaded yet"}
        {usage.refreshing ? " · Refreshing…" : ""}
      </Text>
    </View>
  );

  const content = (
    <>
      {header}
      <View style={{ opacity: stale ? 0.55 : 1 }}>
        <QuotaBarGrid
          twoColumns={isPanel && twoColumns}
          rowGap={isPanel ? 6 : 8}
          items={windows.map((limit) => <UsageBar key={limit.id} theme={theme} limit={limit} compact={isPanel} />)}
        />
      </View>
      {stale && usage.error ? <Text style={text.warning}>{usage.error}</Text> : null}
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
