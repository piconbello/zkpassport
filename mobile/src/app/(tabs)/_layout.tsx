import React from 'react';
import { Tabs } from 'expo-router';
import { Icon, useTheme } from 'react-native-paper';

export default function TabLayout() {
  const theme = useTheme();
  const icon = (name: string, outline = `${name}-outline`) => ({ color, focused }: { color: string; focused: boolean }) => (
    <Icon source={focused ? name : outline} size={24} color={color} />
  );

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: theme.colors.primary,
        tabBarInactiveTintColor: theme.colors.onSurfaceVariant,
        tabBarStyle: { backgroundColor: theme.colors.surface, borderTopColor: theme.colors.outlineVariant, height: 62, paddingBottom: 8, paddingTop: 6 },
        tabBarLabelStyle: { fontSize: 12, fontWeight: '600' },
        headerStyle: { backgroundColor: theme.colors.background },
        headerShadowVisible: false,
        headerTitleStyle: { fontWeight: '700' },
        headerTintColor: theme.colors.onSurface,
      }}>
      <Tabs.Screen name="index" options={{ title: 'Passport', headerTitle: 'zkPassport', tabBarIcon: icon('card-account-details') }} />
      <Tabs.Screen name="node" options={{ title: 'Node', headerTitle: 'Your Mina node', tabBarIcon: icon('server-network', 'server-network') }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings', tabBarIcon: icon('cog') }} />
    </Tabs>
  );
}
