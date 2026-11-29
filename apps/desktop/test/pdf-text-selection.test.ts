import { describe, expect, test } from 'bun:test';
import {
  buildVisualLines,
  classifyOrientation,
  findRunInLine,
  findTargetLine,
  type RunBox,
} from '../src/renderer/src/components/pdf/pdf-text-selection';

function run(
  left: number,
  top: number,
  width: number,
  height: number,
  options: Partial<RunBox> & { id?: string } = {},
): RunBox & { id?: string } {
  return {
    hitTarget: true,
    orientation: 'horizontal',
    ascending: true,
    left,
    right: left + width,
    top,
    bottom: top + height,
    breakBefore: false,
    ...options,
  };
}

describe('pdf-text-selection geometry', () => {
  test('classifies horizontal, vertical, and diagonal screen orientations', () => {
    expect(classifyOrientation(0)).toEqual({
      orientation: 'horizontal',
      ascending: true,
    });
    expect(classifyOrientation(180)).toEqual({
      orientation: 'horizontal',
      ascending: false,
    });
    expect(classifyOrientation(90)).toEqual({
      orientation: 'vertical',
      ascending: true,
    });
    expect(classifyOrientation(-90)).toEqual({
      orientation: 'vertical',
      ascending: false,
    });
    expect(classifyOrientation(270)).toEqual({
      orientation: 'vertical',
      ascending: false,
    });
    expect(classifyOrientation(45).orientation).toBe('diagonal');
    expect(classifyOrientation(0, true)).toEqual({
      orientation: 'horizontal',
      ascending: false,
    });
  });

  test('ignores vertical margin watermarks (Wiley / arXiv) across line gaps and margins', () => {
    // Mirrors anon2019facilitative.pdf: body lines with 2.5pt gaps + a -90deg
    // Wiley download watermark on the right margin at the end of DOM order.
    const runs = [
      run(60, 100, 360, 10, { id: 'line1', breakBefore: true }),
      run(60, 112.5, 360, 10, { id: 'line2', breakBefore: true }),
      run(60, 125, 210, 10, { id: 'line3-short', breakBefore: true }),
      run(60, 145, 360, 10, { id: 'para2-line1', breakBefore: true }),
      run(467.5, 14.9, 4.4, 663.5, {
        id: 'wiley-watermark',
        orientation: 'vertical',
        ascending: false,
      }),
    ];
    const lines = buildVisualLines(runs);
    const horizontal = lines.filter((l) => l.orientation === 'horizontal');
    const line1 = horizontal[0];

    // Inter-line gap between line1 (100..110) and line2 (112.5..122.5):
    expect(
      findTargetLine(lines, 200, 111.2, 'horizontal', line1),
    ).toBeUndefined();

    // Inter-paragraph gap between line3 (125..135) and para2-line1 (145..155):
    expect(
      findTargetLine(lines, 200, 140, 'horizontal', line1),
    ).toBeUndefined();

    // Pointer swinging directly over the vertical watermark in the right margin
    // while dragging horizontal text stays on the horizontal line:
    expect(
      findTargetLine(lines, 469, 117, 'horizontal', line1)?.runs[0].id,
    ).toBe('line2');
    // And in an inter-line gap even directly over the watermark X:
    expect(
      findTargetLine(lines, 469, 111.2, 'horizontal', line1),
    ).toBeUndefined();

    // Explicitly dragging with vertical orientation still targets the watermark:
    expect(findTargetLine(lines, 469, 200, 'vertical')?.runs[0].id).toBe(
      'wiley-watermark',
    );
  });

  test('ignores 45-degree diagonal watermarks during horizontal drags', () => {
    const runs = [
      run(60, 100, 360, 10, { id: 'line1', breakBefore: true }),
      run(60, 115, 360, 10, { id: 'line2', breakBefore: true }),
      run(80, 50, 320, 320, { id: 'draft', orientation: 'diagonal' }),
    ];
    const lines = buildVisualLines(runs);
    expect(
      findTargetLine(lines, 200, 112.5, 'horizontal', lines[0]),
    ).toBeUndefined();
    expect(
      findTargetLine(lines, 200, 105, 'horizontal', lines[0])?.runs[0].id,
    ).toBe('line1');
  });

  test('prevents two-column cross-column jumps in line gaps, paragraph gaps, gutter, and short lines', () => {
    const runs = [
      // Left column (x: 40..285)
      run(40, 100, 245, 10, { id: 'L1', breakBefore: true }),
      run(40, 113, 245, 10, { id: 'L2', breakBefore: true }),
      run(40, 126, 80, 10, { id: 'L3-short', breakBefore: true }),
      // Paragraph gap in left column: y = 136..152
      run(40, 152, 245, 10, { id: 'L4', breakBefore: true }),
      // Right column (x: 310..555), slightly staggered vertically
      run(310, 104, 245, 10, { id: 'R1', breakBefore: true }),
      run(310, 117, 245, 10, { id: 'R2', breakBefore: true }),
      run(310, 130, 245, 10, { id: 'R3', breakBefore: true }),
      run(310, 143, 245, 10, { id: 'R4', breakBefore: true }),
    ];
    const lines = buildVisualLines(runs);
    const left1 = lines[0];
    const left2 = lines[1];
    const right1 = lines[4];

    // Inter-line gap in left column (y=111.5) where R1 (104..114) IS active:
    expect(
      findTargetLine(lines, 150, 111.5, 'horizontal', left1),
    ).toBeUndefined();

    // Paragraph gap in left column (y=145) where R4 (143..153) IS active:
    expect(
      findTargetLine(lines, 150, 145, 'horizontal', left2),
    ).toBeUndefined();

    // Drift into column gutter (x=297) during left column gap:
    expect(
      findTargetLine(lines, 297, 111.5, 'horizontal', left1),
    ).toBeUndefined();

    // Past short last line L3-short (x=40..120) at x=240 (closer to R3 at 310
    // than to L3-short at 120!): must stay on L3-short, never jump to R3!
    expect(
      findTargetLine(lines, 240, 131, 'horizontal', left2)?.runs[0].id,
    ).toBe('L3-short');

    // Entering right column directly (x=340) smoothly switches to right column:
    expect(
      findTargetLine(lines, 340, 134, 'horizontal', left2)?.runs[0].id,
    ).toBe('R3');

    // Once in right column, inter-line gap in right column (y=115.5) where L2 is
    // active does not jump back to left column:
    expect(
      findTargetLine(lines, 420, 115.5, 'horizontal', right1),
    ).toBeUndefined();
  });

  test('keeps multi-span lines together and prevents downward jump on word gaps with overlapping lines', () => {
    // Line 1 has 3 separate spans with 5px word gaps; Line 2 slightly overlaps
    // Line 1 vertically (top=112 vs bottom=115).
    const runs = [
      run(60, 100, 60, 15, { id: 'L1-a', breakBefore: true }),
      run(125, 100, 80, 15, { id: 'L1-b' }),
      run(210, 100, 90, 15, { id: 'L1-c' }),
      run(60, 112, 240, 15, { id: 'L2', breakBefore: true }),
    ];
    const lines = buildVisualLines(runs);
    expect(lines).toHaveLength(2);
    expect(lines[0].runs).toHaveLength(3);

    // Cursor in the 5px word gap (x=122) on the lower part of Line 1 (y=113,
    // closer to Line 1 center 107.5 than Line 2 center 119.5): must stay on Line 1!
    const target = findTargetLine(lines, 122, 113, 'horizontal', lines[0]);
    expect(target).toBe(lines[0]);
    if (!target) throw new Error('expected target line');
    expect(findRunInLine(target, 122, 113).id).toBe('L1-a');
    expect(findRunInLine(target, 123, 113).id).toBe('L1-b');

    // Once pointer crosses the midpoint between Line 1 and Line 2 (y=114 > 113.5),
    // it smoothly advances to Line 2:
    expect(findTargetLine(lines, 122, 114, 'horizontal', lines[0])).toBe(
      lines[1],
    );
  });

  test('handles bullet lists with small leading glyph without shrinking line height', () => {
    // Mirrors anon2019facilitative.pdf p. 16 bullet list (5pt bullet + 10pt text)
    const runs = [
      run(72, 167, 4, 5, { id: 'bullet', breakBefore: true }),
      run(86, 165, 124, 10, { id: 'item' }),
    ];
    const lines = buildVisualLines(runs);
    expect(lines).toHaveLength(1);
    expect(lines[0].blockEnd - lines[0].blockStart).toBeGreaterThan(9.5);
    expect(findTargetLine(lines, 120, 174, 'horizontal')).toBe(lines[0]);
  });

  test('ignores right-aligned equation numbers when dragging through body text', () => {
    const runs = [
      run(60, 100, 360, 12, { id: 'body1', breakBefore: true }),
      run(450, 122, 20, 12, { id: 'eq-num', breakBefore: true }),
      run(60, 144, 360, 12, { id: 'body2', breakBefore: true }),
    ];
    const lines = buildVisualLines(runs);
    // Dragging down body text at x=200 across the equation row y=128:
    expect(
      findTargetLine(lines, 200, 128, 'horizontal', lines[0]),
    ).toBeUndefined();
  });

  test('handles 90-degree rotated pages with rotated watermarks', () => {
    // On a 90deg rotated page, body lines are vertical (text along Y, lines stacked in X),
    // while a -90deg watermark becomes horizontal (spanning full page width in X!).
    const runs = [
      run(500, 60, 10, 360, {
        id: 'rot-line1',
        orientation: 'vertical',
        ascending: true,
        breakBefore: true,
      }),
      run(487, 60, 10, 360, {
        id: 'rot-line2',
        orientation: 'vertical',
        ascending: true,
        breakBefore: true,
      }),
      run(15, 467, 663, 4.4, {
        id: 'rot-watermark',
        orientation: 'horizontal',
        ascending: true,
      }),
    ];
    const lines = buildVisualLines(runs);
    const line1 = lines[0];
    // Gap between rot-line1 (500..510) and rot-line2 (487..497) at x=498.5:
    expect(
      findTargetLine(lines, 498.5, 200, 'vertical', line1),
    ).toBeUndefined();
    // Moving onto rot-line2 at x=492:
    expect(findTargetLine(lines, 492, 200, 'vertical', line1)?.runs[0].id).toBe(
      'rot-line2',
    );
  });
});
