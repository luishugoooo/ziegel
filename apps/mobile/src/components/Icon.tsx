import { Text } from 'react-native';
import { getZiegelSymbolView } from '../../modules/ziegel-symbols';

const SymbolView = getZiegelSymbolView();

export type IconName =
  | 'chevron.left'
  | 'chevron.right'
  | 'chevron.down'
  | 'at'
  | 'sidebar.left'
  | 'book'
  | 'book.closed'
  | 'globe'
  | 'doc'
  | 'note.text'
  | 'note.text.badge.plus'
  | 'scribble.variable'
  | 'pencil.tip.crop.circle.badge.plus'
  | 'plus'
  | 'folder.badge.plus'
  | 'doc.badge.plus'
  | 'arrow.down.circle'
  | 'arrow.down.circle.fill'
  | 'info.circle'
  | 'arrow.uturn.backward'
  | 'arrow.uturn.forward'
  | 'circle.grid.3x3'
  | 'text.justify'
  | 'squareshape.split.3x3'
  | 'squareshape'
  | 'eye'
  | 'chevron.left.forwardslash.chevron.right'
  | 'xmark'
  | 'trash'
  | 'cloud'
  | 'folder'
  | 'magnifyingglass'
  | 'checkmark';

const fallbackGlyphs: Record<IconName, string> = {
  'chevron.left': '‹',
  'chevron.right': '›',
  'chevron.down': '▾',
  at: '@',
  'sidebar.left': '◧',
  book: '📖',
  'book.closed': '📕',
  globe: '🌐',
  doc: '📄',
  'note.text': '📝',
  'note.text.badge.plus': '+📝',
  'scribble.variable': '〰',
  'pencil.tip.crop.circle.badge.plus': '+✎',
  plus: '+',
  'folder.badge.plus': '+📁',
  'doc.badge.plus': '+📄',
  'arrow.down.circle': '↓',
  'arrow.down.circle.fill': '⬇',
  'info.circle': 'ⓘ',
  'arrow.uturn.backward': '↶',
  'arrow.uturn.forward': '↷',
  'circle.grid.3x3': '⋮⋮⋮',
  'text.justify': '☰',
  'squareshape.split.3x3': '⊞',
  squareshape: '□',
  eye: '◉',
  'chevron.left.forwardslash.chevron.right': '</>',
  xmark: '✕',
  trash: '⌫',
  cloud: '☁',
  folder: '▤',
  magnifyingglass: '⌕',
  checkmark: '✓',
};

const widthFactors: Partial<Record<IconName, number>> = {
  'chevron.left': 0.9,
  'chevron.right': 0.9,
  'chevron.down': 1.15,
  checkmark: 1.15,
  'folder.badge.plus': 1.55,
  eye: 1.55,
  'chevron.left.forwardslash.chevron.right': 1.7,
};

const heightFactors: Partial<Record<IconName, number>> = {
  checkmark: 1.15,
  'chevron.down': 1.15,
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
    const width = Math.ceil(size * (widthFactors[name] ?? 1.42));
    const height = Math.ceil(size * (heightFactors[name] ?? 1.42));
    return (
      <SymbolView
        name={name}
        size={size}
        weight={weight}
        tintColor={color}
        style={{ width, height }}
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
