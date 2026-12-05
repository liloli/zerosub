import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { formatAge, formatPercent, formatResetIn } from "../shared/format";
import type { NotebookLMView, NotebookLMWindow } from "../shared/model";
import { orderUsageWindows } from "./quota-display";
import { Card, parseResetText, quotaRemainingColor, quotaRemainingPercent, useText } from "./ui";

function NotebookLMBar({
  theme,
  limit,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  limit: NotebookLMWindow;
}) {
  const colors = theme.colors;
  const remaining = quotaRemainingPercent(limit.usedPercent, true);
  const fill = quotaRemainingColor(remaining, colors);
  const resetStr = limit.resetsAt ? formatResetIn(limit.resetsAt) : null;
  const parsedReset = resetStr ? parseResetText(resetStr) : null;

  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: 8 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{limit.label}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          <Text style={{ color: colors.foreground, fontWeight: "600" }}>
            {remaining !== null ? formatPercent(remaining) : "Unknown"}
          </Text>
          {"    "}
          {parsedReset ? (
            <>
              <Text style={{ color: colors.foreground }}>{parsedReset.dateTime}</Text>
              {parsedReset.countdown ? (
                <Text style={{ color: colors.foregroundMuted, opacity: 0.6 }}>{"    "}{parsedReset.countdown}</Text>
              ) : null}
            </>
          ) : (
            <Text style={{ color: colors.foregroundMuted }}>Unknown</Text>
          )}
        </Text>
      </View>
      <View
        accessibilityRole="progressbar"
        accessibilityLabel={`${limit.label} remaining`}
        accessibilityValue={
          remaining === null ? { text: "Unknown" } : { min: 0, max: 100, now: Math.round(remaining) }
        }
        style={{ height: 6, borderRadius: 3, backgroundColor: colors.surface2, overflow: "hidden" }}
      >
        <View style={{ width: `${remaining ?? 0}%`, height: 6, borderRadius: 3, backgroundColor: fill }} />
      </View>
    </View>
  );
}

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
  const stale = usage.status === "stale" || usage.status === "error";
  const isPanel = compact !== undefined;

  const header = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
      <Text style={isPanel ? text.strong : text.heading} accessibilityRole={isPanel ? undefined : "header"}>
        NotebookLM
      </Text>
      <Text style={text.small}>
        {usage.lastSuccessAt ? formatAge(usage.lastSuccessAt) : "Not loaded yet"}
        {usage.refreshing ? " · Refreshing…" : ""}
      </Text>
    </View>
  );

  const content = (
    <>
      {header}
      {usage.windows.length > 0 ? (
        <View style={{ gap: isPanel ? (compact ? 8 : 10) : 8, opacity: stale ? 0.55 : 1 }}>
          {orderUsageWindows(usage.windows).map((limit) => <NotebookLMBar key={limit.id} theme={theme} limit={limit} />)}
        </View>
      ) : usage.status !== "loading" ? (
        <Text style={text.small}>{usage.error ?? "Unknown / login required"}</Text>
      ) : null}
      {usage.status === "stale" && usage.windows.length > 0 ? (
        <Text style={text.warning}>{usage.error ?? "Stale / unknown"}</Text>
      ) : null}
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
