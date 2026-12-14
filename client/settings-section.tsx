import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";

/** Keep section titles more prominent than field labels in every host theme. */
export default function SettingsSection({ title, theme, children }: {
  title: string;
  theme: PluginSurfaceProps["theme"];
  children: ReactNode;
}) {
  return (
    <View style={{ marginBottom: 18 }}>
      <Text
        accessibilityRole="header"
        style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "600", marginHorizontal: 2, marginBottom: 8 }}
      >
        {title}
      </Text>
      <SettingsCard>{children}</SettingsCard>
    </View>
  );
}
