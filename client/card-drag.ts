import { useEffect, useRef, useState } from "react";
import { Platform, type GestureResponderEvent, type LayoutRectangle, type ScrollView, type View, type ViewProps } from "react-native";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { movedOrder, orderSnapshot, type OrderEntry } from "../shared/account-order";
import type { AccountView, Family } from "../shared/model";
import { reorderAccounts } from "../shared/rpc";
import { describe, type ZeroSubStore } from "./store";

export interface CardScroll {
  viewport: { current: View | null };
  view: { current: ScrollView | null };
  offset: { current: number };
  setDragging(active: boolean): void;
}

/** How long a finger rests on a header, moving at most `HOLD_SLOP` points, before it picks the card up. */
const HOLD_MS = 300;
const HOLD_SLOP = 10;

type Point = { pageX: number; pageY: number };
type Drag = {
  from: number;
  to: number;
  start: Point;
  offset: number;
  before: OrderEntry[];
  slots: LayoutRectangle[];
  top: number;
  bottom: number;
};

type Preview = { signature: string; from: number; to: number; x: number; y: number; slots: LayoutRectangle[] };
type Change = { before: OrderEntry[]; after: OrderEntry[]; id: string };

/** Keep the responder mounted while the cards around it preview their new positions. */
export function useCardDrag(accounts: AccountView[], family: Family, store: ZeroSubStore, scroll: CardScroll, compact: boolean) {
  const toast = useToast();
  const slots = useRef(new Map<string, LayoutRectangle>());
  const active = useRef<Drag | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A finger on a header that hasn't been held long enough yet to pick the card up (see `grab`).
  const held = useRef<{ point: Point; timer: ReturnType<typeof setTimeout> } | null>(null);
  const saving = useRef(false);
  const [motion, setPreview] = useState<Preview | null>(null);
  const [pending, setPending] = useState<OrderEntry[] | null>(null);
  const [undo, setUndo] = useState<Change | null>(null);
  const eligible = accounts.filter((a) => a.family !== "pi" && a.auth !== "api");
  const order = orderSnapshot(eligible);
  const signature = JSON.stringify(order);
  const preview = motion && motion.signature === signature ? motion : null;

  const stop = () => {
    if (held.current) clearTimeout(held.current.timer);
    held.current = null;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (active.current) scroll.setDragging(false);
    active.current = null;
  };
  const cancel = () => {
    stop();
    setPreview(null);
  };
  useEffect(() => {
    setPreview(null);
    return stop;
  }, [signature, compact]);
  useEffect(() => {
    if (undo && !pending && JSON.stringify(undo.after) !== signature) setUndo(null);
  }, [signature, pending, undo]);

  const save = async (change: Change, restoring = false) => {
    if (saving.current) return;
    saving.current = true;
    const expected = restoring ? change.after : change.before;
    const next = restoring ? change.before : change.after;
    setPending(next);
    setUndo(null);
    try {
      await store.rpc(reorderAccounts, {
        family, expected, orderedIds: next.filter((a) => a.priority !== null).map((a) => a.id),
      });
      await store.refresh({ fresh: true });
      if (!restoring) setUndo(change);
    } catch (error) {
      toast.error(describe(error));
    } finally {
      saving.current = false;
      setPending(null);
    }
  };

  const start = (from: number, point: Point) => {
    if (active.current || saving.current) return;
    const boxes = eligible.slice(0, 9).map((account) => slots.current.get(account.id));
    if (!boxes.every((box): box is LayoutRectangle => !!box)) return;
    const drag: Drag = {
      from, to: from, start: point, slots: boxes, before: order,
      offset: scroll.offset.current, top: -Infinity, bottom: Infinity,
    };
    active.current = drag;
    scroll.setDragging(true);
    scroll.viewport.current?.measureInWindow((_x, y, _w, h) => {
      drag.top = y;
      drag.bottom = y + h;
    });
  };

  /** On the web the card is picked up at once. On a phone the finger rests first, so a swipe over the header still scrolls. */
  const grab = (from: number, point: Point) => {
    if (Platform.OS === "web") start(from, point);
    else held.current = { point, timer: setTimeout(() => { held.current = null; start(from, point); }, HOLD_MS) };
  };

  const move = (point: Point) => {
    const press = held.current;
    // Moving before the hold ends is a swipe: drop it, and the scroll view can take the touch.
    if (press && Math.hypot(point.pageX - press.point.pageX, point.pageY - press.point.pageY) > HOLD_SLOP) stop();
    const drag = active.current;
    if (!drag) return;
    const { from, start, slots } = drag;
    const x = compact ? 0 : point.pageX - start.pageX;
    const source = slots[from]!;
    const dy = point.pageY - start.pageY + scroll.offset.current - drag.offset;
    const minY = slots[0]!.y - source.y;
    const maxY = slots[slots.length - 1]!.y - source.y;
    const y = Math.max(minY - 16, Math.min(dy, maxY + 16));
    const cx = source.x + source.width / 2 + x;
    const cy = source.y + source.height / 2 + y;
    let distance = Infinity;
    slots.forEach((box, index) => {
      const d = Math.hypot(box.x + box.width / 2 - cx, box.y + box.height / 2 - cy);
      if (d < distance) {
        distance = d;
        drag.to = index;
      }
    });
    setPreview({ signature, from, to: drag.to, x, y, slots });
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const step = point.pageY < drag.top + 52 ? -12 : point.pageY > drag.bottom - 52 ? 12 : 0;
    if ((step < 0 && dy > minY) || (step > 0 && dy < maxY)) {
      timer.current = setTimeout(() => {
        scroll.view.current?.scrollTo({ y: Math.max(0, scroll.offset.current + step), animated: false });
        move(point);
      }, 24);
    }
  };

  const release = () => {
    const drag = active.current;
    cancel();
    if (!drag || drag.from === drag.to) return;
    const { before, from, to } = drag;
    void save({ before, after: movedOrder(before, from, to), id: before[from]!.id });
  };

  const handlers = (from: number): ViewProps | undefined => {
    if (from < 0 || eligible.length < 2 || from >= Math.min(eligible.length, 9) || pending) return;
    return {
      accessible: true,
      accessibilityRole: "adjustable",
      accessibilityLabel: `Move ${eligible[from]!.label}`,
      accessibilityHint: "Drag to reorder or use Set order in the account menu",
      accessibilityValue: { min: 1, max: Math.min(9, eligible.length), now: from + 1 },
      accessibilityActions: [{ name: "increment" }, { name: "decrement" }],
      onAccessibilityAction: ({ nativeEvent }) => shift(from, nativeEvent.actionName === "increment" ? 1 : -1),
      onStartShouldSetResponder: () => !saving.current,
      onResponderGrant: (event) => grab(from, coordinates(event)),
      onResponderMove: (event) => move(coordinates(event)),
      onResponderRelease: release,
      // Until a card is picked up, the touch is the scroll view's whenever it starts scrolling.
      onResponderTerminationRequest: () => !active.current,
      onResponderTerminate: cancel,
      ...(Platform.OS === "web" ? {
        tabIndex: 0,
        onKeyDown: (event: { key: string; preventDefault(): void }) => {
          if (event.key === "Escape") cancel();
          else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
            event.preventDefault();
            shift(from, event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1);
          }
        },
      } : {}),
    };
  };

  function shift(from: number, delta: number) {
    const to = from + delta;
    if (active.current || to < 0 || to >= Math.min(9, order.length)) return;
    void save({ before: order, after: movedOrder(order, from, to), id: order[from]!.id });
  }

  const next = preview ? movedOrder(order, preview.from, preview.to) : pending;
  const cells = accounts.map((account) => {
    const index = eligible.indexOf(account);
    const target = next?.findIndex((a) => a.id === account.id) ?? -1;
    const source = preview?.slots[index];
    const dest = preview?.slots[target];
    const dragged = index === preview?.from;
    const offset = preview && source && dest
      ? { x: dragged ? preview.x : dest.x - source.x, y: dragged ? preview.y : dest.y - source.y }
      : null;
    return {
      account, dragged, offset, target: index === preview?.to,
      priority: target >= 0 ? next![target]!.priority : account.priority,
      handle: handlers(index),
      layout: (box: LayoutRectangle) => slots.current.set(account.id, box),
      undo: !preview && undo?.id === account.id ? () => void save(undo, true) : undefined,
    };
  });
  // After release, show the saved layout immediately while the daemon refreshes.
  if (pending) cells.sort((a, b) => (a.priority ?? 10) - (b.priority ?? 10));
  return { cells, ranks: eligible.length };
}

function coordinates({ nativeEvent }: GestureResponderEvent): Point {
  return { pageX: nativeEvent.pageX, pageY: nativeEvent.pageY };
}
