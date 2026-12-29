import type { HighlightColor } from '@ziegel/shared';
import { memo, type ReactNode } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type TextInputProps,
  type TextStyle,
  View,
} from 'react-native';
import { useTheme, type ZiegelTheme } from '../theme';
import {
  useWorkspaceSelector,
  workspaceBannerMessage,
  workspaceStatus,
} from '../workspace/useWorkspace';
import type { Workspace } from '../workspace/workspace';
import { Icon, type IconName } from './Icon';

export const HIGHLIGHT_COLORS: readonly HighlightColor[] = [
  'amber',
  'ziegel',
  'sage',
  'slate',
];

export function IconButton({
  icon,
  label,
  onPress,
  active = false,
  disabled = false,
  size = 17,
  destructive = false,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  active?: boolean;
  disabled?: boolean;
  size?: number;
  destructive?: boolean;
}) {
  const theme = useTheme();
  const tint = destructive
    ? theme.destructive
    : active
      ? theme.primary
      : theme.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        styles.iconButton,
        active && { backgroundColor: theme.accent },
        pressed &&
          !disabled && { backgroundColor: theme.accent, opacity: 0.85 },
        disabled && { opacity: 0.35 },
      ]}
    >
      <Icon name={icon} size={size} color={tint} />
    </Pressable>
  );
}

export function PrimaryButton({
  title,
  onPress,
  disabled = false,
  destructive = false,
  secondary = false,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  destructive?: boolean;
  secondary?: boolean;
}) {
  const theme = useTheme();
  const bg = destructive
    ? theme.destructive
    : secondary
      ? theme.accent
      : theme.primary;
  const fg = destructive
    ? theme.destructiveForeground
    : secondary
      ? theme.foreground
      : theme.primaryForeground;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: bg },
        pressed && !disabled && { opacity: 0.84 },
        disabled && { opacity: 0.45 },
      ]}
    >
      <Text style={[styles.buttonText, { color: fg }]}>{title}</Text>
    </Pressable>
  );
}

export function ErrorBanner({
  message,
  onPress,
}: {
  message: string;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={[
        styles.errorBanner,
        {
          backgroundColor: theme.destructive,
        },
      ]}
    >
      <Text style={[styles.errorText, { color: theme.destructiveForeground }]}>
        {message}
      </Text>
    </Pressable>
  );
}

/** Subscribes solely to workspace error banner state so panes never re-render on errors. */
export const WorkspaceErrorBanner = memo(function WorkspaceErrorBanner({
  workspace,
}: {
  workspace: Workspace;
}) {
  const message = useWorkspaceSelector(workspace, workspaceBannerMessage);
  if (!message) return null;
  return (
    <ErrorBanner
      message={message}
      onPress={() => {
        if (workspace.writeError) workspace.retry();
        else if (workspace.error) workspace.fail('');
        else if (workspace.pinError) void workspace.fetchPins();
        else workspace.fail('');
      }}
    />
  );
});

/** Subscribes solely to workspace status text so saving/syncing never re-renders parent panes. */
export const WorkspaceStatusText = memo(function WorkspaceStatusText({
  workspace,
  hideWhenSynced = false,
  style,
}: {
  workspace: Workspace;
  hideWhenSynced?: boolean;
  style?: TextStyle;
}) {
  const theme = useTheme();
  const status = useWorkspaceSelector(workspace, workspaceStatus);
  if (hideWhenSynced && (!workspace.session || status === 'Synced')) {
    return null;
  }
  return (
    <Text style={[{ color: theme.mutedForeground }, style]}>{status}</Text>
  );
});

export function Field({
  label,
  theme,
  ...props
}: TextInputProps & { label: string; theme: ZiegelTheme }) {
  return (
    <View style={styles.field}>
      <Text style={[styles.fieldLabel, { color: theme.mutedForeground }]}>
        {label}
      </Text>
      <TextInput
        placeholderTextColor={theme.mutedForeground}
        {...props}
        style={[
          styles.input,
          {
            backgroundColor: theme.background,
            borderColor: theme.input,
            color: theme.foreground,
          },
          props.multiline && styles.multilineInput,
          props.style,
        ]}
      />
    </View>
  );
}

export function CheckboxRow({
  label,
  checked,
  disabled = false,
  onToggle,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onToggle}
      style={styles.checkboxRow}
    >
      <View
        style={[
          styles.checkbox,
          {
            borderColor: checked ? theme.primary : theme.input,
            backgroundColor: checked ? theme.primary : 'transparent',
          },
        ]}
      >
        {checked && (
          <Icon
            name="checkmark"
            size={12}
            weight="bold"
            color={theme.primaryForeground}
          />
        )}
      </View>
      <Text style={[styles.checkboxLabel, { color: theme.foreground }]}>
        {label}
      </Text>
    </Pressable>
  );
}

export function HighlightSwatches({
  color,
  onChange,
}: {
  color: HighlightColor;
  onChange: (next: HighlightColor) => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.swatchRow}>
      {HIGHLIGHT_COLORS.map((item) => {
        const active = item === color;
        return (
          <Pressable
            key={item}
            accessibilityRole="button"
            accessibilityLabel={item}
            onPress={() => onChange(item)}
            hitSlop={4}
            style={[
              styles.swatchOuter,
              active && { borderColor: theme.highlights[item] },
            ]}
          >
            <View
              style={[
                styles.swatchDot,
                { backgroundColor: theme.highlights[item] },
              ]}
            />
          </Pressable>
        );
      })}
    </View>
  );
}

export function SheetModal({
  title,
  onBack,
  onClose,
  children,
}: {
  title: string;
  onBack?: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={onBack ?? onClose}
      supportedOrientations={[
        'portrait',
        'portrait-upside-down',
        'landscape',
        'landscape-left',
        'landscape-right',
      ]}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.modalBackdrop, { backgroundColor: theme.overlay }]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View
          style={[
            styles.modalCard,
            {
              backgroundColor: theme.popover,
              borderColor: theme.border,
            },
          ]}
        >
          <View
            style={[
              styles.modalHeader,
              onBack && styles.modalHeaderWithBack,
              { borderBottomColor: theme.border },
            ]}
          >
            {onBack ? (
              <IconButton
                icon="chevron.left"
                label="Back"
                onPress={onBack}
                size={15}
              />
            ) : null}
            <Text
              numberOfLines={1}
              style={[styles.modalTitle, { color: theme.foreground }]}
            >
              {title}
            </Text>
            <IconButton
              icon="xmark"
              label="Close"
              onPress={onClose}
              size={15}
            />
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.modalBody}
          >
            {children}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  iconButton: {
    width: 38,
    height: 38,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  button: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: {
    fontSize: 14,
    fontWeight: '600',
  },
  errorBanner: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  errorText: {
    fontSize: 13,
    fontWeight: '500',
    textAlign: 'center',
  },
  field: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  input: {
    minHeight: 40,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 14,
  },
  multilineInput: {
    minHeight: 88,
    textAlignVertical: 'top',
  },
  checkboxRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    paddingVertical: 8,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxLabel: {
    fontSize: 14,
    flexShrink: 1,
  },
  swatchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  swatchOuter: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 2,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchDot: {
    width: 22,
    height: 22,
    borderRadius: 11,
  },
  modalBackdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    maxWidth: 440,
    maxHeight: '85%',
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingLeft: 16,
    paddingRight: 10,
    height: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalHeaderWithBack: {
    paddingLeft: 8,
  },
  modalTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
  },
  modalBody: {
    padding: 16,
    gap: 14,
  },
});
