import type { OpSpec } from "./spec";
import { check, noLocalChange, nothingAfterSend, nothingToUndo, undoByRequest } from "./spec";

/** 1 つの操作にまとめる閲覧の記録の数（前の版の開封の記録と同じ） */
export const MAX_ACTIVITY_EVENTS = 50;

/** 記事の閲覧（sendo の POST /activity の ArticleViewEvent） */
export interface ArticleViewEvent {
  id: string;
  type: "article_opened";
  articleId: string;
  startedAt: string;
  activeSeconds: number;
  depth: number;
}

/** 元の記事を開いたこと、本文のリンクを押したこと（sendo の POST /activity の LinkOpenedEvent） */
export interface LinkOpenedEvent {
  id: string;
  type: "link_opened";
  articleId: string;
  openedAt: string;
  kind: "original" | "body";
  url: string;
}

export type ActivityEvent = ArticleViewEvent | LinkOpenedEvent;

/**
 * 記事の閲覧の記録（docs/decisions/activity.md の 5）。同じイベント ID は値の大きいほうでまとめる。
 * 手元の行は書き換えない
 */
export type RecordActivityOp = { kind: "recordActivity"; events: ActivityEvent[] };

export const recordActivity: OpSpec<RecordActivityOp, null> = {
  key: () => "activity",
  merge: (previous, next) => {
    const events = mergeActivityEvents(previous.events, next.events);
    return events === null ? null : { kind: "recordActivity", events };
  },
  applyLocally: noLocalChange,
  send: async (op, { client }) => {
    check(await client.POST("/activity", { body: { events: op.events } }));
    return {};
  },
  undo: nothingToUndo,
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: [],
  rejectionNotice: null,
};

/**
 * 同じイベント ID の閲覧を、値ごとに大きいほうでまとめる（始めた時刻と記事は前のものを使う）。
 * 同じイベント ID のリンクは、最初のものを残す
 */
function mergeActivityEvents(
  previous: readonly ActivityEvent[],
  next: readonly ActivityEvent[],
): ActivityEvent[] | null {
  const events = previous.map((event) => ({ ...event }));
  const byId = new Map(events.map((event) => [event.id, event]));
  for (const event of next) {
    const existing = byId.get(event.id);
    if (existing === undefined) {
      if (events.length === MAX_ACTIVITY_EVENTS) return null;
      const copy = { ...event };
      events.push(copy);
      byId.set(copy.id, copy);
    } else if (
      existing.type === "article_opened" &&
      event.type === "article_opened" &&
      existing.articleId === event.articleId
    ) {
      existing.activeSeconds = Math.max(existing.activeSeconds, event.activeSeconds);
      existing.depth = Math.max(existing.depth, event.depth);
    }
  }
  return events;
}
