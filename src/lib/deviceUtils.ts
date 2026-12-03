import type { DeviceGroup, DeviceInfo, MirrorState, SortMode } from "../types";

export const GROUP_COLORS = [
  "#38bdf8", // sky
  "#22c55e", // green
  "#a855f7", // purple
  "#f59e0b", // amber
  "#ec4899", // pink
  "#14b8a6", // teal
  "#f97316", // orange
  "#6366f1", // indigo
];

/**
 * Stable identity for a physical device across USB <-> Wi-Fi transport switches.
 * Falls back to `serial` when `hardwareSerial` is not yet populated.
 */
export function deviceKey(d: DeviceInfo): string {
  return d.hardwareSerial || d.serial;
}

/**
 * All known identifiers for a physical device (hardware serial, active serial, USB/Wi-Fi serials).
 */
export function deviceAllKeys(d: DeviceInfo): string[] {
  const keys = [d.hardwareSerial, d.serial, d.usbSerial, d.wifiSerial].filter(
    (x): x is string => !!x && x.trim().length > 0
  );
  return Array.from(new Set(keys));
}

/**
 * Resolve display name checking stable hardwareSerial first, then active serial.
 */
export function deviceDisplayName(
  d: DeviceInfo,
  aliases: Record<string, string>
): string {
  return (
    aliases[deviceKey(d)] ||
    aliases[d.serial] ||
    (d.usbSerial ? aliases[d.usbSerial] : "") ||
    (d.wifiSerial ? aliases[d.wifiSerial] : "") ||
    d.model ||
    d.serial
  );
}

/**
 * Check whether a physical device belongs to a group (handles both hardwareSerial and legacy USB/Wi-Fi serials).
 */
export function deviceMatchesGroup(d: DeviceInfo, group: DeviceGroup): boolean {
  if (!group.serials || group.serials.length === 0) return false;
  const set = new Set(group.serials);
  return deviceAllKeys(d).some((k) => set.has(k));
}

/**
 * Natural alphanumeric comparison so "机位2" sorts before "机位10".
 */
const naturalCollator = new Intl.Collator("zh-CN", {
  numeric: true,
  sensitivity: "base",
});

export function naturalCompare(a: string, b: string): number {
  return naturalCollator.compare(a, b);
}

/**
 * Return the position index of a device inside an explicit order array, or Infinity if absent.
 */
export function orderIndexOf(d: DeviceInfo, order: string[]): number {
  if (!order.length) return Number.MAX_SAFE_INTEGER;
  for (const k of deviceAllKeys(d)) {
    const idx = order.indexOf(k);
    if (idx !== -1) return idx;
  }
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Sort devices according to the chosen SortMode.
 * In `custom` mode, respects `customOrder` (or group's own member order when viewing a group).
 */
export function sortDevices(
  devices: DeviceInfo[],
  customOrder: string[],
  sortMode: SortMode,
  aliases: Record<string, string>,
  mirrorStates: Record<string, MirrorState>
): DeviceInfo[] {
  const list = [...devices];
  list.sort((a, b) => {
    if (sortMode === "custom") {
      const ia = orderIndexOf(a, customOrder);
      const ib = orderIndexOf(b, customOrder);
      if (ia !== ib) return ia - ib;
      return naturalCompare(deviceDisplayName(a, aliases), deviceDisplayName(b, aliases));
    }
    if (sortMode === "name_asc") {
      return naturalCompare(deviceDisplayName(a, aliases), deviceDisplayName(b, aliases));
    }
    if (sortMode === "name_desc") {
      return naturalCompare(deviceDisplayName(b, aliases), deviceDisplayName(a, aliases));
    }
    if (sortMode === "transport_usb") {
      const ta = a.transport === "usb" ? 0 : 1;
      const tb = b.transport === "usb" ? 0 : 1;
      if (ta !== tb) return ta - tb;
      return orderIndexOf(a, customOrder) - orderIndexOf(b, customOrder);
    }
    if (sortMode === "transport_wifi") {
      const ta = a.transport === "wifi" ? 0 : 1;
      const tb = b.transport === "wifi" ? 0 : 1;
      if (ta !== tb) return ta - tb;
      return orderIndexOf(a, customOrder) - orderIndexOf(b, customOrder);
    }
    if (sortMode === "battery_desc") {
      const ba = a.battery ?? -1;
      const bb = b.battery ?? -1;
      if (ba !== bb) return bb - ba;
      return naturalCompare(deviceDisplayName(a, aliases), deviceDisplayName(b, aliases));
    }
    if (sortMode === "mirror_first") {
      const ma = mirrorStates[a.serial]?.state === "running" ? 0 : a.state === "device" ? 1 : 2;
      const mb = mirrorStates[b.serial]?.state === "running" ? 0 : b.state === "device" ? 1 : 2;
      if (ma !== mb) return ma - mb;
      return orderIndexOf(a, customOrder) - orderIndexOf(b, customOrder);
    }
    return 0;
  });
  return list;
}

/**
 * Move `fromKey` to the slot currently occupied by `toKey`, returning a new deduplicated order array.
 */
export function reorderKeys(
  currentOrderedKeys: string[],
  fromKey: string,
  toKey: string
): string[] {
  if (fromKey === toKey) return currentOrderedKeys;
  const list = Array.from(new Set(currentOrderedKeys));
  const fromIdx = list.indexOf(fromKey);
  const toIdx = list.indexOf(toKey);
  if (fromIdx === -1 || toIdx === -1) return list;
  const [moved] = list.splice(fromIdx, 1);
  list.splice(toIdx, 0, moved);
  return list;
}

/**
 * Move a key by offset (-1 up, +1 down, or to index 0 when `toTop` is true).
 */
export function moveKeyInOrder(
  currentOrderedKeys: string[],
  key: string,
  action: "up" | "down" | "top"
): string[] {
  const list = Array.from(new Set(currentOrderedKeys));
  const idx = list.indexOf(key);
  if (idx === -1) return list;
  if (action === "top") {
    if (idx === 0) return list;
    list.splice(idx, 1);
    list.unshift(key);
    return list;
  }
  const target = action === "up" ? idx - 1 : idx + 1;
  if (target < 0 || target >= list.length) return list;
  const [item] = list.splice(idx, 1);
  list.splice(target, 0, item);
  return list;
}
