import type { BotConfig } from '../shared/types.ts';

type AvatarColors = { body: string; shade: string; eye: string };

export const AVATAR_PALETTE: ReadonlyArray<{ light: AvatarColors; dark: AvatarColors }> =
  [0, 22, 42, 68, 99, 143, 169, 191, 216, 249, 282, 328].map((hue) => ({
    light: { body: `hsl(${hue} 73% 43%)`, shade: `hsl(${hue} 88% 83%)`, eye: 'hsl(0 0% 100%)' },
    dark: { body: `hsl(${hue} 84% 66%)`, shade: `hsl(${hue} 89% 77% / 65%)`, eye: `hsl(${hue} 57% 14%)` },
  }));

export const AVATAR_SHAPES = ['blob', 'squircle', 'hex', 'drop'] as const;
export const AVATAR_EYES = ['dots', 'tall', 'sleepy'] as const;
export const AVATAR_SLOT_COUNT = AVATAR_PALETTE.length * AVATAR_SHAPES.length * AVATAR_EYES.length;

export function slotForUnknown(id: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(id)) {
    hash = Math.imul(hash ^ byte, 0x01000193);
  }
  return (hash >>> 0) % AVATAR_SLOT_COUNT;
}

export function assignAvatarSlots(bots: ReadonlyArray<Pick<BotConfig, 'id' | 'createdAt'>>): Map<string, number> {
  const sorted = [...bots].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const slots = new Map<string, number>();
  const occupied = new Set<number>();
  for (const { id } of sorted) {
    let slot = slotForUnknown(id);
    // shortcut: reuse hashed slots after 144 bots, expand the palettes if the roster outgrows them.
    if (occupied.size < AVATAR_SLOT_COUNT) {
      while (occupied.has(slot)) slot = (slot + 1) % AVATAR_SLOT_COUNT;
      occupied.add(slot);
    }
    slots.set(id, slot);
  }
  return slots;
}

export const AVATAR_PATHS = {
  blob: 'M7 31C7 17 18 8 33 8c17 0 25 11 25 25 0 16-11 23-27 23C15 56 7 47 7 31Z',
  squircle: 'M8 27C8 13 15 8 30 8h4c15 0 22 5 22 19v10c0 14-7 19-22 19h-4C15 56 8 51 8 37Z',
  hex: 'M27 8q5-3 10 0l16 10q5 3 5 9v10q0 6-5 9L37 56q-5 3-10 0L11 46q-5-3-5-9V27q0-6 5-9Z',
  drop: 'M32 6c9 0 26 17 26 31 0 12-11 20-26 20S6 49 6 37C6 23 23 6 32 6Z',
} as const;

export function avatarSpec(slot: number) {
  return {
    palette: AVATAR_PALETTE[slot % AVATAR_PALETTE.length],
    shape: AVATAR_SHAPES[Math.floor(slot / AVATAR_PALETTE.length) % AVATAR_SHAPES.length],
    eyes: AVATAR_EYES[Math.floor(slot / (AVATAR_PALETTE.length * AVATAR_SHAPES.length))],
    delayMs: -(slot * 97 % 3_600),
    durationMs: 3_400 + (slot * 131 % 2_500),
  };
}

export function createBotAvatar(doc: Document, slot: number, sizePx: number): Element | null {
  if (typeof doc.createElementNS !== 'function') return null;
  const { palette, shape, eyes, delayMs, durationMs } = avatarSpec(slot);
  const { light, dark } = palette;
  const svgEl = (tag: string, attrs: Record<string, string>): SVGElement => {
    const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  };
  const svg = svgEl('svg', {
    class: 'bot-avatar', viewBox: '0 0 64 64', width: String(sizePx), height: String(sizePx), 'aria-hidden': 'true',
    style: `--av-l-body:${light.body};--av-l-shade:${light.shade};--av-l-eye:${light.eye};` +
      `--av-d-body:${dark.body};--av-d-shade:${dark.shade};--av-d-eye:${dark.eye};` +
      `--av-delay:${delayMs}ms;--av-dur:${durationMs}ms`,
  });
  const body = svgEl('g', { class: 'av-body' });
  body.appendChild(svgEl('path', { d: AVATAR_PATHS[shape], fill: 'var(--av-body)' }));
  body.appendChild(svgEl('ellipse', {
    cx: '24', cy: '18', rx: '9', ry: '3.5', fill: 'var(--av-shade)', opacity: '0.6', transform: 'rotate(-18 24 18)',
  }));
  const face = svgEl('g', { class: 'av-eyes', fill: 'var(--av-eye)' });
  for (const x of [24, 40]) {
    if (eyes === 'sleepy') {
      face.appendChild(svgEl('path', {
        d: `M${x - 4} 34q4 5 8 0`, fill: 'none', stroke: 'var(--av-eye)', 'stroke-width': '3.6', 'stroke-linecap': 'round',
      }));
    } else {
      face.appendChild(svgEl('ellipse', { cx: String(x), cy: '33', rx: '3.3', ry: eyes === 'tall' ? '6.4' : '3.3' }));
    }
  }
  body.appendChild(face);
  svg.appendChild(body);
  return svg;
}
