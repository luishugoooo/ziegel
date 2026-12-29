import { Text } from 'react-native';
import { getZiegelSymbolView } from '../../modules/ziegel-symbols';

const SymbolView = getZiegelSymbolView();

export type IconName =
  | 'chevron.left'
  | 'chevron.right'
  | 'arrow.left'
  | 'at'
  | 'sidebar.left'
  | 'book'
  | 'doc.text'
  | 'pencil.tip'
  | 'plus'
  | 'folder.badge.plus'
  | 'doc.badge.plus'
  | 'text.badge.plus'
  | 'pin'
  | 'pin.slash'
  | 'info.circle'
  | 'arrow.uturn.backward'
  | 'arrow.uturn.forward'
  | 'square.grid.2x2'
  | 'eye'
  | 'chevron.left.forwardslash.chevron.right'
  | 'xmark'
  | 'trash'
  | 'cloud'
  | 'folder'
  | 'magnifyingglass'
  | 'icloud.and.arrow.down'
  | 'checkmark'
  | 'chevron.down';

const fallbackGlyphs: Record<IconName, string> = {
  'chevron.left': '‹',
  'chevron.right': '›',
  'arrow.left': '←',
  at: '@',
  'sidebar.left': '◧',
  book: '📖',
  'doc.text': '📄',
  'pencil.tip': '✎',
  plus: '+',
  'folder.badge.plus': '+📁',
  'doc.badge.plus': '+📄',
  'text.badge.plus': '+📝',
  pin: '📌',
  'pin.slash': '✕',
  'info.circle': 'ⓘ',
  'arrow.uturn.backward': '↶',
  'arrow.uturn.forward': '↷',
  'square.grid.2x2': '⊞',
  eye: '◉',
  'chevron.left.forwardslash.chevron.right': '</>',
  xmark: '✕',
  trash: '⌫',
  cloud: '☁',
  folder: '▤',
  magnifyingglass: '⌕',
  'icloud.and.arrow.down': '↓',
  checkmark: '✓',
  'chevron.down': '▾',
};

export function Icon({
  name,
  size = 17,
  color,
  weight = 'regular',
}: {
  name: IconName;
  size?: number;
  color: string;
  weight?: 'light' | 'regular' | 'medium' | 'semibold' | 'bold';
}) {
  if (SymbolView) {
    return (
      <SymbolView
        name={name}
        size={size}
        weight={weight}
        tintColor={color}
        style={{ width: size + 2, height: size + 2 }}
      />
    );
  }
  return (
    <Text
      style={{
        color,
        fontSize: Math.max(12, size - 1),
        lineHeight: size + 2,
        textAlign: 'center',
      }}
    >
      {fallbackGlyphs[name]}
    </Text>
  );
}
