import { MAX_ACTIVITY_EVENTS } from "./record-activity";
import type { OpSpec } from "./spec";
import { check, noLocalChange, nothingAfterSend, nothingToUndo, undoByRequest } from "./spec";

interface ArticleOpenEvent {
  id: string;
  articleId: string;
  occurredAt: string;
}

/** 前の版で積んだ開封の記録。sendo は受けても記録しない。手元に残っていれば送って捨てる */
export type RecordArticleOpensOp = { kind: "recordArticleOpens"; events: ArticleOpenEvent[] };

export const recordArticleOpens: OpSpec<RecordArticleOpensOp, null> = {
  key: () => "articleOpens",
  merge: (previous, next) => {
    const events = [...previous.events];
    const ids = new Set(events.map(({ id }) => id));
    for (const event of next.events) {
      if (ids.has(event.id)) continue;
      if (events.length === MAX_ACTIVITY_EVENTS) return null;
      ids.add(event.id);
      events.push(event);
    }
    return { kind: "recordArticleOpens", events };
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
