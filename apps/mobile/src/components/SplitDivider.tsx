import { memo, useRef, useState } from 'react';
import { Animated, PanResponder, StyleSheet, View } from 'react-native';
import { useTheme } from '../theme';
import {
  computeDraggedSplitPct,
  DOUBLE_TAP_WINDOW_MS,
  dividerCenterX,
  dividerHitFrame,
  PANE_HEADER_HEIGHT,
  SPLIT_DIVIDER_HIT_WIDTH,
  SPLIT_SNAP_PCT,
} from '../workspace/splitLayout';

export interface SplitDividerProps {
  /** Current effective right-pane percentage (already clamped for container width). */
  splitPct: number;
  /** Measured width of the panes container in points. */
  containerWidth: number;
  /** Top inset where the interactive touch zone starts so header buttons are never overlapped. */
  topInset?: number;
  /** Called once when a drag finishes or on double-tap equalize. */
  onCommitSplit: (nextPct: number) => void;
}

/**
 * Elevated split-screen divider overlay.
 *
 * Renders a crisp 1px full-height seam line plus a 44pt-wide interactive grab
 * target positioned above both panes so adjacent WebViews and PencilKit views
 * cannot steal touches. During drag, only a native-driver Animated preview guide
 * moves at 60–120fps, avoiding WebView/PDF re-rasterization until release.
 */
export const SplitDivider = memo(function SplitDivider({
  splitPct,
  containerWidth,
  topInset = PANE_HEADER_HEIGHT,
  onCommitSplit,
}: SplitDividerProps) {
  const theme = useTheme();
  const [dragging, setDragging] = useState(false);
  const [snapped, setSnapped] = useState(false);

  const splitPctRef = useRef(splitPct);
  splitPctRef.current = splitPct;
  const containerWidthRef = useRef(containerWidth);
  containerWidthRef.current = containerWidth;
  const onCommitSplitRef = useRef(onCommitSplit);
  onCommitSplitRef.current = onCommitSplit;

  const startPctRef = useRef(splitPct);
  const pendingPctRef = useRef(splitPct);
  const movedRef = useRef(false);
  const snappedRef = useRef(false);
  const lastTapRef = useRef(0);
  const dragOffset = useRef(new Animated.Value(0)).current;

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponderCapture: () => true,
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: () => {
        startPctRef.current = splitPctRef.current;
        pendingPctRef.current = splitPctRef.current;
        movedRef.current = false;
        snappedRef.current = false;
        dragOffset.setValue(0);
        setDragging(true);
        setSnapped(false);
      },
      onPanResponderMove: (_evt, gesture) => {
        const width = containerWidthRef.current;
        if (width <= 0) return;
        if (!movedRef.current && Math.abs(gesture.dx) > 3) {
          movedRef.current = true;
        }
        const startPct = startPctRef.current;
        const result = computeDraggedSplitPct(startPct, gesture.dx, width);
        pendingPctRef.current = result.pct;
        const startX = dividerCenterX(startPct, width);
        const nextX = dividerCenterX(result.pct, width);
        dragOffset.setValue(nextX - startX);
        if (result.snapped !== snappedRef.current) {
          snappedRef.current = result.snapped;
          setSnapped(result.snapped);
        }
      },
      onPanResponderRelease: () => {
        const wasMoved = movedRef.current;
        const committed = pendingPctRef.current;
        setDragging(false);
        setSnapped(false);
        snappedRef.current = false;
        dragOffset.setValue(0);

        if (!wasMoved) {
          const now = Date.now();
          if (now - lastTapRef.current <= DOUBLE_TAP_WINDOW_MS) {
            lastTapRef.current = 0;
            onCommitSplitRef.current(SPLIT_SNAP_PCT);
          } else {
            lastTapRef.current = now;
          }
          return;
        }
        lastTapRef.current = 0;
        onCommitSplitRef.current(committed);
      },
      onPanResponderTerminate: () => {
        const wasMoved = movedRef.current;
        const committed = pendingPctRef.current;
        setDragging(false);
        setSnapped(false);
        snappedRef.current = false;
        dragOffset.setValue(0);
        if (wasMoved) {
          onCommitSplitRef.current(committed);
        }
      },
    }),
  ).current;

  if (containerWidth <= 0) return null;

  const centerX = dividerCenterX(splitPct, containerWidth);
  const hitFrame = dividerHitFrame(
    splitPct,
    containerWidth,
    SPLIT_DIVIDER_HIT_WIDTH,
  );
  const handleOffsetInHit = centerX - hitFrame.left;

  return (
    <>
      {/* Full-height 1px architectural hairline between the two panes */}
      <View
        pointerEvents="none"
        style={[
          styles.seamLine,
          {
            left: centerX - StyleSheet.hairlineWidth / 2,
            backgroundColor: theme.border,
          },
        ]}
      />

      {/* Full-container touch shield while dragging so WebView/Canvas never intercept */}
      {dragging ? (
        <View style={[StyleSheet.absoluteFill, styles.dragShield]} />
      ) : null}

      {/* Native-driver 2px terracotta guide line & active handle pill while dragging */}
      {dragging ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.dragGuideContainer,
            {
              left: centerX - 10,
              transform: [{ translateX: dragOffset }],
            },
          ]}
        >
          <View
            style={[styles.dragGuideLine, { backgroundColor: theme.primary }]}
          />
          <View
            style={[
              styles.activePill,
              snapped && styles.activePillSnapped,
              {
                backgroundColor: theme.primary,
                borderColor: theme.background,
              },
            ]}
          />
        </Animated.View>
      ) : null}

      {/* 44pt interactive grab zone positioned above both panes, below pane headers */}
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Resize split panes"
        accessibilityHint="Drag horizontally to resize panes, or double-tap to equalize"
        {...panResponder.panHandlers}
        style={[
          styles.hitZone,
          {
            top: topInset,
            left: hitFrame.left,
            width: hitFrame.width,
          },
        ]}
      >
        {!dragging ? (
          <View
            pointerEvents="none"
            style={[styles.idleHandleWrap, { left: handleOffsetInHit - 8 }]}
          >
            <View
              style={[
                styles.idlePill,
                {
                  backgroundColor: theme.sidebar,
                  borderColor: theme.border,
                },
              ]}
            >
              <View
                style={[
                  styles.idleGrip,
                  { backgroundColor: theme.mutedForeground },
                ]}
              />
            </View>
          </View>
        ) : null}
      </View>
    </>
  );
});

const styles = StyleSheet.create({
  seamLine: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 1,
    zIndex: 10,
  },
  dragShield: {
    zIndex: 18,
  },
  dragGuideContainer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 20,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 19,
  },
  dragGuideLine: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 2,
    opacity: 0.72,
  },
  activePill: {
    width: 7,
    height: 44,
    borderRadius: 4,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOpacity: 0.22,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  activePillSnapped: {
    width: 8,
    height: 52,
    borderRadius: 4,
  },
  hitZone: {
    position: 'absolute',
    bottom: 0,
    zIndex: 20,
    elevation: 20,
  },
  idleHandleWrap: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  idlePill: {
    width: 10,
    height: 36,
    borderRadius: 5,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  idleGrip: {
    width: 2,
    height: 16,
    borderRadius: 1,
    opacity: 0.5,
  },
});
