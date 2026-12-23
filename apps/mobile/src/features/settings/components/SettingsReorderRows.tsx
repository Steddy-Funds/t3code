import { type ReactNode, useState } from "react";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import { cn } from "../../../lib/cn";
import { SettingsDragHandle } from "./SettingsDragHandle";

interface ReorderItem {
  readonly id: string;
  readonly title: string;
  readonly row: ReactNode;
}

/** The rows of a settings section, each with a handle to drag it to another place. */
export function SettingsReorderRows(props: {
  readonly items: ReadonlyArray<ReorderItem>;
  readonly editable: boolean;
  /** Moves an item to where another one is. */
  readonly onMove: (id: string, toId: string) => void;
}) {
  const { items } = props;
  const [drag, setDrag] = useState<{ readonly id: string; readonly translation: number } | null>(
    null,
  );
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({});
  // Each drop remounts the rows so the new order and the cleared offsets land in one frame.
  const [drops, setDrops] = useState(0);

  const heightAt = (index: number) => heights[items[index]?.id ?? ""] ?? 0;
  // Rows differ in height once a summary wraps, so the drop counts the rows actually passed.
  const dropIndex = (from: number, translation: number) => {
    const step = translation < 0 ? -1 : 1;
    let to = from;
    let left = Math.abs(translation);
    while (items[to + step] !== undefined && left > heightAt(to + step) / 2) {
      left -= heightAt(to + step);
      to += step;
    }
    return to;
  };
  const dragFrom = drag === null ? -1 : items.findIndex(({ id }) => id === drag.id);
  const dragTo = drag === null || dragFrom < 0 ? -1 : dropIndex(dragFrom, drag.translation);
  const shiftOf = (index: number) => {
    if (dragFrom < 0) return 0;
    if (index === dragFrom) return drag?.translation ?? 0;
    if (index > dragFrom && index <= dragTo) return -heightAt(dragFrom);
    if (index < dragFrom && index >= dragTo) return heightAt(dragFrom);
    return 0;
  };
  const moveTo = (id: string, index: number) => {
    const target = items[index];
    if (target !== undefined && target.id !== id) props.onMove(id, target.id);
  };
  return items.map((item, index) => (
    <ReorderRow
      key={`${item.id}:${drops}`}
      item={item}
      first={index === 0}
      last={index === items.length - 1}
      editable={props.editable}
      offset={shiftOf(index)}
      lifted={index === dragFrom}
      onHeight={(height) =>
        setHeights((current) =>
          current[item.id] === height ? current : { ...current, [item.id]: height },
        )
      }
      onDragStart={() => setDrag({ id: item.id, translation: 0 })}
      onDragMove={(translation) => setDrag({ id: item.id, translation })}
      onDragEnd={(translation, cancelled) => {
        setDrag(null);
        setDrops((count) => count + 1);
        if (!cancelled) moveTo(item.id, dropIndex(index, translation));
      }}
      onStep={(direction) => moveTo(item.id, index + (direction === "up" ? -1 : 1))}
    />
  ));
}

function ReorderRow(props: {
  readonly item: ReorderItem;
  readonly first: boolean;
  readonly last: boolean;
  readonly editable: boolean;
  readonly offset: number;
  readonly lifted: boolean;
  readonly onHeight: (height: number) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (translation: number) => void;
  readonly onDragEnd: (translation: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
}) {
  const { item, editable, lifted, offset } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 1 : 0,
  }));
  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={cn(
        "flex-row bg-grouped-card",
        !props.first && !lifted && "border-t border-border-subtle",
        lifted && "shadow-md",
      )}
    >
      {editable ? (
        <SettingsDragHandle
          title={item.title}
          canMoveUp={!props.first}
          canMoveDown={!props.last}
          onStart={props.onDragStart}
          onMove={props.onDragMove}
          onEnd={props.onDragEnd}
          onStep={props.onStep}
        />
      ) : null}
      {item.row}
    </Reanimated.View>
  );
}
