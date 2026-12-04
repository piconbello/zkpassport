import {
  DarkTheme as NavigationDarkThemeMD2,
  DefaultTheme as NavigationLightThemeMD2
} from '@react-navigation/native';
import {
  MD3DarkTheme,
  MD3LightTheme,
  adaptNavigationTheme,
} from 'react-native-paper';

const {
  LightTheme: NavigationLightThemeMD3,
  DarkTheme: NavigationDarkThemeMD3,
} = adaptNavigationTheme({
  reactNavigationLight: NavigationLightThemeMD2,
  reactNavigationDark: NavigationDarkThemeMD2,
});

/**
 * Ink and teal: a calm, document-like palette. The passport card (ink) looks
 * the same in both modes; everything else follows the system theme.
 */
export const brand = {
  ink: '#0E2433',
  inkSoft: '#17384C',
  teal: '#14B8A6',
  tealDeep: '#0F766E',
  mint: '#99F6E4',
  amber: '#D97706',
  red: '#DC2626',
  green: '#16A34A',
  slate: '#64748B',
};

const LightTheme = {
  ...NavigationLightThemeMD3,
  ...MD3LightTheme,
  roundness: 4,
  colors: {
    ...NavigationLightThemeMD3.colors,
    ...MD3LightTheme.colors,
    primary: brand.tealDeep,
    onPrimary: '#FFFFFF',
    primaryContainer: '#CCFBF1',
    onPrimaryContainer: '#042F2E',
    secondaryContainer: '#E2F3F1',
    onSecondaryContainer: '#0B3B37',
    background: '#F4F6F8',
    card: '#F4F6F8',
    surface: '#FFFFFF',
    surfaceVariant: '#EEF2F5',
    onSurfaceVariant: '#4B5A67',
    outline: '#C9D2DA',
    outlineVariant: '#E1E7EC',
    elevation: { ...MD3LightTheme.colors.elevation, level1: '#FFFFFF', level2: '#FFFFFF' },
  },
};
const DarkTheme = {
  ...NavigationDarkThemeMD3,
  ...MD3DarkTheme,
  roundness: 4,
  colors: {
    ...NavigationDarkThemeMD3.colors,
    ...MD3DarkTheme.colors,
    primary: '#5EEAD4',
    onPrimary: '#042F2E',
    primaryContainer: '#134E4A',
    onPrimaryContainer: '#CCFBF1',
    secondaryContainer: '#16302E',
    onSecondaryContainer: '#CCFBF1',
    background: '#0A1016',
    card: '#0A1016',
    surface: '#111A22',
    surfaceVariant: '#18242E',
    onSurfaceVariant: '#9FB0BD',
    outline: '#2C3B47',
    outlineVariant: '#1F2C36',
    elevation: { ...MD3DarkTheme.colors.elevation, level1: '#111A22', level2: '#131E27' },
  },
};


export { LightTheme, DarkTheme };
export default { LightTheme, DarkTheme };
