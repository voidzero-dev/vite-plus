import pc from 'picocolors';
import invariant from 'tiny-invariant';

export type BadgeLevel = 'ok' | 'warn';

export interface BadgeEntry {
  label: string;
  level: BadgeLevel;
}

export function formatBadge(label: string, level: BadgeLevel): string {
  invariant(label.trim().length > 0, 'label is required');
  if (level === 'ok') {
    return pc.green(`[OK] ${label}`);
  }
  return pc.yellow(`[WARN] ${label}`);
}

export function summarizeBadges(entries: ReadonlyArray<BadgeEntry>): string {
  return entries.map((entry) => formatBadge(entry.label, entry.level)).join(' | ');
}
