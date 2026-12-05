import { StyleSheet } from 'react-native';

import { Text } from '@/components/exo-text';
import { Brand } from '@/constants/theme';

/** A small red line under a field saying what is wrong with it. Renders nothing when `message` is empty. */
export function FieldError({ message }: { message?: string | null }) {
  if (!message) return null;
  return (
    <Text style={styles.text} accessibilityRole="alert">
      {message}
    </Text>
  );
}

const styles = StyleSheet.create({
  text: { color: Brand.danger, fontSize: 12, marginTop: 4 },
});
