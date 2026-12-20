import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useState, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { formatAge, formatCredits, formatExtraUsage, formatResetIn, usageSummary } from "../shared/format";
import type { AccountView, AntigravityView, Family } from "../shared/model";
import { NotebookLMCard } from "./notebooklm-card";
import { OpenCodeGoCard } from "./opencode-go-card";
import { PlatformIcon } from "./platform-icon";
import { displayGroupName, orderAntigravityBuckets, orderUsageWindows } from "./quota-display";
import { useStore, type ZeroSubStore } from "./store";
import { Badge, QuotaBarGrid, RemainingBar, shouldUseTwoColumns, TicketIcon, UsageBar, useText } from "./ui";

type Theme = PluginWorkspacePanelProps["theme"];

const FAMILIES: readonly Family[] = ["codex", "claude"];

export function groupAccountsByFamily(accounts: readonly AccountView[]): AccountView[] {
  const grouped: AccountView[] = [];
  for (const family of FAMILIES) {
    for (const account of accounts) {
      if (account.family === family) {
        grouped.push(account);
      }
    }
  }
  for (const account of accounts) {
    if (!FAMILIES.includes(account.family)) {
      grouped.push(account);
    }
  }
  return grouped;
}

export function QuotaPanel(props: PluginWorkspacePanelProps & { store: ZeroSubStore }) {
  const { theme, layout, store } = props;
  const { state, error } = useStore(store);
  const text = useText(theme);
  const [contentWidth, setContentWidth] = useState<number | null>(null);
  const twoColumns = shouldUseTwoColumns(contentWidth);
  const antigravity =
    state?.antigravity && state.antigravity.status !== "unavailable" ? state.antigravity : null;
  const allAccounts = state?.accounts ?? [];
  const accounts = groupAccountsByFamily(allAccounts.filter(
    (account) => !(antigravity && account.family === "antigravity" && account.kind === "main"),
  ));
  const opencodeGo = state?.opencodeGo?.status !== "unavailable" ? state?.opencodeGo : null;
  const notebooklm = state?.notebooklm ?? null;

  const sections: Array<{ key: string; platform: string; node: ReactNode }> = accounts.map((account) => ({
    key: account.id,
    platform: account.family,
    node: (
      <AccountRow
        account={account}
        theme={theme}
        compact={layout.compact}
        twoColumns={twoColumns}
        showDefault={account.isDefault && allAccounts.some((other) => other.family === account.family && other.id !== account.id)}
      />
    ),
  }));
  if (antigravity) {
    sections.push({
      key: "antigravity",
      platform: "antigravity",
      node: <AntigravitySection usage={antigravity} theme={theme} compact={layout.compact} twoColumns={twoColumns} />,
    });
  }
  if (opencodeGo) {
    sections.push({
      key: "opencode",
      platform: "opencode",
      node: <OpenCodeGoCard theme={theme} usage={opencodeGo} compact={layout.compact} twoColumns={twoColumns} />,
    });
  }
  if (notebooklm) {
    sections.push({
      key: "notebooklm",
      platform: "notebooklm",
      node: <NotebookLMCard theme={theme} usage={notebooklm} compact={layout.compact} twoColumns={twoColumns} />,
    });
  }

  const sectionGap = layout.compact ? 8 : 10;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView
        contentContainerStyle={{
          padding: layout.compact ? 10 : 12,
        }}
      >
        <View
          onLayout={(event) => {
            const width = Math.round(event.nativeEvent.layout.width);
            setContentWidth((prev) => (prev === width ? prev : width));
          }}
          style={{ gap: sectionGap }}
        >
          {!state && error ? <Text style={text.danger}>Could not reach the daemon: {error}</Text> : null}
          {!state && !error ? <Text style={text.muted}>Loading accounts…</Text> : null}
          {state && accounts.length === 0 && !antigravity && !opencodeGo && !notebooklm ? (
            <Text style={text.muted}>No accounts yet.</Text>
          ) : null}
          {sections.map((section, index) => {
            const prev = index > 0 ? sections[index - 1] : undefined;
            const showDivider = prev !== undefined && prev.platform !== section.platform;
            return (
              <View key={section.key} style={{ gap: sectionGap }}>
                {showDivider ? <View style={{ height: 1, backgroundColor: theme.colors.border }} /> : null}
                {section.node}
              </View>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

function AccountRow({
  account,
  theme,
  compact,
  twoColumns,
  showDefault,
}: {
  account: AccountView;
  theme: Theme;
  compact: boolean;
  twoColumns: boolean;
  showDefault: boolean;
}) {
  const text = useText(theme);
  const signedOut = account.status === "signed_out";
  const disabled = account.status === "disabled";
  const faded = disabled ? { opacity: 0.55 } : null;
  const limits = account.usage?.windows ?? [];
  const credits = account.usage?.credits ?? null;
  const resets = account.usage?.resets;
  const expiry = formatResetIn(resets?.expiresAt ?? null);
  const ticketHints = account.family === "claude"
    ? resets?.grants?.flatMap(grant => {
        const label = grant.label.includes("Fable") ? "Fable reset" : grant.label.toLowerCase().includes("full") ? "Full reset" : grant.label;
        const hint = `${label} ×${grant.available} · ${grant.expiresAt ? `Expires ${formatResetIn(grant.expiresAt)}` : "Expiration unknown"}`;
        return Array.from({ length: grant.available }, () => hint);
      }) ?? []
    : resets?.grants?.length
      ? resets.grants.flatMap(grant => Array.from({ length: grant.available }, () => grant.expiresAt ? `Expires ${formatResetIn(grant.expiresAt)}` : "Expiration unknown"))
      : Array.from({ length: resets?.available ?? 0 }, () => expiry ? `Expires ${expiry}` : "Expiration unknown");

  return (
    <View style={{ gap: compact ? 5 : 6 }}>
      <View
        style={[
          { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6, zIndex: 1 },
          faded,
        ]}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
          <PlatformIcon platform={account.family} />
          <Text style={[text.strong, { flexShrink: 1 }]} numberOfLines={1}>
            {account.label}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {account.usage?.fetchedAt ? (
            <Text style={text.small}>{formatAge(account.usage.fetchedAt)}</Text>
          ) : !signedOut ? (
            <Text style={text.small}>Not loaded yet</Text>
          ) : null}
          {showDefault ? <Text accessibilityLabel="Default">🟢</Text> : null}
          {account.family === "claude" && !signedOut && !resets && account.usage?.checkResetsInClaude ? (
            <Text style={text.small}>Check resets in Claude</Text>
          ) : null}
          {ticketHints.map((hint, index) => (
            <TicketIcon key={index} theme={theme} hint={hint} />
          ))}
          {disabled ? <Badge theme={theme} label="Disabled" /> : null}
          {signedOut ? <Badge theme={theme} label="Signed out" tone="warning" /> : null}
        </View>
      </View>

      <View style={[{ gap: compact ? 5 : 6 }, faded]}>
        {signedOut ? (
          <Text style={text.small}>Sign in again to use this account.</Text>
        ) : limits.length > 0 ? (
          <QuotaBarGrid
            twoColumns={twoColumns}
            items={orderUsageWindows(limits).map((limit) => <UsageBar key={limit.id} theme={theme} limit={limit} compact />)}
          />
        ) : (
          <Text style={text.small}>{account.usage?.error ?? usageSummary(account) ?? "Checking usage…"}</Text>
        )}
        {!signedOut && credits ? <Text style={text.small}>{formatCredits(credits)}</Text> : null}
        {!signedOut && account.usage?.extraUsage ? <Text style={text.small}>{formatExtraUsage(account.usage.extraUsage)}</Text> : null}
      </View>
    </View>
  );
}

function AntigravitySection({
  usage,
  theme,
  compact,
  twoColumns,
}: {
  usage: AntigravityView;
  theme: Theme;
  compact: boolean;
  twoColumns: boolean;
}) {
  const text = useText(theme);
  const stale = usage.status === "stale" || usage.status === "error";

  return (
    <View style={{ gap: compact ? 5 : 6 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <PlatformIcon platform="antigravity" />
        <Text style={text.small}>
          {usage.lastSuccessAt ? formatAge(usage.lastSuccessAt) : "Not loaded yet"}
          {usage.refreshing ? " · Refreshing…" : ""}
        </Text>
      </View>
      <View style={{ gap: compact ? 6 : 8, opacity: stale ? 0.55 : 1 }}>
        {usage.groups.map((group, groupIndex) => (
          <View key={`${group.name}-${groupIndex}`} style={{ gap: 4 }}>
            <Text style={[text.small, { color: theme.colors.foreground }]}>{displayGroupName(group.name)}</Text>
            <QuotaBarGrid
              twoColumns={twoColumns}
              items={orderAntigravityBuckets(group.buckets).map((bucket, bucketIndex) => (
                <RemainingBar key={`${bucket.id}-${bucketIndex}`} theme={theme} bucket={bucket} compact />
              ))}
            />
          </View>
        ))}
      </View>
      {stale && usage.error ? <Text style={text.warning}>{usage.error}</Text> : null}
    </View>
  );
}
