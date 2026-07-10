import { PointerSensor } from '@dnd-kit/core';

/**
 * Custom PointerSensor that ignores pointer events originating from any
 * element with `data-no-dnd` (or any of its ancestors). This is dnd-kit's
 * documented way to make interactive controls inside a draggable —
 * checkboxes, popover triggers, link buttons — work without accidentally
 * starting a drag (kanban follow-up #17).
 *
 * The static `activators` field replaces the default onPointerDown; we
 * re-implement the "primary button only" check the default sensor does.
 */
export class NoDndPointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: ({ nativeEvent: event }: { nativeEvent: PointerEvent }) => {
        if (!event.isPrimary || event.button !== 0) return false;
        let el: HTMLElement | null = event.target as HTMLElement | null;
        while (el) {
          if (el.hasAttribute?.('data-no-dnd')) return false;
          el = el.parentElement;
        }
        return true;
      },
    },
  ];
}
